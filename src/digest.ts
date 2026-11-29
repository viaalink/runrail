import { createHash } from "node:crypto";
import type { BodyFlow, FlowDefinition, JsonValue, NodeDef } from "./types.ts";

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Deterministic RFC 8785 (JCS) canonical JSON serialization:
 * - No insignificant whitespace
 * - Object keys sorted by UTF-16 code unit order
 * - `-0` normalized to `0`; non-finite numbers rejected
 * Identical across TypeScript, Kotlin, Go, and Python runtimes.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("RFC 8785 JCS forbids NaN and Infinity");
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort(cmp);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Digest(value: unknown): string {
  const input = typeof value === "string" ? value : canonicalJson(value);
  const hash = createHash("sha256").update(input, "utf8").digest("hex");
  return `sha256:${hash}`;
}

/** JCS-hashed value digest (quotes strings via JCS so values hash unambiguously). */
export function sha256ValueDigest(value: unknown): string {
  const hash = createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
  return `sha256:${hash}`;
}

function canonicalBody(body: BodyFlow): BodyFlow {
  return {
    nodes: [...body.nodes].map(canonicalNode).sort((a, b) => cmp(a.id, b.id)),
    edges: [...body.edges].sort(
      (a, b) => cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.toPort, b.toPort),
    ),
    targets: [...body.targets].sort(cmp),
  };
}

function canonicalNode(node: NodeDef): NodeDef {
  if (node.type === "forEach") {
    return { ...node, body: canonicalBody(node.body) };
  }
  if (node.type === "repeat") {
    return { ...node, body: canonicalBody(node.body) };
  }
  return node;
}

/**
 * Computes per-node recursive Merkle shapes matching Kotlin Shapes.of(definition).
 */
export function computeNodeShapes(flow: FlowDefinition): Record<string, string> {
  const byId = new Map<string, NodeDef>(flow.nodes.map((n) => [n.id, n]));
  const feeders = new Map<string, Array<{ from: string; toPort: string }>>();
  for (const n of flow.nodes) {
    feeders.set(
      n.id,
      flow.edges
        .filter((e) => e.to === n.id)
        .map((e) => ({ from: e.from, toPort: e.toPort }))
        .sort((a, b) => cmp(a.from, b.from) || cmp(a.toPort, b.toPort)),
    );
  }
  const out: Record<string, string> = {};
  const open = new Set<string>();

  const shape = (id: string): string => {
    if (out[id]) return out[id]!;
    const node = byId.get(id);
    if (!node) return sha256Digest(`missing:${id}`);
    if (open.has(id)) return sha256Digest(`cycle:${id}`);
    open.add(id);
    const own = canonicalJson(canonicalNode(node));
    const up = (feeders.get(id) ?? []).map((f) => `${f.toPort}<-${shape(f.from)}`).join(",");
    const order = [...(node.after ?? [])].sort(cmp).map((dep) => `after<-${shape(dep)}`).join(",");
    open.delete(id);
    const res = sha256Digest(order ? `${own}|${up}|${order}` : `${own}|${up}`);
    out[id] = res;
    return res;
  };

  for (const n of flow.nodes) shape(n.id);
  return out;
}

function reachableCallsIn(flow: BodyFlow): Set<string> {
  const byId = new Map<string, NodeDef>(flow.nodes.map((n) => [n.id, n]));
  const preds = new Map<string, string[]>();
  for (const n of flow.nodes) preds.set(n.id, [...(n.after ?? [])]);
  for (const e of flow.edges) {
    const arr = preds.get(e.to) ?? [];
    arr.push(e.from);
    preds.set(e.to, arr);
  }
  const seen = new Set<string>();
  const q = [...flow.targets];
  while (q.length > 0) {
    const id = q.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const p of preds.get(id) ?? []) q.push(p);
  }
  const calls = new Set<string>();
  for (const id of seen) {
    const n = byId.get(id);
    if (!n) continue;
    if (n.type === "call") calls.add(n.flow);
    else if (n.type === "forEach" || n.type === "repeat") {
      for (const c of reachableCallsIn(n.body)) calls.add(c);
    }
  }
  return calls;
}

/**
 * Recursive Merkle Shapes.document matching Kotlin Shapes.kt:
 * Includes id, sorted target shapes, recursively resolved called subflows, deliver, outputs, required env.
 * Explicitly EXCLUDES layout, version, trigger, description, and unreachable draft nodes.
 */
export function computeDocumentDigest(
  flow: FlowDefinition,
  subflows?: Record<string, FlowDefinition>,
  open = new Set<string>(),
): string {
  const shapes = computeNodeShapes(flow);
  const targetsPart = [...flow.targets]
    .sort(cmp)
    .map((t) => `${t}=${shapes[t] ?? sha256Digest(`missing:${t}`)}`)
    .join(",");

  const callsPart = [...reachableCallsIn(flow)]
    .sort(cmp)
    .map((name) => {
      if (open.has(name)) return `${name}=${sha256Digest(`cycle:${name}`)}`;
      const callee = subflows?.[name];
      const nextOpen = new Set(open);
      nextOpen.add(name);
      const d = callee
        ? computeDocumentDigest(callee, subflows, nextOpen)
        : sha256Digest(`missing:${name}`);
      return `${name}=${d}`;
    })
    .join(",");

  const deliverStr = [...(flow.deliver ?? [])]
    .sort((a, b) => cmp(a.node, b.node))
    .map((d) => `${d.node}:${d.expect !== undefined ? canonicalJson(d.expect) : ""}:${d.because ?? ""}`)
    .join(",");
  const deliverPart = deliverStr ? `|deliver:${deliverStr}` : "";

  const outputsEntries = Object.entries(flow.outputs ?? {}).sort(([a], [b]) => cmp(a, b));
  const outputsPart = outputsEntries.length
    ? `|outputs:${outputsEntries.map(([k, v]) => `${k}=${v}`).join(",")}`
    : "";

  const reqEnv = (flow.env ?? [])
    .filter((e) => e.required === true)
    .map((e) => e.name)
    .sort(cmp)
    .join(",");
  const envPart = reqEnv ? `|env:${reqEnv}` : "";

  return sha256Digest(`document|${flow.id}|${targetsPart}|${callsPart}${deliverPart}${outputsPart}${envPart}`);
}

export function redactValue(value: JsonValue, secretValues: Set<string>): JsonValue {
  if (secretValues.size === 0) return value;
  if (typeof value === "string") {
    return secretValues.has(value) ? "[REDACTED:Secret]" : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secretValues));
  }
  if (value && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, secretValues);
    }
    return out;
  }
  return value;
}
