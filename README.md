<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail (`viaalink/runrail`)

**Deterministic, Fail-Closed Workflow Intermediate Representation (IR), Static Verifier, and Offline-Replayable Audit Engine.**

Runrail is zero-dependency formal verification and security infrastructure for declarative workflows. Every workflow is statically validated before step 1 executes, pinned by an RFC 8785 Merkle `documentDigest`, gated by un-downgradeable human approval boundaries, and recorded in a hash-chained, secret-redacted `TraceRecord` that can be replayed offline — providing verifiable technical evidence supporting **NEN 7510**, **ISO 27001**, and **GDPR Art. 22**.

> **Status & Versions:** Spec revision **`runrail-spec/v1 R1e`** · Reference package **`@viaalink/runrail 1.0.0-alpha.2`** (pre-release, private Stage 0 review; historical internal prototypes `v0`–`v4` are archived in `docs/PHILOSOPHY.md`). Review locally via `just spec-serve` (`127.0.0.1:7390`, `noindex`).
>
> **Core promise in three questions:** Every feature answers one of: *(1) What ran?* (`documentDigest` + path-ordered trace), *(2) Who agreed to it?* (static human approval gates + `authorizeResume` approver record), and *(3) Can I check it later?* (edit-detecting SHA-256 hash chain + offline replay reporting `recomputed`, `consistent`, and `unverifiable` counts).
>
> **What `documentDigest` does NOT cover:** External executor binary/source code, external service/model versions (recorded separately in `TraceEvent.executor`), and `trigger` scheduling rules.
>
> **What `RunResult.Partial` means:** (a) no `deliver` contract is declared and a step skipped (`PredicateFalse`, `OwnerDenied`) or failed under `onError: Skip`; (b) a `deliver` contract was unmet or flagged silent upstream unit loss (`shortfalls[].lost: true`); or (c) an owner denied a gated action (`Skipped:OwnerDenied`).

---

## Why This Repository Exists

In both `reflow-py` and `runrail-kt`, the final section said the same thing:

> *"Neither engine is the real asset. **The contract is**, and it currently lives as prose in two READMEs."*

`viaalink/runrail` makes that contract formally specified, statically verifiable, and cross-language testable — packaged as **1 language-agnostic specification (`spec/v1/`) + 1 embeddable library per language** (with tree-shakeable subpath exports):

| Module / Subpath | Status | Purpose |
|---|---|---|
| [`spec/v1/`](./spec/v1) (`@viaalink/runrail/spec/*`) | **Shipped (CI-verified)** | Canonical `flow`, `protocols`, `trace`, and `suspension` JSON Schemas + **150-case Conformance Suite (`ADR-0001`–`ADR-0007` + R1b–R1e) + 6 JSON vectors (+1 programmatic -0 = 7 JCS/Merkle tests)** |
| [`src/`](./src) (`@viaalink/runrail`) | **Shipped (CI-verified)** | Zero-dependency TypeScript/Bun/Node/Browser static verifier & engine (`validate`, `plan`, `run`, `suspend/resume`, `verifyTrace`, three-way `replay`, `Accounting`, `mermaid`, CLI) |
| [`src/authz/`](./src/authz) (`@viaalink/runrail/authz`) | **Shipped (CI-verified)** | Zero-dependency OpenID AuthZEN 1.0 HTTP adapter for `authorizeResume` & `authorizeCall` (Cedar / OPA / Cerbos / gateway PDP) |
| [`src/mcp/`](./src/mcp) (`@viaalink/runrail/mcp`) | **Shipped (CI-verified)** | Typed tool-manifest bridge (`mcp.json` → static `PortSpec`s) constraining external MCP servers with fail-closed `T2` + `ownerAnswer` gates |
| [`src/triggers/`](./src/triggers) (`@viaalink/runrail/triggers`) | **Shipped (CI-verified)** | Declarative `trigger: { on, match }` event router, cron matcher, and allowlisted zero-shell `via.task` executor |
| [`skills/runrail-validate/`](./skills/runrail-validate/SKILL.md) | **Shipped (Portable Skill)** | Conformance validation & adversarial input-testing runbook for external CLI/tool pipelines |
| [`site/`](./site) | **Private Review (`127.0.0.1`)** | Stage 0 specification portal & interactive 3-scenario static-verifier simulator (`noindex`) |

> **Honest Scope & Kotlin Parity:** `runrail-ts`, `spec/v1`, `/authz`, `/mcp`, and `/triggers` are tested code today (**178 tests / 934 assertions passing**: 150 flow conformance cases + 6 JSON digest vectors + 1 programmatic `-0` test + 12 security/ADR unit tests + 6 MCP + 3 triggers; `v1.0.0-alpha.2`). Standalone pure-Kotlin `com.viaalink.runrail` (`runrail-kt`) passes 42/150 baseline cases + 6 JSON vectors and needs `ADR-0001`–`ADR-0007` + `R1b`–`R1e` ported before public `v1.0` parity. The Android app's in-tree `Trace.kt` still uses `fnv1a64:`. See [`CONFORMANCE.md`](./CONFORMANCE.md) §3 for the authoritative per-runtime status table and [`docs/adr/`](./docs/adr) (`ADR-0001`–`ADR-0007`).

---

## Quick Verification

```bash
bun install
just check          # Strict TypeScript check + 178 tests (150 conformance + 7 JCS/Merkle + 12 security/ADR + 6 MCP + 3 triggers) + 5 example flows + Kotlin fixture check + 11-file count audit
just review-bundle  # Run live proof checks + automated consistency audit and export ONE single review file (dist/runrail-review-bundle.md)
just spec-bundle    # Generates dist/runrail-spec-review-bundle.md (+ commit-stamped copy) for review
just spec-serve     # Opens the private Spec & Interactive Verification Portal on http://127.0.0.1:7390
```

---

## Static Verification, Security Guarantees & Regulatory Auditability

Runrail treats every workflow definition as **untrusted input** until Phase 1 static analysis proves it satisfies the contract. Zero side effects can occur before validation succeeds:

1. **Fail-Closed Static Analysis (Phase 1):** Rejects graph cycles (`cycle`), recursive subflow cycles (`call_cycle`), unknown ports, unbound required ports, invalid loop bounds (`invalid_repeat_bound`, `invalid_foreach_limit`), invalid `Call.pin` hashes, and retries on gated actions (`retry_on_gated_action`) before step 1 executes. Expressions run inside a bounded, prototype-safe, finite-number JSONLogic subset with no `eval()` or arbitrary code execution.
2. **Un-Downgradeable Trust Floor & Human Oversight (GDPR Art. 22):** Effective trust is always `max(descriptor.trust, node.trust)` and cannot be lowered by workflow fields or registry overrides. Mutating `T2`/`T3` actions statically require an `ownerAnswer` port wired directly to an allowlisted human `await` channel (`decision_not_an_answer` blocks expressions, hosts, and webhooks before execution). Refusal (`{ approved: false }`) enforces `Skipped:OwnerDenied` ahead of `ready` predicates.
3. **Single-Use Authenticated Suspensions:** Pausing at `await` freezes only minimal upstream `pins` with secrets redacted, binds the snapshot to `documentDigest` + `gates`, and requires a unique `suspensionId`, a ≥ 16-byte HMAC secret (or external `verifySuspension` verifier), and atomic single-use `consumeSuspension` to prevent replay or mid-wait tampering.
4. **Tamper-Evident Audit Trail & Offline Replay (NEN 7510 / ISO 27001):** Every run emits a deterministic, path-ordered `TraceRecord` linked by a per-event SHA-256 hash chain (`eventDigest` → `traceDigest`, `ADR-0006`), authenticated `TraceEvent.approver` & `TraceEvent.executor` metadata (`ADR-0007`), dual conservation accounting (`entered == left + dropped` at run level and `accountedIn - accountedOut - accountedDropped` per hop), automatic `ParamType.Secret` redaction across nested scopes, and offline `replayFlow()` verification without re-invoking live external APIs.

See [`docs/COMPLIANCE-EVIDENCE.md`](./docs/COMPLIANCE-EVIDENCE.md) for the exact control-by-control mapping to **NEN 7510:2024**, **ISO 27001:2022 (Control 8.15)**, and **GDPR (Art. 5, 22, 32)**.

---

## One Open Specification for APIs, Contracts, Workflows & Living Diagrams From Code

Because `runrail-spec/v1` is a compact, language-neutral JSON IR with typed ports, static verification, Merkle digests, and built-in Mermaid export (`flowToMermaid()` / `runrail mermaid <flow.json>` / Kotlin `Mermaid.kt`), it acts as a shared contract across systems that traditionally spoke incompatible formats — and **generates living diagrams directly from code or JSON IR without executing side effects** (just like Python `reflow-py` extracts graphs from typed Python source):

| Domain | What Runrail Specifies | Concrete Examples |
|---|---|---|
| **APIs & Service Contracts** | Typed input/output `PortSpec`s, explicit `deliver` success contracts, bounded retries, and resource locks | REST/HTTP health & provisioning pipelines, webhook ingestion with fail-closed `T2` mutation gates, database schema/data migrations |
| **Living Diagrams From Code & Visual Workflows** | A single verifiable JSON IR generated from typed code (`reflow-py`, TS/Kotlin builders) or visual editors that exports live diagrams (`flowToMermaid()`) *and* executes against real live host adapters — zero stale wiki diagrams, zero arbitrary JS `Code` nodes | Extracting diagrams directly from Python/TS/Kotlin workflows, overlaying `TraceRecord` run outcomes on the same graph, or bridging **n8n**, **Windmill**, **Node-RED**, **Kestra**, and **BPMN / Mermaid** with real HTTP/CLI/SDK interfacing |
| **Auditable & Regulated Systems** | Immutable RFC 8785 `documentDigest`, hash-chained `TraceRecord`, secret redaction, dual conservation accounting, and GDPR Art. 22 human `await` boundaries | **NEN 7510** care-administration handovers & clinician sign-offs, **ISO 27001** infrastructure/security remediation (**SPATIA**), financial invoice & payout approvals |
| **Deterministic Offline Replay & Forensics** | Path-ordered `TraceEvent`s + per-output SHA-256 digests enabling `replayFlow()` with zero live network calls | Reproducing production incidents offline, verifying zero regressions before deploying a workflow edit, independent audit verification months after execution |
| **Typed External Tool Bridges (incl. MCP)** | Static per-tool descriptors (`mcp.<server>.<tool>`), OpenID AuthZEN PDP hooks (`authorizeCall` / `authorizeResume`), and fail-closed `T2` defaults | GitHub PR review & gated merge (`examples/03-github-pr-review-approve.flow.json`), ticketing/CRM tool servers, multi-host fleet sweeps (`examples/05-fleet-health-sweep-bounded.flow.json`) |

### Shipped Executable Examples (`examples/`)

- **`01-multi-node-service-recovery.flow.json`** — Multi-host API health probe (`T0`), deterministic JSONLogic escalation rule, authenticated operator `await` gate, gated service restart (`T2`), and post-restart `deliver` verification.
- **`02-storage-mount-recovery.flow.json`** — Storage mount diagnostic & lock-serialized recovery workflow with secret-safe audit traces.
- **`03-github-pr-review-approve.flow.json`** — CI/API contract pipeline that checks build/diff status (`T0`), suspends for signed human approval (`await` + AuthZEN), and executes the merge (`T2`) pinned to `documentDigest`.
- **`04-forged-ai-approval-blocked.flow.json`** — Negative security proof: demonstrates Phase 1 rejecting a forged `{ approved: true }` expression with `decision_not_an_answer` before a single external interface runs.
- **`05-fleet-health-sweep-bounded.flow.json`** — Bounded `forEach` fleet sweep with `Collect.Keyed` and dual conservation accounting (`entered == left + dropped`) so zero silent drops can pass as `Ok`.

---

## Constraining Untrusted External Callers (Scripts, MCP Servers & LLMs)

Runrail is **not** an LLM or agent framework — it contains no model runtime, prompt orchestrator, or generative component. Instead, it serves as a **fail-closed static verification boundary** when untrusted external callers (such as third-party scripts, webhooks, MCP servers, or external LLMs) propose workflows or invoke external tools:

- **External tool isolation (`@viaalink/runrail/mcp`):** Third-party MCP server tools are imported as typed `PortSpec` descriptors that default fail-closed to `T2` + `ownerAnswer` unless explicitly allowlisted as read-only by the host operator.
- **Adversarial input stress testing:** To verify that Runrail's static verifier holds under malformed or adversarial machine-generated workflows, we maintain an external caller stress-test harness ([`scripts/benchmark-ai-authoring.ts`](./scripts/benchmark-ai-authoring.ts), methodology in [`docs/proposals/r2/BENCHMARK-AI-AUTHORING.md`](./docs/proposals/r2/BENCHMARK-AI-AUTHORING.md)). Across 144 externally generated candidate workflows (including explicit approval-bypass attempts) plus 8 hostile engine regression vectors, Phase 1 static validation and runtime gates allowed **`0/144` unapproved gated executions** (`missing_owner_answer` / `decision_not_an_answer`) with zero engine crashes.

---

## Normative Specification & Governance

* [**`spec/v1/CANONICALIZATION.md`**](./spec/v1/CANONICALIZATION.md) — Normative RFC 8785 (JCS) + SHA-256 rules and recursive Merkle `Shapes.document` preimage specification.
* [**`spec/v1/SEMANTICS.md`**](./spec/v1/SEMANTICS.md) — Normative static validation precedence, strict JSONLogic (`{"obj": {...}}`), `Collect.Keyed` (`List<ItemResult@1>`), do-while `Repeat`, ADR 0018 `needs`/`placement`, dual accounting conservation, `Deliveries.settle()`, and secret redaction/re-binding on `resume()`.
* [**`spec/v1/GLOSSARY.md`**](./spec/v1/GLOSSARY.md) — Normative v1 wire terminology and `suspensionId` format rules.
* [**`spec/v1/KOTLIN-COMPATIBILITY.md`**](./spec/v1/KOTLIN-COMPATIBILITY.md) — Wire parity with `com.viaalink.runrail` and the embedded Android `fnv1a64` → `sha256` migration guide.
* [**`CONFORMANCE.md`**](./CONFORMANCE.md) — Conformance suite gate (`spec/v1/conformance/suite.json`), live per-runtime status table, and naming/conformance rules.
* [**`GOVERNANCE.md`**](./GOVERNANCE.md) — Maintainer structure, RFC process, and backwards-compatibility policy.

## Knowledge Transfer & Documentation

* [**Compliance & Audit Evidence (NEN 7510, ISO 27001, GDPR Art. 22)**](./docs/COMPLIANCE-EVIDENCE.md) — Concrete mapping from Runrail's static gates, secret redaction, hash-chained traces, and offline replay to regulatory audit controls.
* [**Philosophy, Lineage & Developers**](./docs/PHILOSOPHY.md) — Pure, replayable document logic; `v0`→`v4` lineage (Kelvin R. Wuite, Max Sukhorukov, Alex Brechko); `reflow-py` vs `runrail-kt` vs `runrail-ts`; the Overhead Boundary Rule; Building Blocks; Accounting conservation (`entered == left + dropped`).
* [**Viaalink Ecosystem, Auditability, Sectors & `@viaalink/sdk`**](./docs/VIAALINK-ECOSYSTEM-AND-SDK.md) — Post-execution traceability vs. imperative glue code; impact for regulated sectors; how Runrail powers Viaalink applications (Mobile, Desktop, SPATIA, `via` fleet).
* [**Canonical Specification Overview (`runrail-spec/v1`)**](./docs/SPEC.md) — The 6-phase lifecycle, all 7 node primitives paired 1:1 with `Flow.kt` and `flow.schema.json`, `Suspension`, `Trace`, and `deliver` contracts.
* [**Developer Guide & External Tool Bridges**](./docs/DEVELOPER-GUIDE.md) — Writing leaf Host Ops, constraining external `mcp.json` tool servers with automatic `T2` / `ownerAnswer` gates, time-travel replay debugging, and closing unauthenticated resume channels.
* [**Comparison & Runrail Studio Roadmap**](./docs/COMPARISON-AND-ROADMAP.md) — Runrail vs. n8n, Temporal, Windmill, and raw `via.yaml`, plus the roadmap to **Runrail Studio** and SPATIA integration.

## License (REUSE 3.3 / SPDX Compliant)

This repository complies with the [REUSE 3.3 Specification](https://reuse.software/) (`just reuse` / `uvx reuse lint`). Full canonical license texts live in [`LICENSES/`](./LICENSES) and non-commentable asset mappings in [`REUSE.toml`](./REUSE.toml):

* **Code, JSON Schemas & Conformance Suite:** `MIT` — see [`LICENSES/MIT.txt`](./LICENSES/MIT.txt) and [`LICENSE`](./LICENSE).
* **Normative Specification Prose & Documentation:** `CC-BY-4.0` — see [`LICENSES/CC-BY-4.0.txt`](./LICENSES/CC-BY-4.0.txt), [`LICENSE-SPEC`](./LICENSE-SPEC), and [`NOTICE`](./NOTICE).
* **Bundled Offline Portal Web Fonts:** `OFL-1.1` — see [`LICENSES/OFL-1.1.txt`](./LICENSES/OFL-1.1.txt).

Designed by Kelvin R. Wuite / Viaalink.
