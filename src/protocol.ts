// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Reusable typed data contracts (`protocol`) and typed step components (`flowable`).
 *
 * Brings the Python `Protocol` + `Flowable` authoring model into TypeScript and
 * JavaScript with zero runtime dependencies and full compile-time type safety:
 *
 * - Define each data contract once with `protocol<T>("Schema@1")` and import it
 *   wherever steps share that payload.
 * - Define each step once with `flowable("kind", { trust, inputs, output, run })`
 *   so `run()` receives real typed inputs and type-checks its return value.
 * - Compose a catalog with `createCatalog([stepA, stepB])` and wire flows with
 *   `defineFlow()`, catching wrong kinds, misspelled ports, schema mismatches,
 *   and forged `ownerAnswer` edges at TypeScript compile time.
 *
 * Pure and browser-safe: zero `node:` imports and zero `Buffer` usage.
 */

import type {
  Cardinality,
  CatalogEntry,
  ExecutorDescriptor,
  HostExecutor,
  JsonValue,
  PortSpec,
  TrustTier,
} from "./types.ts";

export interface ProtocolOptions<TValue, TOwnerAnswer extends boolean = false> {
  /** Mark this protocol as a human-approval decision payload (`ownerAnswer: true`). */
  ownerAnswer?: TOwnerAnswer;
  description?: string;
  /** ADR-0018: Dot-separated field paths (e.g. "accessToken", "person.email") to redact in traces and suspensions. */
  redact?: readonly string[];
  /** Optional runtime validator/parser (works with plain guards or Zod/Valibot `.parse`). */
  validate?: (value: unknown) => TValue;
}

export type RedactionPathFor<TValue> = TValue extends Record<string, unknown>
  ? (keyof TValue & string) | (string & {})
  : string;

export interface Protocol<
  TSchemaId extends string = string,
  TValue = JsonValue,
  TOptional extends boolean = false,
  TCardinality extends Cardinality = "One",
  TOwnerAnswer extends boolean = false,
> {
  readonly __brand: "RunrailProtocol";
  readonly schemaId: TSchemaId;
  readonly isOptional: TOptional;
  readonly cardinality: TCardinality;
  readonly isOwnerAnswer: TOwnerAnswer;
  readonly redactPaths: readonly string[];
  readonly description?: string;
  readonly validate?: (value: unknown) => TValue;
  /** Phantom type carrier (undefined at runtime). */
  readonly __type?: TValue;

  /** Refine the compile-time TypeScript payload type without losing literal schemaId or ownerAnswer inference. */
  type<TNext>(): Protocol<TSchemaId, TNext, TOptional, TCardinality, TOwnerAnswer>;
  /** ADR-0018: Return a derived Protocol declaring field paths to redact in traces and suspensions. */
  redact(...paths: readonly RedactionPathFor<TValue>[]): Protocol<TSchemaId, TValue, TOptional, TCardinality, TOwnerAnswer>;
  /** Return a derived Protocol marking an input port as optional. */
  optional(): Protocol<TSchemaId, TValue, true, TCardinality, TOwnerAnswer>;
  /** Return a derived Protocol representing a list (`cardinality: "Many"`). */
  many(): Protocol<TSchemaId, TValue[], TOptional, "Many", TOwnerAnswer>;
  /** Convert into a spec-compliant PortSpec for an ExecutorDescriptor. */
  toPortSpec(name: string): PortSpec;
}

export type AnyProtocol = Protocol<string, any, boolean, Cardinality, boolean>;

export type ProtocolValue<P> = P extends Protocol<string, infer V, boolean, Cardinality, boolean> ? V : JsonValue;
export type ProtocolSchemaId<P> = P extends Protocol<infer S, any, boolean, Cardinality, boolean> ? S : string;
export type ProtocolIsOptional<P> = P extends Protocol<string, any, infer O, Cardinality, boolean> ? O : false;
export type ProtocolIsOwnerAnswer<P> = P extends Protocol<string, any, boolean, Cardinality, infer A> ? A : false;
export type ProtocolCardinality<P> = P extends Protocol<string, any, boolean, infer C, boolean> ? C : "One";

function normalizeRedactPaths(paths?: readonly string[]): readonly string[] {
  if (!paths || paths.length === 0) return Object.freeze([]);
  return Object.freeze([...new Set(paths.filter((p) => p.length > 0))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
}

function buildProtocol<
  TSchemaId extends string,
  TValue,
  TOptional extends boolean,
  TCardinality extends Cardinality,
  TOwnerAnswer extends boolean,
>(cfg: {
  schemaId: TSchemaId;
  isOptional: TOptional;
  cardinality: TCardinality;
  isOwnerAnswer: TOwnerAnswer;
  redactPaths: readonly string[];
  description?: string;
  validate?: (value: unknown) => TValue;
}): Protocol<TSchemaId, TValue, TOptional, TCardinality, TOwnerAnswer> {
  const proto: Protocol<TSchemaId, TValue, TOptional, TCardinality, TOwnerAnswer> = {
    __brand: "RunrailProtocol",
    schemaId: cfg.schemaId,
    isOptional: cfg.isOptional,
    cardinality: cfg.cardinality,
    isOwnerAnswer: cfg.isOwnerAnswer,
    redactPaths: cfg.redactPaths,
    ...(cfg.description !== undefined ? { description: cfg.description } : {}),
    ...(cfg.validate !== undefined ? { validate: cfg.validate } : {}),
    type<TNext>() {
      return proto as unknown as Protocol<TSchemaId, TNext, TOptional, TCardinality, TOwnerAnswer>;
    },
    redact(...paths: readonly RedactionPathFor<TValue>[]) {
      return buildProtocol<TSchemaId, TValue, TOptional, TCardinality, TOwnerAnswer>({
        ...cfg,
        redactPaths: normalizeRedactPaths([...cfg.redactPaths, ...paths]),
      });
    },
    optional() {
      return buildProtocol<TSchemaId, TValue, true, TCardinality, TOwnerAnswer>({
        ...cfg,
        isOptional: true,
      });
    },
    many() {
      const itemValidate = cfg.validate;
      const manyValidate = itemValidate
        ? (raw: unknown): TValue[] => {
            if (!Array.isArray(raw)) {
              throw new Error(`Protocol ${cfg.schemaId} (Many) expected an array.`);
            }
            return raw.map((item) => itemValidate(item));
          }
        : undefined;
      return buildProtocol<TSchemaId, TValue[], TOptional, "Many", TOwnerAnswer>({
        schemaId: cfg.schemaId,
        isOptional: cfg.isOptional,
        cardinality: "Many",
        isOwnerAnswer: cfg.isOwnerAnswer,
        redactPaths: cfg.redactPaths,
        ...(cfg.description !== undefined ? { description: cfg.description } : {}),
        ...(manyValidate !== undefined ? { validate: manyValidate } : {}),
      });
    },
    toPortSpec(name: string): PortSpec {
      const spec: PortSpec = { name, schemaId: cfg.schemaId };
      if (cfg.isOptional) spec.optional = true;
      if (cfg.cardinality !== "One") spec.cardinality = cfg.cardinality;
      if (cfg.isOwnerAnswer) spec.ownerAnswer = true;
      if (cfg.redactPaths.length > 0) spec.redact = [...cfg.redactPaths];
      return spec;
    },
  };
  return Object.freeze(proto);
}

/**
 * Define a reusable, strongly-typed data contract shared across flowables and
 * flow definitions. Compiles to `schemaId`, `optional`, `cardinality`,
 * `ownerAnswer`, and `redact` on `*.runrail.json` / registry port specs.
 *
 * Usage:
 * - Compile-time type only: `const Check = protocol("Check@1").type<{ ok: boolean }>();`
 * - Field-level redaction: `const Token = protocol("Token@1").type<{ accessToken: string }>().redact("accessToken");`
 * - With runtime validator: `const Check = protocol("Check@1", { validate: parseCheck });`
 * - Plain JavaScript: `const Check = protocol("Check@1");`
 */
export function protocol<
  const TSchemaId extends string,
  TValue = JsonValue,
  const TOwnerAnswer extends boolean = false,
>(
  schemaId: TSchemaId,
  opts?: ProtocolOptions<TValue, TOwnerAnswer>,
): Protocol<TSchemaId, TValue, false, "One", TOwnerAnswer> {
  return buildProtocol<TSchemaId, TValue, false, "One", TOwnerAnswer>({
    schemaId,
    isOptional: false,
    cardinality: "One",
    isOwnerAnswer: (opts?.ownerAnswer ?? false) as TOwnerAnswer,
    redactPaths: normalizeRedactPaths(opts?.redact),
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.validate !== undefined ? { validate: opts.validate } : {}),
  });
}

/**
 * Built-in high-entropy secret string protocol (`Secret@1`).
 * Works in `defineFlow().env("apiKey", Secret)`, `.param("key", "apiKey", Secret)`,
 * and `flowable()` inputs/outputs to redact values across traces and suspensions.
 */
export const Secret = protocol("Secret@1").type<string>();

export function isProtocol(value: unknown): value is AnyProtocol {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "RunrailProtocol"
  );
}

export type FlowableInputMap = Record<string, AnyProtocol>;

type RequiredInputKeys<TInputs extends FlowableInputMap> = {
  [K in keyof TInputs]: ProtocolIsOptional<TInputs[K]> extends true ? never : K;
}[keyof TInputs];

type OptionalInputKeys<TInputs extends FlowableInputMap> = {
  [K in keyof TInputs]: ProtocolIsOptional<TInputs[K]> extends true ? K : never;
}[keyof TInputs];

export type FlowableInputs<TInputs extends FlowableInputMap | undefined> =
  TInputs extends FlowableInputMap
    ? { [K in RequiredInputKeys<TInputs>]: ProtocolValue<TInputs[K]> } & {
        [K in OptionalInputKeys<TInputs>]?: ProtocolValue<TInputs[K]>;
      }
    : Record<string, never>;

export type FlowableContext = Omit<Parameters<HostExecutor>[0], "inputs">;

export interface FlowableDefinition<
  TInputs extends FlowableInputMap | undefined,
  TOutput extends AnyProtocol,
> {
  trust?: TrustTier;
  idempotent?: boolean;
  version?: string;
  description?: string;
  inputs?: TInputs;
  output: TOutput;
  run: (
    inputs: FlowableInputs<TInputs>,
    ctx: FlowableContext,
  ) => ProtocolValue<TOutput> | Promise<ProtocolValue<TOutput>>;
}

type TypedPortSpec<TName extends string, P extends AnyProtocol> = {
  readonly name: TName;
  readonly schemaId: ProtocolSchemaId<P>;
  readonly optional?: ProtocolIsOptional<P>;
  readonly cardinality?: ProtocolCardinality<P>;
  readonly ownerAnswer?: ProtocolIsOwnerAnswer<P>;
  readonly redact?: readonly string[];
};

type DescriptorInputsFor<TInputs extends FlowableInputMap | undefined> =
  TInputs extends FlowableInputMap
    ? keyof TInputs extends never
      ? readonly []
      : readonly ({ [K in keyof TInputs & string]: TypedPortSpec<K, TInputs[K]> }[keyof TInputs & string])[]
    : readonly [];

export interface FlowableDescriptor<
  TKind extends string,
  TInputs extends FlowableInputMap | undefined,
  TOutput extends AnyProtocol,
> extends ExecutorDescriptor {
  readonly kind: TKind;
  readonly inputs: DescriptorInputsFor<TInputs>;
  readonly output: TypedPortSpec<"out", TOutput>;
}

export interface Flowable<
  TKind extends string = string,
  TInputs extends FlowableInputMap | undefined = FlowableInputMap | undefined,
  TOutput extends AnyProtocol = AnyProtocol,
> extends CatalogEntry {
  readonly __brand: "RunrailFlowable";
  readonly kind: TKind;
  readonly inputProtocols: TInputs;
  readonly outputProtocol: TOutput;
  readonly descriptor: FlowableDescriptor<TKind, TInputs, TOutput>;
  readonly execute: HostExecutor;
}

export type AnyFlowable = Flowable<string, any, AnyProtocol>;

export type CatalogFromFlowables<T extends readonly AnyFlowable[]> = {
  [F in T[number] as F["kind"]]: F;
};

/**
 * Define a reusable, typed Runrail flowable step that compiles directly to a
 * spec-compliant `CatalogEntry` (`descriptor` + `execute`).
 */
export function flowable<
  const TKind extends string,
  const TInputs extends FlowableInputMap | undefined = undefined,
  const TOutput extends AnyProtocol = AnyProtocol,
>(
  kind: TKind,
  def: FlowableDefinition<TInputs, TOutput>,
): Flowable<TKind, TInputs, TOutput> {
  const inputEntries = def.inputs ? Object.entries(def.inputs) : [];
  const inputSpecs: PortSpec[] = inputEntries.map(([name, proto]) => proto.toPortSpec(name));
  const outputSpec: PortSpec = def.output.toPortSpec("out");

  const descriptor: ExecutorDescriptor = {
    kind,
    ...(def.description !== undefined ? { description: def.description } : {}),
    ...(def.trust !== undefined ? { trust: def.trust } : {}),
    ...(def.idempotent !== undefined ? { idempotent: def.idempotent } : {}),
    ...(def.version !== undefined ? { version: def.version } : {}),
    inputs: inputSpecs,
    output: outputSpec,
  };

  const execute: HostExecutor = async (ctx) => {
    const typedInputs: Record<string, unknown> = {};
    for (const [name, proto] of inputEntries) {
      const raw = ctx.inputs[name];
      if (raw === undefined) {
        if (!proto.isOptional) {
          throw new Error(`Flowable "${kind}" missing required input port "${name}".`);
        }
        continue;
      }
      typedInputs[name] = proto.validate ? proto.validate(raw) : raw;
    }
    const { inputs: _rawInputs, ...restCtx } = ctx;
    const rawOut = await def.run(typedInputs as FlowableInputs<TInputs>, restCtx);
    const checkedOut = def.output.validate ? def.output.validate(rawOut) : rawOut;
    return checkedOut as JsonValue;
  };

  return Object.freeze({
    __brand: "RunrailFlowable",
    kind,
    inputProtocols: def.inputs as TInputs,
    outputProtocol: def.output,
    descriptor: descriptor as FlowableDescriptor<TKind, TInputs, TOutput>,
    execute,
  });
}

export function isFlowable(value: unknown): value is AnyFlowable {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "RunrailFlowable"
  );
}
