<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail v1 Canonicalization, Hashing & Trace Chain Specification

This document specifies the exact byte-level canonicalization rules for **`runrail-spec/v1 R1e`** so independent runtimes (TypeScript, Kotlin/JVM, Python, Go) compute identical SHA-256 digests.

---

## 1. Value Canonicalization (RFC 8785 JCS)

1. **JSON Canonicalization Scheme (RFC 8785 / JCS):**
   - No insignificant whitespace.
   - Object keys sorted lexicographically by **UTF-16 code unit order** (standard Java/Kotlin `String.compareTo` and JavaScript `<` / `>`: NOT locale collation and NOT UTF-8 byte order for supplementary plane characters; see `rfc8785-utf16-code-unit-key-sort`).
   - Numbers follow ECMAScript `Number.prototype.toString()` / RFC 8785 §3.2.2.3 (`-0` MUST normalize to `0`; `NaN` and `Infinity` are forbidden; see `rfc8785-number-edge-cases`).
   - All digests use lowercase hex prefixed with `sha256:` (`^sha256:[0-9a-f]{64}$`).
   - **Note on legacy Android in-tree engine:** `com.viaalink.runrail` inside the Viaalink Android app currently uses `fnv1a64:` hashing until cut over to `runrail-kt` (`sha256:`). See [`CONFORMANCE.md` §3](../../CONFORMANCE.md#3-known-gaps-per-runtime-public-always-current) and [`KOTLIN-COMPATIBILITY.md` §1](./KOTLIN-COMPATIBILITY.md).

---

## 2. Recursive Merkle `Shapes.document` Preimage Formula

1. **Per-node identity `shape(id)`:**
   - Canonicalize nested `forEach.body` and `repeat.body` by sorting `nodes` by `id`, `edges` by `(from, to, toPort)`, and `targets` lexicographically.
   - Compute `own = JCS(canonical(node))` (plain UTF-8 JSON string, NOT pre-hashed). `own` covers **every** member of the node object, including the optional `semantics` member (`ADR-0017`): present, it is hashed like any other member; omitted, `own` is byte-identical to what it was before that member existed (vectors `65a`, `65b`). A runtime that drops node members it does not model before hashing is not conformant.
   - Compute sorted incoming feeders `up = feeders(id).sortedBy(from, toPort).map("${toPort}<-${shape(from)}").join(",")` (empty string `""` when none; `shape(from)` includes `sha256:`).
   - Compute sorted order-only predecessors `order = node.after.sorted().map("after<-${shape(dep)}").join(",")` (empty string `""` when omitted or empty).
   - `shape(id) = sha256(order ? "${own}|${up}|${order}" : "${own}|${up}")`: when both `up` and `order` are empty, the preimage ends with a single trailing pipe `"${own}|"`.
2. **Whole-document identity `Shapes.document(def, resolve)`:**
   - `targetsPart = def.targets.sorted().map("${t}=${shape(t)}").join(",")`.
   - `callsPart = reachableCalls(def).sorted().map("${name}=${document(resolve(name))}").join(",")` where `reachableCalls(def)` walks backwards from all Phase 2 demand roots (`targets ∪ outputs ∪ deliver.node`) per **`ADR-0002`** (unresolved callee hashes `sha256("missing:${name}")`; call cycle hashes `sha256("cycle:${name}")`).
   - Optional suffixes (omitted when empty so legacy documents keep byte-identical hashes):
     - `|deliver:...` (**RFC D + RFC I / `ADR-0005`:** sorted by `node`: `${node}=${shape(node)}:${expect !== undefined ? JCS(expect) : ""}:${because !== undefined ? JCS(because) : ""}`)
     - `|outputs:...` (**RFC D / `ADR-0002`:** sorted by output name: `${name}=${nodeId}=${shape(nodeId)}`)
     - `|env:...` (sorted required `env` names joined by `,`)
     - `|secrets:...` (**RFC B / `ADR-0002`:** sorted `env` names whose `type === "Secret"`, regardless of `required`, joined by `,`; Cases `44a`–`44e`)
     - `|defaults:...` (sorted non-secret `env` entries declaring `default !== undefined`: `${name}=${JCS(default)}` joined by `,`; omitted when empty so flows without defaults keep byte-identical digests)
   - `documentDigest = sha256("document|${def.id}|${targetsPart}|${callsPart}${deliver}${outputs}${env}${secrets}${defaults}")`.

### Sort Normative Rule
All collection sorts in preimage construction (`targets`, `calls`, `deliver`, `outputs`, `env`, `secrets`, `feeders`, `after`, `body.nodes`, `body.edges`, `body.targets`) MUST use **UTF-16 code unit lexicographical order** (`<` / `>`, matching Java/Kotlin `String.compareTo`), never locale collation.

### Delimiter Normative Rule (`ADR-0005` / RFC I)
Every value interpolated raw into a preimage (`def.id`, node ids, `toPort`, env names, output names, `Call.flow`) MUST match a delimiter-free identifier pattern enforced in Phase 1 (`Name = ^[A-Za-z_][A-Za-z0-9_.-]{0,63}$`, `FlowName = ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$`). Every other interpolated value (such as `deliver.expect` and `deliver.because`) MUST be JCS-encoded. New suffixes MUST state which rule applies.

### Exclusions (Semantic Invariance)
The following fields are intentionally **excluded** from `documentDigest` (verified by `documentDigestExclusionVector` in `suite.json`):
- `layout` (visual canvas coordinates)
- `version` (cosmetic document version integer)
- `trigger` (external routing metadata)
- `description` and cosmetic `env` UI fields (`label`, `help`, `multiline`, `showWhen`)
- **Unreachable draft nodes**: nodes not reachable from any demand root (`targets ∪ outputs ∪ deliver.node`, including `after` chains) never execute and do not alter `documentDigest`.

---

## 3. Trace Hash Chain (`ADR-0006` / RFC J)

Computed when a `TraceRecord` is finalized, over the **stored (redacted)** events in final path order:

```
eventDigest[0] = sha256("event|" + documentDigest      + "|" + JCS(event[0] without eventDigest))
eventDigest[i] = sha256("event|" + eventDigest[i - 1]  + "|" + JCS(event[i] without eventDigest))

header      = TraceRecord without { events, traceDigest, signature }
traceDigest = sha256("trace|" + (eventDigest[last] ?? documentDigest) + "|" + JCS(header))
```

- Conformance vector **`52a-trace-chain-vector-intermediates`** in `spec/v1/conformance/suite.json` lists every intermediate (`eventPreimages`, `eventDigests`, `tracePreimage`, `traceDigest`) verifiable with `printf '%s' '...' | sha256sum`.
- `Suspension.priorEvents` are carried **without** `eventDigest`; the chain is computed over the final event list once a `TraceRecord` is emitted.
- **Claim scope:** An unsigned, unanchored chain detects partial edits only. `"Tamper-evident"` applies **only** when `TraceRecord.signature` is verified or `traceDigest` is anchored outside the trace file.

---

## 4. Suspension Digest & HMAC Signature (`R1b-1`, `R1c-1`)

When a run suspends at an `await` node, the runtime assigns a required unique `suspensionId` (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`) and seals the `Suspension` payload with an unkeyed integrity digest and, when `suspensionSecret` is supplied, an HMAC-SHA256 signature:

```
suspensionDigest = sha256("suspension|" + JCS(suspension without { suspensionDigest, signature }))
signature.alg    = "hmac-sha256"
signature.value  = "hmac-sha256:" + hex(HMAC-SHA256(key, UTF-8(suspensionDigest)))
```

- `suspensionId` is part of the `Suspension` payload hashed into `suspensionDigest` (and therefore covered by the HMAC signature, Case `60h`); changing `suspensionId` to evade a consumed-id store breaks the HMAC.
- After resume, `TraceEvent.suspensionId` is written on the resumed `await` event and covered by `eventDigest` (Case `60i`).
- The HMAC message is the exact UTF-8 bytes of the `suspensionDigest` string **including** the `sha256:` prefix.
- Conformance vector **`57a-suspension-hmac-vector`** in `spec/v1/conformance/suite.json` provides an independent test vector verified outside the engine.
- Because anyone who edits a stored `Suspension` file can recompute the unkeyed `suspensionDigest`, the plain digest detects accidental corruption only. For gated runs and resumes (any unsettled `T2`/`T3` node without a covering standing grant), the engine MUST require both authentication (`suspensionSecret` or `verifySuspension`, else `Failed:suspension_unauthenticated`, Cases `57h`, `61a`) and single-use consumption (`consumeSuspension`, else `Failed:suspension_consume_required` / `suspension_already_used`, Cases `60a`, `60b`, `61b`).
