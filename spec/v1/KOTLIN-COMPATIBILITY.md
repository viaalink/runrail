# Kotlin (`reflow-kt` in `ext/viaalink`) Compatibility & Update Warnings

This document tracks exact wire compatibility between **`reflow-spec/v1`** and the production Kotlin engine in `ext/viaalink/app/src/main/kotlin/host/asd/vialink/reflow/`, verified automatically by `just check-kotlin` (`scripts/check-kotlin-compat.ts`).

---

## 1. Compatibility Matrix: Schema-Compatible Today, Digest Parity Pending W1

We intentionally separate **JSON schema compatibility** from **cryptographic digest parity** so reviewers see the exact boundary without ambiguity:

### 1a. 100% Schema-Compatible Today (Zero Breaking Changes to Android Flow JSON)
All existing Kotlin `FlowDefinition` JSON fixtures in `ext/viaalink` (`Audio-reflow-transcribe.json`, `local/reflow-lab/flows/*.json`) validate cleanly against `spec/v1/flow.schema.json`:
* `FlowDefinition`: `id`, `version`, `nodes`, `edges`, `targets`, `layout`, `trigger`, `deliver`, `outputs` (`Map<String, String>`), `env` (`List<ParamSpec>`).
* All 7 `NodeDef` `@SerialName`s and exact field names: `host` (`kind`, `config`, `configExpr`, `resource`, `lock`, `needs`, `retries`, `retryDelayMs`, `timeoutMs`, `onError`, `ready`, `after`), `param`, `expr`, `await`, `forEach` (`over`, `scope`, `body`, `itemName`, `indexName`, `collect`, `onItemError`, `concurrency`, `limit`, `keyBy`, `carry`), `repeat` (`seed`, `scope`, `body`, `stateName`, `indexName`, `whileTrue`, `maxTurns`, `onExhausted`), `call` (`flow`, `output`, `pin`).
* `ExecutorDescriptor` (`kind`, `inputs: List<PortSpec>`, `output: PortSpec`) and `PortSpec` (`name`, `schemaId`, `optional`, `cardinality`, `ownerAnswer`).
* `Suspension` (`flowId`, `atNodeId`, `awaiting`, `schemaId`, `pins`, `context`, `resumeAt: Int`, `documentDigest`).
* `Accounting` per-hop `accountedIn`/`accountedOut`/`accountedDropped`/`accountedBecause` + `Deliveries.settle()` (`forgiven` skips + upstream `lost = true`).
* **ADR 0018** (`needs` instead of hostnames) & **Reflow Studio** (Vue Flow editor in Desktop Hub `/edit/flow.html`).

### 1b. NOT Yet Digest-Compatible in Embedded Android (`ext/viaalink`) — Standalone `reflow-kt` PR #1 Closes W1–W5 & W7
> **Naming Distinction:** **`reflow-kt` (standalone JVM library, [`kwuite/reflow-kt` PR #1](https://github.com/kwuite/reflow-kt/pull/1))** already implements W1–W5 & W7 and passes **42/42 flow cases + 6/6 JCS/Merkle vectors + W1 `fnv1a64:` guard** in Gradle CI (`Reflow Kotlin CI`). The **embedded copy inside `ext/viaalink`** is **NOT yet conformant to `spec/v1`** until it consumes the extracted `reflow-kt` artifact (`EXTRACTION.md` Step 5) and closes W6 (Door 4 NATS MCP auth).

In `ext/viaalink`'s current embedded copy, `Digest.kt` hashes Kotlin `toString()` with `fnv1a64:...` whereas `spec/v1` normatively requires **RFC 8785 (JCS) + SHA-256 (`sha256:...`)**:
* **Stored `Suspension` snapshots:** Existing Android `Suspension` records persisted with `documentDigest: "fnv1a64:..."` **CANNOT** resume on a `sha256:` runtime.
* **Subflow `Call.pin` checks:** Any `Call.pin` holding an `fnv1a64:...` digest fails `call_pin_mismatch` under `spec/v1`.
* **Cross-runtime replay:** Legacy `fnv1a64:` traces from `reflow-kt` cannot be digest-verified by `reflow-ts`, `reflow-py`, or `reflow-go`.

#### Concrete W1 Migration Path for `ext/viaalink` (`reflow-kt`)
1. **Cutover release:** Switch `Digest.of` in `Trace.kt` to emit `sha256:<64-hex>` over RFC 8785 JCS bytes and pass all `jcsVectors` + `documentDigestExclusionVector` in `spec/v1/conformance/suite.json`.
2. **Stored `Suspension` handling (no silent corruption):** During the migration window (one minor Android release), `Engine.resume()` inspects the digest prefix:
   * If `suspension.documentDigest.startsWith("sha256:")` → compare strictly against `Shapes.document(flow)` (standard `spec/v1`).
   * If `suspension.documentDigest.startsWith("fnv1a64:")` → **explicitly reject with `legacy_digest_invalidation`** (requiring owner re-trigger) OR, if an app opts into a one-release migration flag, verify against `LegacyFnv1aShapes.document(flow)` once and never persist new `fnv1a64:` snapshots.
3. **Pins:** Regenerate any `Call.pin` values in saved flow JSON via `just check-kotlin --repin` (no `Call.pin` exists in current Android fixtures yet).

---

## 2. Actionable Update Warnings for `reflow-kt` (`ext/viaalink`)

These 7 upgrades bring `reflow-kt` from schema-compatible to **full `reflow-spec/v1` conformance parity** with `reflow-ts`:

| # | Severity | Area in `ext/viaalink` | Warning / Required Upgrade for `reflow-spec/v1` Conformance |
|---|---|---|---|
| **W1** | **Breaking snapshot/pin migration — Required for conformance** | `model/Trace.kt` (`Digest.kt`) | Currently computes `fnv1a64:...` over Kotlin `toString()`. Upgrade `Digest.of` to **RFC 8785 (JCS) + SHA-256** (`sha256:...`) with explicit `fnv1a64:` snapshot invalidation per §1b so `documentDigest` and `TraceEvent.outcome.digest` match `reflow-ts`, `reflow-py`, and `reflow-go` byte-for-byte. |
| **W2** | **Additive (non-breaking)** | `model/Flow.kt` (`NodeDef.Host`) | Add optional `@EncodeDefault(NEVER) val trust: TrustTier? = null` (default `T0`, omitted when unset so existing flow digests stay identical) + `missing_owner_answer` check for ungated `T2`/`T3` hosts. |
| **W3** | **Additive (non-breaking)** | `model/Trace.kt` (`TraceEvent`, `RunResult`) | Add optional `placement: Placement? = null` (`device`, `rung` per ADR 0018), `outputsDigest: String`, `shortfalls: List<Shortfall>`, and `locks: Map<String, LockMetrics>` to `TraceJson` export. |
| **W4** | **Additive (security)** | `state/Suspension.kt` & `engine/Engine.kt` | Add `suspendedAt: String`, `priorEvents: List<TraceEvent>`, enforce `ParamType.Secret` redaction across `pins`, `context`, and `priorEvents` (Case `09b`), and re-bind `Secret` params from live `env`/`params` on `resume()` (Case `09c`). |
| **W5** | **Additive (ADR 0011)** | `state/Suspension.kt` & `engine/Engine.kt` | Add optional `reason: String = "await"` (`"await" | "failure"`) and emit `Suspension` on `onError = Fail` (ADR 0011 accepted 2026-09-27, not yet wired in `Engine.kt:592`). |
| **W6** | **Security prerequisite for mesh MCP** | `service/TransferService.kt` (`wireUpNatsMcp`) | Close Door 4 (`mcp.request` over NATS currently invokes `processRequest(data)` as `"local"` with no auth — see `ext/viaalink/local/mcp-access-control.md`). |
| **W7** | **CI Gate** | `app/src/test/.../reflow/` | Wire `spec/v1/conformance/suite.json` into Kotlin's Gradle test suite so `reflow-kt` and `reflow-ts` run the identical conformance contract in CI. |

---

## 3. Wire Changes Since `v1.0.0-alpha.0` (Reconciliation to Kotlin Production Wire Format)

Between `v1.0.0-alpha.0` (initial TS draft, commit `ae9e9de`) and `v1.0.0-alpha.1` (Kotlin-reconciled `spec/v1`, commit `10025ca`+), the following breaking wire renames were made in `spec/v1/*.schema.json` to match Kotlin's existing production engine (`Flow.kt`) and accepted ADRs. **No external consumers shipped on `alpha.0`**; any internal `alpha.0` TS/Py/Go drafts must migrate as follows:

| Area | `v1.0.0-alpha.0` (Superseded Draft) | `v1.0.0-alpha.1` (Normative `spec/v1`) | Rationale |
|---|---|---|---|
| `HostNode` executor field | `op: string` | **`kind: string`** | Matches Kotlin `NodeDef.Host.kind` |
| `HostNode` placement | `target: string` (hostname) | **`needs: string[]`** + `TraceEvent.placement` | Enforces accepted **ADR 0018** (capabilities, never hostnames) |
| `CallNode` subflow name | `flowId: string` | **`flow: string`** (+ `output`, `pin`) | Matches Kotlin `NodeDef.Call.flow` |
| `FlowDefinition.outputs` | `string[]` | **`Record<string, string>`** (`outputName -> nodeId`) | Matches Kotlin `Flow.kt` E1 named outputs |
| `PortSpec` required flag | `required: boolean` | **`optional: boolean`** (default `false` = required) | Matches Kotlin `PortSpec.optional` |
| `documentDigest` algorithm | Flat JCS hash of raw flow | **Recursive Merkle `Shapes.document`** | Matches Kotlin `Shapes.kt` (excludes `layout`, `version`, `trigger`, `description`, unreachable drafts) |
