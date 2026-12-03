# Changelog

All notable pre-release changes to `runrail-spec/v1` and `@viaalink/runrail` are documented here per [`GOVERNANCE.md`](./GOVERNANCE.md) §4.

## [runrail-spec/v1 R1c] — 2026-12-03 (Pre-Freeze Security, Single-Use Suspensions & Cleanup)

### Breaking Change (Stored Pre-R1c Suspensions)
- **`Suspension.suspensionId` is now required (`^[A-Za-z0-9._-]{1,128}$`).** Previously persisted `Suspension` snapshots lacking `suspensionId` are rejected on `resume()` with `invalid_suspension` and must be re-triggered.

### Security Rules & API Additions (`R1c-1`–`R1c-4`)
- **`R1c-1` Single-Use Suspensions (`60a`–`60i`):** Added required `Suspension.suspensionId` (generated via `RunOptions.newSuspensionId`, default `crypto.randomUUID()`, covered by `suspensionDigest` & HMAC), `TraceEvent.suspensionId` on resumed awaits (covered by `eventDigest`), `RunOptions.consumeSuspension` (atomic check-and-set hook called as the last check before execution; required for gated resumes unless test-only `allowReusableSuspension` is set), and new failure codes `suspension_consume_required`, `suspension_already_used`, and `suspension_consume_failed`. Valid `{ approved: false }` denials and later executor failures still spend the suspension (at-most-once semantics).
- **`R1c-2` Fail-Fast Configuration Check (`61a`–`61d`):** On first run (before any executor is called), plans containing a top-level `await` followed by an ungranted effective-`T2`/`T3` host fail immediately with `suspension_unauthenticated` (checked first) or `suspension_consume_required`.
- **`R1c-3` Run-Time Retry Guard (`62a`, `62b`):** Non-idempotent effective-`T2`/`T3` hosts are clamped to `maxAttempts = 1` at runtime even under `skipValidation: true` or missing descriptor.
- **`R1c-4` Structured Identifier Pattern Hints (`63a`, `63b`):** `ValidationIssue.pattern` is populated directly from `spec/v1/flow.schema.json` `$defs` (`NodeId`, `Name`, `FlowName`) for identifier validation errors.
- **Suite & Brand Unification:** Renamed `Reflow` → `Runrail` (`@viaalink/runrail`, `runrail-spec/v1 R1c`); expanded `suite.json` to **136 flow cases + 6 JSON vectors (+1 programmatic `-0` test = 7 JCS/Merkle tests, 163 total tests)** with generated counts (`scripts/counts.ts`) and proof check `A14-counts`.

## [1.0.0-alpha.2] — 2026-12-02 (Pre-Public Freeze Hardening: `ADR-0001`–`ADR-0007`)

### Security, Digest, Trace Chain & Authz RFCs (`ADR-0001`–`ADR-0007`)
- **RFC A (`ADR-0001`) — Trust Floor & Shape-Bound Grants:** Effective trust = `max(descriptor.trust, node.trust)` (`43a`–`43e`); `standingGrants` bound to recursive Merkle `shape(nodeId)` (`45b`); fail-closed MCP defaults + static per-tool `createMcpToolExecutors()`.
- **RFC B & D (`ADR-0002`) — Secret Params & Demand-Root Hashing *(digest-affecting pre-public)*:** Added optional `|secrets:<sorted-names>` suffix (`44a`–`44e`, legacy flows unchanged `44d`); included `shape(nodeId)` in `|outputs:` and `|deliver:` and expanded `reachableCallsIn` to `targets ∪ outputs ∪ deliver.node` (`46a`, `46b`).
- **RFC C & E (`ADR-0003`) — Call Cycles & Derived-Secret Redaction:** Phase 1 `call_cycle` rejection (`45c`) and substring redaction across trace values & `Failed.message` (`47a`).
- **RFC F, G & H (`ADR-0004`) — Affirmative Approval, Human-Channel Allowlist & Bodies/Callees:**
  - Normative `Approval@1` (`{ approved: boolean, ... }`), `invalid_owner_answer` on malformed resume (`48b`, `48c`), engine-enforced `Skipped:OwnerDenied` ahead of `ready` (`48a`, `48d`).
  - Exact case-sensitive `humanChannels` allowlist (`49a`–`49d`); config error refusing `"webhook"`, `"webhook:*"`, `"external"`, `"callback"`.
  - Phase 1 recursion into `forEach`/`repeat` bodies and resolved `Call` subflows with `path: string[]` issues (`50a`–`50e`); standing grant on enclosing `shape(forEachId)`/`shape(repeatId)` and pinned `shape(callId)`.
- **RFC I (`ADR-0005`) — Unambiguous Digest Preimages *(digest-affecting for flows with `deliver[].because` only)*:**
  - Enforced delimiter-free `Name` / `FlowName` patterns (`invalid_env_name`, `invalid_port_name`, `invalid_output_name`, `invalid_flow_name`; `51a`–`51c`) and JCS-encoded `deliver[].because` (`51d`, `51e`).
- **RFC J (`ADR-0006`) — Hash-Chained Trace, Redaction Taint & Replay Verification Levels:**
  - Added per-event `eventDigest`, trace-level `traceDigest`, optional host-supplied `signature`, `tainted: true` on redacted events, `verifyTrace()`, and three-way offline replay classification (`verified` / `unverifiable` / `mismatched`, `outputsDigest: "match" | "mismatch" | "unverifiable"`, `trace_chain_mismatch`; `52a`–`52f`).
- **RFC K, L & M (`ADR-0007`) — AuthZEN Hooks, `Suspension.gates` & Approver/Executor Identity:**
  - Added optional OpenID AuthZEN-shaped `authorizeResume` (`resume_not_authorized`, `resume_channel_mismatch`, `TraceEvent.approver`) and `authorizeCall` (`Failed:policy_denied`, `extras.authz`), plus zero-dependency `@viaalink/runrail/authz` HTTP adapter (`53a`–`53d`).
  - Added `Suspension.gates` with resolved `config` when non-await inputs are pinned and `dynamic: true` otherwise (`54a`–`54c`).
  - Added `ExecutorDescriptor.version` and `TraceEvent.executor` (`version`, `digest`, `model`), covered by the trace hash chain (`55a`, `55b`).

### Conformance, Docs & Proof Hygiene
- Expanded `spec/v1/conformance/suite.json` to **91 flow conformance cases + 6 JSON vectors (+ `inputText` for `-0` + 4 ADR unit tests + 4 MCP + 3 triggers = 109 tests, 485 assertions)** in `runrail-ts`.
- Unified license to **MIT** (code) + **CC-BY-4.0** (spec) everywhere; aligned `KOTLIN-COMPATIBILITY.md`, `CONFORMANCE.md`, `CANONICALIZATION.md`, and `README.md` on standalone `runrail-kt` (`42/91` baseline) vs. Android in-tree `Trace.kt` (`fnv1a64:`).
- Clarified `GOVERNANCE.md` §2.4 (`ADR-0001`–`ADR-0007` spec ADR series vs. Viaalink app `ADR 0011`/`ADR 0018`); updated `docs/COMPLIANCE-EVIDENCE.md` to **NEN 7510:2024 / ISO 27001:2022 control 8.15 (Logging)**; included `src/` in `just review-bundle`.
