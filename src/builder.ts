// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Fluent, type-checked workflow builder that compiles code to canonical
 * `*.runrail.json` contracts (FlowDefinition) with stable node IDs,
 * deterministic JSON ordering, compile-time port / schema / ownerAnswer
 * inference, and in-memory static validation.
 *
 * Pure and browser-safe: zero `node:` imports and zero `Buffer` usage.
 */

import { canonicalJson, computeDocumentDigest } from "./digest.ts";
import { isProtocol, type AnyProtocol, type Protocol, type ProtocolSchemaId } from "./protocol.ts";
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

export interface NodeMeta<
  TSchemaId extends string = string,
  TSource extends "await" | "other" = "other",
> {
  readonly schemaId: TSchemaId;
  readonly source: TSource;
}

export type EmptyNodeMap = Record<never, NodeMeta>;
type NodeIdsOf<TNodeMap extends Record<string, NodeMeta>> = keyof TNodeMap & string;
type AddNode<
  TNodeMap extends Record<string, NodeMeta>,
  Id extends string,
  TSchemaId extends string,
  TSource extends "await" | "other" = "other",
> = TNodeMap & { readonly [K in Id]: NodeMeta<TSchemaId, TSource> };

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

type PortOf<D> = D extends { readonly inputs: readonly (infer P)[] } ? P : never;
type ExtractPortName<P> = P extends { readonly name: infer N extends string } ? N : never;
type PortNameOf<D> = ExtractPortName<PortOf<D>>;

type OutputSchemaOf<TCatalog, TRegistry, K extends string> =
  DescriptorFor<TCatalog, TRegistry, K> extends { readonly output: { readonly schemaId: infer S extends string } }
    ? S
    : string;

type PortByName<D, N extends string> = Extract<PortOf<D>, { readonly name: N }>;
type PortSchemaOf<P> = P extends { readonly schemaId: infer S extends string } ? S : string;
type PortOwnerAnswerOf<P> = P extends { readonly ownerAnswer?: true }
  ? true extends P["ownerAnswer"]
    ? true
    : false
  : false;

type SchemaCompatible<TNodeSchema extends string, TPortSchema extends string> =
  string extends TPortSchema
    ? true
    : string extends TNodeSchema
      ? true
      : TNodeSchema extends TPortSchema
        ? true
        : false;

type MatchingNodeIds<
  TNodeMap extends Record<string, NodeMeta>,
  TPortSchema extends string,
  TOwnerAnswer extends boolean,
> = {
  [Id in NodeIdsOf<TNodeMap>]: (TOwnerAnswer extends true
    ? TNodeMap[Id]["source"] extends "await"
      ? true
      : false
    : true) extends true
    ? SchemaCompatible<TNodeMap[Id]["schemaId"], TPortSchema> extends true
      ? Id
      : never
    : never;
}[NodeIdsOf<TNodeMap>];

/**
 * Infers exact `toPort` keys and compatible source node IDs for `.host()`:
 * - Rejects misspelled `toPort` names when descriptor inputs carry literal names.
 * - Rejects schema mismatches when both source node and target port carry literal `schemaId`s.
 * - Rejects non-`await` sources on `ownerAnswer: true` ports at compile time.
 * - Rejects any input keys on zero-input hosts (`Record<string, never>`).
 * - Falls back cleanly to `Record<NodeIdsOf<TNodeMap>, ...>` for dynamic registries.
 */
export type HostInputsFor<
  TCatalog,
  TRegistry,
  K extends string,
  TNodeMap extends Record<string, NodeMeta>,
> =
  DescriptorFor<TCatalog, TRegistry, K> extends infer D
    ? [D] extends [undefined]
      ? Record<string, NodeIdsOf<TNodeMap>>
      : string extends PortNameOf<D>
        ? Record<string, NodeIdsOf<TNodeMap>>
        : [PortNameOf<D>] extends [never]
          ? Record<string, never>
          : {
              [P in PortNameOf<D>]?: MatchingNodeIds<
                TNodeMap,
                PortSchemaOf<PortByName<D, P>>,
                PortOwnerAnswerOf<PortByName<D, P>>
              >;
            }
    : Record<string, NodeIdsOf<TNodeMap>>;

type SchemaArgToId<TArg> = TArg extends AnyProtocol
  ? ProtocolSchemaId<TArg>
  : TArg extends string
    ? TArg
    : string;

export interface HostStepOptions<
  TNodes extends string,
  TInputs extends Record<string, string | undefined> = Record<string, TNodes>,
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

export interface ExprStepOptions<
  TNodes extends string,
  TProtocol extends AnyProtocol | undefined = undefined,
  TSchemaId extends string = string,
> {
  inputs?: Record<string, TNodes>;
  protocol?: TProtocol;
  schemaId?: TSchemaId;
  cardinality?: Cardinality;
  ready?: JsonLogicExpr;
  after?: readonly TNodes[];
}

export type AwaitStepOptions<
  TNodes extends string,
  TProtocol extends AnyProtocol | undefined = undefined,
  TSchemaId extends string = string,
> = (
  | { protocol: TProtocol; schemaId?: never }
  | { schemaId: TSchemaId; protocol?: never }
) & {
  awaiting?: string;
  context?: Record<string, TNodes>;
  /** Optional non-context incoming edges (for example a `ready` guard input). */
  inputs?: Record<string, TNodes>;
  ready?: JsonLogicExpr;
  after?: readonly TNodes[];
};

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
    | ((b: BodyBuilder<EmptyNodeMap, TCatalog, TRegistry>) => { build(): BodyFlow });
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
    | ((b: BodyBuilder<EmptyNodeMap, TCatalog, TRegistry>) => { build(): BodyFlow });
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
    | ((b: BodyBuilder<EmptyNodeMap, TCatalog, TRegistry>) => { build(): BodyFlow }),
  catalog?: Catalog,
  registry?: Record<string, ExecutorDescriptor>,
): BodyFlow {
  if (typeof body !== "function") return cloneJson(body);
  const sub = new BodyBuilder<EmptyNodeMap, TCatalog, TRegistry>({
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
  TNodeMap extends Record<string, NodeMeta> = EmptyNodeMap,
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
> {
  protected readonly state: GraphState;

  constructor(state: GraphState) {
    this.state = state;
  }

  param<const Id extends string, const TSchema extends string | AnyProtocol>(
    id: Id,
    name: string,
    schemaOrProtocol: TSchema,
    opts?: { cardinality?: Cardinality; after?: readonly NodeIdsOf<TNodeMap>[] },
  ): BodyBuilder<AddNode<TNodeMap, Id, SchemaArgToId<TSchema>>, TCatalog, TRegistry> {
    const schemaId: string = isProtocol(schemaOrProtocol) ? schemaOrProtocol.schemaId : (schemaOrProtocol as string);
    const cardinality =
      opts?.cardinality ?? (isProtocol(schemaOrProtocol) && schemaOrProtocol.cardinality !== "One" ? schemaOrProtocol.cardinality : undefined);
    const node: ParamNodeDef = { type: "param", id, name, schemaId };
    if (cardinality !== undefined) node.cardinality = cardinality;
    if (opts?.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    return this as unknown as BodyBuilder<AddNode<TNodeMap, Id, SchemaArgToId<TSchema>>, TCatalog, TRegistry>;
  }

  host<const Id extends string, K extends KindOf<TCatalog, TRegistry>>(
    id: Id,
    kind: K,
    opts?: HostStepOptions<NodeIdsOf<TNodeMap>, HostInputsFor<TCatalog, TRegistry, K, TNodeMap>>,
  ): BodyBuilder<AddNode<TNodeMap, Id, OutputSchemaOf<TCatalog, TRegistry, K>>, TCatalog, TRegistry> {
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
    return this as unknown as BodyBuilder<
      AddNode<TNodeMap, Id, OutputSchemaOf<TCatalog, TRegistry, K>>,
      TCatalog,
      TRegistry
    >;
  }

  expr<
    const Id extends string,
    TProtocol extends AnyProtocol | undefined = undefined,
    const TSchemaId extends string = string,
  >(
    id: Id,
    expr: JsonLogicExpr,
    opts?: ExprStepOptions<NodeIdsOf<TNodeMap>, TProtocol, TSchemaId>,
  ): BodyBuilder<
    AddNode<TNodeMap, Id, TProtocol extends AnyProtocol ? ProtocolSchemaId<TProtocol> : TSchemaId>,
    TCatalog,
    TRegistry
  > {
    const node: ExprNodeDef = { type: "expr", id, expr: cloneJson(expr) };
    if (opts?.inputs) {
      const keys = sortUniqueStrings(Object.keys(opts.inputs));
      if (keys.length > 0) node.inputs = keys;
    }
    const schemaId = opts?.protocol ? opts.protocol.schemaId : opts?.schemaId;
    const cardinality =
      opts?.cardinality ?? (opts?.protocol && opts.protocol.cardinality !== "One" ? opts.protocol.cardinality : undefined);
    if (schemaId !== undefined) node.schemaId = schemaId;
    if (cardinality !== undefined) node.cardinality = cardinality;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs);
    return this as unknown as BodyBuilder<
      AddNode<TNodeMap, Id, TProtocol extends AnyProtocol ? ProtocolSchemaId<TProtocol> : TSchemaId>,
      TCatalog,
      TRegistry
    >;
  }

  forEach<const Id extends string>(
    id: Id,
    opts: ForEachStepOptions<NodeIdsOf<TNodeMap>, TCatalog, TRegistry>,
  ): BodyBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry> {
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
    return this as unknown as BodyBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry>;
  }

  repeat<const Id extends string>(
    id: Id,
    opts: RepeatStepOptions<NodeIdsOf<TNodeMap>, TCatalog, TRegistry>,
  ): BodyBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry> {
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
    return this as unknown as BodyBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry>;
  }

  call<const Id extends string>(
    id: Id,
    subflow: string,
    opts?: CallStepOptions<NodeIdsOf<TNodeMap>>,
  ): BodyBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry> {
    const node: CallNodeDef = { type: "call", id, flow: subflow };
    if (opts?.output !== undefined) node.output = opts.output;
    if (opts?.pin !== undefined) node.pin = opts.pin;
    if (opts?.onError !== undefined) node.onError = opts.onError;
    if (opts?.ready !== undefined) node.ready = cloneJson(opts.ready);
    if (opts?.after && opts.after.length > 0) node.after = sortUniqueStrings(opts.after);
    this.state.nodes.push(node);
    pushInputEdges(this.state.edges, id, opts?.inputs);
    return this as unknown as BodyBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry>;
  }

  edge(from: NodeIdsOf<TNodeMap>, to: NodeIdsOf<TNodeMap>, toPort: string): this {
    this.state.edges.push({ from, to, toPort });
    return this;
  }

  target(...ids: NodeIdsOf<TNodeMap>[]): this {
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
  TNodeMap extends Record<string, NodeMeta> = EmptyNodeMap,
  TCatalog extends Catalog | undefined = undefined,
  TRegistry extends Record<string, ExecutorDescriptor> | undefined = undefined,
> {
  private readonly body: BodyBuilder<TNodeMap, TCatalog, TRegistry>;
  private readonly state: GraphState;

  constructor(state: GraphState) {
    this.state = state;
    this.body = new BodyBuilder<TNodeMap, TCatalog, TRegistry>(state);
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

  env(
    name: string,
    type: "Secret" | Protocol<"Secret@1", any, boolean, Cardinality, boolean>,
    opts?: Omit<ParamSpec, "name" | "type" | "default"> & { default?: never },
  ): this;
  env(name: string, type: Exclude<ParamType, "Secret">, opts?: Omit<ParamSpec, "name" | "type">): this;
  env(
    name: string,
    type: ParamType | Protocol<"Secret@1", any, boolean, Cardinality, boolean>,
    opts?: Omit<ParamSpec, "name" | "type">,
  ): this {
    const resolvedType: ParamType = isProtocol(type) ? "Secret" : type;
    const spec: ParamSpec = { name, type: resolvedType };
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

  param<const Id extends string, const TSchema extends string | AnyProtocol>(
    id: Id,
    name: string,
    schemaOrProtocol: TSchema,
    opts?: { cardinality?: Cardinality; after?: readonly NodeIdsOf<TNodeMap>[] },
  ): FlowBuilder<AddNode<TNodeMap, Id, SchemaArgToId<TSchema>>, TCatalog, TRegistry> {
    this.body.param(id, name, schemaOrProtocol, opts);
    return this as unknown as FlowBuilder<AddNode<TNodeMap, Id, SchemaArgToId<TSchema>>, TCatalog, TRegistry>;
  }

  host<const Id extends string, K extends KindOf<TCatalog, TRegistry>>(
    id: Id,
    kind: K,
    opts?: HostStepOptions<NodeIdsOf<TNodeMap>, HostInputsFor<TCatalog, TRegistry, K, TNodeMap>>,
  ): FlowBuilder<AddNode<TNodeMap, Id, OutputSchemaOf<TCatalog, TRegistry, K>>, TCatalog, TRegistry> {
    this.body.host(id, kind, opts);
    return this as unknown as FlowBuilder<
      AddNode<TNodeMap, Id, OutputSchemaOf<TCatalog, TRegistry, K>>,
      TCatalog,
      TRegistry
    >;
  }

  expr<
    const Id extends string,
    TProtocol extends AnyProtocol | undefined = undefined,
    const TSchemaId extends string = string,
  >(
    id: Id,
    expr: JsonLogicExpr,
    opts?: ExprStepOptions<NodeIdsOf<TNodeMap>, TProtocol, TSchemaId>,
  ): FlowBuilder<
    AddNode<TNodeMap, Id, TProtocol extends AnyProtocol ? ProtocolSchemaId<TProtocol> : TSchemaId>,
    TCatalog,
    TRegistry
  > {
    this.body.expr(id, expr, opts);
    return this as unknown as FlowBuilder<
      AddNode<TNodeMap, Id, TProtocol extends AnyProtocol ? ProtocolSchemaId<TProtocol> : TSchemaId>,
      TCatalog,
      TRegistry
    >;
  }

  await<
    const Id extends string,
    TProtocol extends AnyProtocol | undefined = undefined,
    const TSchemaId extends string = string,
  >(
    id: Id,
    opts: AwaitStepOptions<NodeIdsOf<TNodeMap>, TProtocol, TSchemaId>,
  ): FlowBuilder<
    AddNode<TNodeMap, Id, TProtocol extends AnyProtocol ? ProtocolSchemaId<TProtocol> : TSchemaId, "await">,
    TCatalog,
    TRegistry
  > {
    const schemaId: string = opts.protocol ? opts.protocol.schemaId : (opts.schemaId ?? "");
    const node: AwaitNodeDef = { type: "await", id, schemaId };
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
    return this as unknown as FlowBuilder<
      AddNode<TNodeMap, Id, TProtocol extends AnyProtocol ? ProtocolSchemaId<TProtocol> : TSchemaId, "await">,
      TCatalog,
      TRegistry
    >;
  }

  forEach<const Id extends string>(
    id: Id,
    opts: ForEachStepOptions<NodeIdsOf<TNodeMap>, TCatalog, TRegistry>,
  ): FlowBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry> {
    this.body.forEach(id, opts);
    return this as unknown as FlowBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry>;
  }

  repeat<const Id extends string>(
    id: Id,
    opts: RepeatStepOptions<NodeIdsOf<TNodeMap>, TCatalog, TRegistry>,
  ): FlowBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry> {
    this.body.repeat(id, opts);
    return this as unknown as FlowBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry>;
  }

  call<const Id extends string>(
    id: Id,
    subflow: string,
    opts?: CallStepOptions<NodeIdsOf<TNodeMap>>,
  ): FlowBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry> {
    this.body.call(id, subflow, opts);
    return this as unknown as FlowBuilder<AddNode<TNodeMap, Id, string>, TCatalog, TRegistry>;
  }

  edge(from: NodeIdsOf<TNodeMap>, to: NodeIdsOf<TNodeMap>, toPort: string): this {
    this.body.edge(from, to, toPort);
    return this;
  }

  target(...ids: NodeIdsOf<TNodeMap>[]): this {
    this.body.target(...ids);
    return this;
  }

  output(name: string, nodeId: NodeIdsOf<TNodeMap>): this {
    this.state.outputs[name] = nodeId;
    return this;
  }

  deliver(nodeId: NodeIdsOf<TNodeMap>, opts?: { expect?: JsonLogicExpr; because?: string }): this {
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
): FlowBuilder<EmptyNodeMap, TCatalog, TRegistry> {
  return new FlowBuilder<EmptyNodeMap, TCatalog, TRegistry>({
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
}): BodyBuilder<EmptyNodeMap, TCatalog, TRegistry> {
  return new BodyBuilder<EmptyNodeMap, TCatalog, TRegistry>({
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
