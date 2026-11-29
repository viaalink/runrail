export type TrustTier = "T0" | "T1" | "T2" | "T3";
export type Cardinality = "One" | "Many";
export type OnErrorPolicy = "Fail" | "Skip";
export type OnExhaustedPolicy = "Fail" | "Stop";
export type CollectMode = "Keyed" | "List";
export type AwaitingKind = "approval" | "form" | "webhook";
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
  type: ParamType;
  required?: boolean;
  default?: JsonValue;
  choices?: string[];
  description?: string;
}

export interface Edge {
  from: string;
  to: string;
  toPort: string;
}

export interface DeliverContract {
  node: string;
  expect: JsonLogicExpr;
  because: string;
}

export interface FlowBody {
  nodes: NodeDef[];
  edges: Edge[];
  targets: string[];
}

export interface HostNodeDef {
  type: "host";
  id: string;
  op: string;
  config?: Record<string, JsonValue>;
  configExpr?: Record<string, JsonLogicExpr>;
  lock?: string;
  needs?: string[];
  target?: string;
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
  awaiting?: AwaitingKind;
  ready?: JsonLogicExpr;
  after?: string[];
}

export interface ForEachNodeDef {
  type: "forEach";
  id: string;
  over?: string;
  scope?: string[];
  collect?: CollectMode;
  body: FlowBody;
  ready?: JsonLogicExpr;
  after?: string[];
}

export interface RepeatNodeDef {
  type: "repeat";
  id: string;
  seed?: string;
  maxTurns: number;
  whileTrue: JsonLogicExpr;
  onExhausted?: OnExhaustedPolicy;
  body: FlowBody;
  ready?: JsonLogicExpr;
  after?: string[];
}

export interface CallNodeDef {
  type: "call";
  id: string;
  flowId: string;
  version?: number;
  ready?: JsonLogicExpr;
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
  edges: Edge[];
  targets: string[];
  outputs?: string[];
  deliver?: DeliverContract[];
  layout?: Record<string, { x: number; y: number }>;
}

export interface PortSpec {
  name: string;
  schemaId: string;
  required?: boolean;
  ownerAnswer?: boolean;
}

export interface OpSpec {
  op: string;
  description?: string;
  trust?: TrustTier;
  ports: PortSpec[];
  outputSchemaId: string;
  cardinality?: Cardinality;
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

export interface TraceEvent {
  path: number[];
  nodeId: string;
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
  accounting: AccountingSummary;
  locks: Record<string, LockMetrics>;
}

export interface Suspension {
  flowId: string;
  version: number;
  documentDigest: string;
  resumeAt: string;
  suspendedAt: string;
  awaiting: AwaitingKind;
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
    | "unknown_op"
    | "unknown_port"
    | "port_schema_mismatch"
    | "cycle_detected"
    | "decision_not_an_answer"
    | "missing_owner_answer"
    | "missing_required_env"
    | "invalid_repeat_bound"
    | "unknown_deliver_node"
    | "unknown_subflow";
  message: string;
  nodeId?: string;
  edge?: Edge;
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

export type HostExecutor = (ctx: {
  node: HostNodeDef;
  inputs: Record<string, JsonValue>;
  config: Record<string, JsonValue>;
  env: Record<string, JsonValue>;
  target?: string;
}) => Promise<JsonValue> | JsonValue;

export interface RunOptions {
  registry?: Record<string, OpSpec>;
  executors?: Record<string, HostExecutor>;
  subflows?: Record<string, FlowDefinition>;
  env?: Record<string, JsonValue>;
  params?: Record<string, JsonValue>;
  standingGrants?: string[];
  acquireNeeds?: (needs: string[]) => Promise<void> | void;
  /** Optional resume state + owner/external answer for resumeAt node. */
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
      shortfalls: string[];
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
  key: string;
  status: "ok" | "skipped" | "failed";
  value?: JsonValue;
  reason?: string;
}
