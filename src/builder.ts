// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Fluent, type-checked workflow builder that compiles code to canonical
 * `*.runrail.json` contracts (FlowDefinition) with stable node IDs and
 * in-memory static validation.
 *
 * Pure and browser-safe: zero `node:` imports and zero `Buffer` usage.
 */

import { canonicalJson, computeDocumentDigest } from "./digest.ts";
import type {
  AwaitNodeDef,
  BodyFlow,
  CallNodeDef,
  Cardinality,
  Catalog,
  CollectMode,
  Delivery,
  EdgeDef,
  ExecutorDescriptor,
  ExprNodeDef,
  FlowDefinition,
  ForEachNodeDef,
  HostNodeDef,
  JsonLogicExpr,
  JsonValue,
  NodeDef,
  OnErrorPolicy,
  OnExhaustedPolicy,
  OnItemErrorPolicy,
  ParamNodeDef,
  ParamSpec,
  ParamType,
  RepeatNodeDef,
  TriggerSpec,
  TrustTier,
  ValidationResult,
} from "./types.ts";
import { validateAndPlan, type ValidateOptions } from "./validate.ts";

export interface DefineFlowOptions<
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
> {
  version?: number;
  description?: string;
  trigger?: TriggerSpec;
  catalog?: TCatalog;
  registry?: TRegistry;
}

type KindOf<TCatalog, TRegistry> =
  TCatalog extends Catalog
    ? keyof TCatalog & string
    : TRegistry extends Record<string, ExecutorDescriptor>
      ? keyof TRegistry & string
      : string;

export interface HostStepOptions<TNodes extends string> {
  inputs?: Record<string, TNodes>;
  config?: Record<string, JsonValue>;
  configExpr?: Record<string, JsonLogicExpr>;
  resource?: string;
  lock?: string;
  needs?: string[];
  trust?: TrustTier;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  after?: readonly TNodes[];
}

export interface ExprStepOptions<TNodes extends string> {
  inputs?: Record<string, TNodes>;
  schemaId?: string;
  cardinality?: Cardinality;
  ready?: JsonLogicExpr;
  after?: readonly TNodes[];
}

export interface AwaitStepOptions<TNodes extends string> {
  schemaId: string;
  awaiting?: string;
  context?: Record<string, TNodes>;
  /** Optional non-context incoming edges (for example a `ready` guard input). */
  inputs?: Record<string, TNodes>;
  ready?: JsonLogicExpr;
  after?: readonly TNodes[];
}

export interface ForEachStepOptions<TNodes extends string, TKind extends string> {
  over: TNodes | { port: string; from: TNodes };
  scope?: Record<string, TNodes>;
  carry?: Record<string, TNodes>;
  itemName?: string;
  indexName?: string;
  collect?: CollectMode;
  onItemError?: OnItemErrorPolicy;
  concurrency?: number;
  limit?: number;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  keyBy?: JsonLogicExpr;
  after?: readonly TNodes[];
  body: BodyFlow | ((b: BodyBuilder<never, TKind>) => BodyBuilder<string, TKind>);
}

export interface RepeatStepOptions<TNodes extends string, TKind extends string> {
  seed: TNodes | { port: string; from: TNodes };
  scope?: Record<string, TNodes>;
  stateName?: string;
  indexName?: string;
  whileTrue: JsonLogicExpr;
  maxTurns?: number;
  onExhausted?: OnExhaustedPolicy;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  after?: readonly TNodes[];
  body: BodyFlow | ((b: BodyBuilder<never, TKind>) => BodyBuilder<string, TKind>);
}

export interface CallStepOptions<TNodes extends string> {
  inputs?: Record<string, TNodes>;
  output?: string;
  pin?: string;
  onError?: OnErrorPolicy;
  ready?: JsonLogicExpr;
  after?: readonly TNodes[];
}

export interface ContractDriftResult {
  inSync: boolean;
  digestMatch: boolean;
  canonicalMatch: boolean;
  builtDigest: string;
  committedDigest: string;
  reason?: string;
}

export interface CheckContractDriftOptions {
  /** When true, ignore non-semantic fields excluded from documentDigest (version, description, layout, trigger). */
  semanticOnly?: boolean;
  subflows?: Record<string, FlowDefinition>;
}

interface GraphState {
  id?: string;
  version?: number;
  description?: string;
  trigger?: TriggerSpec;
  env: ParamSpec[];
  nodes: NodeDef[];
  edges: EdgeDef[];
  targets: string[];
  outputs: Record<string, string>;
  deliver: Delivery[];
  catalog?: Catalog;
  registry?: Record<string, ExecutorDescriptor>;
}

function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function pushInputEdges(edges: EdgeDef[], to: string, inputs?: Record<string, string>): void {
  if (!inputs) return;
  for (const [toPort, from] of Object.entries(inputs)) {
    edges.push({ from, to, toPort });
  }
}

function buildBodyState<TKind extends string>(
  body: BodyFlow | ((b: BodyBuilder<never, TKind>) => BodyBuilder<string, TKind>),
  catalog?: Catalog,
  registry?: Record<string, ExecutorDescriptor>,
): BodyFlow {
  if (typeof body !== "function") return cloneJson(body);
  const sub = new BodyBuilder<never, TKind>({
    env: [],
    nodes: [],
    edges: [],
    targets: [],
    outputs: {},
    deliver: [],
    ...(catalog ? { catalog } : {}),
    ...(registry ? { registry } : {}),
  });
  return body(sub).build();
}

export class BodyBuilder<TNodes extends string = never, TKind extends string = string> {
  protected readonly state: GraphState;

  constructor(state: GraphState) {
    this.state = state;
  }

  param<Id extends string>(
    id: Id,
    name: string,
    schemaId: string,
    opts?: { cardinality?: Cardinality; after?: readonly TNodes[] },
  ): BodyBuilder<TNodes | Id, TKind> {
    const node: ParamNodeDef = { type: "param", id, name, schemaId };
    if (opts?.cardinality !== undefined) node.cardinality = opts.cardinality;
    if (opts?.after && opts.after.length > 0) node.after = [...opts.after];
    this.state.nodes.push(node);
    return this as unknown as BodyBuilder<TNodes | Id, TKind>;
  }

  host<Id extends string>(
    id: Id,
    kind: TKind,
    opts?: HostStepOptions<TNodes>,
  ): BodyBuilder<TNodes | Id, TKind> {
    const node: HostNodeDef = { type: "host", id, kind };
    if (opts?.config !== undefined) node.config = cloneJson(opts.config);
    if (opts?.configExpr !== undefined) node.configExpr = cloneJson(opts.configExpr);
    if (opts?.resource !== undefined) node.resource = opts.resource;
    if (opts?.lock !== undefined) node.lock = opts.lock;
    if (opts?.needs !== undefined) node.needs = [...opts.needs];
    if (opts?.trust !== undefined) node.trust = opts.trust;
    if (opts?.retries !== undefined) node.retries = opts.retries;
    if (opts?.retryDelayMs !== undefined) node.retryDelayMs = opts.retryDelayMs;
    if (opts?.timeoutMs !== undefined) node.timeoutMs = opts.timeoutMs;
    if (opts?.onError !== undefined) node.onError = opts.onError;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = [...opts.after];
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs);
    return this as unknown as BodyBuilder<TNodes | Id, TKind>;
  }

  expr<Id extends string>(
    id: Id,
    expr: JsonLogicExpr,
    opts?: ExprStepOptions<TNodes>,
  ): BodyBuilder<TNodes | Id, TKind> {
    const node: ExprNodeDef = { type: "expr", id, expr: cloneJson(expr) };
    if (opts?.inputs) {
      const keys = Object.keys(opts.inputs);
      if (keys.length > 0) node.inputs = keys;
    }
    if (opts?.schemaId !== undefined) node.schemaId = opts.schemaId;
    if (opts?.cardinality !== undefined) node.cardinality = opts.cardinality;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = [...opts.after];
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs);
    return this as unknown as BodyBuilder<TNodes | Id, TKind>;
  }

  forEach<Id extends string>(
    id: Id,
    opts: ForEachStepOptions<TNodes, TKind>,
  ): BodyBuilder<TNodes | Id, TKind> {
    const overPort = typeof opts.over === "string" ? "items" : opts.over.port;
    const overFrom = typeof opts.over === "string" ? opts.over : opts.over.from;
    const node: ForEachNodeDef = {
      type: "forEach",
      id,
      over: overPort,
      body: buildBodyState(opts.body, this.state.catalog, this.state.registry),
    };
    if (opts.scope) {
      const keys = Object.keys(opts.scope);
      if (keys.length > 0) node.scope = keys;
    }
    if (opts.carry) {
      const keys = Object.keys(opts.carry);
      if (keys.length > 0) node.carry = keys;
    }
    if (opts.itemName !== undefined) node.itemName = opts.itemName;
    if (opts.indexName !== undefined) node.indexName = opts.indexName;
    if (opts.collect !== undefined) node.collect = opts.collect;
    if (opts.onItemError !== undefined) node.onItemError = opts.onItemError;
    if (opts.concurrency !== undefined) node.concurrency = opts.concurrency;
    if (opts.limit !== undefined) node.limit = opts.limit;
    if (opts.onError !== undefined) node.onError = opts.onError;
    if (opts.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts.keyBy !== undefined) node.keyBy = cloneJson(opts.keyBy);
    if (opts.after && opts.after.length > 0) node.after = [...opts.after];
    this.state.nodes.push(node);
    this.state.edges.push({ from: overFrom, to: id, toPort: overPort });
    pushInputEdges(this.state.edges, id, opts.scope);
    pushInputEdges(this.state.edges, id, opts.carry);
    return this as unknown as BodyBuilder<TNodes | Id, TKind>;
  }

  repeat<Id extends string>(
    id: Id,
    opts: RepeatStepOptions<TNodes, TKind>,
  ): BodyBuilder<TNodes | Id, TKind> {
    const seedPort = typeof opts.seed === "string" ? "seed" : opts.seed.port;
    const seedFrom = typeof opts.seed === "string" ? opts.seed : opts.seed.from;
    const node: RepeatNodeDef = {
      type: "repeat",
      id,
      seed: seedPort,
      whileTrue: cloneJson(opts.whileTrue),
      body: buildBodyState(opts.body, this.state.catalog, this.state.registry),
    };
    if (opts.scope) {
      const keys = Object.keys(opts.scope);
      if (keys.length > 0) node.scope = keys;
    }
    if (opts.stateName !== undefined) node.stateName = opts.stateName;
    if (opts.indexName !== undefined) node.indexName = opts.indexName;
    if (opts.maxTurns !== undefined) node.maxTurns = opts.maxTurns;
    if (opts.onExhausted !== undefined) node.onExhausted = opts.onExhausted;
    if (opts.onError !== undefined) node.onError = opts.onError;
    if (opts.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts.after && opts.after.length > 0) node.after = [...opts.after];
    this.state.nodes.push(node);
    this.state.edges.push({ from: seedFrom, to: id, toPort: seedPort });
    pushInputEdges(this.state.edges, id, opts.scope);
    return this as unknown as BodyBuilder<TNodes | Id, TKind>;
  }

  call<Id extends string>(
    id: Id,
    subflow: string,
    opts?: CallStepOptions<TNodes>,
  ): BodyBuilder<TNodes | Id, TKind> {
    const node: CallNodeDef = { type: "call", id, flow: subflow };
    if (opts?.output !== undefined) node.output = opts.output;
    if (opts?.pin !== undefined) node.pin = opts.pin;
    if (opts?.onError !== undefined) node.onError = opts.onError;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = [...opts.after];
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs);
    return this as unknown as BodyBuilder<TNodes | Id, TKind>;
  }

  edge(from: TNodes, to: TNodes, toPort: string): this {
    this.state.edges.push({ from, to, toPort });
    return this;
  }

  target(...ids: TNodes[]): this {
    for (const id of ids) {
      if (!this.state.targets.includes(id)) this.state.targets.push(id);
    }
    return this;
  }

  build(): BodyFlow {
    const out: BodyFlow = {
      nodes: cloneJson(this.state.nodes),
      edges: cloneJson(this.state.edges),
      targets: [...this.state.targets],
    };
    if (this.state.id !== undefined) out.id = this.state.id;
    if (this.state.version !== undefined) out.version = this.state.version;
    return out;
  }
}

export class FlowBuilder<TNodes extends string = never, TKind extends string = string> {
  private readonly body: BodyBuilder<TNodes, TKind>;
  private readonly state: GraphState;

  constructor(state: GraphState) {
    this.state = state;
    this.body = new BodyBuilder<TNodes, TKind>(state);
  }

  version(version: number): this {
    this.state.version = version;
    return this;
  }

  description(description: string): this {
    this.state.description = description;
    return this;
  }

  trigger(trigger: TriggerSpec): this {
    this.state.trigger = cloneJson(trigger);
    return this;
  }

  env(name: string, type: ParamType, opts?: Omit<ParamSpec, "name" | "type">): this {
    const spec: ParamSpec = { name, type };
    if (opts?.label !== undefined) spec.label = opts.label;
    if (opts?.help !== undefined) spec.help = opts.help;
    if (opts?.default !== undefined) spec.default = cloneJson(opts.default);
    if (opts?.options !== undefined) spec.options = [...opts.options];
    if (opts?.required !== undefined) spec.required = opts.required;
    if (opts?.min !== undefined) spec.min = opts.min;
    if (opts?.max !== undefined) spec.max = opts.max;
    if (opts?.showWhen !== undefined) spec.showWhen = cloneJson(opts.showWhen);
    if (opts?.multiline !== undefined) spec.multiline = opts.multiline;
    this.state.env.push(spec);
    return this;
  }

  param<Id extends string>(
    id: Id,
    name: string,
    schemaId: string,
    opts?: { cardinality?: Cardinality; after?: readonly TNodes[] },
  ): FlowBuilder<TNodes | Id, TKind> {
    this.body.param(id, name, schemaId, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TKind>;
  }

  host<Id extends string>(
    id: Id,
    kind: TKind,
    opts?: HostStepOptions<TNodes>,
  ): FlowBuilder<TNodes | Id, TKind> {
    this.body.host(id, kind, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TKind>;
  }

  expr<Id extends string>(
    id: Id,
    expr: JsonLogicExpr,
    opts?: ExprStepOptions<TNodes>,
  ): FlowBuilder<TNodes | Id, TKind> {
    this.body.expr(id, expr, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TKind>;
  }

  await<Id extends string>(
    id: Id,
    opts: AwaitStepOptions<TNodes>,
  ): FlowBuilder<TNodes | Id, TKind> {
    const node: AwaitNodeDef = { type: "await", id, schemaId: opts.schemaId };
    if (opts.awaiting !== undefined) node.awaiting = opts.awaiting;
    if (opts.context) {
      const keys = Object.keys(opts.context);
      if (keys.length > 0) node.context = keys;
    }
    if (opts.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts.after && opts.after.length > 0) node.after = [...opts.after];
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts.context);
    pushInputEdges(this.state.edges, id, opts.inputs);
    return this as unknown as FlowBuilder<TNodes | Id, TKind>;
  }

  forEach<Id extends string>(
    id: Id,
    opts: ForEachStepOptions<TNodes, TKind>,
  ): FlowBuilder<TNodes | Id, TKind> {
    this.body.forEach(id, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TKind>;
  }

  repeat<Id extends string>(
    id: Id,
    opts: RepeatStepOptions<TNodes, TKind>,
  ): FlowBuilder<TNodes | Id, TKind> {
    this.body.repeat(id, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TKind>;
  }

  call<Id extends string>(
    id: Id,
    subflow: string,
    opts?: CallStepOptions<TNodes>,
  ): FlowBuilder<TNodes | Id, TKind> {
    this.body.call(id, subflow, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TKind>;
  }

  edge(from: TNodes, to: TNodes, toPort: string): this {
    this.body.edge(from, to, toPort);
    return this;
  }

  target(...ids: TNodes[]): this {
    this.body.target(...ids);
    return this;
  }

  output(name: string, nodeId: TNodes): this {
    this.state.outputs[name] = nodeId;
    return this;
  }

  deliver(nodeId: TNodes, opts?: { expect?: JsonLogicExpr; because?: string }): this {
    const entry: Delivery = { node: nodeId };
    if (opts?.expect !== undefined) entry.expect = cloneJson(opts.expect);
    if (opts?.because !== undefined) entry.because = opts.because;
    this.state.deliver.push(entry);
    return this;
  }

  build(): FlowDefinition {
    const flow: FlowDefinition = {
      id: this.state.id ?? "unnamed",
      version: this.state.version ?? 1,
      nodes: cloneJson(this.state.nodes),
      edges: cloneJson(this.state.edges),
      targets: [...this.state.targets],
    };
    if (this.state.description !== undefined) flow.description = this.state.description;
    if (this.state.trigger !== undefined) flow.trigger = cloneJson(this.state.trigger);
    if (this.state.env.length > 0) flow.env = cloneJson(this.state.env);
    if (Object.keys(this.state.outputs).length > 0) flow.outputs = { ...this.state.outputs };
    if (this.state.deliver.length > 0) flow.deliver = cloneJson(this.state.deliver);
    return flow;
  }

  toJson(indent = 2): string {
    return formatFlowJson(this.build(), indent);
  }

  async validate(opts?: ValidateOptions): Promise<ValidationResult & { flow: FlowDefinition }> {
    const flow = this.build();
    const merged: ValidateOptions = {
      ...(this.state.catalog ? { catalog: this.state.catalog } : {}),
      ...(this.state.registry ? { registry: this.state.registry } : {}),
      ...opts,
    };
    const res = await validateAndPlan(flow, merged);
    return { ...res, flow };
  }
}

export function defineFlow<
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
>(
  id: string,
  opts?: DefineFlowOptions<TCatalog, TRegistry>,
): FlowBuilder<never, KindOf<TCatalog, TRegistry>> {
  return new FlowBuilder<never, KindOf<TCatalog, TRegistry>>({
    id,
    version: opts?.version ?? 1,
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.trigger !== undefined ? { trigger: cloneJson(opts.trigger) } : {}),
    env: [],
    nodes: [],
    edges: [],
    targets: [],
    outputs: {},
    deliver: [],
    ...(opts?.catalog ? { catalog: opts.catalog } : {}),
    ...(opts?.registry ? { registry: opts.registry } : {}),
  });
}

export function defineBody<
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
>(opts?: {
  id?: string;
  version?: number;
  catalog?: TCatalog;
  registry?: TRegistry;
}): BodyBuilder<never, KindOf<TCatalog, TRegistry>> {
  return new BodyBuilder<never, KindOf<TCatalog, TRegistry>>({
    ...(opts?.id !== undefined ? { id: opts.id } : {}),
    ...(opts?.version !== undefined ? { version: opts.version } : {}),
    env: [],
    nodes: [],
    edges: [],
    targets: [],
    outputs: {},
    deliver: [],
    ...(opts?.catalog ? { catalog: opts.catalog } : {}),
    ...(opts?.registry ? { registry: opts.registry } : {}),
  });
}

export function formatFlowJson(flow: FlowDefinition, indent = 2): string {
  return `${JSON.stringify(flow, null, indent)}\n`;
}

/**
 * Compares a code-built FlowDefinition against a committed `*.runrail.json`
 * contract (parsed object or raw JSON string) to catch contract drift in CI.
 */
export async function checkContractDrift(
  built: FlowDefinition,
  committed: FlowDefinition | string,
  opts?: CheckContractDriftOptions,
): Promise<ContractDriftResult> {
  const committedFlow =
    typeof committed === "string" ? (JSON.parse(committed) as FlowDefinition) : committed;
  const builtDigest = await computeDocumentDigest(built, opts?.subflows);
  const committedDigest = await computeDocumentDigest(committedFlow, opts?.subflows);
  const digestMatch = builtDigest === committedDigest;
  const canonicalMatch = canonicalJson(built) === canonicalJson(committedFlow);
  const inSync = opts?.semanticOnly ? digestMatch : digestMatch && canonicalMatch;
  const reason = inSync
    ? undefined
    : !digestMatch
      ? `Semantic contract drift: built digest ${builtDigest} does not match committed ${committedDigest}. Re-emit the *.runrail.json contract.`
      : "Non-semantic contract drift: metadata or formatting differs from committed *.runrail.json. Re-emit the contract file.";
  return {
    inSync,
    digestMatch,
    canonicalMatch,
    builtDigest,
    committedDigest,
    ...(reason ? { reason } : {}),
  };
}
