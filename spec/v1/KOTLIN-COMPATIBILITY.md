# Kotlin (`reflow-kt` in `ext/viaalink`) Compatibility & Update Warnings

This document tracks exact wire compatibility between **`reflow-spec/v1`** and the production Kotlin engine in `ext/viaalink/app/src/main/kotlin/host/asd/vialink/reflow/`, verified automatically by `just check-kotlin` (`scripts/check-kotlin-compat.ts`).

---

## 1. Compatibility Matrix: Schema-Compatible Today, Embedded Android Digest Migration Tracked

We intentionally separate **JSON schema compatibility** from **cryptographic digest parity** so reviewers see the exact boundary without ambiguity:

### 1a. 100% Schema-Compatible Today (Zero Breaking Changes to Android Flow JSON)
All existing Kotlin `FlowDefinition` JSON fixtures in `ext/viaalink` (`Audio-reflow-transcribe.json`, `local/reflow-lab/flows/*.json`) validate cleanly against `spec/v1/flow.schema.json`:
* `FlowDefinition`: `id`, `version`, `nodes`, `edges`, `targets`, `layout`, `trigger`, `deliver`, `outputs` (`Map<String, String>`), `env` (`List<ParamSpec>`).
* All 7 `NodeDef` `@SerialName`s and exact field names: `host` (`kind`, `config`, `configExpr`, `resource`, `lock`, `needs`, `retries`, `retryDelayMs`, `timeoutMs`, `onError`, `ready`, `after`), `param`, `expr`, `await`, `forEach` (`over`, `scope`, `body`, `itemName`, `indexName`, `collect`, `onItemError`, `concurrency`, `limit`, `keyBy`, `carry`), `repeat` (`seed`, `scope`, `body`, `stateName`, `indexName`, `whileTrue`, `maxTurns`, `onExhausted`), `call` (`flow`, `output`, `pin`).
* `ExecutorDescriptor` (`kind`, `inputs: List<PortSpec>`, `output: PortSpec`) and `PortSpec` (`name`, `schemaId`, `optional`, `cardinality`, `ownerAnswer`).
* `Suspension` (`flowId`, `atNodeId`, `awaiting`, `schemaId`, `pins`, `context`, `resumeAt: Int`, `documentDigest`).
* `Accounting` per-hop `accountedIn`/`accountedOut`/`accountedDropped`/`accountedBecause` + `Deliveries.settle()` (`forgiven` skips + upstream `lost = true`).
* **ADR 0018** (`needs` instead of hostnames) & **Reflow Studio** (Vue Flow editor in Desktop Hub `/edit/flow.html`).

### 1b. Embedded Android (`ext/viaalink`) vs. Standalone `reflow-kt` (`com.viaalink.reflow`)
> **Naming Distinction:** The standalone Kotlin JVM library **`reflow-kt`** ([`viaalink/reflow-kt` PR #1](https://github.com/viaalink/reflow-kt/pull/1), package `com.viaalink.reflow`) already implements RFC 8785 SHA-256 digests, `Host.trust`, trace `placement`/`shortfalls`/`locks`, `Suspension` secret redaction & resume re-binding, and passes **42/42 flow cases + 6/6 JCS/Merkle vectors** in Gradle CI. The **embedded copy inside `ext/viaalink`** is **NOT yet conformant to `spec/v1`** until it consumes the extracted `com.viaalink.reflow` library and hardens NATS MCP authentication in the app service layer.

In `ext/viaalink`'s current embedded copy, `Digest.kt` hashes Kotlin `toString()` with `fnv1a64:...` whereas `spec/v1` normatively requires **RFC 8785 (JCS) + SHA-256 (`sha256:...`)**:
* **Stored `Suspension` snapshots:** Existing Android `Suspension` records persisted with `documentDigest: "fnv1a64:..."` **CANNOT** resume on a `sha256:` runtime.
* **Subflow `Call.pin` checks:** Any `Call.pin` holding an `fnv1a64:...` digest fails `call_pin_mismatch` under `spec/v1`.
* **Cross-runtime replay:** Legacy `fnv1a64:` traces from the embedded copy cannot be digest-verified by `reflow-ts`, `reflow-py`, or `reflow-go`.

#### Concrete SHA-256 Digest Migration Path for `ext/viaalink`
1. **Cutover release:** Adopt the extracted `com.viaalink.reflow` library (`Digest.of` emits `sha256:<64-hex>` over RFC 8785 JCS bytes and passes all `jcsVectors` + `documentDigestExclusionVector` in `spec/v1/conformance/suite.json`).
2. **Stored `Suspension` handling (no silent corruption):** `Engine.resume()` inspects the digest prefix:
   * If `suspension.documentDigest.startsWith("sha256:")` → compare strictly against `Shapes.document(flow)` (standard `spec/v1`).
   * If `suspension.documentDigest.startsWith("fnv1a64:")` → **explicitly reject with `legacy_digest_invalidation`** (requiring owner re-trigger) rather than silently resuming against an unverified plan.
3. **Pins:** Regenerate any `Call.pin` values in saved flow JSON via `just check-kotlin` (no `Call.pin` exists in current Android fixtures yet).

---

## 2. Kotlin Engine Upgrade Checklist (`ext/viaalink` Embedded Copy → `com.viaalink.reflow`)

| Area | Status in `reflow-kt` PR #1 | Severity | Target in `ext/viaalink` | Upgrade Requirement for `reflow-spec/v1` Conformance |
|---|---|---|---|---|
| **RFC 8785 JCS + SHA-256 Digests** | Done in PR #1 | **Breaking snapshot/pin migration — Required** | `model/Trace.kt` (`Digest.kt`) | Replace `fnv1a64:...` over `toString()` with RFC 8785 (JCS) + SHA-256 (`sha256:...`) + `legacy_digest_invalidation` guard so `documentDigest` and `TraceEvent.outcome.digest` match across all runtimes byte-for-byte. |
| **Trust Tier & OwnerAnswer Check** | Done in PR #1 | **Additive (non-breaking)** | `model/Flow.kt` (`NodeDef.Host`) | Add optional `@EncodeDefault(NEVER) val trust: TrustTier? = null` (default `T0`, omitted when unset) + `missing_owner_answer` check for ungated `T2`/`T3` hosts. |
| **Trace Placement, Shortfalls & Locks** | Done in PR #1 | **Additive (non-breaking)** | `model/Trace.kt` & `view/TraceJson.kt` | Add optional `placement: Placement? = null` (`device`, `rung` per ADR 0018), `outputsDigest: String`, `shortfalls: List<Shortfall>`, and `locks: Map<String, LockMetrics>` to `TraceJson` export. |
| **Suspension Secret Redaction & Re-Binding** | Done in PR #1 | **Additive (security)** | `state/Suspension.kt` & `engine/Engine.kt` | Add `suspendedAt: String`, `priorEvents`, enforce `ParamType.Secret` redaction across `pins`, `context`, and `priorEvents` (Case `09b`), and re-bind live `Secret` params from `env` on `resume()` (Case `09c`). |
| **Suspension-on-Failure Reason (ADR 0011)** | `reason` field in PR #1 | **Additive (ADR 0011)** | `state/Suspension.kt` & `engine/Engine.kt` | Add optional `reason: String = "await"` (`"await" | "failure"`) and optionally emit `Suspension` on `onError = Fail` per ADR 0011. |
| **Authenticated NATS MCP Dispatch** | App-layer (in `ext/viaalink`) | **Security prerequisite for mesh MCP** | `service/TransferService.kt` (`wireUpNatsMcp`) | Require signed capability/key-profile auth on remote NATS `mcp.request` subjects instead of dispatching as an unauthenticated `"local"` caller. |
| **Shared Conformance Suite in Gradle CI** | Done in PR #1 | **CI Gate** | `reflow-kt` Gradle test suite | Run unmodified `spec/v1/conformance/suite.json` in Gradle CI so Kotlin and TypeScript execute the identical conformance contract. |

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
