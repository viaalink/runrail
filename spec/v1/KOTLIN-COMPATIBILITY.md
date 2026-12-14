<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Kotlin (`runrail-kt` & `ext/viaalink`) Compatibility & Migration Notes

This document tracks exact wire compatibility and digest migration status between **`runrail-spec/v1 R1e`** (`runrail-ts` `v1.0.0-alpha.2`) and the Kotlin engines, verified automatically by `just check-kotlin` (`scripts/check-kotlin-compat.ts`).

---

## 1. Current Verified Status (Honest Per-Runtime Split)

| Runtime | Digest Algorithm | Conformance Suite Status | Open Work Before Public `v1.0` |
|---|---|---|---|
| **`runrail-ts`** (`@viaalink/runrail` `v1.0.0-alpha.2`) | RFC 8785 JCS + `sha256:` (incl. RFC B, D, I, R1b/R1c) | **150/150 flow cases + 6/6 JSON vectors (5 `jcsVectors` + 1 `documentDigestExclusionVector`) + 1 programmatic `-0` test (= 7 JCS/Merkle tests) + 21 engine/adapter unit tests (12 security/ADR + 6 MCP + 3 triggers) = 178 total tests passing** | Public CI run at `v1.0` launch |
| **`runrail-kt` (standalone `com.viaalink.runrail`)** | RFC 8785 JCS + `sha256:` (full `v1` parity) | **150/150 flow cases + 7/7 JCS/Merkle + 30/30 ADR-0016/0017 + 166/166 golden digests + 6/6 ADR-0018 passing (`cbb5ced`, 224 tests, Kover 89.67%)** | Public CI run at `v1.0` launch |
| **Android in-tree (`ext/viaalink` `host.asd.vialink.reflow`)** | **`fnv1a64:` (legacy)** | **Not yet SHA-256 conformant** (`check-kotlin-compat.ts` parses 2 live fixtures cleanly with 4 upgrade warnings) | Replace in-tree `host.asd.vialink.reflow` with standalone `com.viaalink.runrail` (`sha256:` + `R1c`) |

### 1a. Schema Compatibility Today
Existing Kotlin `FlowDefinition` JSON fixtures in `ext/viaalink` (`Audio-reflow-transcribe.json`, `local/reflow-lab/flows/*.json`) validate cleanly against `spec/v1/flow.schema.json`:
* `FlowDefinition`: `id`, `version`, `nodes`, `edges`, `targets`, `layout`, `trigger`, `deliver`, `outputs` (`Map<String, String>`), `env` (`List<ParamSpec>`).
* All 7 `NodeDef` types (`host`, `param`, `expr`, `await`, `forEach`, `repeat`, `call`), `ExecutorDescriptor`, `PortSpec`, `Suspension`, per-hop `Accounting`, `Deliveries.settle()`, and ADR 0018 (`needs`).

### 1b. Legacy `fnv1a64:` Snapshot Migration Plan (For Android Stage 2 Cutover)
When the Android app migrates off in-tree `Trace.kt` (`fnv1a64:...`) onto conformant `com.viaalink.runrail` (`sha256:...`):
1. Stored `Suspension` snapshots carrying a `fnv1a64:` `documentDigest` MUST be rejected cleanly with `legacy_digest_invalidation` (requiring owner re-trigger) rather than silently resuming.
2. Any `Call.pin` holding a legacy `fnv1a64:` digest fails `call_pin_mismatch` under `spec/v1` and must be regenerated as `sha256:<64-hex>`.

---

## 2. Wire Changes Since `v1.0.0-alpha.0` (Pre-Public Reconciliation)

Between `v1.0.0-alpha.0` (initial TS draft) and `v1.0.0-alpha.1`/`alpha.2` (`spec/v1`), the following pre-public wire changes were made to align with Kotlin `Flow.kt` and `ADR-0018`–`ADR-0004`:

| Area | `v1.0.0-alpha.0` (Superseded) | `v1.0.0-alpha.2` (Normative `spec/v1`) |
|---|---|---|
| `HostNode` executor field | `op: string` | **`kind: string`** |
| `HostNode` placement | `target: string` | **`needs: string[]`** + `TraceEvent.placement` (`ADR-0018`) |
| `CallNode` subflow name | `flowId: string` | **`flow: string`** (+ `output`, `pin`) |
| `FlowDefinition.outputs` | `string[]` | **`Record<string, string>`** (`outputName -> nodeId`) |
| `PortSpec` required flag | `required: boolean` | **`optional: boolean`** (default `false`) |
| `documentDigest` | Flat JCS hash | **Recursive Merkle `Shapes.document`** + `|secrets:` + `outputs`/`deliver` shapes + JCS-encoded `because` (`ADR-0002`) |
| `Approval@1` & Denial | Informal `{ ok }` / author `ready` | **Normative `{ approved: boolean }` + `Skipped:OwnerDenied` + `Suspension.gates`** (`ADR-0004`) |

---

## 3. Additive Members After `R1e` (`ADR-0016`, `ADR-0017`, `ADR-0018`, Pre-1.0)

| Area | What Kotlin Must Do | Why |
|---|---|---|
| `NodeDef.semantics` (all 7 node types) | Model the optional member `semantics: { fulfils?, issues?, role?, context? }` and include it in `own = JCS(canonical(node))` when present. Omit it from the serialized node when absent (no `null`, no empty object). | A typed model that ignores unknown keys drops the member before hashing and computes the digest of the unannotated flow. Flows without `semantics` are unaffected and keep their digests. |
| `invalid_semantics` | Reject a `semantics` member outside the closed shape in Phase 1, precedence group 1. | Vectors `65g` to `65j`. |
| Semantic projection | Implement `traceToProv` per `SEMANTIC-PROJECTION.md`. | Vectors `64a` to `64f`. No wire or digest change. |
| Lint hints | Implement `lintFlow` / `lintTrace` per `LINT.md`; add `Hint` to the issue severity. | Vectors `66a` to `66n`. No wire or digest change. |
| Mid-flow & field-level secret redaction (`ADR-0018`) | Model optional `PortSpec.redact: List<String>?`, collect non-empty string leaves from `host` outputs with `schemaId == "Secret@1"` (and resumed `await` with `Secret@1`) plus dot-paths listed in `output.redact` or bound `inputs[].redact` into the run-wide `secretValues` set. | Vectors `67a` to `67f`. No `documentDigest` change for existing flows. |

Standalone `runrail-kt` (`com.viaalink.runrail`, commit `cbb5ced`) implements all five rows above and passes `64a`-`67f` in `SpecV1SemanticsAndLintTest` and `SpecV1SecretRedactionTest`. The legacy Android in-tree engine (`host.asd.vialink.reflow`) still needs cutover onto `com.viaalink.runrail`.
