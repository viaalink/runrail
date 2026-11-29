# Kotlin (`reflow-kt` & `ext/viaalink`) Compatibility & Migration Notes

This document tracks exact wire compatibility between **`reflow-spec/v1`** and the pure-Kotlin engine in [`viaalink/reflow-kt`](https://github.com/viaalink/reflow-kt) (`com.viaalink.reflow`, consumed in `ext/viaalink` via the `ext/reflow-kt` git submodule as of [PR #483](https://github.com/viaalink/viaalink/pull/483), `8e3cd64`), verified automatically by `just check-kotlin` (`scripts/check-kotlin-compat.ts`).

---

## 1. Compatibility Matrix: Schema-Compatible & RFC 8785 SHA-256 Cutover Complete

Both the standalone library (`viaalink/reflow-kt` `main` `1cb3d4d`) and Viaalink Android (`viaalink/viaalink` `develop` `8e3cd64`, PR #483) now run the identical `com.viaalink.reflow` engine passing **42/42 flow conformance cases + 6/6 JCS/Merkle digest vectors + legacy `fnv1a64:` guard**:

### 1a. 100% Schema-Compatible Today (Zero Breaking Changes to Android Flow JSON)
All existing Kotlin `FlowDefinition` JSON fixtures in `ext/viaalink` (`Audio-reflow-transcribe.json`, `local/reflow-lab/flows/*.json`) validate cleanly against `spec/v1/flow.schema.json`:
* `FlowDefinition`: `id`, `version`, `nodes`, `edges`, `targets`, `layout`, `trigger`, `deliver`, `outputs` (`Map<String, String>`), `env` (`List<ParamSpec>`).
* All 7 `NodeDef` `@SerialName`s and exact field names: `host` (`kind`, `config`, `configExpr`, `resource`, `lock`, `needs`, `retries`, `retryDelayMs`, `timeoutMs`, `onError`, `ready`, `after`), `param`, `expr`, `await`, `forEach` (`over`, `scope`, `body`, `itemName`, `indexName`, `collect`, `onItemError`, `concurrency`, `limit`, `keyBy`, `carry`), `repeat` (`seed`, `scope`, `body`, `stateName`, `indexName`, `whileTrue`, `maxTurns`, `onExhausted`), `call` (`flow`, `output`, `pin`).
* `ExecutorDescriptor` (`kind`, `inputs: List<PortSpec>`, `output: PortSpec`) and `PortSpec` (`name`, `schemaId`, `optional`, `cardinality`, `ownerAnswer`).
* `Suspension` (`flowId`, `atNodeId`, `awaiting`, `schemaId`, `pins`, `context`, `resumeAt: Int`, `documentDigest`).
* `Accounting` per-hop `accountedIn`/`accountedOut`/`accountedDropped`/`accountedBecause` + `Deliveries.settle()` (`forgiven` skips + upstream `lost = true`).
* **ADR 0018** (`needs` instead of hostnames) & **Reflow Studio** (Vue Flow editor in Desktop Hub `/edit/flow.html`).

### 1b. Android Cutover Complete (`ext/viaalink` `develop` via `ext/reflow-kt` Submodule)
> **Status:** Both [`viaalink/reflow-kt`](https://github.com/viaalink/reflow-kt) (`main`, `1cb3d4d`, PR #1 merged) and [`viaalink/viaalink`](https://github.com/viaalink/viaalink/pull/483) (`develop`, `8e3cd64`, PR #483 merged) now run the unified `com.viaalink.reflow` engine with RFC 8785 SHA-256 digests, `Host.trust`, trace `placement`/`shortfalls`/`locks`, `Suspension` secret redaction & resume re-binding, and NATS MCP authentication hardening ([PR #482](https://github.com/viaalink/viaalink/pull/482)).

#### Legacy `fnv1a64:` Snapshot Migration Behavior (Upgrading Older Devices)
Devices upgrading from builds prior to `8e3cd64` (where `Digest.kt` emitted `fnv1a64:...` over Kotlin `toString()`) are handled safely without silent corruption:
1. **Stored `Suspension` snapshots:** `Engine.resume()` inspects the digest prefix:
   * If `suspension.documentDigest.startsWith("sha256:")` → compare strictly against `Shapes.document(flow)` (standard `spec/v1`).
   * If `suspension.documentDigest.startsWith("fnv1a64:")` → **explicitly reject with `legacy_digest_invalidation`** (requiring owner re-trigger) rather than silently resuming against an unverified plan.
2. **Subflow `Call.pin` checks:** Any `Call.pin` holding a legacy `fnv1a64:...` digest fails `call_pin_mismatch` under `spec/v1` and must be regenerated as `sha256:<64-hex>`.

---

## 2. Kotlin Engine Upgrade Checklist (Completed in `viaalink/reflow-kt` `main` & `viaalink/viaalink` `develop`)

| Area | Status | Severity | Target | Verification |
|---|---|---|---|---|
| **RFC 8785 JCS + SHA-256 Digests** | **Merged (`1cb3d4d` / `8e3cd64`)** | Breaking snapshot/pin migration | `com.viaalink.reflow.model.Digest` | Passes all 5 JCS vectors + Merkle exclusion vector + `legacy_digest_invalidation` guard in `Reflow Kotlin CI`. |
| **Trust Tier & OwnerAnswer Check** | **Merged (`1cb3d4d` / `8e3cd64`)** | Additive (non-breaking) | `NodeDef.Host.trust` + `Dag.kt` | `@EncodeDefault(NEVER) val trust: TrustTier? = null` + `missing_owner_answer` check for ungated `T2`/`T3` hosts. |
| **Trace Placement, Shortfalls & Locks** | **Merged (`1cb3d4d` / `8e3cd64`)** | Additive (non-breaking) | `Trace.kt` & `TraceJson.kt` | `placement` (ADR 0018), `outputsDigest`, `shortfalls`, and `locks` exported in `TraceJson`. |
| **Suspension Secret Redaction & Re-Binding** | **Merged (`1cb3d4d` / `8e3cd64`)** | Additive (security) | `Suspension.kt` & `Engine.kt` | `ParamType.Secret` redacted across `pins`, `context`, `priorEvents` (Case `09b`) and re-bound from `env` on `resume()` (Case `09c`). |
| **Suspension-on-Failure Reason (ADR 0011)** | **Merged (`1cb3d4d` / `8e3cd64`)** | Additive (ADR 0011) | `Suspension.kt` & `Engine.kt` | `reason: String = "await"` (`"await" | "failure"`). |
| **Authenticated NATS MCP Dispatch** | **Merged (PR #482, `bd5cab5`)** | Security prerequisite for mesh MCP | `NatsMcpAuth.kt` & `TransferService.kt` | Enforces Bearer / X-Api-Key / OAuth 2.1 `mcp` grants, fails closed with `-32001`, passes `Locality.REMOTE` principal. |
| **Shared Conformance Suite in Gradle CI** | **Merged (`1cb3d4d` / `8e3cd64`)** | CI Gate | `viaalink/reflow-kt` + `viaalink/viaalink` | `Reflow Kotlin CI` (42+6) + Android `PR gate` run `46315227474` green. |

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
