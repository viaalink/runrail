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
}

export interface ParamNodeDef {
  type: "param";
  id: string;
  name: string;
  schemaId: string;
  cardinality?: Cardinality;
  after?: string[];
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
}

export interface AwaitNodeDef {
  type: "await";
  id: string;
  schemaId: string;
  context?: string[];
  awaiting?: string;
  ready?: JsonLogicExpr;
  after?: string[];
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
}

/** Matches Flow.kt ExecutorDescriptor */
export interface ExecutorDescriptor {
  kind: string;
  description?: string;
  trust?: TrustTier;
  inputs: PortSpec[];
  output: PortSpec;
}

export type SkipReason =
  | "Awaiting"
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

export interface TraceEvent {
  path: number[];
  nodeId: string;
  kind: string;
  placement?: Placement;
  extras?: Record<string, JsonValue>;
  outcome: NodeOutcome;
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
}

/** Wire-compatible with Suspension.kt + v1 audit fields */
export interface Suspension {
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
  priorEvents: TraceEvent[];
}

export interface ValidationIssue {
  code:
    | "duplicate_node_id"
    | "invalid_node_id"
    | "unknown_node"
    | "unknown_target"
    | "unknown_kind"
    | "unknown_port"
    | "schema_mismatch"
    | "cycle"
    | "decision_not_an_answer"
    | "missing_owner_answer"
    | "unbound_required_port"
    | "missing_required_env"
    | "secret_default"
    | "invalid_repeat_bound"
    | "unknown_deliver_node"
    | "call_unresolved"
    | "call_pin_form"
    | "call_pin_mismatch"
    | "await_in_call"
    | "unreachable";
  severity?: "Error" | "Info";
  message: string;
  nodeId?: string;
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
}

export type HostExecutor = (ctx: {
  node: HostNodeDef;
  inputs: Record<string, JsonValue>;
  config: Record<string, JsonValue>;
  env: Record<string, JsonValue>;
  placement?: Placement;
}) => Promise<JsonValue | HostExecutionResult> | JsonValue | HostExecutionResult;

export type PlacementScheduler = (node: HostNodeDef) => Promise<Placement> | Placement;

export interface RunOptions {
  registry?: Record<string, ExecutorDescriptor>;
  executors?: Record<string, HostExecutor>;
  subflows?: Record<string, FlowDefinition>;
  env?: Record<string, JsonValue>;
  params?: Record<string, JsonValue>;
  standingGrants?: string[];
  acquireNeeds?: (needs: string[]) => Promise<void> | void;
  /** ADR 0018: resolves `node.needs` to a concrete device + transport rung recorded in TraceEvent.placement. */
  schedule?: PlacementScheduler;
  /** Execute the generated plan directly even if static validation reported non-cyclic issues (for runtime defense-in-depth tests). */
  skipValidation?: boolean;
  resume?: {
    suspension: Suspension;
    answer: JsonValue;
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
