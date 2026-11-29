import { redactValue, sha256Digest } from "./digest.ts";
import { evalJsonLogic, evalPredicate } from "./jsonlogic.ts";
import type {
  AccountingSummary,
  FlowDefinition,
  HostNodeDef,
  ItemResult,
  JsonValue,
  LockMetrics,
  NodeDef,
  NodeOutcome,
  RunOptions,
  RunResult,
  SkipReason,
  Suspension,
  TraceEvent,
  TraceRecord,
} from "./types.ts";
import { validateAndPlan } from "./validate.ts";

class ResourceLockPool {
  private queues = new Map<string, Promise<void>>();
  private active = new Map<string, number>();
  private metrics = new Map<string, LockMetrics>();

  async withLock<T>(lockName: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (!lockName) return fn();
    const prev = this.queues.get(lockName) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.queues.set(lockName, prev.then(() => next));
    await prev;
    const curActive = (this.active.get(lockName) ?? 0) + 1;
    this.active.set(lockName, curActive);
    const m = this.metrics.get(lockName) ?? { acquisitions: 0, maxConcurrent: 0 };
    m.acquisitions += 1;
    if (curActive > m.maxConcurrent) m.maxConcurrent = curActive;
    this.metrics.set(lockName, m);
    try {
      return await fn();
    } finally {
      this.active.set(lockName, (this.active.get(lockName) ?? 1) - 1);
      release();
    }
  }

  snapshot(): Record<string, LockMetrics> {
    const out: Record<string, LockMetrics> = {};
    for (const [k, v] of this.metrics.entries()) {
      out[k] = { ...v };
    }
    return out;
  }
}

async function runWithTimeout<T>(fn: () => Promise<T>, timeoutMs?: number): Promise<T> {
  if (!timeoutMs) return fn();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function comparePaths(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function computeAccounting(entered: number, events: TraceEvent[]): AccountingSummary {
  let left = 0;
  let dropped = 0;
  const reasons: Record<string, number> = {};
  // Count top-level planned nodes (path.length === 1)
  const topEvents = events.filter((e) => e.path.length === 1);
  for (const ev of topEvents) {
    if (ev.outcome.kind === "Produced") {
      left++;
    } else if (ev.outcome.kind === "Skipped") {
      dropped++;
      const key = `Skipped:${ev.outcome.reason}`;
      reasons[key] = (reasons[key] ?? 0) + 1;
    } else {
      dropped++;
      const key = `Failed:${ev.outcome.code}`;
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
  }
  const reasonsSum = Object.values(reasons).reduce((s, n) => s + n, 0);
  return {
    entered,
    left,
    dropped,
    balanced: entered === left + dropped && reasonsSum === dropped,
    reasons,
  };
}

/**
 * Independent trace auditor verifying Accounting conservation (`entered == left + dropped`)
 * and checking that `accounting.reasons` sums exactly to `dropped` and matches top-level events.
 */
export function verifyAccounting(trace: TraceRecord): { ok: boolean; reason?: string } {
  const { entered, left, dropped, balanced, reasons } = trace.accounting;
  if (!balanced) {
    return { ok: false, reason: `Accounting marked unbalanced (${entered} != ${left} + ${dropped})` };
  }
  if (entered !== left + dropped) {
    return { ok: false, reason: `Conservation violated: entered=${entered} != left(${left}) + dropped(${dropped})` };
  }
  const reasonsSum = Object.values(reasons).reduce((s, n) => s + n, 0);
  if (reasonsSum !== dropped) {
    return { ok: false, reason: `Reasons sum (${reasonsSum}) does not equal dropped (${dropped})` };
  }
  const topEvents = trace.events.filter((e) => e.path.length === 1);
  const actualLeft = topEvents.filter((e) => e.outcome.kind === "Produced").length;
  const actualDropped = topEvents.length - actualLeft;
  if (actualLeft !== left || actualDropped !== dropped) {
    return {
      ok: false,
      reason: `Event ledger mismatch: ledger has left=${actualLeft}, dropped=${actualDropped} vs summary left=${left}, dropped=${dropped}`,
    };
  }
  return { ok: true };
}

function makeTrace(
  flow: FlowDefinition,
  documentDigest: string,
  events: TraceEvent[],
  enteredCount: number,
  secretValues: Set<string>,
  outputs: Record<string, JsonValue>,
  locks: Record<string, LockMetrics>,
): TraceRecord {
  const sorted = [...events]
    .sort((a, b) => comparePaths(a.path, b.path))
    .map((ev): TraceEvent => {
      if (ev.outcome.kind === "Produced") {
        const redacted = redactValue(ev.outcome.value, secretValues);
        return {
          ...ev,
          outcome: {
            kind: "Produced",
            value: redacted,
            digest: ev.outcome.digest,
          },
        };
      }
      return ev;
    });
  return {
    flowId: flow.id,
    version: flow.version,
    documentDigest,
    outputsDigest: sha256Digest(outputs),
    events: sorted,
    accounting: computeAccounting(enteredCount, sorted),
    locks,
  };
}

function computeMinimalPins(
  flow: FlowDefinition,
  completedIds: Set<string>,
  remainingIds: Set<string>,
  values: Map<string, JsonValue>,
): Record<string, JsonValue> {
  const needed = new Set<string>();
  for (const edge of flow.edges) {
    if (completedIds.has(edge.from) && remainingIds.has(edge.to)) {
      needed.add(edge.from);
    }
  }
  for (const outId of [...flow.targets, ...(flow.outputs ?? []), ...(flow.deliver ?? []).map((d) => d.node)]) {
    if (completedIds.has(outId)) needed.add(outId);
  }
  const pins: Record<string, JsonValue> = {};
  for (const id of needed) {
    if (values.has(id)) pins[id] = values.get(id)!;
  }
  return pins;
}

export async function runFlow(
  flow: FlowDefinition,
  opts: RunOptions = {},
  pathPrefix: number[] = [],
): Promise<RunResult> {
  // Phase 1 & 2: Static validate + demand-driven plan
  const validation = validateAndPlan(flow, {
    registry: opts.registry,
    subflows: opts.subflows,
    env: opts.env,
    standingGrants: opts.standingGrants,
  });
  if (!validation.valid || !validation.plan) {
    return {
      status: "Failed",
      code: validation.issues[0]?.code ?? "validation_failed",
      message: validation.issues.map((i) => `[${i.code}] ${i.message}`).join("; "),
      issues: validation.issues,
    };
  }

  const plan = validation.plan;

  // Verify resume documentDigest match before doing anything
  if (opts.resume) {
    if (opts.resume.suspension.documentDigest !== plan.documentDigest) {
      return {
        status: "Failed",
        code: "document_digest_mismatch",
        message: `Refused resume: FlowDefinition changed since suspension (expected ${opts.resume.suspension.documentDigest}, got ${plan.documentDigest}).`,
      };
    }
  }

  // Resolve env + collect secrets for trace redaction
  const resolvedEnv: Record<string, JsonValue> = { ...(opts.env ?? {}) };
  const secretValues = new Set<string>();
  for (const spec of flow.env ?? []) {
    if (resolvedEnv[spec.name] === undefined && spec.default !== undefined) {
      resolvedEnv[spec.name] = spec.default;
    }
    if (spec.type === "Secret" && typeof resolvedEnv[spec.name] === "string") {
      secretValues.add(resolvedEnv[spec.name] as string);
    }
  }

  // Phase 3: Acquire Host Needs across planned nodes
  const byId = new Map<string, NodeDef>(flow.nodes.map((n) => [n.id, n]));
  const allNeeds = new Set<string>();
  for (const id of plan.orderedNodeIds) {
    const n = byId.get(id);
    if (n?.type === "host") {
      for (const need of n.needs ?? []) allNeeds.add(need);
    }
  }
  if (allNeeds.size > 0 && opts.acquireNeeds) {
    await opts.acquireNeeds([...allNeeds]);
  }

  const lockPool = new ResourceLockPool();
  const outcomes = new Map<string, NodeOutcome>();
  const values = new Map<string, JsonValue>();
  const events: TraceEvent[] = [];

  // Hydrate pins & prior events on resume
  const resumedNodes = new Set<string>();
  if (opts.resume) {
    const susp = opts.resume.suspension;
    for (const ev of susp.priorEvents) {
      if (ev.nodeId === susp.resumeAt && ev.outcome.kind === "Skipped" && ev.outcome.reason === "Awaiting") {
        continue; // Replace awaiting skip with actual Produced answer
      }
      events.push(ev);
      outcomes.set(ev.nodeId, ev.outcome);
      resumedNodes.add(ev.nodeId);
    }
    for (const [k, v] of Object.entries(susp.pins)) {
      values.set(k, v);
      resumedNodes.add(k);
    }
    const resumeSeq = plan.seqByNodeId[susp.resumeAt] ?? 0;
    const answerDigest = sha256Digest(opts.resume.answer);
    const answerOutcome: NodeOutcome = {
      kind: "Produced",
      value: opts.resume.answer,
      digest: answerDigest,
    };
    outcomes.set(susp.resumeAt, answerOutcome);
    values.set(susp.resumeAt, opts.resume.answer);
    events.push({ path: [...pathPrefix, resumeSeq], nodeId: susp.resumeAt, outcome: answerOutcome });
    resumedNodes.add(susp.resumeAt);
  }

  const incomingEdges = new Map<string, Array<{ from: string; toPort: string }>>();
  for (const edge of flow.edges) {
    const arr = incomingEdges.get(edge.to) ?? [];
    arr.push({ from: edge.from, toPort: edge.toPort });
    incomingEdges.set(edge.to, arr);
  }

  // Phase 4: Execute DAG level-by-level (independent nodes run concurrently)
  for (let levelIdx = 0; levelIdx < plan.levels.length; levelIdx++) {
    const level = plan.levels[levelIdx]!;
    const levelState: {
      suspendedHere: Suspension | null;
      fatalError: { code: string; message: string } | null;
    } = { suspendedHere: null, fatalError: null };

    await Promise.all(
      level.map(async (nodeId) => {
        if (resumedNodes.has(nodeId)) return;
        const node = byId.get(nodeId)!;
        const seq = plan.seqByNodeId[nodeId]!;
        const nodePath = [...pathPrefix, seq];

        // Check `after` order-only dependencies for failed/skipped propagation if needed
        const edges = incomingEdges.get(nodeId) ?? [];
        const opSpec = node.type === "host" ? opts.registry?.[node.op] : undefined;
        const portSpecByName = new Map((opSpec?.ports ?? []).map((p) => [p.name, p]));

        // Bind incoming ports & inspect upstream outcomes
        const bound: Record<string, JsonValue> = {};
        const upstreamOutcomeMap: Record<string, string> = {};
        let skipDueToUpstream: SkipReason | null = null;

        for (const e of edges) {
          const up = outcomes.get(e.from);
          upstreamOutcomeMap[e.toPort] = up?.kind ?? "Missing";
          const pSpec = portSpecByName.get(e.toPort);
          const required = pSpec ? pSpec.required !== false : true;

          if (!up) {
            if (required && !skipDueToUpstream) skipDueToUpstream = "UnboundRequiredPort";
          } else if (up.kind === "Produced") {
            bound[e.toPort] = values.get(e.from) ?? up.value;
          } else if (up.kind === "Failed") {
            if (required) skipDueToUpstream = "UpstreamFailed";
          } else if (up.kind === "Skipped") {
            if (required && !skipDueToUpstream) skipDueToUpstream = "UpstreamSkipped";
          }
        }

        // Check declared required ports that have no incoming edge at all
        if (!skipDueToUpstream && opSpec) {
          for (const pSpec of opSpec.ports) {
            if (pSpec.required !== false && bound[pSpec.name] === undefined) {
              skipDueToUpstream = "UnboundRequiredPort";
              break;
            }
          }
        }

        // Also respect `after` dependencies when an `after` dep skipped/failed
        for (const depId of node.after ?? []) {
          const up = outcomes.get(depId);
          if (up?.kind === "Failed" && !skipDueToUpstream) skipDueToUpstream = "UpstreamFailed";
          else if (up?.kind === "Skipped" && !skipDueToUpstream) skipDueToUpstream = "UpstreamSkipped";
        }

        if (skipDueToUpstream) {
          const outcome: NodeOutcome = { kind: "Skipped", reason: skipDueToUpstream };
          outcomes.set(nodeId, outcome);
          events.push({ path: nodePath, nodeId, outcome });
          return;
        }

        // Evaluate `ready` JSONLogic gate if present
        if ("ready" in node && node.ready !== undefined) {
          const gateData = {
            ...bound,
            $: { bound, outcome: upstreamOutcomeMap },
          };
          if (!evalPredicate(node.ready, gateData)) {
            const outcome: NodeOutcome = { kind: "Skipped", reason: "PredicateFalse" };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, outcome });
            return;
          }
        }

        // Execute by node kind
        if (node.type === "param") {
          const val = opts.params?.[node.name] ?? resolvedEnv[node.name];
          if (val === undefined) {
            const outcome: NodeOutcome = { kind: "Skipped", reason: "UnboundParam" };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, outcome });
            return;
          }
          const outcome: NodeOutcome = { kind: "Produced", value: val, digest: sha256Digest(val) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, val);
          events.push({ path: nodePath, nodeId, outcome });
          return;
        }

        if (node.type === "expr") {
          const val = evalJsonLogic(node.expr, bound);
          const outcome: NodeOutcome = { kind: "Produced", value: val, digest: sha256Digest(val) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, val);
          events.push({ path: nodePath, nodeId, outcome });
          return;
        }

        if (node.type === "await") {
          const outcome: NodeOutcome = {
            kind: "Skipped",
            reason: "Awaiting",
            detail: `Waiting for ${node.awaiting ?? "approval"} on '${nodeId}'`,
          };
          outcomes.set(nodeId, outcome);
          events.push({ path: nodePath, nodeId, outcome });

          const completed = new Set(outcomes.keys());
          completed.delete(nodeId);
          const remaining = new Set(plan.orderedNodeIds.filter((id) => !completed.has(id)));
          const pins = computeMinimalPins(flow, completed, remaining, values);
          const redactedPins: Record<string, JsonValue> = {};
          for (const [k, v] of Object.entries(pins)) {
            redactedPins[k] = redactValue(v, secretValues);
          }
          const context: Record<string, JsonValue> = {};
          for (const key of node.context ?? Object.keys(bound)) {
            if (bound[key] !== undefined) context[key] = redactValue(bound[key]!, secretValues);
          }
          const redactedPriorEvents: TraceEvent[] = events.map((ev) =>
            ev.outcome.kind === "Produced"
              ? {
                  ...ev,
                  outcome: {
                    kind: "Produced",
                    value: redactValue(ev.outcome.value, secretValues),
                    digest: ev.outcome.digest,
                  },
                }
              : ev,
          );
          levelState.suspendedHere = {
            flowId: flow.id,
            version: flow.version,
            documentDigest: plan.documentDigest,
            resumeAt: nodeId,
            suspendedAt: new Date().toISOString(),
            awaiting: node.awaiting ?? "approval",
            pins: redactedPins,
            context,
            priorEvents: redactedPriorEvents,
          };
          return;
        }

        if (node.type === "forEach") {
          const overPort = node.over ?? "items";
          const rawItems = bound[overPort];
          if (!Array.isArray(rawItems)) {
            const outcome: NodeOutcome = {
              kind: "Failed",
              code: "foreach_not_array",
              message: `ForEach '${nodeId}' expected array on port '${overPort}'.`,
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, outcome });
            levelState.fatalError = { code: outcome.code, message: outcome.message };
            return;
          }

          const collectMode = node.collect ?? "Keyed";
          const keyedResults: Record<string, JsonValue> = {};
          const listResults: JsonValue[] = [];

          for (let idx = 0; idx < rawItems.length; idx++) {
            const item = rawItems[idx]!;
            const itemKey =
              typeof item === "string" || typeof item === "number"
                ? String(item)
                : String((item as Record<string, JsonValue>)?.id ?? idx);

            const bodyFlow: FlowDefinition = {
              id: `${flow.id}.${nodeId}`,
              version: flow.version,
              nodes: node.body.nodes,
              edges: node.body.edges,
              targets: node.body.targets,
            };
            const bodyParams: Record<string, JsonValue> = {
              ...(opts.params ?? {}),
              item,
              index: idx,
            };
            for (const sc of node.scope ?? []) {
              if (bound[sc] !== undefined) bodyParams[sc] = bound[sc]!;
            }
            const subRes = await runFlow(
              bodyFlow,
              { ...opts, params: bodyParams, resume: undefined },
              [...nodePath, idx],
            );

            if (subRes.status === "Ok" || subRes.status === "Partial") {
              events.push(...subRes.trace.events);
              const primaryTarget = node.body.targets[0]!;
              const targetEv = subRes.trace.events.find(
                (e) => e.nodeId === primaryTarget && e.path.length === nodePath.length + 2,
              );
              if (targetEv?.outcome.kind === "Failed") {
                const ir: ItemResult = {
                  key: itemKey,
                  status: "failed",
                  reason: targetEv.outcome.message,
                };
                keyedResults[itemKey] = ir as unknown as JsonValue;
                listResults.push(ir as unknown as JsonValue);
              } else if (targetEv?.outcome.kind === "Skipped") {
                const ir: ItemResult = {
                  key: itemKey,
                  status: "skipped",
                  reason: targetEv.outcome.reason,
                };
                keyedResults[itemKey] = ir as unknown as JsonValue;
                listResults.push(ir as unknown as JsonValue);
              } else {
                const val = subRes.outputs[primaryTarget] ?? null;
                const ir: ItemResult = { key: itemKey, status: "ok", value: val };
                keyedResults[itemKey] = ir as unknown as JsonValue;
                listResults.push(val);
              }
            } else {
              const ir: ItemResult = {
                key: itemKey,
                status: "failed",
                reason: subRes.status === "Failed" ? subRes.message : "suspended",
              };
              keyedResults[itemKey] = ir as unknown as JsonValue;
              listResults.push(ir as unknown as JsonValue);
            }
          }

          const outVal: JsonValue = collectMode === "Keyed" ? keyedResults : listResults;
          const outcome: NodeOutcome = { kind: "Produced", value: outVal, digest: sha256Digest(outVal) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, outVal);
          events.push({ path: nodePath, nodeId, outcome });
          return;
        }

        if (node.type === "repeat") {
          const seedPort = node.seed ?? "seed";
          let state: JsonValue = bound[seedPort] ?? null;
          let turn = 0;
          let exhausted = false;

          while (evalPredicate(node.whileTrue, { state, turn, ...bound })) {
            if (turn >= node.maxTurns) {
              exhausted = true;
              break;
            }
            const bodyFlow: FlowDefinition = {
              id: `${flow.id}.${nodeId}`,
              version: flow.version,
              nodes: node.body.nodes,
              edges: node.body.edges,
              targets: node.body.targets,
            };
            const subRes = await runFlow(
              bodyFlow,
              { ...opts, params: { ...(opts.params ?? {}), state, turn }, resume: undefined },
              [...nodePath, turn],
            );
            if (subRes.status === "Failed") {
              const outcome: NodeOutcome = {
                kind: "Failed",
                code: subRes.code,
                message: subRes.message,
              };
              outcomes.set(nodeId, outcome);
              events.push({ path: nodePath, nodeId, outcome });
              levelState.fatalError = { code: outcome.code, message: outcome.message };
              return;
            }
            if (subRes.status === "Ok" || subRes.status === "Partial") {
              events.push(...subRes.trace.events);
              const targetId = node.body.targets[0]!;
              state = subRes.outputs[targetId] ?? state;
            }
            turn++;
          }

          if (exhausted && (node.onExhausted ?? "Fail") === "Fail") {
            const outcome: NodeOutcome = {
              kind: "Failed",
              code: "repeat_exhausted",
              message: `Repeat '${nodeId}' reached maxTurns=${node.maxTurns} with whileTrue still true.`,
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, outcome });
            levelState.fatalError = { code: outcome.code, message: outcome.message };
            return;
          }

          const outcome: NodeOutcome = { kind: "Produced", value: state, digest: sha256Digest(state) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, state);
          events.push({ path: nodePath, nodeId, outcome });
          return;
        }

        if (node.type === "call") {
          const subflow = opts.subflows?.[node.flowId];
          if (!subflow) {
            const outcome: NodeOutcome = {
              kind: "Failed",
              code: "unknown_subflow",
              message: `Subflow '${node.flowId}' not provided.`,
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, outcome });
            levelState.fatalError = { code: outcome.code, message: outcome.message };
            return;
          }
          const subRes = await runFlow(
            subflow,
            { ...opts, params: { ...(opts.params ?? {}), ...bound }, resume: undefined },
            nodePath,
          );
          if (subRes.status === "Ok" || subRes.status === "Partial") {
            events.push(...subRes.trace.events);
            const val: JsonValue =
              subflow.targets.length === 1
                ? (subRes.outputs[subflow.targets[0]!] ?? null)
                : (subRes.outputs as JsonValue);
            const outcome: NodeOutcome = { kind: "Produced", value: val, digest: sha256Digest(val) };
            outcomes.set(nodeId, outcome);
            values.set(nodeId, val);
            events.push({ path: nodePath, nodeId, outcome });
            return;
          }
          const outcome: NodeOutcome = {
            kind: "Failed",
            code: subRes.status === "Failed" ? subRes.code : "subflow_suspended",
            message: subRes.status === "Failed" ? subRes.message : "Subflow suspended",
          };
          outcomes.set(nodeId, outcome);
          events.push({ path: nodePath, nodeId, outcome });
          levelState.fatalError = { code: outcome.code, message: outcome.message };
          return;
        }

        // NodeDef.Host execution: hardware lock -> call-only timeoutMs -> exponential retries
        if (node.type === "host") {
          const exec = opts.executors?.[node.op];
          if (!exec) {
            const outcome: NodeOutcome = {
              kind: "Failed",
              code: "missing_executor",
              message: `No executor registered for host op '${node.op}'.`,
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, outcome });
            if ((node.onError ?? "Fail") === "Fail") {
              levelState.fatalError = { code: outcome.code, message: outcome.message };
            }
            return;
          }

          const mergedConfig: Record<string, JsonValue> = { ...(node.config ?? {}) };
          for (const [k, logic] of Object.entries(node.configExpr ?? {})) {
            mergedConfig[k] = evalJsonLogic(logic, bound);
          }

          const maxAttempts = 1 + (node.retries ?? 0);
          let lastErr: unknown;
          let succeeded = false;
          let resultVal: JsonValue = null;

          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
              // Lock is acquired BEFORE timeout starts: timeoutMs counts call time only!
              resultVal = await lockPool.withLock(node.lock, () =>
                runWithTimeout(
                  async () =>
                    await exec({
                      node: node as HostNodeDef,
                      inputs: bound,
                      config: mergedConfig,
                      env: resolvedEnv,
                      target: node.target,
                    }),
                  node.timeoutMs,
                ),
              );
              succeeded = true;
              break;
            } catch (err) {
              lastErr = err;
              if (attempt + 1 < maxAttempts) {
                const delay = (node.retryDelayMs ?? 100) * 2 ** attempt;
                await new Promise((r) => setTimeout(r, delay));
              }
            }
          }

          if (succeeded) {
            const outcome: NodeOutcome = {
              kind: "Produced",
              value: resultVal,
              digest: sha256Digest(resultVal),
            };
            outcomes.set(nodeId, outcome);
            values.set(nodeId, resultVal);
            events.push({ path: nodePath, nodeId, outcome });
          } else {
            const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
            const outcome: NodeOutcome = { kind: "Failed", code: "host_error", message: msg };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, outcome });
            if ((node.onError ?? "Fail") === "Fail") {
              levelState.fatalError = { code: outcome.code, message: outcome.message };
            }
          }
        }
      }),
    );

    if (levelState.fatalError) {
      const trace = makeTrace(
        flow,
        plan.documentDigest,
        events,
        plan.orderedNodeIds.length,
        secretValues,
        {},
        lockPool.snapshot(),
      );
      return { status: "Failed", code: levelState.fatalError.code, message: levelState.fatalError.message, trace };
    }

    if (levelState.suspendedHere) {
      const trace = makeTrace(
        flow,
        plan.documentDigest,
        events,
        plan.orderedNodeIds.length,
        secretValues,
        {},
        lockPool.snapshot(),
      );
      return { status: "Suspended", suspension: levelState.suspendedHere, trace };
    }
  }

  // Phase 6: Collect outputs & evaluate deliver contracts
  const outputKeys = flow.outputs && flow.outputs.length > 0 ? flow.outputs : flow.targets;
  const outputs: Record<string, JsonValue> = {};
  for (const key of outputKeys) {
    if (values.has(key)) outputs[key] = values.get(key)!;
  }

  const shortfalls: string[] = [];
  for (const contract of flow.deliver ?? []) {
    const out = outcomes.get(contract.node);
    if (!out || out.kind !== "Produced") {
      shortfalls.push(contract.because);
      continue;
    }
    const val = values.get(contract.node);
    const ctx = val && typeof val === "object" && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : { value: val };
    if (!evalPredicate(contract.expect, ctx)) {
      shortfalls.push(contract.because);
    }
  }

  const trace = makeTrace(
    flow,
    plan.documentDigest,
    events,
    plan.orderedNodeIds.length,
    secretValues,
    outputs,
    lockPool.snapshot(),
  );
  if (shortfalls.length > 0) {
    return { status: "Partial", outputs, shortfalls, trace };
  }
  return { status: "Ok", outputs, trace };
}

/**
 * Deterministic Replay Mode ("Pure, Replayable Document Logic"):
 * Replays a recorded Trace against a FlowDefinition WITHOUT calling any live host executors,
 * re-evaluating every pure `expr`, `ready` predicate, and `deliver` contract and verifying digests.
 */
export async function replayFlow(
  flow: FlowDefinition,
  recordedTrace: TraceRecord,
  opts: Omit<RunOptions, "executors"> = {},
): Promise<{
  result: RunResult;
  digestMatch: boolean;
  mismatches: Array<{ nodeId: string; expected: string; actual: string }>;
}> {
  const recordedByNode = new Map<string, JsonValue>();
  const recordedDigestByNode = new Map<string, string>();
  for (const ev of recordedTrace.events) {
    if (ev.path.length === 1 && ev.outcome.kind === "Produced") {
      recordedByNode.set(ev.nodeId, ev.outcome.value);
      recordedDigestByNode.set(ev.nodeId, ev.outcome.digest);
    }
  }

  const replayExecutors: Record<string, NonNullable<RunOptions["executors"]>[string]> = {};
  for (const node of flow.nodes) {
    if (node.type === "host") {
      replayExecutors[node.op] = ({ node: n }) => {
        if (!recordedByNode.has(n.id)) {
          throw new Error(`No recorded output for host node '${n.id}' in trace.`);
        }
        return recordedByNode.get(n.id)!;
      };
    }
  }

  const result = await runFlow(flow, { ...opts, executors: replayExecutors });
  const mismatches: Array<{ nodeId: string; expected: string; actual: string }> = [];
  if (result.status === "Ok" || result.status === "Partial") {
    for (const ev of result.trace.events) {
      if (ev.path.length === 1 && ev.outcome.kind === "Produced") {
        const expected = recordedDigestByNode.get(ev.nodeId);
        if (expected && expected !== ev.outcome.digest) {
          mismatches.push({ nodeId: ev.nodeId, expected, actual: ev.outcome.digest });
        }
      }
    }
  }

  return {
    result,
    digestMatch: mismatches.length === 0 && result.status !== "Failed",
    mismatches,
  };
}
