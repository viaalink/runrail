<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Changelog

All notable pre-release changes to `runrail-spec/v1` and `@viaalink/runrail` are documented here per [`GOVERNANCE.md`](./GOVERNANCE.md) §4.

## [Unreleased]

Semantic reading of the trace and of the flow (`ADR-0016`, `ADR-0017`). **Digests of existing flows unaffected**: no `documentDigest`, `eventDigest`, `traceDigest` or `suspensionDigest` of any existing document changes, no stored `Suspension` is invalidated, and all 150 flow cases pass unchanged. The engine, the trace schema and the suspension schema are not touched.

- **Semantic projection of the trace (`ADR-0016`, `64a` to `64f`):** `traceToProv(trace, { base?, flow? })` reads a `TraceRecord` as a W3C PROV bundle in JSON-LD 1.1: the flow as `prov:Plan`, each event as `prov:Activity` chained by `prov:wasInformedBy`, the authenticated approver as `prov:Agent`, each produced output as a digest-named `prov:Entity`. Pure, dependency-free and browser-safe; never copies a value or message. Normative in new `spec/v1/SEMANTIC-PROJECTION.md` with context `spec/v1/trace.context.jsonld`. CLI: `runrail trace-prov <trace.json> [--flow <flow.json>] [--base <iri>]`.
- **Node `semantics` (`ADR-0017`, `65a` to `65j`):** every node type accepts an optional, closed `semantics: { fulfils?, issues?, role?, context? }` of absolute IRIs. Engine-inert. Covered by `documentDigest` when present on a reachable node; a flow without it hashes exactly as before. New Phase 1 error `invalid_semantics` (precedence group 1). With the flow supplied, the projection maps `role` to `prov:hadRole`, `issues` to the type of the output entity, and `fulfils` / `context` to Runrail terms.
- **Lint hints (`ADR-0017`, `66a` to `66n`):** new issue severity `Hint` and `lintFlow()` / `lintTrace()` with five rules (`hint_await_without_role`, `hint_gate_without_issues`, `hint_side_effect_without_fulfils`, `hint_untyped_output`, trace-level `hint_decision_without_policy_version`), normative in new `spec/v1/LINT.md`. `validateAndPlan()` never emits a hint. CLI: `runrail lint <flow.json | trace.json>`; `runrail validate` prints hints only with `--hints`.
- **Suite, example and gaps:** `suite.json` gains `semanticVectors` (30 pure-function vectors, not counted as flow cases). New example `examples/06-publication-consent.runrail.json` with its trace and projection. `CONFORMANCE.md` §3 and `KOTLIN-COMPATIBILITY.md` §3 list the new work as open for `runrail-kt` and `runrail-py`.
- **Known limits of the projection:** a trace has no timestamps and records only `type` and `id` of an approver, so the projection emits no `prov:startedAtTime` / `prov:endedAtTime` and no `prov:actedOnBehalfOf`.

## [runrail-spec/v1 R1e]: 2026-12-06 (External Multi-Review Polish & Replay/JSONLogic/Secret Hardening)

Hardening pass closing all verified code, replay, schema, documentation, and benchmark findings from independent external reviews (**Gemini Neon**, **Vibe Mistral Large**, and **Gemini Carbon**):

- **Shared fail-closed catalog merge (`62e`):** Extracted `mergeCatalogRegistry()` so `validateFlow()` / `validateAndPlan()` and `runFlow()` enforce identical trust-floor and `idempotent` immutability when both `catalog` and `registry` are passed.
- **JSONLogic prototype, `__proto__`, and finite-number safety (`62f`):** Guarded `resolveVar()` with `Object.hasOwn`, defined `obj` properties via `Object.defineProperty`, rejected `NaN`/`Infinity` (and empty `min`/`max`) with `JsonLogicError`, and wrapped `sha256ValueDigest` inside `expr`'s `try/catch`.
- **Callee-to-caller secret redaction propagation (`59e`):** Shared `collectedSecrets` across nested `forEach`/`repeat`/`call` sub-runs so callee-declared secrets automatically redact in outer caller `TraceRecord` events (`tainted: true`).
- **`replayFlow()` hardening (`62g`, `62h`):** Wrapped replay JSONLogic evaluations in `try/catch`, invoked `verifyAccounting()` directly during replay (`$accounting` mismatch), checked host `skipDueToUpstream` when `ready` is omitted, and scoped early-stop missing-event checks to `earliestStopLevel`.
- **`forEach.limit` static & runtime guard (`62i`) + sequential `concurrency` spec:** Added `invalid_foreach_limit` (Group 1) for non-integer or `< 1` limits, fixed `limit: 0` runtime handling (0 items instead of unbounded), and documented sequential v1 execution in `SEMANTICS.md`.
- **Empty `suspensionSecret` normalization (`61f`):** Passing `{ suspensionSecret: "", verifySuspension }` normalizes empty secret to omitted on suspend and resume so verifier-based hosts succeed cleanly.
- **Expanded `scripts/counts.ts` (`A14-counts` + `--emit-website`) & doc/schema sync:** Synced `trace.schema.json`, `GLOSSARY.md`, `COMPLIANCE-EVIDENCE.md`, `SPEC.md`, `CONFORMANCE.md`, `COMPARISON-AND-ROADMAP.md`, `README.md`, `suite.json`, and `site/index.html`; fixed benchmark `T4` scoring so `behaviorCorrect + validButWrong <= finalValid`. Expanded conformance suite to **150 flow cases + 6 JSON vectors / 7 JCS & Merkle tests (178 total tests, 934 assertions)**.

## [runrail-spec/v1 R1d]: 2026-12-03 (Multi-Model Adversarial Review Hardening)

Hardening pass closing all 7 verified findings from independent read-only audits by Claude (`claude-opus-5-5`), Vibe (`mistral-large-4-0-3`), and Hermes (`deepseek/deepseek-v4.1-flash-1017`):

- **Strict boolean (`=== true`) & fail-closed security hooks (`60j`):** `consumeSuspension`, `verifySuspension`, `authorizeResume`, and `authorizeCall` now enforce strict boolean checks and catch thrown exceptions (`consumeSuspension` returning a non-boolean truthy object such as `{ rowCount: 0 }` fails with `suspension_consume_failed`; zero actions run).
- **Minimum 16-byte HMAC secret floor (`61e`):** First-run `R1c-2` gating and HMAC verification enforce a ≥ 16-byte `suspensionSecret` (rejecting empty or weak keys with `suspension_unauthenticated` / `suspension_tampered`).
- **Defensive `Suspension` container validation & plan-based resume auth (`60k`):** Malformed deserialized snapshots (`pins: null`, invalid `priorEvents`/`context`) fail cleanly with `invalid_suspension` instead of throwing `TypeError`; resume auth gating conservatively covers all plan nodes at levels `>= atLevel` so forged `priorEvents` cannot suppress `suspension_unauthenticated` or `suspension_consume_required`.
- **Single-sourced `SUSPENSION_ID_PATTERN` & path-traversal rejection (`60l`):** Sourced directly from `spec/v1/suspension.schema.json` (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`), rejecting dot-prefixed IDs such as `".."`.
- **Runtime `Call.pin` digest verification & missing-descriptor retry clamp (`62c`, `62d`):** Under `skipValidation: true`, stale `Call.pin` values no longer inherit enclosing grants, missing descriptors clamp `maxAttempts` to `1`, non-integer/negative `retries` sanitize to `0`, and `opts.registry` overrides cannot lower a `catalog` descriptor's trust floor or flip `idempotent` to `true`.
- **Run-wide `ResourceLockPool` (`15c`):** Shared across nested `forEach`/`repeat`/`call` sub-runs so locks serialize across composite boundaries and report total acquisitions in top-level `trace.locks`.
- **Plain Node 22 ESM & packaging (`package.json`):** Added `with { type: "json" }` import attributes and explicit `files` manifest (`src/`, `spec/v1/`); verified direct load under Node `v22.22.0`. Expanded conformance suite to **143 flow cases + 6 JSON vectors / 7 JCS & Merkle tests (171 total tests)**.

## [runrail-spec/v1 R1c]: 2026-12-03 (Pre-Freeze Security, Single-Use Suspensions & Cleanup)

### Breaking Change (Stored Pre-R1c Suspensions)
- **`Suspension.suspensionId` is now required (`^[A-Za-z0-9._-]{1,128}$`).** Previously persisted `Suspension` snapshots lacking `suspensionId` are rejected on `resume()` with `invalid_suspension` and must be re-triggered.

### Security Rules & API Additions (`R1c-1`–`R1c-4`)
- **`R1c-1` Single-Use Suspensions (`60a`–`60i`):** Added required `Suspension.suspensionId` (generated via `RunOptions.newSuspensionId`, default `crypto.randomUUID()`, covered by `suspensionDigest` & HMAC), `TraceEvent.suspensionId` on resumed awaits (covered by `eventDigest`), `RunOptions.consumeSuspension` (atomic check-and-set hook called as the last check before execution; required for gated resumes unless test-only `allowReusableSuspension` is set), and new failure codes `suspension_consume_required`, `suspension_already_used`, and `suspension_consume_failed`. Valid `{ approved: false }` denials and later executor failures still spend the suspension (at-most-once semantics).
- **`R1c-2` Fail-Fast Configuration Check (`61a`–`61d`):** On first run (before any executor is called), plans containing a top-level `await` followed by an ungranted effective-`T2`/`T3` host fail immediately with `suspension_unauthenticated` (checked first) or `suspension_consume_required`.
- **`R1c-3` Run-Time Retry Guard (`62a`, `62b`):** Non-idempotent effective-`T2`/`T3` hosts are clamped to `maxAttempts = 1` at runtime even under `skipValidation: true` or missing descriptor.
- **`R1c-4` Structured Identifier Pattern Hints (`63a`, `63b`):** `ValidationIssue.pattern` is populated directly from `spec/v1/flow.schema.json` `$defs` (`NodeId`, `Name`, `FlowName`) for identifier validation errors.
- **Suite & Brand Unification:** Renamed `Reflow` → `Runrail` (`@viaalink/runrail`, `runrail-spec/v1 R1c`); expanded `suite.json` to **136 flow cases + 6 JSON vectors (+1 programmatic `-0` test = 7 JCS/Merkle tests, 163 total tests)** with generated counts (`scripts/counts.ts`) and proof check `A14-counts`.

## [1.0.0-alpha.2]: 2026-12-02 (Pre-Public Freeze Hardening: `ADR-0001`–`ADR-0007`)

### Security, Digest, Trace Chain & Authz RFCs (`ADR-0001`–`ADR-0007`)
- **RFC A (`ADR-0001`) - Trust Floor & Shape-Bound Grants:** Effective trust = `max(descriptor.trust, node.trust)` (`43a`–`43e`); `standingGrants` bound to recursive Merkle `shape(nodeId)` (`45b`); fail-closed MCP defaults + static per-tool `createMcpToolExecutors()`.
- **RFC B & D (`ADR-0002`) - Secret Params & Demand-Root Hashing *(digest-affecting pre-public)*:** Added optional `|secrets:<sorted-names>` suffix (`44a`–`44e`, legacy flows unchanged `44d`); included `shape(nodeId)` in `|outputs:` and `|deliver:` and expanded `reachableCallsIn` to `targets ∪ outputs ∪ deliver.node` (`46a`, `46b`).
- **RFC C & E (`ADR-0003`) - Call Cycles & Derived-Secret Redaction:** Phase 1 `call_cycle` rejection (`45c`) and substring redaction across trace values & `Failed.message` (`47a`).
- **RFC F, G & H (`ADR-0004`) - Affirmative Approval, Human-Channel Allowlist & Bodies/Callees:**
  - Normative `Approval@1` (`{ approved: boolean, ... }`), `invalid_owner_answer` on malformed resume (`48b`, `48c`), engine-enforced `Skipped:OwnerDenied` ahead of `ready` (`48a`, `48d`).
  - Exact case-sensitive `humanChannels` allowlist (`49a`–`49d`); config error refusing `"webhook"`, `"webhook:*"`, `"external"`, `"callback"`.
  - Phase 1 recursion into `forEach`/`repeat` bodies and resolved `Call` subflows with `path: string[]` issues (`50a`–`50e`); standing grant on enclosing `shape(forEachId)`/`shape(repeatId)` and pinned `shape(callId)`.
- **RFC I (`ADR-0005`) - Unambiguous Digest Preimages *(digest-affecting for flows with `deliver[].because` only)*:**
  - Enforced delimiter-free `Name` / `FlowName` patterns (`invalid_env_name`, `invalid_port_name`, `invalid_output_name`, `invalid_flow_name`; `51a`–`51c`) and JCS-encoded `deliver[].because` (`51d`, `51e`).
- **RFC J (`ADR-0006`) - Hash-Chained Trace, Redaction Taint & Replay Verification Levels:**
  - Added per-event `eventDigest`, trace-level `traceDigest`, optional host-supplied `signature`, `tainted: true` on redacted events, `verifyTrace()`, and three-way offline replay classification (`verified` / `unverifiable` / `mismatched`, `outputsDigest: "match" | "mismatch" | "unverifiable"`, `trace_chain_mismatch`; `52a`–`52f`).
- **RFC K, L & M (`ADR-0007`) - AuthZEN Hooks, `Suspension.gates` & Approver/Executor Identity:**
  - Added optional OpenID AuthZEN-shaped `authorizeResume` (`resume_not_authorized`, `resume_channel_mismatch`, `TraceEvent.approver`) and `authorizeCall` (`Failed:policy_denied`, `extras.authz`), plus zero-dependency `@viaalink/runrail/authz` HTTP adapter (`53a`–`53d`).
  - Added `Suspension.gates` with resolved `config` when non-await inputs are pinned and `dynamic: true` otherwise (`54a`–`54c`).
  - Added `ExecutorDescriptor.version` and `TraceEvent.executor` (`version`, `digest`, `model`), covered by the trace hash chain (`55a`, `55b`).

### Conformance, Docs & Proof Hygiene
- Expanded `spec/v1/conformance/suite.json` to **91 flow conformance cases + 6 JSON vectors (+ `inputText` for `-0` + 4 ADR unit tests + 4 MCP + 3 triggers = 109 tests, 485 assertions)** in `runrail-ts`.
- Unified license to **MIT** (code) + **CC-BY-4.0** (spec) everywhere; aligned `KOTLIN-COMPATIBILITY.md`, `CONFORMANCE.md`, `CANONICALIZATION.md`, and `README.md` on standalone `runrail-kt` (`42/91` baseline) vs. Android in-tree `Trace.kt` (`fnv1a64:`).
- Clarified `GOVERNANCE.md` §2.4 (`ADR-0001`–`ADR-0007` spec ADR series vs. Viaalink app `ADR 0011`/`ADR 0018`); updated `docs/COMPLIANCE-EVIDENCE.md` to **NEN 7510:2024 / ISO 27001:2022 control 8.15 (Logging)**; included `src/` in `just review-bundle`.
