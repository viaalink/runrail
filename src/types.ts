// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

export type TrustTier = "T0" | "T1" | "T2" | "T3";
export type Cardinality = "One" | "Many";
export type OnErrorPolicy = "Fail" | "Skip";
export type OnItemErrorPolicy = "Fail" | "Skip";
export type OnExhaustedPolicy = "Fail" | "Stop";
export type CollectMode = "List" | "First" | "Count" | "None" | "Keyed";
export type ParamType = "Text" | "Int" | "Bool" | "Choice" | "Logic" | "Secret";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonLogicExpr = JsonValue;

export interface TriggerSpec {
  on: string;
  match?: Record<string, string>;
  cron?: string;
}

export interface ParamSpec {
  name: string;
  type?: ParamType;
  label?: string;
  help?: string;
  default?: JsonValue;
  options?: string[];
  required?: boolean;
  min?: number;
  max?: number;
  showWhen?: JsonLogicExpr;
  multiline?: boolean;
}

export interface EdgeDef {
  from: string;
  to: string;
  toPort: string;
}

export interface Delivery {
  node: string;
  expect?: JsonLogicExpr;
  because?: string;
}

export interface BodyFlow {
  id?: string;
  version?: number;
  nodes: NodeDef[];
  edges: EdgeDef[];
  targets: string[];
  layout?: Record<string, { x: number; y: number }>;
}

/**
 * ADR-0017: Optional, engine-inert statement of what a node means. Absolute IRIs only.
 * Part of the node document (and therefore of `shape(id)` and `documentDigest`) when present.
 */
export interface NodeSemantics {
  /** Duties or obligations this step discharges (for example `http://www.w3.org/ns/odrl/2/inform`). */
  fulfils?: string[];
  /** Classes of the document this step produces (for example `http://www.w3.org/ns/odrl/2/Agreement`). */
  issues?: string[];
  /** Party function of the acting subject (for example `http://www.w3.org/ns/odrl/2/consentingParty`). */
  role?: string;
  /** Policy, agreement or profile under which the claims above are made. */
  context?: string;
}

export interface HostNodeDef {
  type: "host";
  id: string;
  /** Matches Flow.kt NodeDef.Host.kind */
  kind: string;
  config?: Record<string, JsonValue>;
  configExpr?: Record<string, JsonLogicExpr>;
  resource?: string;
  lock?: string;
  /** ADR 0018: declares WHAT capability is needed, never a hardcoded hostname. */
  needs?: string[];
  trust?: TrustTier;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  after?: string[];
  semantics?: NodeSemantics;
}

export interface ParamNodeDef {
  type: "param";
  id: string;
  name: string;
  schemaId: string;
  cardinality?: Cardinality;
  after?: string[];
  semantics?: NodeSemantics;
}

export interface ExprNodeDef {
  type: "expr";
  id: string;
  inputs?: string[];
  schemaId?: string;
  cardinality?: Cardinality;
  expr: JsonLogicExpr;
  ready?: JsonLogicExpr;
  after?: string[];
  semantics?: NodeSemantics;
}

export interface AwaitNodeDef {
  type: "await";
  id: string;
  schemaId: string;
  context?: string[];
  awaiting?: string;
  ready?: JsonLogicExpr;
  after?: string[];
  semantics?: NodeSemantics;
}

export interface ForEachNodeDef {
  type: "forEach";
  id: string;
  over?: string;
  scope?: string[];
  body: BodyFlow;
  itemName?: string;
  indexName?: string;
  collect?: CollectMode;
  onItemError?: OnItemErrorPolicy;
  concurrency?: number;
  limit?: number;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  keyBy?: JsonLogicExpr;
  carry?: string[];
  after?: string[];
  semantics?: NodeSemantics;
}

export interface RepeatNodeDef {
  type: "repeat";
  id: string;
  seed?: string;
  scope?: string[];
  body: BodyFlow;
  stateName?: string;
  indexName?: string;
  whileTrue: JsonLogicExpr;
  maxTurns?: number;
  onExhausted?: OnExhaustedPolicy;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  after?: string[];
  semantics?: NodeSemantics;
}

export interface CallNodeDef {
  type: "call";
  id: string;
  /** Matches Flow.kt NodeDef.Call.flow */
  flow: string;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  output?: string;
  pin?: string;
  after?: string[];
  semantics?: NodeSemantics;
}

export type NodeDef =
  | HostNodeDef
  | ParamNodeDef
  | ExprNodeDef
  | AwaitNodeDef
  | ForEachNodeDef
  | RepeatNodeDef
  | CallNodeDef;

export interface FlowDefinition {
  id: string;
  version: number;
  description?: string;
  trigger?: TriggerSpec;
  env?: ParamSpec[];
  nodes: NodeDef[];
  edges: EdgeDef[];
  targets: string[];
  /** Matches Flow.kt E1: named output record outputName -> nodeId */
  outputs?: Record<string, string>;
  deliver?: Delivery[];
  layout?: Record<string, { x: number; y: number }>;
}

/** Matches Flow.kt PortSpec */
export interface PortSpec {
  name: string;
  schemaId: string;
  optional?: boolean;
  cardinality?: Cardinality;
  ownerAnswer?: boolean;
  /** ADR-0018: Optional dot-separated field paths whose non-empty string values MUST be redacted in traces and suspensions. */
  redact?: readonly string[];
}

/** Matches Flow.kt ExecutorDescriptor */
export interface ExecutorDescriptor {
  kind: string;
  description?: string;
  trust?: TrustTier;
  /** R1b-2: Only T2/T3 executors explicitly marked idempotent=true may declare retries > 0. Default false. */
  idempotent?: boolean;
  /** ADR-0007 (RFC M): Optional executor package/git version copied into TraceEvent.executor.version. */
  version?: string;
  inputs: readonly PortSpec[];
  output: PortSpec;
}

export type SkipReason =
  | "Awaiting"
  | "OwnerDenied"
  | "UnboundRequiredPort"
  | "UpstreamSkipped"
  | "UpstreamFailed"
  | "PredicateFalse"
  | "UnboundParam";

export type NodeOutcome =
  | { kind: "Produced"; value: JsonValue; digest: string }
  | { kind: "Skipped"; reason: SkipReason; detail?: string }
  | { kind: "Failed"; code: string; message: string };

/** ADR 0018 / ADR 0006 placement recorded on each TraceEvent */
export interface Placement {
  device: string;
  rung: string;
}

export interface RunFinding {
  path: number[];
  nodeId: string;
  level: "Accounted" | "Unaccounted" | "Unstated";
  entered: number;
  left: number;
  dropped: number;
  because?: string;
}

export interface Shortfall {
  node: string;
  why: string;
  lost?: boolean;
}

/** ADR-0007 (RFC K): Approver identity recorded on the resumed await TraceEvent when authorizeResume allows. */
export interface ApproverRecord {
  subject: { type: string; id: string };
  channel: string;
  policyVersion?: string;
  decisionId?: string;
}

/** ADR-0007 (RFC M): Executor & model identity recorded on host TraceEvents. */
export interface ExecutorIdentity {
  version?: string;
  digest?: string;
  model?: string;
}

/** ADR-0006 (RFC J): Optional host-supplied signature over TraceRecord.traceDigest. */
export interface TraceSignature {
  alg: string;
  keyId: string;
  value: string;
}

export interface TraceEvent {
  path: number[];
  nodeId: string;
  kind: string;
  placement?: Placement;
  extras?: Record<string, JsonValue>;
  outcome: NodeOutcome;
  /** ADR-0006 (RFC J): Set to true when redaction changed outcome.value or outcome.message; omitted otherwise. */
  tainted?: boolean;
  /** ADR-0006 (RFC J): Hash-chain link sha256("event|" + prev + "|" + JCS(event without eventDigest)). */
  eventDigest?: string;
  /** ADR-0007 (RFC K): Recorded on an await event when authorizeResume allowed the resume. */
  approver?: ApproverRecord;
  /** R1c-1: Recorded on an await event when a resume consumes a Suspension (covered by eventDigest). */
  suspensionId?: string;
  /** ADR-0007 (RFC M): Executor version/digest/model metadata. */
  executor?: ExecutorIdentity;
}

export interface AccountingSummary {
  entered: number;
  left: number;
  dropped: number;
  balanced: boolean;
  reasons: Record<string, number>;
}

export interface LockMetrics {
  acquisitions: number;
  maxConcurrent: number;
}

export interface TraceRecord {
  flowId: string;
  version: number;
  documentDigest: string;
  outputsDigest: string;
  events: TraceEvent[];
  findings: RunFinding[];
  shortfalls: Shortfall[];
  accounting: AccountingSummary;
  locks: Record<string, LockMetrics>;
  /** ADR-0006 (RFC J): sha256("trace|" + (lastEventDigest ?? documentDigest) + "|" + JCS(header)). */
  traceDigest: string;
  /** ADR-0006 (RFC J): Optional host-supplied signature over traceDigest (never generated by engine). */
  signature?: TraceSignature;
}

/** ADR-0007 (RFC L): Gated consumer entry binding an approval UI to what actually runs. */
export interface SuspensionGate {
  nodeId: string;
  kind: string;
  effectiveTrust: TrustTier;
  port: string;
  shape: string;
  config?: Record<string, JsonValue>;
  dynamic: boolean;
}

/** Optional host HMAC or asymmetric signature over Suspension.suspensionDigest (Critical #4). */
export interface SuspensionSignature {
  alg: string;
  keyId?: string;
  value: string;
}

/** Wire-compatible with Suspension.kt + v1 audit fields */
export interface Suspension {
  /** R1c-1 + R1d: Required unique suspension identifier (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`), covered by suspensionDigest & HMAC. */
  suspensionId: string;
  flowId: string;
  atNodeId: string;
  awaiting: string;
  schemaId: string;
  reason?: "await" | "failure";
  resumeAt: number;
  documentDigest: string;
  suspendedAt: string;
  pins: Record<string, JsonValue>;
  context: Record<string, JsonValue>;
  /** ADR-0007 (RFC L): Gated consumers unlocked by this answer; required when the await feeds an ownerAnswer port. */
  gates?: SuspensionGate[];
  priorEvents: TraceEvent[];
  /** Integrity digest over the suspension payload (`sha256("suspension|" + JCS(suspension without suspensionDigest & signature))`). */
  suspensionDigest: string;
  /** Optional host-supplied HMAC/signature over suspensionDigest. */
  signature?: SuspensionSignature;
}

export interface ValidationIssue {
  code:
    | "duplicate_node_id"
    | "invalid_node_id"
    | "invalid_env_name"
    | "invalid_port_name"
    | "invalid_output_name"
    | "invalid_flow_name"
    | "invalid_semantics"
    | "unknown_node"
    | "unknown_target"
    | "unknown_kind"
    | "unknown_port"
    | "schema_mismatch"
    | "cycle"
    | "decision_not_an_answer"
    | "missing_owner_answer"
    | "retry_on_gated_action"
    | "unbound_required_port"
    | "missing_required_env"
    | "secret_default"
    | "invalid_repeat_bound"
    | "invalid_foreach_limit"
    | "unknown_deliver_node"
    | "call_unresolved"
    | "call_cycle"
    | "call_pin_form"
    | "call_pin_mismatch"
    | "await_in_call"
    | "await_in_body"
    | "unreachable"
    | "hint_await_without_role"
    | "hint_gate_without_issues"
    | "hint_side_effect_without_fulfils"
    | "hint_untyped_output"
    | "hint_decision_without_policy_version";
  /** ADR-0017: `Hint` issues come from `lintFlow()` / `lintTrace()` only and never make a flow invalid. */
  severity?: "Error" | "Info" | "Hint";
  message: string;
  /** ADR-0017: Machine-readable repair suggestion on `Hint` issues (`action` is a closed enum, see spec/v1/LINT.md). */
  hint?: { action: "add_semantics" | "use_schema" | "record_policy_version"; [key: string]: JsonValue };
  /** R1c-4: Machine-readable regex pattern from spec/v1/flow.schema.json for identifier validation errors. */
  pattern?: string;
  nodeId?: string;
  /** ADR-0004 (RFC H): Outer-to-inner node ID path for issues inside forEach/repeat bodies or callees. */
  path?: string[];
  edge?: EdgeDef;
}

export interface ExecutionPlan {
  documentDigest: string;
  orderedNodeIds: string[];
  levels: string[][];
  seqByNodeId: Record<string, number>;
  prunedNodeIds: string[];
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  plan?: ExecutionPlan;
}

export interface HostExecutionResult {
  value: JsonValue;
  extras?: Record<string, JsonValue>;
  /** ADR-0007 (RFC M): Optional executor/model metadata returned by the executor. */
  executor?: ExecutorIdentity;
}

export type HostExecutor = (ctx: {
  node: HostNodeDef;
  inputs: Record<string, JsonValue>;
  config: Record<string, JsonValue>;
  /** Non-secret env values only; Secret params must flow via wired ParamNode inputs. */
  env: Record<string, JsonValue>;
  placement?: Placement;
  /** Cooperative cancellation signal aborted immediately when timeoutMs fires. */
  signal?: AbortSignal;
}) => Promise<JsonValue | HostExecutionResult> | JsonValue | HostExecutionResult;

export type PlacementScheduler = (node: HostNodeDef) => Promise<Placement> | Placement;

/** ADR-0007 (RFC K): OpenID AuthZEN-shaped authorization request for authorizeResume and authorizeCall. */
export interface AuthzRequest {
  subject: { type: string; id: string; properties?: Record<string, JsonValue> };
  action: { name: "runrail.resume" | "runrail.call" };
  resource: {
    type: "runrail.node";
    id: string;
    properties: {
      flowId: string;
      documentDigest: string;
      kind: string;
      shape: string;
      effectiveTrust: TrustTier;
    };
  };
  context?: Record<string, JsonValue>;
}

/** ADR-0007 (RFC K): Decision returned by an AuthZEN / Cedar / OPA / Cerbos policy hook. */
export interface AuthzDecision {
  decision: boolean;
  channel?: string;
  policyVersion?: string;
  decisionId?: string;
}

export type AuthorizerHook = (req: AuthzRequest) => Promise<AuthzDecision> | AuthzDecision;

/** Unified catalog entry pairing authoritative descriptor (trust/risk floor) with executor code (PDF §4). */
export interface CatalogEntry {
  descriptor: ExecutorDescriptor;
  execute: HostExecutor;
}

export type Catalog = Record<string, CatalogEntry>;

/** R1c-1: Payload delivered to RunOptions.consumeSuspension for atomic single-use enforcement. */
export interface ConsumeSuspensionRequest {
  suspensionId: string;
  suspensionDigest: string;
  flowId: string;
  documentDigest: string;
  atNodeId: string;
}

export type ConsumeSuspensionHook = (
  req: ConsumeSuspensionRequest,
) => Promise<boolean> | boolean;

export interface RunOptions {
  /** Preferred unified catalog pairing descriptors + executors so the risk floor can never be omitted. */
  catalog?: Catalog;
  registry?: Record<string, ExecutorDescriptor>;
  executors?: Record<string, HostExecutor>;
  subflows?: Record<string, FlowDefinition>;
  env?: Record<string, JsonValue>;
  params?: Record<string, JsonValue>;
  standingGrants?: string[];
  /** RFC G: Exact case-sensitive allowlist of additional host-authenticated human await channels beyond "approval". */
  humanChannels?: string[];
  /** ADR-0007 (RFC K): Host-authenticated caller subject (derived from session, NEVER from answer payload). Required when authorizeResume or authorizeCall is set. */
  subject?: { type: string; id: string; properties?: Record<string, JsonValue> };
  /** ADR-0007 (RFC K): Policy hook invoked before Approval@1 validation on resume(). */
  authorizeResume?: AuthorizerHook;
  /** ADR-0007 (RFC K): Policy hook invoked before T1+ host calls (after denial rule and ready). */
  authorizeCall?: AuthorizerHook;
  acquireNeeds?: (needs: string[]) => Promise<void> | void;
  /** Capability-based placement scheduler resolving `node.needs` to device + transport rung. */
  schedule?: PlacementScheduler;
  /** Execute the generated plan directly even if static validation reported non-cyclic issues (for runtime defense-in-depth tests). */
  skipValidation?: boolean;
  /** Optional shared secret for HMAC-SHA256 signing & verification of Suspension.suspensionDigest. */
  suspensionSecret?: string | Uint8Array;
  /** Optional custom verifier (e.g. KMS/Ed25519) invoked on resume() to authenticate a stored Suspension. */
  verifySuspension?: (suspension: Suspension) => Promise<boolean> | boolean;
  /** R1b-1 test-only escape hatch: allow resuming a gated suspension without suspensionSecret or verifySuspension. Never expose on MCP or production surfaces. */
  allowUnauthenticatedSuspension?: boolean;
  /** R1c-1: Optional ID generator for new Suspensions (default: crypto.randomUUID()). */
  newSuspensionId?: () => string;
  /** R1c-1: Atomic check-and-set hook returning true at most once per suspensionId. Required for gated runs/resumes. */
  consumeSuspension?: ConsumeSuspensionHook;
  /** R1c-1 test-only escape hatch: allow gated runs/resumes without consumeSuspension. Never expose on MCP or production surfaces. */
  allowReusableSuspension?: boolean;
  resume?: {
    suspension: Suspension;
    answer: JsonValue;
    /** Optional per-resume authenticated subject override (overrides opts.subject). */
    subject?: { type: string; id: string; properties?: Record<string, JsonValue> };
  };
}

export type RunResult =
  | {
      status: "Ok";
      outputs: Record<string, JsonValue>;
      trace: TraceRecord;
    }
  | {
      status: "Partial";
      outputs: Record<string, JsonValue>;
      shortfalls: Shortfall[];
      trace: TraceRecord;
    }
  | {
      status: "Suspended";
      suspension: Suspension;
      trace: TraceRecord;
    }
  | {
      status: "Failed";
      code: string;
      message: string;
      issues?: ValidationIssue[];
      trace?: TraceRecord;
    };

export interface ItemResult {
  key: string | null;
  index: number;
  status: "produced" | "failed" | "dropped" | "skipped";
  value?: JsonValue;
  why?: string;
  carried: Record<string, JsonValue>;
}
