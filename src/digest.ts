import { createHash } from "node:crypto";
import type { FlowDefinition, JsonValue } from "./types.ts";

/**
 * Deterministic RFC 8785 (JCS) canonical JSON serialization:
 * - No insignificant whitespace
 * - Object keys sorted by UTF-16 code unit order
 * - `-0` normalized to `0`
 * Identical across TypeScript, Kotlin, Go, and Python runtimes.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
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
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Digest(value: unknown): string {
  const hash = createHash("sha256").update(canonicalJson(value)).digest("hex");
  return `sha256:${hash}`;
}

/**
 * Computes Shapes.document digest ignoring purely visual fields (layout, description).
 */
export function computeDocumentDigest(flow: FlowDefinition): string {
  const semanticShape = {
    id: flow.id,
    version: flow.version,
    trigger: flow.trigger,
    env: flow.env,
    nodes: flow.nodes,
    edges: flow.edges,
    targets: flow.targets,
    outputs: flow.outputs,
    deliver: flow.deliver,
  };
  return sha256Digest(semanticShape);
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
