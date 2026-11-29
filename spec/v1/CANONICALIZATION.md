# Reflow v1 Canonicalization & Digest Specification (RFC 8785 / JCS)

Cross-language determinism across `reflow-ts`, `reflow-kt`, `reflow-py`, and `reflow-go` depends on every runtime computing **byte-identical SHA-256 digests** for flow documents, node outputs, and trace output summaries.

---

## 1. Normative Canonical Serialization: RFC 8785 (JCS)

All JSON values hashed by a Reflow runtime **MUST** be serialized according to **RFC 8785 — JSON Canonicalization Scheme (JCS)** over UTF-8 bytes:

1. **Whitespace:** Zero insignificant whitespace between tokens.
2. **Object Properties:** Keys MUST be sorted lexicographically by **UTF-16 code unit order** (matching RFC 8785 §3.2.3, JavaScript/TypeScript `Array.prototype.sort()`, Kotlin `Char` comparison, and standard JCS libraries in Python/Go). Properties with `undefined` values (in JS/TS) are omitted.
3. **Numbers:** Formatted per ECMAScript `Number.prototype.toString()` / IEEE 754 shortest round-trip representation (`-0` MUST normalize to `0`).
4. **Strings:** UTF-8 encoded, escaping only control characters (`U+0000`..`U+001F`), `"` (`\"`), and `\` (`\\`). Non-ASCII Unicode characters MUST NOT be `\uXXXX`-escaped unless required by RFC 8785 §3.2.2.2.
5. **Hash Format:** Lowercase hexadecimal SHA-256 prefixed with `sha256:`:
   ```
   ^sha256:[0-9a-f]{64}$
   ```

---

## 2. What Gets Hashed

| Digest Field | Hash Input | Notes |
|---|---|---|
| `documentDigest` (`Shapes.document`) | JCS of `{ id, version, trigger, env, nodes, edges, targets, outputs, deliver }` (omitting keys whose value is `undefined` / absent) | Purely visual or prose fields (`layout`, `description`) are **excluded** so moving nodes on a canvas never invalidates suspended runs. |
| `TraceEvent.outcome.digest` | JCS of the node's raw produced value **before** secret redaction | Allows deterministic integrity verification without leaking secrets in `TraceEvent.outcome.value`. |
| `TraceRecord.outputsDigest` | JCS of the final `outputs` map (`Record<nodeId, JsonValue>`) | Proves deterministic replay equivalence directly inside `trace.schema.json`. |

---

## 3. Normative Cross-Language JCS Test Vectors

Every Reflow runtime MUST pass the `jcsVectors` array in [`conformance/suite.json`](./conformance/suite.json) in CI. Two runtimes that disagree on any vector are non-conformant.
