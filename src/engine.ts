import { redactValue, sha256ValueDigest } from "./digest.ts";
import { evalJsonLogic, evalPredicate } from "./jsonlogic.ts";
import type {
  AccountingSummary,
  FlowDefinition,
  HostExecutionResult,
  HostNodeDef,
  ItemResult,
  JsonValue,
  LockMetrics,
  NodeDef,
  NodeOutcome,
  Placement,
  RunFinding,
  RunOptions,
  RunResult,
  Shortfall,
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
    for (const [k, v] of this.metrics.entries()) out[k] = { ...v };
    return out;
  }
}

class NodeTimeoutError extends Error {
  readonly code = "node_timeout";
  constructor(nodeId: string, ms: number) {
    super(`Node '${nodeId}' timed out after ${ms}ms`);
  }
}

async function runWithTimeout<T>(nodeId: string, fn: () => Promise<T>, timeoutMs?: number): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return fn();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NodeTimeoutError(nodeId, timeoutMs)), timeoutMs);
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

/** Per-hop data-unit conservation matching Kotlin Accounting.kt */
function computeFindings(events: TraceEvent[]): RunFinding[] {
  const findings: RunFinding[] = [];
  for (const ev of events) {
    if (ev.outcome.kind !== "Produced" || !ev.extras) continue;
    const rawIn = ev.extras.accountedIn;
    const rawOut = ev.extras.accountedOut;
    const rawDrop = ev.extras.accountedDropped;
    const because = typeof ev.extras.accountedBecause === "string" ? ev.extras.accountedBecause : undefined;
    const entered = typeof rawIn === "number" ? rawIn : undefined;
    const left = typeof rawOut === "number" ? rawOut : undefined;
    if (entered === undefined && left === undefined) continue;
    if (entered === undefined || left === undefined) {
      findings.push({
        path: ev.path,
        nodeId: ev.nodeId,
        level: "Unstated",
        entered: entered ?? 0,
        left: left ?? 0,
        dropped: 0,
        ...(because ? { because } : {}),
      });
      continue;
    }
    const dropped = typeof rawDrop === "number" ? rawDrop : 0;
    const short = entered - left - dropped;
    findings.push({
      path: ev.path,
      nodeId: ev.nodeId,
      level: short > 0 ? "Unaccounted" : "Accounted",
      entered,
      left,
      dropped,
      ...(because ? { because } : {}),
    });
  }
  return findings;
}

const KNOWN_FAILURE_CODES = new Set([
  "host_error",
  "node_timeout",
  "repeat_exhausted",
  "foreach_not_array",
  "foreach_item_failed",
  "missing_executor",
  "unknown_subflow",
  "subflow_suspended",
]);

function computeAccounting(entered: number, events: TraceEvent[]): AccountingSummary {
  let left = 0;
  let dropped = 0;
  const reasons: Record<string, number> = {};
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
      const normalized = KNOWN_FAILURE_CODES.has(ev.outcome.code) ? ev.outcome.code : "host_error";
      const key = `Failed:${normalized}`;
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

export function verifyAccounting(trace: TraceRecord): { ok: boolean; reason?: string } {
  const { entered, left, dropped, balanced, reasons } = trace.accounting;
  if (!balanced) return { ok: false, reason: `Accounting marked unbalanced (${entered} != ${left} + ${dropped})` };
  if (entered !== left + dropped) return { ok: false, reason: `Conservation violated: ${entered} != ${left} + ${dropped}` };
  const reasonsSum = Object.values(reasons).reduce((s, n) => s + n, 0);
  if (reasonsSum !== dropped) return { ok: false, reason: `Reasons sum (${reasonsSum}) != dropped (${dropped})` };
  const topEvents = trace.events.filter((e) => e.path.length === 1);
  const actualLeft = topEvents.filter((e) => e.outcome.kind === "Produced").length;
  const actualDropped = topEvents.length - actualLeft;
  if (actualLeft !== left || actualDropped !== dropped) {
    return { ok: false, reason: `Event ledger mismatch (${actualLeft}/${actualDropped} vs ${left}/${dropped})` };
  }
  return { ok: true };
}

function redactEvents(events: TraceEvent[], secretValues: Set<string>): TraceEvent[] {
  return [...events]
    .sort((a, b) => comparePaths(a.path, b.path))
    .map((ev): TraceEvent => {
      if (ev.outcome.kind === "Produced") {
        return {
          ...ev,
          outcome: {
            kind: "Produced",
            value: redactValue(ev.outcome.value, secretValues),
            digest: ev.outcome.digest,
          },
        };
      }
      return ev;
    });
}

function makeTrace(
  flow: FlowDefinition,
  documentDigest: string,
  events: TraceEvent[],
  enteredCount: number,
  secretValues: Set<string>,
  outputs: Record<string, JsonValue>,
  locks: Record<string, LockMetrics>,
  shortfalls: Shortfall[] = [],
): TraceRecord {
  const sorted = redactEvents(events, secretValues);
  return {
    flowId: flow.id,
    version: flow.version,
    documentDigest,
    outputsDigest: sha256ValueDigest(outputs),
    events: sorted,
    findings: computeFindings(sorted),
    shortfalls,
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
    if (completedIds.has(edge.from) && remainingIds.has(edge.to)) needed.add(edge.from);
  }
  for (const outId of [
    ...flow.targets,
    ...Object.values(flow.outputs ?? {}),
    ...(flow.deliver ?? []).map((d) => d.node),
  ]) {
    if (completedIds.has(outId)) needed.add(outId);
  }
  const pins: Record<string, JsonValue> = {};
  for (const id of needed) {
    if (values.has(id)) pins[id] = values.get(id)!;
  }
  return pins;
}

function isHostExecResult(v: JsonValue | HostExecutionResult): v is HostExecutionResult {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    "value" in v &&
    "extras" in v &&
    Object.keys(v).every((k) => k === "value" || k === "extras")
  );
}

const FORGIVEN_SKIPS = new Set<SkipReason>(["PredicateFalse", "UpstreamSkipped"]);

function upstreamNodeSet(nodeId: string, flow: FlowDefinition): Set<string> {
  const into = new Map<string, string[]>();
  for (const e of flow.edges) {
    const arr = into.get(e.to) ?? [];
    arr.push(e.from);
    into.set(e.to, arr);
  }
  const seen = new Set<string>();
  const q = [nodeId];
  while (q.length > 0) {
    const cur = q.shift()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const p of into.get(cur) ?? []) q.push(p);
  }
  return seen;
}

export async function runFlow(
  flow: FlowDefinition,
  opts: RunOptions = {},
  pathPrefix: number[] = [],
): Promise<RunResult> {
  const validation = validateAndPlan(flow, {
    registry: opts.registry,
    subflows: opts.subflows,
    env: opts.env,
    standingGrants: opts.standingGrants,
  });
  if ((!validation.valid && !opts.skipValidation) || !validation.plan) {
    return {
      status: "Failed",
      code: validation.issues[0]?.code ?? "validation_failed",
      message: validation.issues.map((i) => `[${i.code}] ${i.message}`).join("; "),
      issues: validation.issues,
    };
  }

  const plan = validation.plan;

  if (opts.resume) {
    if (opts.resume.suspension.documentDigest !== plan.documentDigest) {
      return {
        status: "Failed",
        code: "document_digest_mismatch",
        message: `Refused resume: FlowDefinition changed since suspension (expected ${opts.resume.suspension.documentDigest}, got ${plan.documentDigest}).`,
      };
    }
  }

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

  const resumedNodes = new Set<string>();
  if (opts.resume) {
    const susp = opts.resume.suspension;
    for (const ev of susp.priorEvents) {
      if (ev.nodeId === susp.atNodeId && ev.outcome.kind === "Skipped" && ev.outcome.reason === "Awaiting") {
        continue;
      }
      events.push(ev);
      outcomes.set(ev.nodeId, ev.outcome);
      resumedNodes.add(ev.nodeId);
    }
    for (const [k, v] of Object.entries(susp.pins)) {
      const pinnedNode = byId.get(k);
      if (pinnedNode?.type === "param") {
        // Re-bind ParamNode values (especially ParamType.Secret) from live params/env at resume time
        // so redacted Suspension.pins never pass "[REDACTED:Secret]" into downstream nodes.
        const liveVal = opts.params?.[pinnedNode.name] ?? resolvedEnv[pinnedNode.name];
        values.set(k, liveVal !== undefined ? liveVal : v);
      } else {
        values.set(k, v);
      }
      resumedNodes.add(k);
    }
    const answerOutcome: NodeOutcome = {
      kind: "Produced",
      value: opts.resume.answer,
      digest: sha256ValueDigest(opts.resume.answer),
    };
    outcomes.set(susp.atNodeId, answerOutcome);
    values.set(susp.atNodeId, opts.resume.answer);
    events.push({
      path: [...pathPrefix, susp.resumeAt],
      nodeId: susp.atNodeId,
      kind: "await",
      outcome: answerOutcome,
    });
    resumedNodes.add(susp.atNodeId);
  }

  const incomingEdges = new Map<string, Array<{ from: string; toPort: string }>>();
  for (const edge of flow.edges) {
    const arr = incomingEdges.get(edge.to) ?? [];
    arr.push({ from: edge.from, toPort: edge.toPort });
    incomingEdges.set(edge.to, arr);
  }

  // Phase 4: Execute DAG level-by-level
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
        const nodeKind = node.type === "host" ? node.kind : node.type;

        const edges = incomingEdges.get(nodeId) ?? [];
        const desc = node.type === "host" ? opts.registry?.[node.kind] : undefined;
        const portSpecByName = new Map((desc?.inputs ?? []).map((p) => [p.name, p]));

        // Bind incoming ports & inspect upstream outcomes (`after` is strictly order-only per Flow.kt E3b!)
        const bound: Record<string, JsonValue> = {};
        const boundNames: string[] = [];
        const upstreamOutcomeMap: Record<string, string> = {};
        let skipDueToUpstream: SkipReason | null = null;

        for (const e of edges) {
          const up = outcomes.get(e.from);
          upstreamOutcomeMap[e.toPort] = up?.kind ?? "Missing";
          const pSpec = portSpecByName.get(e.toPort);
          const required = pSpec ? pSpec.optional !== true : true;

          if (!up) {
            if (required && !skipDueToUpstream) skipDueToUpstream = "UnboundRequiredPort";
          } else if (up.kind === "Produced") {
            bound[e.toPort] = values.get(e.from) ?? up.value;
            boundNames.push(e.toPort);
          } else if (up.kind === "Failed") {
            if (required) skipDueToUpstream = "UpstreamFailed";
          } else if (up.kind === "Skipped") {
            if (required && !skipDueToUpstream) skipDueToUpstream = "UpstreamSkipped";
          }
        }

        // Flow.kt §ready:
        // 1. `ready` runs BEFORE required-port check -> reports PredicateFalse rather than UnboundRequiredPort.
        // 2. A true `ready` gate OVERRIDES upstream skips (alternative input sets via `$.bound`).
        const hasReady = "ready" in node && node.ready !== undefined;
        if (hasReady) {
          const gateData = {
            ...bound,
            $: { bound: boundNames, outcome: upstreamOutcomeMap },
          };
          if (!evalPredicate((node as { ready: JsonValue }).ready, gateData)) {
            const outcome: NodeOutcome = { kind: "Skipped", reason: "PredicateFalse" };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            return;
          }
          // True gate takes responsibility for readiness
          skipDueToUpstream = null;
        } else {
          // Check declared required ports with no incoming edge at all
          if (!skipDueToUpstream && desc) {
            for (const pSpec of desc.inputs) {
              if (pSpec.optional !== true && bound[pSpec.name] === undefined) {
                skipDueToUpstream = "UnboundRequiredPort";
                break;
              }
            }
          }
          if (skipDueToUpstream) {
            const outcome: NodeOutcome = { kind: "Skipped", reason: skipDueToUpstream };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            return;
          }
        }

        if (node.type === "param") {
          const val = opts.params?.[node.name] ?? resolvedEnv[node.name];
          if (val === undefined) {
            const outcome: NodeOutcome = { kind: "Skipped", reason: "UnboundParam" };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            return;
          }
          const outcome: NodeOutcome = { kind: "Produced", value: val, digest: sha256ValueDigest(val) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, val);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          return;
        }

        if (node.type === "expr") {
          const val = evalJsonLogic(node.expr, bound);
          const outcome: NodeOutcome = { kind: "Produced", value: val, digest: sha256ValueDigest(val) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, val);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          return;
        }

        if (node.type === "await") {
          const outcome: NodeOutcome = {
            kind: "Skipped",
            reason: "Awaiting",
            detail: `Waiting for ${node.awaiting ?? "approval"} on '${nodeId}'`,
          };
          outcomes.set(nodeId, outcome);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });

          const completed = new Set(outcomes.keys());
          completed.delete(nodeId);
          const remaining = new Set(plan.orderedNodeIds.filter((id) => !completed.has(id)));
          const pins = computeMinimalPins(flow, completed, remaining, values);
          const redactedPins: Record<string, JsonValue> = {};
          for (const [k, v] of Object.entries(pins)) redactedPins[k] = redactValue(v, secretValues);
          const context: Record<string, JsonValue> = {};
          for (const key of node.context ?? Object.keys(bound)) {
            if (bound[key] !== undefined) context[key] = redactValue(bound[key]!, secretValues);
          }
          levelState.suspendedHere = {
            flowId: flow.id,
            atNodeId: nodeId,
            awaiting: node.awaiting ?? "approval",
            schemaId: node.schemaId,
            reason: "await",
            resumeAt: seq,
            documentDigest: plan.documentDigest,
            suspendedAt: new Date().toISOString(),
            pins: redactedPins,
            context,
            priorEvents: redactEvents(events, secretValues),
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
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            levelState.fatalError = { code: outcome.code, message: outcome.message };
            return;
          }

          const slice = node.limit ? rawItems.slice(0, node.limit) : rawItems;
          const collectMode = node.collect ?? "List";
          const itemName = node.itemName ?? "item";
          const indexName = node.indexName ?? "index";
          const keyedResults: ItemResult[] = [];
          const listResults: JsonValue[] = [];
          const carried: Record<string, JsonValue> = {};
          for (const c of node.carry ?? []) {
            if (bound[c] !== undefined) carried[c] = bound[c]!;
          }
          let producedCount = 0;

          for (let idx = 0; idx < rawItems.length; idx++) {
            const item = rawItems[idx]!;
            const itemKey = node.keyBy
              ? (() => {
                  try {
                    const k = evalJsonLogic(node.keyBy, { [itemName]: item, [indexName]: idx });
                    return k === null || k === undefined ? null : String(k);
                  } catch {
                    return null;
                  }
                })()
              : String(idx);
            const itemCarried: Record<string, JsonValue> = {};
            if (item && typeof item === "object" && !Array.isArray(item)) {
              for (const c of node.carry ?? []) {
                if (c in (item as Record<string, JsonValue>)) {
                  itemCarried[c] = (item as Record<string, JsonValue>)[c]!;
                }
              }
            }
            if (idx >= slice.length) {
              keyedResults.push({
                key: itemKey,
                index: idx,
                status: "dropped",
                why: `limited to ${slice.length}`,
                carried: itemCarried,
              });
              continue;
            }

            const bodyFlow: FlowDefinition = {
              id: node.body.id ?? `${flow.id}.${nodeId}`,
              version: node.body.version ?? flow.version,
              nodes: node.body.nodes,
              edges: node.body.edges,
              targets: node.body.targets,
            };
            const bodyParams: Record<string, JsonValue> = {
              ...(opts.params ?? {}),
              ...carried,
              [itemName]: item,
              [indexName]: idx,
            };
            for (const sc of node.scope ?? []) {
              if (bound[sc] !== undefined) bodyParams[sc] = bound[sc]!;
            }
            const subRes = await runFlow(
              bodyFlow,
              { ...opts, params: bodyParams, resume: undefined, skipValidation: true },
              [...nodePath, idx],
            );

            let itemFailedReason: string | null = null;
            if (subRes.status === "Ok" || subRes.status === "Partial") {
              events.push(...subRes.trace.events);
              const primaryTarget = node.body.targets[0]!;
              const targetEv = subRes.trace.events.find(
                (e) => e.nodeId === primaryTarget && e.path.length === nodePath.length + 2,
              );
              if (targetEv?.outcome.kind === "Failed") {
                itemFailedReason = targetEv.outcome.message;
                keyedResults.push({ key: itemKey, index: idx, status: "failed", why: itemFailedReason, carried: itemCarried });
              } else if (targetEv?.outcome.kind === "Skipped") {
                keyedResults.push({ key: itemKey, index: idx, status: "skipped", why: targetEv.outcome.reason, carried: itemCarried });
              } else {
                producedCount++;
                const val = subRes.outputs[primaryTarget] ?? null;
                keyedResults.push({ key: itemKey, index: idx, status: "produced", value: val, carried: itemCarried });
                listResults.push(val);
                for (const c of node.carry ?? []) {
                  if (subRes.outputs[c] !== undefined) {
                    carried[c] = subRes.outputs[c]!;
                  } else if (val && typeof val === "object" && !Array.isArray(val) && c in val) {
                    carried[c] = (val as Record<string, JsonValue>)[c]!;
                  }
                }
              }
            } else {
              itemFailedReason = subRes.status === "Failed" ? subRes.message : "suspended";
              keyedResults.push({ key: itemKey, index: idx, status: "failed", why: itemFailedReason, carried: itemCarried });
            }

            if (itemFailedReason !== null && node.onItemError === "Fail") {
              const outcome: NodeOutcome = {
                kind: "Failed",
                code: "foreach_item_failed",
                message: `ForEach '${nodeId}' aborted at item '${itemKey ?? idx}': ${itemFailedReason}`,
              };
              outcomes.set(nodeId, outcome);
              events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
              if ((node.onError ?? "Fail") === "Fail") {
                levelState.fatalError = { code: outcome.code, message: outcome.message };
              }
              return;
            }
          }

          let outVal: JsonValue;
          if (collectMode === "Keyed") outVal = keyedResults as unknown as JsonValue;
          else if (collectMode === "Count") outVal = producedCount;
          else if (collectMode === "First") outVal = listResults[0] ?? null;
          else if (collectMode === "None") outVal = null;
          else outVal = listResults;

          const outcome: NodeOutcome = { kind: "Produced", value: outVal, digest: sha256ValueDigest(outVal) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, outVal);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          return;
        }

        if (node.type === "repeat") {
          const seedPort = node.seed ?? "seed";
          const stateName = node.stateName ?? "state";
          const indexName = node.indexName ?? "turn";
          const maxTurns = node.maxTurns ?? 10;
          let state: JsonValue = bound[seedPort] ?? null;
          let turn = 0;
          let carriedOn = false;

          while (turn < maxTurns) {
            const bodyFlow: FlowDefinition = {
              id: node.body.id ?? `${flow.id}.${nodeId}`,
              version: node.body.version ?? flow.version,
              nodes: node.body.nodes,
              edges: node.body.edges,
              targets: node.body.targets,
            };
            const bodyParams: Record<string, JsonValue> = {
              ...(opts.params ?? {}),
              [stateName]: state,
              [indexName]: turn,
            };
            for (const sc of node.scope ?? []) {
              if (bound[sc] !== undefined) bodyParams[sc] = bound[sc]!;
            }
            const subRes = await runFlow(
              bodyFlow,
              { ...opts, params: bodyParams, resume: undefined, skipValidation: true },
              [...nodePath, turn],
            );
            if (subRes.status === "Failed") {
              const outcome: NodeOutcome = { kind: "Failed", code: subRes.code, message: subRes.message };
              outcomes.set(nodeId, outcome);
              events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
              levelState.fatalError = { code: outcome.code, message: outcome.message };
              return;
            }
            if (subRes.status === "Ok" || subRes.status === "Partial") {
              events.push(...subRes.trace.events);
              const targetId = node.body.targets[0]!;
              state = subRes.outputs[targetId] ?? state;
            }
            turn++;
            carriedOn = evalPredicate(node.whileTrue, {
              ...bound,
              state,
              turn: turn - 1,
              [stateName]: state,
              [indexName]: turn - 1,
            });
            if (!carriedOn) break;
          }
          const exhausted = carriedOn;

          if (exhausted && (node.onExhausted ?? "Fail") === "Fail") {
            const outcome: NodeOutcome = {
              kind: "Failed",
              code: "repeat_exhausted",
              message: `Repeat '${nodeId}' reached maxTurns=${maxTurns} with whileTrue still true.`,
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            levelState.fatalError = { code: outcome.code, message: outcome.message };
            return;
          }

          const outcome: NodeOutcome = { kind: "Produced", value: state, digest: sha256ValueDigest(state) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, state);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          return;
        }

        if (node.type === "call") {
          const subflow = opts.subflows?.[node.flow];
          if (!subflow) {
            const outcome: NodeOutcome = {
              kind: "Failed",
              code: "unknown_subflow",
              message: `Subflow '${node.flow}' not provided.`,
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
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
            const val: JsonValue = node.output
              ? (subRes.outputs[node.output] ?? null)
              : subflow.outputs && Object.keys(subflow.outputs).length > 0
                ? (subRes.outputs as JsonValue)
                : (subRes.outputs[subflow.targets[0]!] ?? null);
            const outcome: NodeOutcome = { kind: "Produced", value: val, digest: sha256ValueDigest(val) };
            outcomes.set(nodeId, outcome);
            values.set(nodeId, val);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            return;
          }
          const outcome: NodeOutcome = {
            kind: "Failed",
            code: subRes.status === "Failed" ? subRes.code : "subflow_suspended",
            message: subRes.status === "Failed" ? subRes.message : "Subflow suspended",
          };
          outcomes.set(nodeId, outcome);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          levelState.fatalError = { code: outcome.code, message: outcome.message };
          return;
        }

        // NodeDef.Host execution: ADR 0018 placement -> lock/resource -> call-only timeoutMs -> retries
        if (node.type === "host") {
          const exec = opts.executors?.[node.kind];
          if (!exec) {
            const outcome: NodeOutcome = {
              kind: "Failed",
              code: "missing_executor",
              message: `No executor registered for host kind '${node.kind}'.`,
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            if ((node.onError ?? "Fail") === "Fail") {
              levelState.fatalError = { code: outcome.code, message: outcome.message };
            }
            return;
          }

          const placement: Placement | undefined = opts.schedule ? await opts.schedule(node) : undefined;
          const mergedConfig: Record<string, JsonValue> = { ...(node.config ?? {}) };
          for (const [k, logic] of Object.entries(node.configExpr ?? {})) {
            mergedConfig[k] = evalJsonLogic(logic, bound);
          }

          const lockSlot = node.lock ?? node.resource;
          const maxAttempts = 1 + (node.retries ?? 0);
          let lastErr: unknown;
          let succeeded = false;
          let resultVal: JsonValue = null;
          let extras: Record<string, JsonValue> | undefined;

          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
              const raw = await lockPool.withLock(lockSlot, () =>
                runWithTimeout(
                  nodeId,
                  async () =>
                    await exec({
                      node: node as HostNodeDef,
                      inputs: bound,
                      config: mergedConfig,
                      env: resolvedEnv,
                      placement,
                    }),
                  node.timeoutMs,
                ),
              );
              if (isHostExecResult(raw)) {
                resultVal = raw.value;
                extras = raw.extras;
              } else {
                resultVal = raw;
              }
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
              digest: sha256ValueDigest(resultVal),
            };
            outcomes.set(nodeId, outcome);
            values.set(nodeId, resultVal);
            events.push({
              path: nodePath,
              nodeId,
              kind: nodeKind,
              ...(placement ? { placement } : {}),
              ...(extras ? { extras } : {}),
              outcome,
            });
          } else {
            const customCode =
              lastErr && typeof lastErr === "object" && "code" in lastErr && typeof (lastErr as { code?: unknown }).code === "string"
                ? (lastErr as { code: string }).code
                : undefined;
            const code = lastErr instanceof NodeTimeoutError ? lastErr.code : (customCode ?? "host_error");
            const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
            const outcome: NodeOutcome = { kind: "Failed", code, message: msg };
            outcomes.set(nodeId, outcome);
            events.push({
              path: nodePath,
              nodeId,
              kind: nodeKind,
              ...(placement ? { placement } : {}),
              outcome,
            });
            if ((node.onError ?? "Fail") === "Fail") {
              levelState.fatalError = { code: outcome.code, message: outcome.message };
            }
          }
        }
      }),
    );

    if (levelState.fatalError) {
      const trace = makeTrace(flow, plan.documentDigest, events, plan.orderedNodeIds.length, secretValues, {}, lockPool.snapshot());
      return { status: "Failed", code: levelState.fatalError.code, message: levelState.fatalError.message, trace };
    }

    if (levelState.suspendedHere) {
      const trace = makeTrace(flow, plan.documentDigest, events, plan.orderedNodeIds.length, secretValues, {}, lockPool.snapshot());
      return { status: "Suspended", suspension: levelState.suspendedHere, trace };
    }
  }

  // Phase 6: Collect outputs (Flow.kt E1 named record map or target fallback)
  const outputs: Record<string, JsonValue> = {};
  if (flow.outputs && Object.keys(flow.outputs).length > 0) {
    for (const [outName, nodeId] of Object.entries(flow.outputs)) {
      if (values.has(nodeId)) outputs[outName] = values.get(nodeId)!;
    }
  } else {
    for (const key of flow.targets) {
      if (values.has(key)) outputs[key] = values.get(key)!;
    }
  }

  const trace = makeTrace(flow, plan.documentDigest, events, plan.orderedNodeIds.length, secretValues, outputs, lockPool.snapshot());

  // Deliveries.settle() matching Kotlin Deliveries.kt
  if (flow.deliver && flow.deliver.length > 0) {
    const shortfalls: Shortfall[] = [];
    for (const d of flow.deliver) {
      const out = outcomes.get(d.node);
      if (!out) {
        shortfalls.push({ node: d.node, why: d.because ?? `'${d.node}' never ran` });
        continue;
      }
      if (out.kind === "Skipped") {
        shortfalls.push({ node: d.node, why: d.because ?? `'${d.node}' was skipped (${out.reason})` });
        continue;
      }
      if (out.kind === "Failed") {
        shortfalls.push({ node: d.node, why: d.because ?? `'${d.node}' failed (${out.code}: ${out.message})` });
        continue;
      }
      if (d.expect !== undefined) {
        const val = values.get(d.node);
        const ctx = val && typeof val === "object" && !Array.isArray(val)
          ? (val as Record<string, unknown>)
          : { value: val };
        if (!evalPredicate(d.expect, ctx)) {
          shortfalls.push({ node: d.node, why: d.because ?? `'${d.node}' did not meet deliver expectation` });
          continue;
        }
      }
      // Check upstream Unaccounted per-hop unit loss (Deliveries.kt `lost(...)`)
      const upSet = upstreamNodeSet(d.node, flow);
      const lostFindings = trace.findings.filter(
        (f) => f.level === "Unaccounted" && f.path.length === 1 && upSet.has(f.nodeId),
      );
      if (lostFindings.length > 0) {
        const detail = lostFindings.map((f) => `${f.nodeId} took ${f.entered} and handed on ${f.left}`).join("; ");
        shortfalls.push({
          node: d.node,
          why: `on the way to '${d.node}' something went missing: ${detail}${d.because ? ` — ${d.because}` : ""}`,
          lost: true,
        });
      }
    }

    const otherFaults = trace.events.filter(
      (e) =>
        e.path.length === 1 &&
        (e.outcome.kind === "Failed" || (e.outcome.kind === "Skipped" && !FORGIVEN_SKIPS.has(e.outcome.reason))),
    );

    if (shortfalls.length > 0 || otherFaults.length > 0) {
      trace.shortfalls = shortfalls;
      return { status: "Partial", outputs, shortfalls, trace };
    }
    return { status: "Ok", outputs, trace };
  }

  // Without explicit `deliver`, any non-producing top-level node makes the run Partial (aligned with Kotlin Engine.kt).
  const hasNonProduced = trace.events.some((e) => e.path.length === 1 && e.outcome.kind !== "Produced");
  if (hasNonProduced) {
    return { status: "Partial", outputs, shortfalls: [], trace };
  }

  return { status: "Ok", outputs, trace };
}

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
  const recordedExtrasByNode = new Map<string, Record<string, JsonValue> | undefined>();
  const recordedDigestByNode = new Map<string, string>();
  for (const ev of recordedTrace.events) {
    if (ev.path.length === 1 && ev.outcome.kind === "Produced") {
      recordedByNode.set(ev.nodeId, ev.outcome.value);
      recordedExtrasByNode.set(ev.nodeId, ev.extras);
      recordedDigestByNode.set(ev.nodeId, ev.outcome.digest);
    }
  }

  const replayExecutors: Record<string, NonNullable<RunOptions["executors"]>[string]> = {};
  for (const node of flow.nodes) {
    if (node.type === "host") {
      replayExecutors[node.kind] = ({ node: n }) => {
        if (!recordedByNode.has(n.id)) {
          throw new Error(`No recorded output for host node '${n.id}' in trace.`);
        }
        const extras = recordedExtrasByNode.get(n.id);
        return extras ? { value: recordedByNode.get(n.id)!, extras } : recordedByNode.get(n.id)!;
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
