# Kotlin (`reflow-kt` in `ext/viaalink`) Compatibility & Update Warnings

This document tracks exact wire compatibility between **`reflow-spec/v1`** and the production Kotlin engine in `ext/viaalink/app/src/main/kotlin/host/asd/vialink/reflow/`, verified automatically by `just check-kotlin` (`scripts/check-kotlin-compat.ts`).

---

## 1. 100% Compatible Today (Zero Breaking Changes for Existing Android Flows)

All existing Kotlin `FlowDefinition` JSON fixtures in `ext/viaalink` (`Audio-reflow-transcribe.json`, `local/reflow-lab/flows/*.json`) validate cleanly against `spec/v1/flow.schema.json`:
* `FlowDefinition`: `id`, `version`, `nodes`, `edges`, `targets`, `layout`, `trigger`, `deliver`, `outputs` (`Map<String, String>`), `env` (`List<ParamSpec>`).
* All 7 `NodeDef` `@SerialName`s and exact field names: `host` (`kind`, `config`, `configExpr`, `resource`, `lock`, `needs`, `retries`, `retryDelayMs`, `timeoutMs`, `onError`, `ready`, `after`), `param`, `expr`, `await`, `forEach` (`over`, `scope`, `body`, `itemName`, `indexName`, `collect`, `onItemError`, `concurrency`, `limit`, `keyBy`, `carry`), `repeat` (`seed`, `scope`, `body`, `stateName`, `indexName`, `whileTrue`, `maxTurns`, `onExhausted`), `call` (`flow`, `output`, `pin`).
* `ExecutorDescriptor` (`kind`, `inputs: List<PortSpec>`, `output: PortSpec`) and `PortSpec` (`name`, `schemaId`, `optional`, `cardinality`, `ownerAnswer`).
* `Suspension` (`flowId`, `atNodeId`, `awaiting`, `schemaId`, `pins`, `context`, `resumeAt: Int`, `documentDigest`).
* `Accounting` per-hop `accountedIn`/`accountedOut`/`accountedDropped`/`accountedBecause` + `Deliveries.settle()` (`forgiven` skips + upstream `lost = true`).
* **ADR 0018** (`needs` instead of hostnames) & **Reflow Studio** (Vue Flow editor in Desktop Hub `/edit/flow.html`).

---

## 2. Actionable Update Warnings for `reflow-kt` (`ext/viaalink`)

These 7 additive upgrades will bring `reflow-kt` from wire-compatible to **100% conformance-suite parity** with `reflow-ts` (none break existing stored Android flows):

| # | Severity | Area in `ext/viaalink` | Warning / Required Upgrade for `reflow-spec/v1` Conformance |
|---|---|---|---|
| **W1** | **Required for cross-runtime digest parity** | `model/Trace.kt` (`Digest.kt`) | Currently computes `fnv1a64:...` over Kotlin `toString()`. Upgrade `Digest.of` to **RFC 8785 (JCS) + SHA-256** (`sha256:...`) so `documentDigest` and `TraceEvent.outcome.digest` match `reflow-ts`, `reflow-py`, and `reflow-go` byte-for-byte. |
| **W2** | **Additive (non-breaking)** | `model/Flow.kt` (`NodeDef.Host`) | Add optional `@EncodeDefault(NEVER) val trust: TrustTier? = null` (default `T0`, omitted when unset so existing flow digests stay identical) + `missing_owner_answer` check for ungated `T2`/`T3` hosts. |
| **W3** | **Additive (non-breaking)** | `model/Trace.kt` (`TraceEvent`, `RunResult`) | Add optional `placement: Placement? = null` (`device`, `rung` per ADR 0018), `outputsDigest: String`, and `locks: Map<String, LockMetrics>` to `TraceJson` export. |
| **W4** | **Additive (security)** | `state/Suspension.kt` & `engine/Engine.kt` | Add `suspendedAt: String`, `priorEvents: List<TraceEvent>`, and enforce `ParamType.Secret` redaction across `pins`, `context`, and `priorEvents` (Case `09b`). |
| **W5** | **Additive (ADR 0011)** | `state/Suspension.kt` & `engine/Engine.kt` | Add optional `reason: String = "await"` (`"await" | "failure"`) and emit `Suspension` on `onError = Fail` (ADR 0011 accepted 2026-09-27, not yet wired in `Engine.kt:592`). |
| **W6** | **Security prerequisite for mesh MCP** | `service/TransferService.kt` (`wireUpNatsMcp`) | Close Door 4 (`mcp.request` over NATS currently invokes `processRequest(data)` as `"local"` with no auth — see `ext/viaalink/local/mcp-access-control.md`). |
| **W7** | **CI Gate** | `app/src/test/.../reflow/` | Wire `spec/v1/conformance/suite.json` into Kotlin's Gradle test suite so `reflow-kt` and `reflow-ts` run the identical conformance contract in CI. |
