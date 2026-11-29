# Reflow v1 Canonicalization & Recursive `Shapes.document` Digest Specification (RFC 8785 / JCS)

Cross-language determinism across `reflow-ts`, `reflow-kt`, `reflow-py`, and `reflow-go` depends on every runtime computing **byte-identical SHA-256 digests** for node shapes, flow documents, node outputs, and trace output summaries.

---

## 1. Normative Canonical Serialization: RFC 8785 (JCS)

All JSON values hashed by a Reflow runtime **MUST** be serialized according to **RFC 8785 — JSON Canonicalization Scheme (JCS)** over UTF-8 bytes:
1. Zero insignificant whitespace.
2. Object keys sorted lexicographically by UTF-16 code unit order; `undefined` / omitted optional keys excluded.
3. Numbers formatted per ECMAScript / IEEE 754 shortest round-trip representation (`-0` normalized to `0`).
4. Hash format: lowercase hexadecimal SHA-256 prefixed with `sha256:` (`^sha256:[0-9a-f]{64}$`).

> **Kotlin Migration Note (`Trace.kt`):** `ext/viaalink`'s `Digest.kt` currently uses `fnv1a64` (`fnv1a64:...`) to keep the MVP JVM-free, with its own KDoc noting that verifiable distributed compute requires upgrading `Digest` to SHA-256. See [`KOTLIN-COMPATIBILITY.md`](./KOTLIN-COMPATIBILITY.md).

---

## 2. Recursive Merkle `Shapes.document` Digest (Aligned With `Shapes.kt`)

`documentDigest` is computed recursively from the flow's semantic execution graph — **never** from raw file bytes.

> **Prefix Normative Rule:** Every call to `sha256(str)` and `shape(id)` returns the **prefixed** string `sha256:<64-lowercase-hex>`. Whenever `shape(id)` or `document(...)` is interpolated into `up`, `order`, `targetsPart`, or `callsPart`, the **`sha256:` prefix MUST be preserved verbatim** (e.g., `ok=sha256:8124...`, NEVER stripped to bare hex).
> **Sort Normative Rule:** All string sorts (`nodes` by `id`, `edges` by `(from, to, toPort)`, `targets`, `after`, `calls`, `deliver` by `node`, `outputs` by key, `env` by name) MUST use **lexicographical UTF-16 code-unit order** (`a < b ? -1 : a > b ? 1 : 0`), never OS locale-dependent collation.

1. **Per-node shape `shape(id)` (`Shapes.of`):**
   * Canonicalize the node (recursively sorting inline `forEach` / `repeat` body `nodes` by `id`, `edges` by `(from, to, toPort)`, `targets` lexicographically, stripping `layout` and `version: 0`).
   * Compute `own = JCS(canonical(node))` (plain UTF-8 JSON string, NOT pre-hashed).
   * Compute sorted incoming feeders `up = feeders(id).sortedBy(from, toPort).map("${toPort}<-${shape(from)}").join(",")` (empty string `""` when the node has no incoming edges; `shape(from)` includes its `sha256:` prefix).
   * Compute sorted order-only predecessors `order = node.after.sorted().map("after<-${shape(dep)}").join(",")` (empty string `""` when `after` is omitted or empty).
   * `shape(id) = sha256(order ? "${own}|${up}|${order}" : "${own}|${up}")` — note that when `up` is empty and `order` is empty, the preimage ends with a single trailing pipe: `"${own}|"`.
2. **Whole-document identity `Shapes.document(def, resolve)`:**
   * `targetsPart = def.targets.sorted().map("${t}=${shape(t)}").join(",")` (each `shape(t)` includes its `sha256:` prefix).
   * `callsPart = reachableCalls(def).sorted().map("${name}=${document(resolve(name))}").join(",")` (unresolved callee hashes `sha256("missing:${name}")`; call cycle hashes `sha256("cycle:${name}")`; empty string `""` when there are no reachable `call` nodes).
   * Optional suffixes (omitted when empty so legacy documents keep identical hashes):
     * `|deliver:...` (sorted by `node`: `${node}:${expect !== undefined ? JCS(expect) : ""}:${because ?? ""}`)
     * `|outputs:...` (sorted by output name: `${name}=${nodeId}`)
     * `|env:...` (sorted required `env` names joined by `,`)
   * `documentDigest = sha256("document|${def.id}|${targetsPart}|${callsPart}${deliver}${outputs}${env}")`.

### Explicitly Excluded From `documentDigest` (Normative Design Decisions)
* **`layout`** — moving nodes on the Reflow Studio canvas is never a release.
* **`version`** — **deliberate design decision:** a human-typed integer must never override actual semantic content. Consequence: two flows with identical executable semantics and different `version` integers share the exact same `documentDigest` and are **replay- and resume-equivalent by design**. Audit logs still record `TraceRecord.version` for human change-tracking, while cryptographic identity is anchored strictly in semantics.
* **`trigger`** — *when* a flow wakes is not *what* it does when it runs.
* **`description`** — human prose edits never invalidate suspended runs.
* **Unreachable draft nodes** — nodes not demanded by any target (or `after` chain) never execute and do not alter `documentDigest`.
* **Editing a called subflow** *does* change the caller's `documentDigest` automatically via `callsPart`.

### Verification Note on Conformance Vectors
`spec/v1/conformance/suite.json` provides:
* **RFC 8785 (JCS) vectors** covering nested key sorting, negative zero (`-0 -> 0`), scientific notation & large integers (`1e21`, `9007199254740991`, `1e-7`, `1e-6`), and UTF-16 code-unit vs. UTF-8 sort order (`\uE000` vs. `\uD834\uDD1E`).
* **A fully expanded `documentDigestExclusionVector`** listing `ownInput`, `upInput`, `orderInput`, `nodePreimage`, `nodeShape`, `targetsPart`, `callsPart`, `documentPreimage`, and `expectedDigest` so any independent reviewer can verify every SHA-256 step with `printf '%s' ... | sha256sum`.
