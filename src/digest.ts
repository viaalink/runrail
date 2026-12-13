// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { getCryptoAdapter, timingSafeEqualBytes, utf8Bytes } from "./crypto.ts";
import type { BodyFlow, FlowDefinition, JsonValue, NodeDef, Suspension } from "./types.ts";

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

export async function sha256Digest(value: unknown): Promise<string> {
  const input = typeof value === "string" ? value : canonicalJson(value);
  const hash = await getCryptoAdapter().sha256Hex(utf8Bytes(input));
  return `sha256:${hash}`;
}

/** JCS-hashed value digest (quotes strings via JCS so values hash unambiguously). */
export async function sha256ValueDigest(value: unknown): Promise<string> {
  const hash = await getCryptoAdapter().sha256Hex(utf8Bytes(canonicalJson(value)));
  return `sha256:${hash}`;
}

function canonicalBody(body: BodyFlow | undefined | null): BodyFlow {
  const nodes = Array.isArray(body?.nodes) ? body.nodes : [];
  const edges = Array.isArray(body?.edges) ? body.edges : [];
  const targets = Array.isArray(body?.targets) ? body.targets : [];
  return {
    nodes: [...nodes].map(canonicalNode).sort((a, b) => cmp(String(a?.id ?? ""), String(b?.id ?? ""))),
    edges: [...edges].sort(
      (a, b) =>
        cmp(String(a?.from ?? ""), String(b?.from ?? "")) ||
        cmp(String(a?.to ?? ""), String(b?.to ?? "")) ||
        cmp(String(a?.toPort ?? ""), String(b?.toPort ?? "")),
    ),
    targets: [...targets].sort((a, b) => cmp(String(a ?? ""), String(b ?? ""))),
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
export async function computeNodeShapes(flow: FlowDefinition): Promise<Record<string, string>> {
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

  const shape = async (id: string): Promise<string> => {
    if (out[id]) return out[id]!;
    const node = byId.get(id);
    if (!node) return sha256Digest(`missing:${id}`);
    if (open.has(id)) return sha256Digest(`cycle:${id}`);
    open.add(id);
    const own = canonicalJson(canonicalNode(node));
    const upParts: string[] = [];
    for (const f of feeders.get(id) ?? []) {
      upParts.push(`${f.toPort}<-${await shape(f.from)}`);
    }
    const up = upParts.join(",");
    const orderParts: string[] = [];
    for (const dep of (Array.isArray(node.after) ? [...node.after] : []).sort(cmp)) {
      orderParts.push(`after<-${await shape(dep)}`);
    }
    const order = orderParts.join(",");
    open.delete(id);
    const res = await sha256Digest(order ? `${own}|${up}|${order}` : `${own}|${up}`);
    out[id] = res;
    return res;
  };

  for (const n of flow.nodes) await shape(n.id);
  return out;
}

function reachableCallsIn(flow: BodyFlow & { outputs?: Record<string, string>; deliver?: Array<{ node: string }> }): Set<string> {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow?.edges) ? flow.edges : [];
  const targets = Array.isArray(flow?.targets) ? flow.targets : [];
  const byId = new Map<string, NodeDef>(nodes.map((n) => [n.id, n]));
  const preds = new Map<string, string[]>();
  for (const n of nodes) preds.set(n.id, Array.isArray(n.after) ? [...n.after] : []);
  for (const e of edges) {
    const arr = preds.get(e.to) ?? [];
    arr.push(e.from);
    preds.set(e.to, arr);
  }
  const seen = new Set<string>();
  const q = [
    ...targets,
    ...Object.values(flow?.outputs ?? {}),
    ...(Array.isArray(flow?.deliver) ? flow.deliver : []).map((d) => d.node),
  ];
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
 * Builds the canonical Merkle Shapes.document preimage string before SHA-256 hashing.
 * Includes id, sorted target shapes, recursively resolved called subflows, deliver, outputs,
 * required env names (|env:...), and Secret env param names (|secrets:..., RFC B).
 * Explicitly EXCLUDES layout, version, trigger, description, cosmetic env fields, and unreachable draft nodes.
 */
/**
 * Builds the canonical Merkle document preimage.
 * Precondition: identifier delimiter-freedom (`FlowName`, `NodeId`, `Name`) is enforced by Phase 1 `validateFlow()`.
 * Hosts SHOULD only compute/trust `documentDigest` on flows that pass Phase 1 validation.
 */
export async function computeDocumentPreimage(
  flow: FlowDefinition,
  subflows?: Record<string, FlowDefinition>,
  open = new Set<string>(),
): Promise<string> {
  const shapes = await computeNodeShapes(flow);
  const targetParts: string[] = [];
  for (const t of [...flow.targets].sort(cmp)) {
    targetParts.push(`${t}=${shapes[t] ?? (await sha256Digest(`missing:${t}`))}`);
  }
  const targetsPart = targetParts.join(",");

  const callParts: string[] = [];
  for (const name of [...reachableCallsIn(flow)].sort(cmp)) {
    if (open.has(name)) {
      callParts.push(`${name}=${await sha256Digest(`cycle:${name}`)}`);
      continue;
    }
    const callee = subflows?.[name];
    const nextOpen = new Set(open);
    nextOpen.add(name);
    const d = callee
      ? await computeDocumentDigest(callee, subflows, nextOpen)
      : await sha256Digest(`missing:${name}`);
    callParts.push(`${name}=${d}`);
  }
  const callsPart = callParts.join(",");

  // RFC D & RFC I: Both deliver and outputs include shape(nodeId) so nodes reachable only via
  // outputs or deliver are cryptographically pinned in documentDigest, and `because` is JCS-encoded
  // (a quoted, escaped JSON string) so delimiter characters cannot spoof suffixes.
  const deliverParts: string[] = [];
  for (const d of [...(flow.deliver ?? [])].sort((a, b) => cmp(a.node, b.node))) {
    const nodeShape = shapes[d.node] ?? (await sha256Digest(`missing:${d.node}`));
    deliverParts.push(
      `${d.node}=${nodeShape}:${d.expect !== undefined ? canonicalJson(d.expect) : ""}:${d.because !== undefined ? canonicalJson(d.because) : ""}`,
    );
  }
  const deliverStr = deliverParts.join(",");
  const deliverPart = deliverStr ? `|deliver:${deliverStr}` : "";

  const outputsEntries = Object.entries(flow.outputs ?? {}).sort(([a], [b]) => cmp(a, b));
  const outputParts: string[] = [];
  for (const [k, v] of outputsEntries) {
    outputParts.push(`${k}=${v}=${shapes[v] ?? (await sha256Digest(`missing:${v}`))}`);
  }
  const outputsPart = outputParts.length ? `|outputs:${outputParts.join(",")}` : "";

  const reqEnv = (flow.env ?? [])
    .filter((e) => e.required === true)
    .map((e) => e.name)
    .sort(cmp)
    .join(",");
  const envPart = reqEnv ? `|env:${reqEnv}` : "";

  // RFC B: Any ParamType.Secret env parameter (required or optional) is bound into documentDigest
  // so downgrading Secret -> Text invalidates saved Suspensions (document_digest_mismatch).
  // Omitted when empty so legacy flows without secrets keep byte-identical digests.
  const secretEnv = (flow.env ?? [])
    .filter((e) => e.type === "Secret")
    .map((e) => e.name)
    .sort(cmp)
    .join(",");
  const secretsPart = secretEnv ? `|secrets:${secretEnv}` : "";

  // High #10: Bind non-secret env default values into documentDigest so changing defaults changes digest.
  // Omitted when empty so legacy flows without defaults keep byte-identical digests.
  const defaultsStr = (flow.env ?? [])
    .filter((e) => e.default !== undefined && e.type !== "Secret")
    .sort((a, b) => cmp(a.name, b.name))
    .map((e) => `${e.name}=${canonicalJson(e.default)}`)
    .join(",");
  const defaultsPart = defaultsStr ? `|defaults:${defaultsStr}` : "";

  return `document|${flow.id}|${targetsPart}|${callsPart}${deliverPart}${outputsPart}${envPart}${secretsPart}${defaultsPart}`;
}

/** Critical #4: Computes canonical SHA-256 digest over a Suspension (excluding suspensionDigest & signature). */
export async function computeSuspensionDigest(
  suspension: Omit<Suspension, "suspensionDigest" | "signature"> & Partial<Pick<Suspension, "suspensionDigest" | "signature">>,
): Promise<string> {
  const clean: Record<string, unknown> = { ...suspension };
  delete clean["suspensionDigest"];
  delete clean["signature"];
  return sha256Digest(`suspension|${canonicalJson(clean)}`);
}

/** Critical #4: Computes HMAC-SHA256 signature over Suspension.suspensionDigest using a host secret. */
export async function signSuspensionHmac(suspensionDigest: string, secret: string | Uint8Array): Promise<string> {
  const keyBytes = typeof secret === "string" ? utf8Bytes(secret) : secret;
  const mac = await getCryptoAdapter().hmacSha256Hex(keyBytes, utf8Bytes(suspensionDigest));
  return `hmac-sha256:${mac}`;
}

/** Critical #4: Constant-time verification of an HMAC-SHA256 Suspension signature. */
export async function verifySuspensionHmac(
  suspensionDigest: string,
  signatureValue: string,
  secret: string | Uint8Array,
): Promise<boolean> {
  const expected = await signSuspensionHmac(suspensionDigest, secret);
  const a = utf8Bytes(expected);
  const b = utf8Bytes(signatureValue);
  return timingSafeEqualBytes(a, b);
}

/**
 * Recursive Merkle Shapes.document matching Kotlin Shapes.kt + RFC B (|secrets:):
 */
export async function computeDocumentDigest(
  flow: FlowDefinition,
  subflows?: Record<string, FlowDefinition>,
  open = new Set<string>(),
): Promise<string> {
  return sha256Digest(await computeDocumentPreimage(flow, subflows, open));
}

/**
 * RFC E: Redacts both exact secret strings and derived strings containing a secret substring
 * (for example "Bearer " + token or an error message quoting a token).
 */
export function redactString(text: string, secretValues: Set<string>): string {
  if (secretValues.size === 0 || text.length === 0) return text;
  let out = text;
  // Sort longest-first so shorter substrings cannot split longer secret matches.
  const ordered = [...secretValues].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED:Secret]");
    }
  }
  return out;
}

export function redactValue(value: JsonValue, secretValues: Set<string>): JsonValue {
  if (secretValues.size === 0) return value;
  if (typeof value === "string") {
    return redactString(value, secretValues);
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
