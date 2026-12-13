// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Fluent, type-checked workflow builder that compiles code to canonical
 * `*.runrail.json` contracts (FlowDefinition) with stable node IDs,
 * deterministic JSON ordering, compile-time port inference, and in-memory
 * static validation.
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

type DescriptorFor<TCatalog, TRegistry, K extends string> =
  TCatalog extends Catalog
    ? K extends keyof TCatalog
      ? TCatalog[K]["descriptor"]
      : undefined
    : TRegistry extends Record<string, ExecutorDescriptor>
      ? K extends keyof TRegistry
        ? TRegistry[K]
        : undefined
      : undefined;

type PortNameOf<D> = D extends { readonly inputs: readonly (infer P)[] }
  ? P extends { readonly name: infer N extends string }
    ? N
    : never
  : never;

/**
 * Infers exact `toPort` keys for `.host()` when the catalog or registry carries
 * literal port names (for example from `createCatalog({...})` or `as const`),
 * rejecting misspelled port names at TypeScript compile time. Falls back to
 * `Record<string, TNodes>` when port names are widened to `string`.
 */
export type HostInputsFor<TCatalog, TRegistry, K extends string, TNodes extends string> =
  DescriptorFor<TCatalog, TRegistry, K> extends infer D
    ? [D] extends [undefined]
      ? Record<string, TNodes>
      : string extends PortNameOf<D>
        ? Record<string, TNodes>
        : [PortNameOf<D>] extends [never]
          ? Record<string, never>
          : { [P in PortNameOf<D>]?: TNodes }
    : Record<string, TNodes>;

export interface HostStepOptions<
  TNodes extends string,
  TInputs extends Record<string, TNodes | undefined> = Record<string, TNodes>,
> {
  inputs?: TInputs;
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

export interface ForEachStepOptions<
  TNodes extends string,
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
> {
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
  body:
    | BodyFlow
    | ((b: BodyBuilder<never, TCatalog, TRegistry>) => BodyBuilder<string, TCatalog, TRegistry>);
}

export interface RepeatStepOptions<
  TNodes extends string,
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
> {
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
  body:
    | BodyFlow
    | ((b: BodyBuilder<never, TCatalog, TRegistry>) => BodyBuilder<string, TCatalog, TRegistry>);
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

function cmpCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortUniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort(cmpCodeUnits);
}

function sortJsonKeysDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonKeysDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const src = value as Record<string, unknown>;
    for (const key of Object.keys(src).sort(cmpCodeUnits)) {
      const entry = src[key];
      if (entry !== undefined) {
        out[key] = sortJsonKeysDeep(entry);
      }
    }
    return out as T;
  }
  return value;
}

function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function pushInputEdges(
  edges: EdgeDef[],
  to: string,
  inputs?: Record<string, string | undefined>,
): void {
  if (!inputs) return;
  for (const toPort of Object.keys(inputs).sort(cmpCodeUnits)) {
    const from = inputs[toPort];
    if (from !== undefined) {
      edges.push({ from, to, toPort });
    }
  }
}

/**
 * Normalizes edges deterministically by target node declaration order, then
 * `toPort`, then source node declaration order / ID. Preserves readable
 * top-to-bottom flow order while eliminating noisy git diffs when object keys
 * or `.edge()` calls are refactored.
 */
function sortEdgesDeterministically(edges: readonly EdgeDef[], nodes: readonly NodeDef[]): EdgeDef[] {
  const nodePos = new Map<string, number>();
  nodes.forEach((n, idx) => nodePos.set(n.id, idx));
  const pos = (id: string): number => nodePos.get(id) ?? Number.MAX_SAFE_INTEGER;
  return cloneJson([...edges]).sort((a, b) => {
    const toPosDiff = pos(a.to) - pos(b.to);
    if (toPosDiff !== 0) return toPosDiff;
    const toIdDiff = cmpCodeUnits(a.to, b.to);
    if (toIdDiff !== 0) return toIdDiff;
    const portDiff = cmpCodeUnits(a.toPort, b.toPort);
    if (portDiff !== 0) return portDiff;
    const fromPosDiff = pos(a.from) - pos(b.from);
    if (fromPosDiff !== 0) return fromPosDiff;
    return cmpCodeUnits(a.from, b.from);
  });
}

function sortTargetsDeterministically(targets: readonly string[], nodes: readonly NodeDef[]): string[] {
  const nodePos = new Map<string, number>();
  nodes.forEach((n, idx) => nodePos.set(n.id, idx));
  const pos = (id: string): number => nodePos.get(id) ?? Number.MAX_SAFE_INTEGER;
  return [...new Set(targets)].sort((a, b) => {
    const posDiff = pos(a) - pos(b);
    return posDiff !== 0 ? posDiff : cmpCodeUnits(a, b);
  });
}

function sortDeliverDeterministically(deliver: readonly Delivery[], nodes: readonly NodeDef[]): Delivery[] {
  const nodePos = new Map<string, number>();
  nodes.forEach((n, idx) => nodePos.set(n.id, idx));
  const pos = (id: string): number => nodePos.get(id) ?? Number.MAX_SAFE_INTEGER;
  return cloneJson([...deliver]).sort((a, b) => {
    const posDiff = pos(a.node) - pos(b.node);
    if (posDiff !== 0) return posDiff;
    const nodeDiff = cmpCodeUnits(a.node, b.node);
    if (nodeDiff !== 0) return nodeDiff;
    return cmpCodeUnits(a.because ?? "", b.because ?? "");
  });
}

function buildBodyState<
  TCatalog extends Catalog | undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined,
>(
  body:
    | BodyFlow
    | ((b: BodyBuilder<never, TCatalog, TRegistry>) => BodyBuilder<string, TCatalog, TRegistry>),
  catalog?: Catalog,
  registry?: Record<string, ExecutorDescriptor>,
): BodyFlow {
  if (typeof body !== "function") return cloneJson(body);
  const sub = new BodyBuilder<never, TCatalog, TRegistry>({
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

export class BodyBuilder<
  TNodes extends string = never,
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
> {
  protected readonly state: GraphState;

  constructor(state: GraphState) {
    this.state = state;
  }

  param<Id extends string>(
    id: Id,
    name: string,
    schemaId: string,
    opts?: { cardinality?: Cardinality; after?: readonly TNodes[] },
  ): BodyBuilder<TNodes | Id, TCatalog, TRegistry> {
    const node: ParamNodeDef = { type: "param", id, name, schemaId };
    if (opts?.cardinality !== undefined) node.cardinality = opts.cardinality;
    if (opts?.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    return this as unknown as BodyBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  host<Id extends string, K extends KindOf<TCatalog, TRegistry>>(
    id: Id,
    kind: K,
    opts?: HostStepOptions<TNodes, HostInputsFor<TCatalog, TRegistry, K, TNodes>>,
  ): BodyBuilder<TNodes | Id, TCatalog, TRegistry> {
    const node: HostNodeDef = { type: "host", id, kind };
    if (opts?.config !== undefined) node.config = sortJsonKeysDeep(cloneJson(opts.config));
    if (opts?.configExpr !== undefined) node.configExpr = sortJsonKeysDeep(cloneJson(opts.configExpr));
    if (opts?.resource !== undefined) node.resource = opts.resource;
    if (opts?.lock !== undefined) node.lock = opts.lock;
    if (opts?.needs !== undefined) node.needs = sortUniqueStrings(opts.needs);
    if (opts?.trust !== undefined) node.trust = opts.trust;
    if (opts?.retries !== undefined) node.retries = opts.retries;
    if (opts?.retryDelayMs !== undefined) node.retryDelayMs = opts.retryDelayMs;
    if (opts?.timeoutMs !== undefined) node.timeoutMs = opts.timeoutMs;
    if (opts?.onError !== undefined) node.onError = opts.onError;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs as Record<string, string | undefined> | undefined);
    return this as unknown as BodyBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  expr<Id extends string>(
    id: Id,
    expr: JsonLogicExpr,
    opts?: ExprStepOptions<TNodes>,
  ): BodyBuilder<TNodes | Id, TCatalog, TRegistry> {
    const node: ExprNodeDef = { type: "expr", id, expr: cloneJson(expr) };
    if (opts?.inputs) {
      const keys = sortUniqueStrings(Object.keys(opts.inputs));
      if (keys.length > 0) node.inputs = keys;
    }
    if (opts?.schemaId !== undefined) node.schemaId = opts.schemaId;
    if (opts?.cardinality !== undefined) node.cardinality = opts.cardinality;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs);
    return this as unknown as BodyBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  forEach<Id extends string>(
    id: Id,
    opts: ForEachStepOptions<TNodes, TCatalog, TRegistry>,
  ): BodyBuilder<TNodes | Id, TCatalog, TRegistry> {
    const overPort = typeof opts.over === "string" ? "items" : opts.over.port;
    const overFrom = typeof opts.over === "string" ? opts.over : opts.over.from;
    const node: ForEachNodeDef = {
      type: "forEach",
      id,
      over: overPort,
      body: buildBodyState(opts.body, this.state.catalog, this.state.registry),
    };
    if (opts.scope) {
      const keys = sortUniqueStrings(Object.keys(opts.scope));
      if (keys.length > 0) node.scope = keys;
    }
    if (opts.carry) {
      const keys = sortUniqueStrings(Object.keys(opts.carry));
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
    if (opts.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    this.state.edges.push({ from: overFrom, to: id, toPort: overPort });
    pushInputEdges(this.state.edges, id, opts.scope);
    pushInputEdges(this.state.edges, id, opts.carry);
    return this as unknown as BodyBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  repeat<Id extends string>(
    id: Id,
    opts: RepeatStepOptions<TNodes, TCatalog, TRegistry>,
  ): BodyBuilder<TNodes | Id, TCatalog, TRegistry> {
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
      const keys = sortUniqueStrings(Object.keys(opts.scope));
      if (keys.length > 0) node.scope = keys;
    }
    if (opts.stateName !== undefined) node.stateName = opts.stateName;
    if (opts.indexName !== undefined) node.indexName = opts.indexName;
    if (opts.maxTurns !== undefined) node.maxTurns = opts.maxTurns;
    if (opts.onExhausted !== undefined) node.onExhausted = opts.onExhausted;
    if (opts.onError !== undefined) node.onError = opts.onError;
    if (opts.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    this.state.edges.push({ from: seedFrom, to: id, toPort: seedPort });
    pushInputEdges(this.state.edges, id, opts.scope);
    return this as unknown as BodyBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  call<Id extends string>(
    id: Id,
    subflow: string,
    opts?: CallStepOptions<TNodes>,
  ): BodyBuilder<TNodes | Id, TCatalog, TRegistry> {
    const node: CallNodeDef = { type: "call", id, flow: subflow };
    if (opts?.output !== undefined) node.output = opts.output;
    if (opts?.pin !== undefined) node.pin = opts.pin;
    if (opts?.onError !== undefined) node.onError = opts.onError;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs);
    return this as unknown as BodyBuilder<TNodes | Id, TCatalog, TRegistry>;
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
    // Nodes stay in explicit declaration order (normative for same-level await
    // ordering per SEMANTICS.md section 1.1d); edges and targets are sorted
    // deterministically so minor refactoring produces zero git diff noise.
    const nodes = cloneJson(this.state.nodes);
    const out: BodyFlow = {
      nodes,
      edges: sortEdgesDeterministically(this.state.edges, nodes),
      targets: sortTargetsDeterministically(this.state.targets, nodes),
    };
    if (this.state.id !== undefined) out.id = this.state.id;
    if (this.state.version !== undefined) out.version = this.state.version;
    return out;
  }
}

export class FlowBuilder<
  TNodes extends string = never,
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
> {
  private readonly body: BodyBuilder<TNodes, TCatalog, TRegistry>;
  private readonly state: GraphState;

  constructor(state: GraphState) {
    this.state = state;
    this.body = new BodyBuilder<TNodes, TCatalog, TRegistry>(state);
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
    this.state.trigger = sortJsonKeysDeep(cloneJson(trigger));
    return this;
  }

  env(name: string, type: ParamType, opts?: Omit<ParamSpec, "name" | "type">): this {
    const spec: ParamSpec = { name, type };
    if (opts?.label !== undefined) spec.label = opts.label;
    if (opts?.help !== undefined) spec.help = opts.help;
    if (opts?.default !== undefined) spec.default = sortJsonKeysDeep(cloneJson(opts.default));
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
  ): FlowBuilder<TNodes | Id, TCatalog, TRegistry> {
    this.body.param(id, name, schemaId, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  host<Id extends string, K extends KindOf<TCatalog, TRegistry>>(
    id: Id,
    kind: K,
    opts?: HostStepOptions<TNodes, HostInputsFor<TCatalog, TRegistry, K, TNodes>>,
  ): FlowBuilder<TNodes | Id, TCatalog, TRegistry> {
    this.body.host(id, kind, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  expr<Id extends string>(
    id: Id,
    expr: JsonLogicExpr,
    opts?: ExprStepOptions<TNodes>,
  ): FlowBuilder<TNodes | Id, TCatalog, TRegistry> {
    this.body.expr(id, expr, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  await<Id extends string>(
    id: Id,
    opts: AwaitStepOptions<TNodes>,
  ): FlowBuilder<TNodes | Id, TCatalog, TRegistry> {
    const node: AwaitNodeDef = { type: "await", id, schemaId: opts.schemaId };
    if (opts.awaiting !== undefined) node.awaiting = opts.awaiting;
    if (opts.context) {
      const keys = sortUniqueStrings(Object.keys(opts.context));
      if (keys.length > 0) node.context = keys;
    }
    if (opts.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts.context);
    pushInputEdges(this.state.edges, id, opts.inputs);
    return this as unknown as FlowBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  forEach<Id extends string>(
    id: Id,
    opts: ForEachStepOptions<TNodes, TCatalog, TRegistry>,
  ): FlowBuilder<TNodes | Id, TCatalog, TRegistry> {
    this.body.forEach(id, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  repeat<Id extends string>(
    id: Id,
    opts: RepeatStepOptions<TNodes, TCatalog, TRegistry>,
  ): FlowBuilder<TNodes | Id, TCatalog, TRegistry> {
    this.body.repeat(id, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TCatalog, TRegistry>;
  }

  call<Id extends string>(
    id: Id,
    subflow: string,
    opts?: CallStepOptions<TNodes>,
  ): FlowBuilder<TNodes | Id, TCatalog, TRegistry> {
    this.body.call(id, subflow, opts);
    return this as unknown as FlowBuilder<TNodes | Id, TCatalog, TRegistry>;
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
    // Nodes stay in explicit declaration order (normative for same-level await
    // execution per SEMANTICS.md section 1.1d). Env, edges, targets, outputs,
    // and deliver entries are emitted in deterministic canonical order so minor
    // refactoring does not cause noisy git diffs in committed *.runrail.json files.
    const nodes = cloneJson(this.state.nodes);
    const flow: FlowDefinition = {
      id: this.state.id ?? "unnamed",
      version: this.state.version ?? 1,
      nodes,
      edges: sortEdgesDeterministically(this.state.edges, nodes),
      targets: sortTargetsDeterministically(this.state.targets, nodes),
    };
    if (this.state.description !== undefined) flow.description = this.state.description;
    if (this.state.trigger !== undefined) flow.trigger = sortJsonKeysDeep(cloneJson(this.state.trigger));
    if (this.state.env.length > 0) {
      flow.env = cloneJson(this.state.env).sort((a, b) => cmpCodeUnits(a.name, b.name));
    }
    const outputKeys = Object.keys(this.state.outputs).sort(cmpCodeUnits);
    if (outputKeys.length > 0) {
      const sortedOutputs: Record<string, string> = {};
      for (const k of outputKeys) {
        const val = this.state.outputs[k];
        if (val !== undefined) sortedOutputs[k] = val;
      }
      flow.outputs = sortedOutputs;
    }
    if (this.state.deliver.length > 0) {
      flow.deliver = sortDeliverDeterministically(this.state.deliver, nodes);
    }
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
): FlowBuilder<never, TCatalog, TRegistry> {
  return new FlowBuilder<never, TCatalog, TRegistry>({
    id,
    version: opts?.version ?? 1,
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.trigger !== undefined ? { trigger: sortJsonKeysDeep(cloneJson(opts.trigger)) } : {}),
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
}): BodyBuilder<never, TCatalog, TRegistry> {
  return new BodyBuilder<never, TCatalog, TRegistry>({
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
