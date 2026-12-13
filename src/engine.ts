// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { randomUuid, utf8ByteLength } from "./crypto.ts";
import suspensionSchema from "../spec/v1/suspension.schema.json" with { type: "json" };
import {
  canonicalJson,
  computeDocumentDigest,
  computeNodeShapes,
  computeSuspensionDigest,
  redactString,
  redactValue,
  sha256ValueDigest,
  signSuspensionHmac,
  verifySuspensionHmac,
} from "./digest.ts";
import { evalJsonLogic, evalPredicate } from "./jsonlogic.ts";
import type { AnyFlowable, CatalogFromFlowables } from "./protocol.ts";
import { finalizeTrace, stripEventDigests, verifyTrace } from "./trace.ts";
import type {
  AccountingSummary,
  ApproverRecord,
  BodyFlow,
  Catalog,
  ExecutorDescriptor,
  ExecutorIdentity,
  FlowDefinition,
  HostExecutionResult,
  HostExecutor,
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
  SuspensionGate,
  TraceEvent,
  TraceRecord,
  TrustTier,
} from "./types.ts";
import { effectiveHostTrust, mergeCatalogRegistry, validateAndPlan } from "./validate.ts";

export const SUSPENSION_ID_PATTERN: string = suspensionSchema.properties.suspensionId.pattern;
const SUSPENSION_ID_RE = new RegExp(SUSPENSION_ID_PATTERN);
const MIN_SUSPENSION_SECRET_BYTES = 16;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * ADR-0018: Collect all non-empty string leaves from a JsonValue into the run-wide
 * secret redaction set. Numbers, booleans, and null are never added to avoid
 * substring corruption of unrelated trace JSON.
 */
function collectStringLeaves(value: JsonValue, secretValues: Set<string>): void {
  if (typeof value === "string") {
    if (value.length > 0) secretValues.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, secretValues);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStringLeaves(v, secretValues);
  }
}

function walkRedactSegments(
  value: JsonValue,
  segments: readonly string[],
  idx: number,
  secretValues: Set<string>,
): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) walkRedactSegments(item, segments, idx, secretValues);
    return;
  }
  if (idx >= segments.length) {
    collectStringLeaves(value, secretValues);
    return;
  }
  if (typeof value === "object") {
    const seg = segments[idx]!;
    const next = (value as Record<string, JsonValue>)[seg];
    if (next !== undefined) {
      walkRedactSegments(next, segments, idx + 1, secretValues);
    }
  }
}

function collectPortSecrets(value: JsonValue, portSpec: { schemaId: string; redact?: readonly string[] }, secretValues: Set<string>): void {
  if (portSpec.schemaId === "Secret@1") {
    collectStringLeaves(value, secretValues);
  }
  if (portSpec.redact && portSpec.redact.length > 0) {
    for (const path of portSpec.redact) {
      if (!path) continue;
      walkRedactSegments(value, path.split("."), 0, secretValues);
    }
  }
}

function secretByteLength(secret: string | Uint8Array | undefined): number {
  if (typeof secret === "string") return utf8ByteLength(secret);
  if (secret instanceof Uint8Array) return secret.byteLength;
  return 0;
}

function hasNonEmptySecret(secret: string | Uint8Array | undefined): boolean {
  return secretByteLength(secret) > 0;
}

function hasStrongSecret(secret: string | Uint8Array | undefined): boolean {
  return secretByteLength(secret) >= MIN_SUSPENSION_SECRET_BYTES;
}

interface InternalRunContext {
  pathPrefix: number[];
  enclosingGrant: boolean;
  parentSecretNames: Set<string>;
  lockPool?: ResourceLockPool;
  /** R1e: Shared secret-value collector so callee/body secrets redact upward in parent traces. */
  collectedSecrets?: Set<string>;
}

/**
 * Construct a unified Catalog pairing descriptors and executors.
 *
 * Accepts either an array of typed `flowable(...)` components (recommended) or
 * a raw `{ [kind]: { descriptor, execute } }` record map.
 */
export function createCatalog<const T extends readonly AnyFlowable[]>(
  flowables: T,
): CatalogFromFlowables<T>;
export function createCatalog<const T extends Catalog>(entries: T): T;
export function createCatalog(entries: readonly AnyFlowable[] | Catalog): Catalog {
  if (Array.isArray(entries)) {
    const out: Catalog = {};
    for (const item of entries) {
      if (Object.prototype.hasOwnProperty.call(out, item.kind)) {
        throw new Error(`Duplicate flowable kind "${item.kind}" in createCatalog([...]).`);
      }
      out[item.kind] = item;
    }
    return out;
  }
  return entries as Catalog;
}

function resolveCatalogOptions(opts: RunOptions): {
  registry?: Record<string, ExecutorDescriptor>;
  executors?: Record<string, HostExecutor>;
} {
  if (!opts.catalog) return { registry: opts.registry, executors: opts.executors };
  const executors: Record<string, HostExecutor> = {};
  for (const [k, entry] of Object.entries(opts.catalog)) {
    executors[k] = entry.execute;
  }
  return {
    registry: mergeCatalogRegistry(opts.catalog, opts.registry),
    executors: { ...executors, ...(opts.executors ?? {}) },
  };
}

/** RFC F: Normative Approval@1 shape - plain JSON object with a strict boolean `approved` field. */
function isValidApprovalAnswer(value: JsonValue): value is Record<string, JsonValue> & { approved: boolean } {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, JsonValue>)["approved"] === "boolean"
  );
}

function ownerPortsForHost(
  node: Extract<NodeDef, { type: "host" }>,
  registry?: Record<string, import("./types.ts").ExecutorDescriptor>,
): Set<string> {
  const desc = registry?.[node.kind];
  const effectiveTrust = effectiveHostTrust(desc?.trust, node.trust);
  const ownerPorts = new Set<string>(
    (desc?.inputs ?? []).filter((p) => p.ownerAnswer).map((p) => p.name),
  );
  if ((effectiveTrust === "T2" || effectiveTrust === "T3") && (!desc || desc.inputs.length === 0)) {
    ownerPorts.add("approval");
  }
  return ownerPorts;
}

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

async function runWithTimeout<T>(
  nodeId: string,
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  const controller = new AbortController();
  if (!timeoutMs || timeoutMs <= 0) return fn(controller.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new NodeTimeoutError(nodeId, timeoutMs);
          controller.abort(err);
          reject(err);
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

/** Per-hop data-unit conservation matching Kotlin Accounting.kt */
function computeFindings(events: TraceEvent[]): RunFinding[] {
  const findings: RunFinding[] = [];
  for (const ev of events) {
    if (ev.outcome.kind !== "Produced" || !ev.extras) continue;
    const rawIn = ev.extras["accountedIn"];
    const rawOut = ev.extras["accountedOut"];
    const rawDrop = ev.extras["accountedDropped"];
    const because = typeof ev.extras["accountedBecause"] === "string" ? ev.extras["accountedBecause"] : undefined;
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
  "policy_denied",
  "invalid_expression",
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
    .map((rawEv): TraceEvent => {
      const ev = { ...rawEv };
      delete ev.eventDigest;
      if (ev.outcome.kind === "Produced") {
        const redactedVal = redactValue(ev.outcome.value, secretValues);
        const changed =
          secretValues.size > 0 && canonicalJson(redactedVal) !== canonicalJson(ev.outcome.value);
        const isTainted = ev.tainted === true || changed;
        const out: TraceEvent = {
          ...ev,
          outcome: {
            kind: "Produced",
            value: redactedVal,
            digest: ev.outcome.digest,
          },
        };
        if (isTainted) out.tainted = true;
        else delete out.tainted;
        return out;
      }
      if (ev.outcome.kind === "Failed") {
        const redactedMsg = redactString(ev.outcome.message, secretValues);
        const changed = redactedMsg !== ev.outcome.message;
        const isTainted = ev.tainted === true || changed;
        const out: TraceEvent = {
          ...ev,
          outcome: {
            kind: "Failed",
            code: ev.outcome.code,
            message: redactedMsg,
          },
        };
        if (isTainted) out.tainted = true;
        else delete out.tainted;
        return out;
      }
      return ev;
    });
}

async function makeTrace(
  flow: FlowDefinition,
  documentDigest: string,
  events: TraceEvent[],
  enteredCount: number,
  secretValues: Set<string>,
  outputs: Record<string, JsonValue>,
  locks: Record<string, LockMetrics>,
  shortfalls: Shortfall[] = [],
): Promise<TraceRecord> {
  const sorted = redactEvents(events, secretValues);
  return finalizeTrace({
    flowId: flow.id,
    version: flow.version,
    documentDigest,
    outputsDigest: await sha256ValueDigest(outputs),
    events: sorted,
    findings: computeFindings(sorted),
    shortfalls,
    accounting: computeAccounting(enteredCount, sorted),
    locks,
  });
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
    ("extras" in v || "executor" in v) &&
    Object.keys(v).every((k) => k === "value" || k === "extras" || k === "executor")
  );
}

const FORGIVEN_SKIPS = new Set<SkipReason>(["PredicateFalse", "UpstreamSkipped"]);

/**
 * R1b-1 helper: returns true if any unsettled node (including inside unsettled forEach/repeat/call bodies)
 * has effective trust T2 or T3 without a covering standing grant.
 */
async function hasUnsettledGatedHost(
  body: BodyFlow,
  unsettledIds: Set<string> | null,
  registry: Record<string, ExecutorDescriptor> | undefined,
  subflows: Record<string, FlowDefinition> | undefined,
  grants: Set<string>,
  topNodeShapes: Record<string, string>,
  isTopLevel: boolean,
  enclosingGrant: boolean,
  seenFlows = new Set<string>(),
): Promise<boolean> {
  for (const node of body.nodes) {
    if (unsettledIds !== null && !unsettledIds.has(node.id)) continue;
    const nodeGrant =
      enclosingGrant || (isTopLevel && Boolean(topNodeShapes[node.id] && grants.has(topNodeShapes[node.id]!)));
    if (node.type === "host") {
      const eff = effectiveHostTrust(registry?.[node.kind]?.trust, node.trust);
      if ((eff === "T2" || eff === "T3") && !nodeGrant) return true;
    } else if (node.type === "forEach" || node.type === "repeat") {
      if (
        await hasUnsettledGatedHost(
          node.body,
          null,
          registry,
          subflows,
          grants,
          topNodeShapes,
          false,
          nodeGrant,
          seenFlows,
        )
      ) {
        return true;
      }
    } else if (node.type === "call") {
      const callee = subflows?.[node.flow];
      if (callee && !seenFlows.has(node.flow)) {
        const nextSeen = new Set(seenFlows);
        nextSeen.add(node.flow);
        const hasValidPin = Boolean(
          node.pin &&
            node.pin.startsWith("content:") &&
            (await computeDocumentDigest(callee, subflows)) === node.pin.slice("content:".length),
        );
        const callGrant = nodeGrant && hasValidPin;
        if (
          await hasUnsettledGatedHost(
            callee,
            null,
            registry,
            subflows,
            grants,
            topNodeShapes,
            false,
            callGrant,
            nextSeen,
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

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
  return runFlowInternal(flow, opts, {
    pathPrefix,
    enclosingGrant: false,
    parentSecretNames: new Set(),
  });
}

/** Clean dedicated resume entrypoint (PDF §4). */
export async function resumeFlow(
  flow: FlowDefinition,
  suspension: Suspension,
  answer: JsonValue,
  opts: Omit<RunOptions, "resume"> & {
    subject?: { type: string; id: string; properties?: Record<string, JsonValue> };
  } = {},
): Promise<RunResult> {
  return runFlow(flow, {
    ...opts,
    resume: { suspension, answer, ...(opts.subject ? { subject: opts.subject } : {}) },
  });
}

async function runFlowInternal(
  flow: FlowDefinition,
  rawOpts: RunOptions,
  internalCtx: InternalRunContext,
): Promise<RunResult> {
  const { pathPrefix, enclosingGrant, parentSecretNames } = internalCtx;
  const resolvedCat = resolveCatalogOptions(rawOpts);
  const opts: RunOptions = { ...rawOpts, registry: resolvedCat.registry, executors: resolvedCat.executors };

  const validation = await validateAndPlan(flow, {
    registry: opts.registry,
    subflows: opts.subflows,
    env: opts.env,
    standingGrants: opts.standingGrants,
    humanChannels: opts.humanChannels,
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
  const nodeShapes = await computeNodeShapes(flow);
  const byId = new Map<string, NodeDef>(flow.nodes.map((n) => [n.id, n]));
  const grants = new Set(opts.standingGrants ?? []);
  const TRUST_RANK_ORDER: Record<TrustTier, number> = { T0: 0, T1: 1, T2: 2, T3: 3 };
  let resumedApprover: ApproverRecord | undefined;

  // Map nodeId -> topological level index for Suspension priorEvents/pins boundary checks (Claude #C3).
  const levelByNodeId = new Map<string, number>();
  plan.levels.forEach((lvl, lIdx) => {
    for (const nid of lvl) levelByNodeId.set(nid, lIdx);
  });

  if (!opts.resume && pathPrefix.length === 0) {
    // R1c-2: Fail-fast configuration check before any executor runs.
    // Deliberately conservative: fires whenever the plan has a top-level await at level L and an ungranted
    // effective-T2/T3 host at any level > L (even if the await might later be skipped at runtime).
    let earliestAwaitLevel = -1;
    for (let lIdx = 0; lIdx < plan.levels.length; lIdx++) {
      if (plan.levels[lIdx]!.some((id) => byId.get(id)?.type === "await")) {
        earliestAwaitLevel = lIdx;
        break;
      }
    }
    if (earliestAwaitLevel >= 0) {
      const afterAwaitIds = new Set<string>();
      for (let lIdx = earliestAwaitLevel + 1; lIdx < plan.levels.length; lIdx++) {
        for (const id of plan.levels[lIdx]!) afterAwaitIds.add(id);
      }
      const hasGatedAfterAwait =
        afterAwaitIds.size > 0 &&
        (await hasUnsettledGatedHost(
          flow,
          afterAwaitIds,
          opts.registry,
          opts.subflows,
          grants,
          nodeShapes,
          true,
          enclosingGrant,
        ));
      if (hasGatedAfterAwait) {
        if (!opts.allowUnauthenticatedSuspension && !hasStrongSecret(opts.suspensionSecret) && !opts.verifySuspension) {
          return {
            status: "Failed",
            code: "suspension_unauthenticated",
            message: `Refused start: flow '${flow.id}' has an await followed by an ungranted T2/T3 action and requires suspensionSecret (>= ${MIN_SUSPENSION_SECRET_BYTES} bytes) or verifySuspension (R1c-2).`,
          };
        }
        if (!opts.allowReusableSuspension && !opts.consumeSuspension) {
          return {
            status: "Failed",
            code: "suspension_consume_required",
            message: `Refused start: flow '${flow.id}' has an await followed by an ungranted T2/T3 action and requires consumeSuspension (R1c-2).`,
          };
        }
      }
    }
  }

  if (opts.resume) {
    const susp = opts.resume.suspension;
    if (!isPlainObject(susp)) {
      return {
        status: "Failed",
        code: "invalid_suspension",
        message: `Refused resume: Suspension payload is not a JSON object.`,
      };
    }
    if (susp.documentDigest !== plan.documentDigest) {
      return {
        status: "Failed",
        code: "document_digest_mismatch",
        message: `Refused resume: FlowDefinition changed since suspension (expected ${String(susp.documentDigest)}, got ${plan.documentDigest}).`,
      };
    }

    // Critical #4, Claude #C3, R1c-1 & R1d: Verify Suspension structural containers, id, target node, channel, schemaId.
    const atNode = typeof susp.atNodeId === "string" ? byId.get(susp.atNodeId) : undefined;
    const expectedAwaiting = atNode?.type === "await" ? (atNode.awaiting ?? "approval") : undefined;
    const priorEventsValid =
      Array.isArray(susp.priorEvents) &&
      susp.priorEvents.every(
        (ev) =>
          isPlainObject(ev) &&
          Array.isArray(ev.path) &&
          typeof ev.nodeId === "string" &&
          isPlainObject(ev.outcome) &&
          typeof (ev.outcome as { kind?: unknown }).kind === "string",
      );
    if (
      typeof susp.suspensionId !== "string" ||
      !SUSPENSION_ID_RE.test(susp.suspensionId) ||
      susp.flowId !== flow.id ||
      atNode?.type !== "await" ||
      plan.seqByNodeId[susp.atNodeId] !== susp.resumeAt ||
      susp.awaiting !== expectedAwaiting ||
      susp.schemaId !== atNode.schemaId ||
      typeof susp.suspendedAt !== "string" ||
      !isPlainObject(susp.pins) ||
      !isPlainObject(susp.context) ||
      (susp.reason !== undefined && susp.reason !== "await") ||
      (susp.gates !== undefined && !Array.isArray(susp.gates)) ||
      !priorEventsValid
    ) {
      return {
        status: "Failed",
        code: "invalid_suspension",
        message: `Refused resume: Suspension '${String(susp.suspensionId ?? "")}' at '${String(susp.atNodeId ?? "")}' is invalid or malformed for flow '${flow.id}'.`,
      };
    }
    const atLevel = levelByNodeId.get(susp.atNodeId) ?? 0;

    // R1b-1, R1c-1 & R1d: Mandatory suspension authentication and single-use consume hook whenever any unsettled node
    // (or any plan node at level >= atLevel except atNodeId itself, so forged priorEvents cannot suppress auth checks)
    // has effective trust T2/T3 without a covering grant (checked after invalid_suspension and before digest/tamper checks).
    const settledBeforeResume = new Set<string>([susp.atNodeId]);
    for (const ev of susp.priorEvents) {
      if (ev.path.length !== 1) continue;
      const evLevel = levelByNodeId.get(ev.nodeId);
      const evNode = byId.get(ev.nodeId);
      if (evLevel !== undefined && evLevel < atLevel) {
        settledBeforeResume.add(ev.nodeId);
      } else if (evLevel === atLevel && evNode?.type !== "await" && ev.nodeId !== susp.atNodeId) {
        // Note: only trusted for non-auth execution tracking; auth gating below conservatively includes levels >= atLevel.
        settledBeforeResume.add(ev.nodeId);
      }
    }
    const unsettledIds = new Set<string>(plan.orderedNodeIds.filter((id) => !settledBeforeResume.has(id)));
    for (let lIdx = atLevel; lIdx < plan.levels.length; lIdx++) {
      for (const id of plan.levels[lIdx]!) {
        if (id !== susp.atNodeId) unsettledIds.add(id);
      }
    }
    const hasGatedUnsettled = await hasUnsettledGatedHost(
      flow,
      unsettledIds,
      opts.registry,
      opts.subflows,
      grants,
      nodeShapes,
      pathPrefix.length === 0,
      enclosingGrant,
    );
    if (
      !opts.allowUnauthenticatedSuspension &&
      !hasNonEmptySecret(opts.suspensionSecret) &&
      !opts.verifySuspension &&
      hasGatedUnsettled
    ) {
      return {
        status: "Failed",
        code: "suspension_unauthenticated",
        message: `Refused resume at '${susp.atNodeId}': unsettled T2/T3 gated action requires suspensionSecret (>= ${MIN_SUSPENSION_SECRET_BYTES} bytes) or verifySuspension (R1b-1).`,
      };
    }
    if (!opts.allowReusableSuspension && !opts.consumeSuspension && hasGatedUnsettled) {
      return {
        status: "Failed",
        code: "suspension_consume_required",
        message: `Refused resume at '${susp.atNodeId}': unsettled T2/T3 gated action requires consumeSuspension (R1c-1).`,
      };
    }

    for (const ev of susp.priorEvents) {
      if (ev.path.length !== 1) continue;
      const evLevel = levelByNodeId.get(ev.nodeId);
      const evNode = byId.get(ev.nodeId);
      const evSeq = plan.seqByNodeId[ev.nodeId];
      // Reject any priorEvent for a node at a strictly later level OR a deferred await in the same level!
      if (
        evLevel === undefined ||
        evLevel > atLevel ||
        (evLevel === atLevel && evNode?.type === "await" && ev.nodeId !== susp.atNodeId && (evSeq ?? 0) > susp.resumeAt)
      ) {
        return {
          status: "Failed",
          code: "suspension_tampered",
          message: `Refused resume: Suspension priorEvents contains out-of-order or deferred node '${ev.nodeId}'.`,
        };
      }
    }
    for (const pinId of Object.keys(susp.pins)) {
      const pinLevel = levelByNodeId.get(pinId);
      if (pinLevel === undefined || pinLevel > atLevel || pinId === susp.atNodeId) {
        return {
          status: "Failed",
          code: "suspension_tampered",
          message: `Refused resume: Suspension pins contains out-of-order node '${pinId}'.`,
        };
      }
    }

    const expectedSuspDigest = await computeSuspensionDigest(susp);
    if (!susp.suspensionDigest || susp.suspensionDigest !== expectedSuspDigest) {
      return {
        status: "Failed",
        code: "suspension_tampered",
        message: `Refused resume: Suspension digest mismatch (expected ${expectedSuspDigest}, got ${susp.suspensionDigest ?? "missing"}).`,
      };
    }
    if (hasNonEmptySecret(opts.suspensionSecret)) {
      if (
        !hasStrongSecret(opts.suspensionSecret) ||
        !susp.signature ||
        susp.signature.alg !== "hmac-sha256" ||
        !(await verifySuspensionHmac(susp.suspensionDigest, susp.signature.value, opts.suspensionSecret!))
      ) {
        return {
          status: "Failed",
          code: "suspension_tampered",
          message: `Refused resume: Suspension HMAC signature is missing, invalid, or uses a weak key (< ${MIN_SUSPENSION_SECRET_BYTES} bytes).`,
        };
      }
    }
    if (opts.verifySuspension) {
      let ok: unknown = false;
      try {
        ok = await opts.verifySuspension(susp);
      } catch {
        ok = false;
      }
      if (ok !== true) {
        return {
          status: "Failed",
          code: "suspension_tampered",
          message: `Refused resume: Host verifySuspension rejected the stored Suspension (must return strict boolean true).`,
        };
      }
    }

    // ADR-0007 (RFC K) + PDF §4 + Claude #C3 + R1d strict boolean fail-closed:
    if (opts.authorizeResume) {
      const subject = opts.resume.subject ?? opts.subject;
      if (!subject) {
        return {
          status: "Failed",
          code: "missing_authz_subject",
          message: `Refused resume at '${susp.atNodeId}': authorizeResume requires an authenticated subject.`,
        };
      }
      let maxTrust: TrustTier = "T0";
      let hasGatedConsumer = false;
      for (const e of flow.edges) {
        if (e.from !== susp.atNodeId) continue;
        const target = byId.get(e.to);
        if (target?.type !== "host") continue;
        if (!ownerPortsForHost(target, opts.registry).has(e.toPort)) continue;
        hasGatedConsumer = true;
        const t = effectiveHostTrust(opts.registry?.[target.kind]?.trust, target.trust);
        if (TRUST_RANK_ORDER[t] > TRUST_RANK_ORDER[maxTrust]) maxTrust = t;
      }
      if (!hasGatedConsumer) maxTrust = "T2";
      let authz: unknown;
      try {
        authz = await opts.authorizeResume({
          subject,
          action: { name: "runrail.resume" },
          resource: {
            type: "runrail.node",
            id: susp.atNodeId,
            properties: {
              flowId: flow.id,
              documentDigest: plan.documentDigest,
              kind: "await",
              shape: nodeShapes[susp.atNodeId] ?? "",
              effectiveTrust: maxTrust,
            },
          },
          context: {
            channel: susp.awaiting,
            ...(susp.gates ? { gates: susp.gates as unknown as JsonValue } : {}),
          },
        });
      } catch {
        authz = null;
      }
      if (!isPlainObject(authz) || authz["decision"] !== true) {
        return {
          status: "Failed",
          code: "resume_not_authorized",
          message: `Refused resume at '${susp.atNodeId}': authorizeResume denied subject '${subject.type}:${subject.id}'.`,
        };
      }
      const authzChannel = typeof authz["channel"] === "string" ? authz["channel"] : undefined;
      if (authz["channel"] !== undefined && authzChannel !== susp.awaiting) {
        return {
          status: "Failed",
          code: "resume_channel_mismatch",
          message: `Refused resume at '${susp.atNodeId}': authorized channel '${String(authz["channel"])}' does not match suspension channel '${susp.awaiting}'.`,
        };
      }
      resumedApprover = {
        subject: { type: subject.type, id: subject.id },
        channel: authzChannel ?? susp.awaiting,
        ...(typeof authz["policyVersion"] === "string" ? { policyVersion: authz["policyVersion"] } : {}),
        ...(typeof authz["decisionId"] === "string" ? { decisionId: authz["decisionId"] } : {}),
      };
    }

    // RFC F: Enforce normative Approval@1 shape (`{ approved: boolean, ... }`) when resuming an approval await.
    const feedsOwnerPort = flow.edges.some((e) => {
      if (e.from !== susp.atNodeId) return false;
      const target = flow.nodes.find((n) => n.id === e.to);
      return target?.type === "host" && ownerPortsForHost(target, opts.registry).has(e.toPort);
    });
    if ((susp.schemaId === "Approval@1" || feedsOwnerPort) && !isValidApprovalAnswer(opts.resume.answer)) {
      return {
        status: "Failed",
        code: "invalid_owner_answer",
        message: `Refused resume at '${susp.atNodeId}': Approval@1 answer MUST be an object with a boolean 'approved' property.`,
      };
    }
  }

  const resolvedEnv: Record<string, JsonValue> = { ...(opts.env ?? {}) };
  // Claude #C6: Inherit parentSecretNames into nested forEach/repeat/call runs so parent secrets never leak in ctx.env.
  // R1e (Gemini Carbon M1): Share secretValues upward via internalCtx.collectedSecrets so callee/body secrets redact in parent traces.
  const secretNames = new Set<string>(parentSecretNames);
  const secretValues = internalCtx.collectedSecrets ?? new Set<string>();
  for (const name of parentSecretNames) {
    const pv = opts.params?.[name] ?? resolvedEnv[name];
    if (typeof pv === "string") secretValues.add(pv);
  }
  for (const spec of flow.env ?? []) {
    if (resolvedEnv[spec.name] === undefined && spec.default !== undefined) {
      resolvedEnv[spec.name] = spec.default;
    }
    if (spec.type === "Secret") {
      secretNames.add(spec.name);
      if (typeof resolvedEnv[spec.name] === "string") {
        secretValues.add(resolvedEnv[spec.name] as string);
      }
      if (typeof opts.params?.[spec.name] === "string") {
        secretValues.add(opts.params[spec.name] as string);
      }
    }
  }
  for (const n of flow.nodes) {
    if (n.type === "param" && n.schemaId === "Secret@1") {
      secretNames.add(n.name);
      const pv = opts.params?.[n.name] ?? resolvedEnv[n.name];
      if (typeof pv === "string") secretValues.add(pv);
    }
  }
  const nonSecretEnv: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(resolvedEnv)) {
    if (!secretNames.has(k)) nonSecretEnv[k] = v;
  }

  const lockPool = internalCtx.lockPool ?? new ResourceLockPool();
  const outcomes = new Map<string, NodeOutcome>();
  const values = new Map<string, JsonValue>();
  const events: TraceEvent[] = [];

  const resumedNodes = new Set<string>();
  if (opts.resume) {
    const susp = opts.resume.suspension;
    const priorEventByNode = new Map<string, TraceEvent>();
    for (const ev of susp.priorEvents) {
      if (ev.nodeId === susp.atNodeId && ev.outcome.kind === "Skipped" && ev.outcome.reason === "Awaiting") {
        continue;
      }
      events.push(ev);
      outcomes.set(ev.nodeId, ev.outcome);
      if (ev.path.length === 1) priorEventByNode.set(ev.nodeId, ev);
      resumedNodes.add(ev.nodeId);
    }
    for (const [k, v] of Object.entries(susp.pins)) {
      const pinnedNode = byId.get(k);
      // Claude #C2: ONLY re-bind Secret ParamNodes on resume (never let resume swap non-secret inputs the approver saw!),
      // and verify the live secret's digest matches the original recorded param event digest!
      if (pinnedNode?.type === "param" && secretNames.has(pinnedNode.name)) {
        const liveVal = opts.params?.[pinnedNode.name] ?? resolvedEnv[pinnedNode.name];
        if (liveVal !== undefined) {
          const priorEv = priorEventByNode.get(k);
          if (priorEv?.outcome.kind === "Produced" && (await sha256ValueDigest(liveVal)) !== priorEv.outcome.digest) {
            return {
              status: "Failed",
              code: "secret_rebind_mismatch",
              message: `Refused resume: live Secret '${pinnedNode.name}' does not match the digest recorded before suspension.`,
            };
          }
          values.set(k, liveVal);
        } else {
          values.set(k, v);
        }
      } else {
        values.set(k, v);
      }
      resumedNodes.add(k);
    }

    // R1c-1 + R1d: consumeSuspension is the LAST check before any node runs; strict boolean return required!
    if (opts.consumeSuspension) {
      let consumed: unknown = false;
      try {
        consumed = await opts.consumeSuspension({
          suspensionId: susp.suspensionId,
          suspensionDigest: susp.suspensionDigest,
          flowId: susp.flowId,
          documentDigest: susp.documentDigest,
          atNodeId: susp.atNodeId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: "Failed",
          code: "suspension_consume_failed",
          message: `Refused resume at '${susp.atNodeId}': consumeSuspension hook threw: ${msg}`,
        };
      }
      if (typeof consumed !== "boolean") {
        return {
          status: "Failed",
          code: "suspension_consume_failed",
          message: `Refused resume at '${susp.atNodeId}': consumeSuspension returned non-boolean value (${typeof consumed}); must return strict boolean true or false.`,
        };
      }
      if (consumed !== true) {
        return {
          status: "Failed",
          code: "suspension_already_used",
          message: `Refused resume at '${susp.atNodeId}': suspension '${susp.suspensionId}' has already been consumed (R1c-1).`,
        };
      }
    }

    const answerOutcome: NodeOutcome = {
      kind: "Produced",
      value: opts.resume.answer,
      digest: await sha256ValueDigest(opts.resume.answer),
    };
    const resumedNodeDef = byId.get(susp.atNodeId);
    if (resumedNodeDef?.type === "await" && resumedNodeDef.schemaId === "Secret@1") {
      collectStringLeaves(opts.resume.answer, secretValues);
    }
    outcomes.set(susp.atNodeId, answerOutcome);
    values.set(susp.atNodeId, opts.resume.answer);
    events.push({
      path: [...pathPrefix, susp.resumeAt],
      nodeId: susp.atNodeId,
      kind: "await",
      suspensionId: susp.suspensionId,
      ...(resumedApprover ? { approver: resumedApprover } : {}),
      outcome: answerOutcome,
    });
    resumedNodes.add(susp.atNodeId);
  }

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
      awaitNodes: Array<{
        node: Extract<NodeDef, { type: "await" }>;
        seq: number;
        bound: Record<string, JsonValue>;
      }>;
      fatalError: { code: string; message: string } | null;
    } = { awaitNodes: [], fatalError: null };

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
        const hasCoveringGrant =
          enclosingGrant ||
          (pathPrefix.length === 0 && Boolean(nodeShapes[nodeId] && grants.has(nodeShapes[nodeId]!)));

        // Bind incoming ports & inspect upstream outcomes (`after` is strictly order-only!)
        const bound: Record<string, JsonValue> = {};
        const boundNames: string[] = [];
        const upstreamOutcomeMap: Record<string, string> = {};
        let skipDueToUpstream: SkipReason | null = null;
        let ownerUpstreamSkip: SkipReason | null = null;

        const ownerPorts = node.type === "host" ? ownerPortsForHost(node, opts.registry) : new Set<string>();
        const ownerPortFromAwait = new Set<string>();

        for (const e of edges) {
          const up = outcomes.get(e.from);
          const srcNode = byId.get(e.from);
          upstreamOutcomeMap[e.toPort] = up?.kind ?? "Missing";
          const pSpec = portSpecByName.get(e.toPort);
          const required = pSpec ? pSpec.optional !== true : true;
          const isOwnerPort = ownerPorts.has(e.toPort);

          if (
            isOwnerPort &&
            srcNode?.type === "await" &&
            (srcNode.awaiting === undefined ||
              srcNode.awaiting === "approval" ||
              Boolean(opts.humanChannels?.includes(srcNode.awaiting)))
          ) {
            ownerPortFromAwait.add(e.toPort);
          }

          if (!up) {
            if (isOwnerPort && !ownerUpstreamSkip) ownerUpstreamSkip = "UnboundRequiredPort";
            if (required && !isOwnerPort && !skipDueToUpstream) skipDueToUpstream = "UnboundRequiredPort";
          } else if (up.kind === "Produced") {
            const boundVal = values.get(e.from) ?? up.value;
            bound[e.toPort] = boundVal;
            boundNames.push(e.toPort);
            if (pSpec) collectPortSecrets(boundVal, pSpec, secretValues);
          } else if (up.kind === "Failed") {
            if (isOwnerPort) ownerUpstreamSkip = "UpstreamFailed";
            if (required && !isOwnerPort) skipDueToUpstream = "UpstreamFailed";
          } else if (up.kind === "Skipped") {
            if (isOwnerPort && !ownerUpstreamSkip) ownerUpstreamSkip = "UpstreamSkipped";
            if (required && !isOwnerPort && !skipDueToUpstream) {
              skipDueToUpstream = "UpstreamSkipped";
            }
          }
        }

        // Critical #1 & Claude #C4: Before evaluating `ready`, enforce BOTH human denial AND affirmative T2/T3 authorization
        // from an allowlisted await node (even if skipValidation is set!).
        if (node.type === "host") {
          const effectiveTrust = effectiveHostTrust(desc?.trust, node.trust);
          let hasAffirmativeApproval = false;
          for (const portName of ownerPorts) {
            const ans = bound[portName];
            if (ans !== undefined && isValidApprovalAnswer(ans)) {
              if (ans.approved === false) {
                const outcome: NodeOutcome = { kind: "Skipped", reason: "OwnerDenied" };
                outcomes.set(nodeId, outcome);
                events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
                return;
              }
              if (ans.approved === true && ownerPortFromAwait.has(portName)) {
                hasAffirmativeApproval = true;
              }
            }
          }
          if ((effectiveTrust === "T2" || effectiveTrust === "T3") && !hasCoveringGrant && !hasAffirmativeApproval) {
            const outcome: NodeOutcome = {
              kind: "Skipped",
              reason: ownerUpstreamSkip ?? "UnboundRequiredPort",
            };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            return;
          }
        }

        // Flow.kt §ready:
        // 1. `ready` runs BEFORE non-owner required-port check -> reports PredicateFalse rather than UnboundRequiredPort.
        // 2. A true `ready` gate OVERRIDES non-owner upstream skips (alternative input sets via `$.bound`).
        const hasReady = "ready" in node && node.ready !== undefined;
        if (hasReady) {
          const gateData = {
            ...bound,
            $: { bound: boundNames, outcome: upstreamOutcomeMap },
          };
          let readyResult: boolean;
          try {
            readyResult = evalPredicate((node as { ready: JsonValue }).ready, gateData);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const outcome: NodeOutcome = { kind: "Failed", code: "invalid_expression", message: msg };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            const onErr = "onError" in node ? (node.onError ?? "Fail") : "Fail";
            if (onErr === "Fail") levelState.fatalError = { code: outcome.code, message: outcome.message };
            return;
          }
          if (!readyResult) {
            const outcome: NodeOutcome = { kind: "Skipped", reason: "PredicateFalse" };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            return;
          }
          // True gate takes responsibility for non-owner readiness
          skipDueToUpstream = null;
        } else {
          // High #5: Check declared required NON-ownerAnswer ports (ownerAnswer ports are authorized above so standing grants work).
          if (!skipDueToUpstream && desc) {
            for (const pSpec of desc.inputs) {
              if (pSpec.optional !== true && !pSpec.ownerAnswer && bound[pSpec.name] === undefined) {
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
          const outcome: NodeOutcome = { kind: "Produced", value: val, digest: await sha256ValueDigest(val) };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, val);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          return;
        }

        if (node.type === "expr") {
          let val: JsonValue;
          let digest: string;
          try {
            val = evalJsonLogic(node.expr, bound);
            digest = await sha256ValueDigest(val);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const outcome: NodeOutcome = { kind: "Failed", code: "invalid_expression", message: msg };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            levelState.fatalError = { code: outcome.code, message: outcome.message };
            return;
          }
          const outcome: NodeOutcome = { kind: "Produced", value: val, digest };
          outcomes.set(nodeId, outcome);
          values.set(nodeId, val);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          return;
        }

        if (node.type === "await") {
          // Critical #2: Record await trigger here; construct Suspension ONLY AFTER all sibling nodes in the level finish!
          const outcome: NodeOutcome = {
            kind: "Skipped",
            reason: "Awaiting",
            detail: `Waiting for ${node.awaiting ?? "approval"} on '${nodeId}'`,
          };
          outcomes.set(nodeId, outcome);
          events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
          levelState.awaitNodes.push({ node, seq, bound });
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

          const slice =
            typeof node.limit === "number" && Number.isInteger(node.limit)
              ? rawItems.slice(0, Math.max(0, node.limit))
              : rawItems;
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
            const subRes = await runFlowInternal(
              bodyFlow,
              {
                ...opts,
                params: bodyParams,
                resume: undefined,
                skipValidation: true,
              },
              {
                pathPrefix: [...nodePath, idx],
                enclosingGrant: hasCoveringGrant,
                parentSecretNames: secretNames,
                lockPool,
                collectedSecrets: secretValues,
              },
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

          const outcome: NodeOutcome = { kind: "Produced", value: outVal, digest: await sha256ValueDigest(outVal) };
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
            const subRes = await runFlowInternal(
              bodyFlow,
              {
                ...opts,
                params: bodyParams,
                resume: undefined,
                skipValidation: true,
              },
              {
                pathPrefix: [...nodePath, turn],
                enclosingGrant: hasCoveringGrant,
                parentSecretNames: secretNames,
                lockPool,
                collectedSecrets: secretValues,
              },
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
            try {
              carriedOn = evalPredicate(node.whileTrue, {
                ...bound,
                state,
                turn: turn - 1,
                [stateName]: state,
                [indexName]: turn - 1,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              const outcome: NodeOutcome = { kind: "Failed", code: "invalid_expression", message: msg };
              outcomes.set(nodeId, outcome);
              events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
              levelState.fatalError = { code: outcome.code, message: outcome.message };
              return;
            }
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

          const outcome: NodeOutcome = { kind: "Produced", value: state, digest: await sha256ValueDigest(state) };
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
          const hasValidPin = Boolean(
            node.pin &&
              node.pin.startsWith("content:") &&
              (await computeDocumentDigest(subflow, opts.subflows)) === node.pin.slice("content:".length),
          );
          const subRes = await runFlowInternal(
            subflow,
            {
              ...opts,
              params: { ...(opts.params ?? {}), ...bound },
              resume: undefined,
              skipValidation: true,
            },
            {
              pathPrefix: nodePath,
              enclosingGrant: hasCoveringGrant && hasValidPin,
              parentSecretNames: secretNames,
              lockPool,
              collectedSecrets: secretValues,
            },
          );
          if (subRes.status === "Ok" || subRes.status === "Partial") {
            events.push(...subRes.trace.events);
            const val: JsonValue = node.output
              ? (subRes.outputs[node.output] ?? null)
              : subflow.outputs && Object.keys(subflow.outputs).length > 0
                ? (subRes.outputs as JsonValue)
                : (subRes.outputs[subflow.targets[0]!] ?? null);
            const outcome: NodeOutcome = { kind: "Produced", value: val, digest: await sha256ValueDigest(val) };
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

        // NodeDef.Host execution: ADR-0007 authorizeCall -> ADR 0018 placement -> lock/resource -> call-only timeoutMs -> retries
        if (node.type === "host") {
          const effectiveTrust = effectiveHostTrust(desc?.trust, node.trust);
          let authzExtras: Record<string, JsonValue> | undefined;
          if (opts.authorizeCall && effectiveTrust !== "T0") {
            const subject = opts.subject;
            if (!subject) {
              const outcome: NodeOutcome = {
                kind: "Failed",
                code: "policy_denied",
                message: `Refused call to '${node.id}': authorizeCall requires an authenticated subject.`,
              };
              outcomes.set(nodeId, outcome);
              events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
              if ((node.onError ?? "Fail") === "Fail") {
                levelState.fatalError = { code: outcome.code, message: outcome.message };
              }
              return;
            }
            let authz: unknown;
            try {
              authz = await opts.authorizeCall({
                subject,
                action: { name: "runrail.call" },
                resource: {
                  type: "runrail.node",
                  id: node.id,
                  properties: {
                    flowId: flow.id,
                    documentDigest: plan.documentDigest,
                    kind: node.kind,
                    shape: nodeShapes[node.id] ?? "",
                    effectiveTrust,
                  },
                },
              });
            } catch {
              authz = null;
            }
            if (!isPlainObject(authz) || authz["decision"] !== true) {
              const outcome: NodeOutcome = {
                kind: "Failed",
                code: "policy_denied",
                message: `Policy denied call to '${node.id}' (${node.kind}).`,
              };
              outcomes.set(nodeId, outcome);
              events.push({
                path: nodePath,
                nodeId,
                kind: nodeKind,
                ...(desc?.version !== undefined ? { executor: { version: desc.version } } : {}),
                outcome,
              });
              if ((node.onError ?? "Fail") === "Fail") {
                levelState.fatalError = { code: outcome.code, message: outcome.message };
              }
              return;
            }
            const pv = typeof authz["policyVersion"] === "string" ? authz["policyVersion"] : undefined;
            const did = typeof authz["decisionId"] === "string" ? authz["decisionId"] : undefined;
            if (pv !== undefined || did !== undefined) {
              authzExtras = {
                ...(pv !== undefined ? { policyVersion: pv } : {}),
                ...(did !== undefined ? { decisionId: did } : {}),
              };
            }
          }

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
          try {
            for (const [k, logic] of Object.entries(node.configExpr ?? {})) {
              mergedConfig[k] = evalJsonLogic(logic, bound);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const outcome: NodeOutcome = { kind: "Failed", code: "invalid_expression", message: msg };
            outcomes.set(nodeId, outcome);
            events.push({ path: nodePath, nodeId, kind: nodeKind, outcome });
            if ((node.onError ?? "Fail") === "Fail") {
              levelState.fatalError = { code: outcome.code, message: outcome.message };
            }
            return;
          }

          const lockSlot = node.lock ?? node.resource;
          // R1c-3 + R1d: Run-time retry guard - never retry when descriptor is missing OR on non-idempotent effective T2/T3 hosts
          // (even under skipValidation: true). Also sanitize retries to a non-negative integer.
          const safeRetries =
            typeof node.retries === "number" && Number.isInteger(node.retries) && node.retries > 0
              ? node.retries
              : 0;
          const maxAttempts =
            !desc || ((effectiveTrust === "T2" || effectiveTrust === "T3") && desc.idempotent !== true)
              ? 1
              : 1 + safeRetries;
          let lastErr: unknown;
          let succeeded = false;
          let resultVal: JsonValue = null;
          let extras: Record<string, JsonValue> | undefined;
          let resultExecutor: ExecutorIdentity | undefined;

          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
              const raw = await lockPool.withLock(lockSlot, () =>
                runWithTimeout(
                  nodeId,
                  async (signal) =>
                    await exec({
                      node: node as HostNodeDef,
                      inputs: bound,
                      config: mergedConfig,
                      env: nonSecretEnv,
                      placement,
                      signal,
                    }),
                  node.timeoutMs,
                ),
              );
              if (isHostExecResult(raw)) {
                resultVal = raw.value;
                extras = raw.extras;
                resultExecutor = raw.executor;
              } else {
                resultVal = raw;
              }
              succeeded = true;
              break;
            } catch (err) {
              lastErr = err;
              if (attempt + 1 < maxAttempts) {
                // High #8: Fixed retry delay (default 0 ms) per flow.schema.json and docs/SPEC.md.
                const delay = node.retryDelayMs ?? 0;
                if (delay > 0) await new Promise((r) => setTimeout(r, delay));
              }
            }
          }

          const mergedExecutor: ExecutorIdentity = {
            ...(desc?.version !== undefined ? { version: desc.version } : {}),
            ...(resultExecutor ?? {}),
          };
          const hasExecutorMeta = Object.keys(mergedExecutor).length > 0;
          const mergedExtras: Record<string, JsonValue> | undefined =
            extras || authzExtras
              ? { ...(extras ?? {}), ...(authzExtras ? { authz: authzExtras } : {}) }
              : undefined;

          if (succeeded) {
            if (desc?.output) collectPortSecrets(resultVal, desc.output, secretValues);
            const outcome: NodeOutcome = {
              kind: "Produced",
              value: resultVal,
              digest: await sha256ValueDigest(resultVal),
            };
            outcomes.set(nodeId, outcome);
            values.set(nodeId, resultVal);
            events.push({
              path: nodePath,
              nodeId,
              kind: nodeKind,
              ...(placement ? { placement } : {}),
              ...(mergedExtras ? { extras: mergedExtras } : {}),
              ...(hasExecutorMeta ? { executor: mergedExecutor } : {}),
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
              ...(mergedExtras ? { extras: mergedExtras } : {}),
              ...(hasExecutorMeta ? { executor: mergedExecutor } : {}),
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
      const trace = await makeTrace(flow, plan.documentDigest, events, plan.orderedNodeIds.length, secretValues, {}, lockPool.snapshot());
      return {
        status: "Failed",
        code: levelState.fatalError.code,
        message: redactString(levelState.fatalError.message, secretValues),
        trace,
      };
    }

    // Critical #2: Build Suspension AFTER the entire level completes so sibling hosts are recorded in priorEvents/pins and NEVER run twice!
    if (levelState.awaitNodes.length > 0) {
      levelState.awaitNodes.sort((a, b) => a.seq - b.seq);
      const chosen = levelState.awaitNodes[0]!;
      const deferredAwaitIds = new Set(levelState.awaitNodes.slice(1).map((a) => a.node.id));
      if (deferredAwaitIds.size > 0) {
        for (const deferId of deferredAwaitIds) outcomes.delete(deferId);
        for (let i = events.length - 1; i >= 0; i--) {
          if (deferredAwaitIds.has(events[i]!.nodeId)) events.splice(i, 1);
        }
      }

      const chosenId = chosen.node.id;
      const completed = new Set(outcomes.keys());
      completed.delete(chosenId);
      const remaining = new Set(plan.orderedNodeIds.filter((id) => !completed.has(id)));
      const pins = computeMinimalPins(flow, completed, remaining, values);
      const redactedPins: Record<string, JsonValue> = {};
      for (const [k, v] of Object.entries(pins)) redactedPins[k] = redactValue(v, secretValues);
      const context: Record<string, JsonValue> = {};
      for (const key of chosen.node.context ?? Object.keys(chosen.bound)) {
        if (chosen.bound[key] !== undefined) context[key] = redactValue(chosen.bound[key]!, secretValues);
      }

      const gates: SuspensionGate[] = [];
      const gatedEdges = flow.edges
        .filter((e) => e.from === chosenId)
        .sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : a.toPort < b.toPort ? -1 : a.toPort > b.toPort ? 1 : 0));
      for (const e of gatedEdges) {
        const target = byId.get(e.to);
        if (target?.type !== "host") continue;
        if (!ownerPortsForHost(target, opts.registry).has(e.toPort)) continue;
        const targetDesc = opts.registry?.[target.kind];
        const otherEdges = flow.edges.filter((oe) => oe.to === target.id && oe.from !== chosenId);
        const allOtherPinned = otherEdges.every((oe) => values.has(oe.from));
        const hasConfigExpr = Boolean(target.configExpr && Object.keys(target.configExpr).length > 0);
        let dynamic = !allOtherPinned;
        const rawCfg: Record<string, JsonValue> = { ...(target.config ?? {}) };
        if (allOtherPinned && hasConfigExpr) {
          const pinnedBound: Record<string, JsonValue> = {};
          for (const oe of otherEdges) {
            pinnedBound[oe.toPort] = values.get(oe.from)!;
          }
          try {
            for (const [ck, logic] of Object.entries(target.configExpr ?? {})) {
              rawCfg[ck] = evalJsonLogic(logic, pinnedBound);
            }
            dynamic = false;
          } catch {
            dynamic = true;
          }
        }
        const redactedCfg: Record<string, JsonValue> = {};
        for (const [ck, cv] of Object.entries(rawCfg)) {
          redactedCfg[ck] = redactValue(cv, secretValues);
        }
        gates.push({
          nodeId: target.id,
          kind: target.kind,
          effectiveTrust: effectiveHostTrust(targetDesc?.trust, target.trust),
          port: e.toPort,
          shape: nodeShapes[target.id]!,
          ...(Object.keys(redactedCfg).length > 0 ? { config: redactedCfg } : {}),
          dynamic,
        });
      }

      const priorSettledEvents = events.filter(
        (e) => !(e.nodeId === chosenId && e.outcome.kind === "Skipped" && e.outcome.reason === "Awaiting"),
      );
      const suspensionId = opts.newSuspensionId ? opts.newSuspensionId() : randomUuid();
      if (typeof suspensionId !== "string" || !SUSPENSION_ID_RE.test(suspensionId)) {
        return {
          status: "Failed",
          code: "invalid_suspension",
          message: `newSuspensionId returned invalid suspensionId '${String(suspensionId)}' (must match ${SUSPENSION_ID_RE.source}).`,
        };
      }
      const suspBase: Omit<Suspension, "suspensionDigest" | "signature"> = {
        suspensionId,
        flowId: flow.id,
        atNodeId: chosenId,
        awaiting: chosen.node.awaiting ?? "approval",
        schemaId: chosen.node.schemaId,
        reason: "await",
        resumeAt: chosen.seq,
        documentDigest: plan.documentDigest,
        suspendedAt: new Date().toISOString(),
        pins: redactedPins,
        context,
        ...(gates.length > 0 ? { gates } : {}),
        priorEvents: stripEventDigests(redactEvents(priorSettledEvents, secretValues)),
      };
      const suspensionDigest = await computeSuspensionDigest(suspBase);
      const suspension: Suspension = {
        ...suspBase,
        suspensionDigest,
        ...(hasNonEmptySecret(opts.suspensionSecret)
          ? {
              signature: {
                alg: "hmac-sha256",
                value: await signSuspensionHmac(suspensionDigest, opts.suspensionSecret!),
              },
            }
          : {}),
      };
      const trace = await makeTrace(flow, plan.documentDigest, events, plan.orderedNodeIds.length, secretValues, {}, lockPool.snapshot());
      return { status: "Suspended", suspension, trace };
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

  // Deliveries.settle() - compute shortfalls BEFORE finalizeTrace so traceDigest covers final shortfalls (ADR-0006).
  const sortedPreview = redactEvents(events, secretValues);
  const previewFindings = computeFindings(sortedPreview);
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
        let expectOk = false;
        try {
          expectOk = evalPredicate(d.expect, ctx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          shortfalls.push({ node: d.node, why: `deliver expectation failed to evaluate: ${msg}` });
          continue;
        }
        if (!expectOk) {
          shortfalls.push({ node: d.node, why: d.because ?? `'${d.node}' did not meet deliver expectation` });
          continue;
        }
      }
      // Check upstream Unaccounted per-hop unit loss (Deliveries.kt `lost(...)`)
      const upSet = upstreamNodeSet(d.node, flow);
      const lostFindings = previewFindings.filter(
        (f) => f.level === "Unaccounted" && f.path.length === 1 && upSet.has(f.nodeId),
      );
      if (lostFindings.length > 0) {
        const detail = lostFindings.map((f) => `${f.nodeId} took ${f.entered} and handed on ${f.left}`).join("; ");
        shortfalls.push({
          node: d.node,
          why: `on the way to '${d.node}' something went missing: ${detail}${d.because ? `: ${d.because}` : ""}`,
          lost: true,
        });
      }
    }

    const otherFaults = sortedPreview.filter(
      (e) =>
        e.path.length === 1 &&
        (e.outcome.kind === "Failed" || (e.outcome.kind === "Skipped" && !FORGIVEN_SKIPS.has(e.outcome.reason))),
    );

    const isPartial = shortfalls.length > 0 || otherFaults.length > 0;
    const trace = await makeTrace(
      flow,
      plan.documentDigest,
      events,
      plan.orderedNodeIds.length,
      secretValues,
      outputs,
      lockPool.snapshot(),
      isPartial ? shortfalls : [],
    );
    if (isPartial) {
      return { status: "Partial", outputs, shortfalls, trace };
    }
    return { status: "Ok", outputs, trace };
  }

  const trace = await makeTrace(flow, plan.documentDigest, events, plan.orderedNodeIds.length, secretValues, outputs, lockPool.snapshot());

  // Without explicit `deliver`, any non-producing top-level node makes the run Partial (aligned with Kotlin Engine.kt).
  const hasNonProduced = trace.events.some((e) => e.path.length === 1 && e.outcome.kind !== "Produced");
  if (hasNonProduced) {
    return { status: "Partial", outputs, shortfalls: [], trace };
  }

  return { status: "Ok", outputs, trace };
}

export interface ReplayResult {
  result: RunResult;
  digestMatch: boolean;
  /** Clean alias per PDF §4: true when mismatched === 0 (may still have unverifiable events). */
  noMismatch: boolean;
  /** Pure logic nodes re-executed and matched (expr, predicates, repeat whileTrue). */
  recomputed: number;
  /** Stored host/await/composite events whose stored value matched outcome.digest. */
  consistent: number;
  /** Total verified events (recomputed + consistent). */
  verified: number;
  unverifiable: number;
  mismatched: number;
  unverifiableNodeIds: string[];
  outputsDigest: "match" | "mismatch" | "unverifiable";
  mismatches: Array<{ nodeId: string; expected: string; actual: string }>;
}

/**
 * ADR-0006 (RFC J) & ADR-0007 (RFC K):
 * 1. Verifies the stored hash chain first (`trace_chain_mismatch` on failure).
 * 2. Never invokes live host executors, `authorizeResume`, or `authorizeCall`.
 * 3. Classifies every top-level event into `recomputed`, `consistent`, `unverifiable`, or `mismatched`.
 */
export async function replayFlow(
  flow: FlowDefinition,
  recordedTrace: TraceRecord,
  rawOpts: Omit<RunOptions, "executors" | "authorizeResume" | "authorizeCall"> = {},
): Promise<ReplayResult> {
  const resolvedCat = resolveCatalogOptions(rawOpts);
  const opts = { ...rawOpts, registry: resolvedCat.registry };

  const failReplay = (code: string, message: string): ReplayResult => ({
    result: { status: "Failed", code, message },
    digestMatch: false,
    noMismatch: false,
    recomputed: 0,
    consistent: 0,
    verified: 0,
    unverifiable: 0,
    mismatched: 0,
    unverifiableNodeIds: [],
    outputsDigest: "mismatch",
    mismatches: [],
  });

  const chainCheck = await verifyTrace(recordedTrace);
  if (!chainCheck.ok) {
    return failReplay("trace_chain_mismatch", chainCheck.reason);
  }

  const validation = await validateAndPlan(flow, {
    registry: opts.registry,
    subflows: opts.subflows,
    env: opts.env,
    standingGrants: opts.standingGrants,
    humanChannels: opts.humanChannels,
    skipEnvCheck: true,
  });
  if (!validation.plan) {
    return failReplay(
      validation.issues[0]?.code ?? "validation_failed",
      validation.issues.map((i) => `[${i.code}] ${i.message}`).join("; "),
    );
  }

  const plan = validation.plan;
  if (plan.documentDigest !== recordedTrace.documentDigest) {
    return failReplay(
      "document_digest_mismatch",
      `Trace documentDigest '${recordedTrace.documentDigest}' does not match flow '${plan.documentDigest}'.`,
    );
  }

  const nodeShapes = await computeNodeShapes(flow);
  const grants = new Set(opts.standingGrants ?? []);

  const topRecorded = new Map<string, TraceEvent>();
  for (const ev of recordedTrace.events) {
    if (ev.path.length === 1) topRecorded.set(ev.nodeId, ev);
  }

  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, Array<{ from: string; toPort: string }>>();
  for (const e of flow.edges) {
    const outArr = outgoing.get(e.from) ?? [];
    outArr.push(e.to);
    outgoing.set(e.from, outArr);
    const inArr = incoming.get(e.to) ?? [];
    inArr.push({ from: e.from, toPort: e.toPort });
    incoming.set(e.to, inArr);
  }

  const unverifiableSet = new Set<string>();
  const taintQueue: string[] = [];
  for (const [nodeId, ev] of topRecorded.entries()) {
    if (ev.tainted === true) {
      unverifiableSet.add(nodeId);
      taintQueue.push(nodeId);
    }
  }
  while (taintQueue.length > 0) {
    const cur = taintQueue.shift()!;
    for (const next of outgoing.get(cur) ?? []) {
      if (!unverifiableSet.has(next)) {
        unverifiableSet.add(next);
        taintQueue.push(next);
      }
    }
  }

  const byId = new Map<string, NodeDef>(flow.nodes.map((n) => [n.id, n]));
  const values = new Map<string, JsonValue>();
  const outcomes = new Map<string, NodeOutcome>();
  const mismatches: Array<{ nodeId: string; expected: string; actual: string }> = [];
  const unverifiableNodeIds: string[] = [];
  let recomputed = 0;
  let consistent = 0;
  let unverifiable = 0;

  // R1e (Gemini Neon Med #3): Verify top-level node accounting conservation directly during replayFlow().
  const accountingCheck = verifyAccounting(recordedTrace);
  if (!accountingCheck.ok) {
    mismatches.push({
      nodeId: "$accounting",
      expected: "balanced",
      actual: accountingCheck.reason ?? "imbalanced",
    });
  }

  // R1e (Gemini Carbon M2): Scope early fatal/suspend stop to the earliest stopping topological level
  // so missing events at levels strictly BEFORE stopLevel are still flagged as missing_event mismatches.
  const replayLevelByNodeId = new Map<string, number>();
  plan.levels.forEach((lvl, lIdx) => {
    for (const nid of lvl) replayLevelByNodeId.set(nid, lIdx);
  });
  let earliestStopLevel = Number.POSITIVE_INFINITY;
  for (const e of recordedTrace.events) {
    if (e.path.length !== 1) continue;
    const isStop =
      (e.outcome.kind === "Skipped" && e.outcome.reason === "Awaiting") ||
      (e.outcome.kind === "Failed" && ((byId.get(e.nodeId) as { onError?: string } | undefined)?.onError ?? "Fail") === "Fail");
    if (isStop) {
      const lvl = replayLevelByNodeId.get(e.nodeId);
      if (lvl !== undefined && lvl < earliestStopLevel) earliestStopLevel = lvl;
    }
  }

  for (const nodeId of plan.orderedNodeIds) {
    const node = byId.get(nodeId);
    if (!node) continue;
    const recEv = topRecorded.get(nodeId);
    // Claude #C5 + R1e: Missing planned top-level event before earliestStopLevel (or in a completed trace) is a mismatch.
    if (!recEv) {
      const nodeLvl = replayLevelByNodeId.get(nodeId) ?? 0;
      if (nodeLvl < earliestStopLevel) {
        mismatches.push({ nodeId, expected: "TraceEvent", actual: "missing_event" });
      }
      continue;
    }

    if (unverifiableSet.has(nodeId)) {
      unverifiable++;
      unverifiableNodeIds.push(nodeId);
      outcomes.set(nodeId, recEv.outcome);
      if (recEv.outcome.kind === "Produced") {
        values.set(nodeId, recEv.outcome.value);
      }
      continue;
    }

    const edges = incoming.get(nodeId) ?? [];
    const desc = node.type === "host" ? opts.registry?.[node.kind] : undefined;
    const portSpecByName = new Map((desc?.inputs ?? []).map((p) => [p.name, p]));
    const bound: Record<string, JsonValue> = {};
    const boundNames: string[] = [];
    const upstreamOutcomeMap: Record<string, string> = {};
    let skipDueToUpstream: SkipReason | null = null;
    const ownerPorts = node.type === "host" ? ownerPortsForHost(node, opts.registry) : new Set<string>();
    const ownerPortFromAwait = new Set<string>();

    for (const e of edges) {
      const up = outcomes.get(e.from);
      const srcNode = byId.get(e.from);
      upstreamOutcomeMap[e.toPort] = up?.kind ?? "Missing";
      const pSpec = portSpecByName.get(e.toPort);
      const required = pSpec ? pSpec.optional !== true : true;
      const isOwnerPort = ownerPorts.has(e.toPort);
      if (
        isOwnerPort &&
        srcNode?.type === "await" &&
        (srcNode.awaiting === undefined ||
          srcNode.awaiting === "approval" ||
          Boolean(opts.humanChannels?.includes(srcNode.awaiting)))
      ) {
        ownerPortFromAwait.add(e.toPort);
      }
      if (!up) {
        if (required && !isOwnerPort && !skipDueToUpstream) skipDueToUpstream = "UnboundRequiredPort";
      } else if (up.kind === "Produced") {
        bound[e.toPort] = values.get(e.from) ?? up.value;
        boundNames.push(e.toPort);
      } else if (up.kind === "Failed") {
        if (required && !isOwnerPort) skipDueToUpstream = "UpstreamFailed";
      } else if (up.kind === "Skipped") {
        if (required && !isOwnerPort && !skipDueToUpstream) {
          skipDueToUpstream = "UpstreamSkipped";
        }
      }
    }

    if (node.type === "expr") {
      let computed: NodeOutcome;
      try {
        if (node.ready !== undefined) {
          const ok = evalPredicate(node.ready, { ...bound, $: { bound: boundNames, outcome: upstreamOutcomeMap } });
          if (!ok) {
            computed = { kind: "Skipped", reason: "PredicateFalse" };
          } else {
            const val = evalJsonLogic(node.expr, bound);
            computed = { kind: "Produced", value: val, digest: await sha256ValueDigest(val) };
          }
        } else if (skipDueToUpstream) {
          computed = { kind: "Skipped", reason: skipDueToUpstream };
        } else {
          const val = evalJsonLogic(node.expr, bound);
          computed = { kind: "Produced", value: val, digest: await sha256ValueDigest(val) };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        computed = { kind: "Failed", code: "invalid_expression", message: msg };
      }

      if (computed.kind !== recEv.outcome.kind) {
        mismatches.push({ nodeId, expected: recEv.outcome.kind, actual: computed.kind });
      } else if (computed.kind === "Produced" && recEv.outcome.kind === "Produced") {
        if (computed.digest !== recEv.outcome.digest) {
          mismatches.push({ nodeId, expected: recEv.outcome.digest, actual: computed.digest });
        } else {
          recomputed++;
        }
        values.set(nodeId, computed.value);
      } else if (computed.kind === "Skipped" && recEv.outcome.kind === "Skipped") {
        if (computed.reason !== recEv.outcome.reason) {
          mismatches.push({ nodeId, expected: recEv.outcome.reason, actual: computed.reason });
        } else {
          recomputed++;
        }
      } else if (computed.kind === "Failed" && recEv.outcome.kind === "Failed") {
        if (computed.code !== recEv.outcome.code) {
          mismatches.push({ nodeId, expected: recEv.outcome.code, actual: computed.code });
        } else {
          recomputed++;
        }
      } else {
        recomputed++;
      }
      outcomes.set(nodeId, computed);
      continue;
    }

    if (node.type === "param") {
      const liveVal = opts.params?.[node.name] ?? opts.env?.[node.name];
      if (recEv.outcome.kind === "Produced") {
        const checkVal = liveVal !== undefined ? liveVal : recEv.outcome.value;
        const actualDigest = await sha256ValueDigest(checkVal);
        if (actualDigest !== recEv.outcome.digest) {
          mismatches.push({ nodeId, expected: recEv.outcome.digest, actual: actualDigest });
        } else {
          consistent++;
        }
        values.set(nodeId, checkVal);
      } else {
        consistent++;
      }
      outcomes.set(nodeId, recEv.outcome);
      continue;
    }

    // High #7 & Claude #C5: Re-evaluate host denial, T2/T3 authorization gate, and `ready` predicate!
    if (node.type === "host") {
      const effectiveTrust = effectiveHostTrust(desc?.trust, node.trust);
      const hasGrant = Boolean(nodeShapes[nodeId] && grants.has(nodeShapes[nodeId]!));
      let expectedSkip: SkipReason | null = null;
      let hasAffirmative = false;
      for (const portName of ownerPorts) {
        const ans = bound[portName];
        if (ans !== undefined && isValidApprovalAnswer(ans)) {
          if (ans.approved === false) {
            expectedSkip = "OwnerDenied";
            break;
          }
          if (ans.approved === true && ownerPortFromAwait.has(portName)) {
            hasAffirmative = true;
          }
        }
      }
      if (!expectedSkip && (effectiveTrust === "T2" || effectiveTrust === "T3") && !hasGrant && !hasAffirmative) {
        if (recEv.outcome.kind === "Produced") {
          mismatches.push({ nodeId, expected: "Skipped(unauthorized_t2)", actual: "Produced" });
          outcomes.set(nodeId, recEv.outcome);
          continue;
        }
      }
      if (!expectedSkip && node.ready !== undefined) {
        try {
          const ok = evalPredicate(node.ready, { ...bound, $: { bound: boundNames, outcome: upstreamOutcomeMap } });
          if (!ok) expectedSkip = "PredicateFalse";
        } catch {
          expectedSkip = null;
        }
      } else if (!expectedSkip) {
        // R1e (Gemini Carbon M2): When node.ready is omitted, verify required non-owner ports & upstream skips.
        let hostSkip = skipDueToUpstream;
        if (!hostSkip && desc) {
          for (const pSpec of desc.inputs) {
            if (pSpec.optional !== true && !pSpec.ownerAnswer && bound[pSpec.name] === undefined) {
              hostSkip = "UnboundRequiredPort";
              break;
            }
          }
        }
        if (hostSkip) expectedSkip = hostSkip;
      }
      if (expectedSkip) {
        if (recEv.outcome.kind !== "Skipped" || recEv.outcome.reason !== expectedSkip) {
          mismatches.push({
            nodeId,
            expected: `Skipped:${expectedSkip}`,
            actual: recEv.outcome.kind === "Skipped" ? `Skipped:${recEv.outcome.reason}` : recEv.outcome.kind,
          });
        } else {
          recomputed++;
        }
        outcomes.set(nodeId, recEv.outcome);
        continue;
      }
    }

    if (node.type === "repeat" && recEv.outcome.kind === "Produced") {
      const seq = plan.seqByNodeId[nodeId]!;
      const targetId = node.body.targets[0]!;
      const stateName = node.stateName ?? "state";
      const indexName = node.indexName ?? "turn";
      const turnEvents = recordedTrace.events.filter(
        (e) => e.path.length === 3 && e.path[0] === seq && e.nodeId === targetId && e.outcome.kind === "Produced",
      );
      let repeatMismatch = false;
      for (let t = 0; t < turnEvents.length; t++) {
        const te = turnEvents[t]!;
        if (te.tainted) break;
        const st = te.outcome.kind === "Produced" ? te.outcome.value : null;
        let cont: boolean;
        try {
          cont = evalPredicate(node.whileTrue, {
            ...bound,
            state: st,
            turn: t,
            [stateName]: st,
            [indexName]: t,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          mismatches.push({ nodeId: `${nodeId}[${t}]`, expected: "valid_whileTrue", actual: `invalid_expression:${msg}` });
          repeatMismatch = true;
          break;
        }
        const isLast = t === turnEvents.length - 1;
        if (!isLast && !cont) {
          mismatches.push({ nodeId: `${nodeId}[${t}]`, expected: "whileTrue=true", actual: "whileTrue=false" });
          repeatMismatch = true;
        }
      }
      const actualDigest = await sha256ValueDigest(recEv.outcome.value);
      if (actualDigest !== recEv.outcome.digest) {
        mismatches.push({ nodeId, expected: recEv.outcome.digest, actual: actualDigest });
      } else if (!repeatMismatch) {
        recomputed++;
      }
      values.set(nodeId, recEv.outcome.value);
      outcomes.set(nodeId, recEv.outcome);
      continue;
    }

    if (recEv.outcome.kind === "Produced") {
      const actualDigest = await sha256ValueDigest(recEv.outcome.value);
      if (actualDigest !== recEv.outcome.digest) {
        mismatches.push({ nodeId, expected: recEv.outcome.digest, actual: actualDigest });
      } else {
        consistent++;
      }
      values.set(nodeId, recEv.outcome.value);
    } else {
      consistent++;
    }
    outcomes.set(nodeId, recEv.outcome);
  }

  if (flow.deliver && flow.deliver.length > 0) {
    for (const d of flow.deliver) {
      if (d.expect === undefined || unverifiableSet.has(d.node)) continue;
      const out = outcomes.get(d.node);
      if (out?.kind !== "Produced") continue;
      const val = values.get(d.node);
      const ctx = val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : { value: val };
      let expectOk = false;
      try {
        expectOk = evalPredicate(d.expect, ctx);
      } catch {
        expectOk = false;
      }
      const recordedShortfall = recordedTrace.shortfalls.some((s) => s.node === d.node && !s.lost);
      if (!expectOk && !recordedShortfall) {
        mismatches.push({ nodeId: `deliver:${d.node}`, expected: "shortfall", actual: "none" });
      }
    }
  }

  const outputNodeIds =
    flow.outputs && Object.keys(flow.outputs).length > 0
      ? Object.values(flow.outputs)
      : flow.targets;
  const outputs: Record<string, JsonValue> = {};
  if (flow.outputs && Object.keys(flow.outputs).length > 0) {
    for (const [k, nid] of Object.entries(flow.outputs)) {
      if (values.has(nid)) outputs[k] = values.get(nid)!;
    }
  } else {
    for (const nid of flow.targets) {
      if (values.has(nid)) outputs[nid] = values.get(nid)!;
    }
  }

  let outputsDigestStatus: "match" | "mismatch" | "unverifiable";
  if (outputNodeIds.some((nid) => unverifiableSet.has(nid))) {
    outputsDigestStatus = "unverifiable";
  } else {
    const recomputedOut = await sha256ValueDigest(outputs);
    if (recomputedOut === recordedTrace.outputsDigest) {
      outputsDigestStatus = "match";
    } else {
      outputsDigestStatus = "mismatch";
      mismatches.push({
        nodeId: "$outputs",
        expected: recordedTrace.outputsDigest,
        actual: recomputedOut,
      });
    }
  }

  const verified = recomputed + consistent;
  const mismatched = mismatches.length;
  const noMismatch = mismatched === 0;
  const result: RunResult = noMismatch
    ? recordedTrace.shortfalls.length > 0 ||
      recordedTrace.events.some((e) => e.path.length === 1 && e.outcome.kind !== "Produced")
      ? { status: "Partial", outputs, shortfalls: recordedTrace.shortfalls, trace: recordedTrace }
      : { status: "Ok", outputs, trace: recordedTrace }
    : {
        status: "Failed",
        code: "replay_mismatch",
        message: `Replay detected ${mismatched} mismatch(es): ${mismatches.map((m) => m.nodeId).join(", ")}.`,
        trace: recordedTrace,
      };

  return {
    result,
    digestMatch: noMismatch,
    noMismatch,
    recomputed,
    consistent,
    verified,
    unverifiable,
    mismatched,
    unverifiableNodeIds,
    outputsDigest: outputsDigestStatus,
    mismatches,
  };
}
