<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Handover: Runrail ADR-0008 … ADR-0015 (customer- and AI-authored flows)

**Date:** 2026-12-03 · **Status of all eight:** Proposed (parked for R2 after R1c external review + Kotlin parity).
**Updated:** Prerequisites RFC I–M (`ADR-0005`–`ADR-0007`), R1b (`56a`–`59d`), and R1c (`60a`–`63b`, **136 core conformance cases**) are now **implemented and tested in TypeScript**.

## Goal these serve

Not adoption. Two things:

1. **Auditability for your own company:** for any run, show which workflow version ran, who accepted that version, who approved each gated action, and what data was kept.
2. **Customers designing and adapting their own flows, with AI:** the flow and its author are untrusted; everything safe must come from what the host controls (catalogue, releases, budgets, scopes).

## The eight R2 ADRs

| ADR | Subject | Layer | Touches `documentDigest` | Depends on |
|---|---|---|---|---|
| `ADR-0008` | Closed authoring surface, static expression check, normative issue format with repair hints | Core | No | Identifier patterns (`ADR-0005`, **shipped**) |
| `ADR-0009` | Alignment with AuthZEN and MCP Enterprise-Managed Authorization | Host profile + adapters | No | Authorization hooks (`ADR-0007`, **shipped**) |
| `ADR-0010` | Flow release approval: only approved digests run | Core hook + host profile | No | `ADR-0011` for the summary it records |
| `ADR-0011` | Rule-generated flow summary and change summary | Core (pure) | No | Catalogue (`ADR-0008`) |
| `ADR-0012` | Regression by replay against an edited flow | Core (pure) | No | Stored flow per released digest (`ADR-0010`) |
| `ADR-0013` | Run budgets | Core + host profile | No | — |
| `ADR-0014` | Tenant scoping of grants, channels, secrets, catalogues, suspensions | Core + host profile | No | `ADR-0010` for digest-bound grants |
| `ADR-0015` | Personal data in traces: classes, value store, retention, erasure | Core + host profile | No | Trace chain & taint (`ADR-0006`, **shipped**) |

None of the eight changes `documentDigest`. They can all land after the R1b freeze as revision R2.

## Suggested order

1. **`ADR-0008`** — small, moves a runtime failure to Phase 1, and fixes the interface the AI works against.
2. **`ADR-0013`** — small, closes the cost gap, independent of the rest.
3. **`ADR-0011`** — pure functions with test vectors; needed by `ADR-0010`.
4. **`ADR-0010`** — the main control for AI-edited flows.
5. **`ADR-0014`** — required before a second customer shares a host.
6. **`ADR-0012`** — builds on `ADR-0010`'s stored flows.
7. **`ADR-0015`** — largest; builds on the shipped `ADR-0006` trace chain and taint model.
8. **`ADR-0009`** — expands the shipped AuthZEN adapter (`src/authz/index.ts`) with MCP enterprise authorization.

## Prerequisites from R1 / R1b (Now Shipped)

- **Identifier patterns (`ADR-0005` / RFC I):** **Shipped** across all 6 identifier fields (`flow.id`, `node.id`, `env.name`/`param.name`, `toPort`, `PortSpec.name`, `outputs` keys, `Call.flow`) + JCS-encoded `deliver.expect`/`because`.
- **Trace chain and taint (`ADR-0006` / RFC J):** **Shipped** (`eventDigest`, `traceDigest`, `tainted: true`, offline replay with separate `recomputed`, `consistent`, `unverifiable`, and `mismatched` counts; external `sha256sum` verified on `52a`).
- **Authorization hooks & approver identity (`ADR-0007` / RFC K):** **Shipped** (`authorizeResume`, `authorizeCall`, mandatory `subject`, `createAuthzenAuthorizer` fail-closed adapter).
- **`Suspension.gates` (`ADR-0007` / RFC L) & executor identity (`RFC M`):** **Shipped**, including evaluated `config` when inputs are pinned (`dynamic: false`).
- **`R1b` & `R1c` Security Hardening (`56a`–`63b`):** **Shipped** — mandatory suspension authentication (`suspension_unauthenticated`), single-use `Suspension.suspensionId` + atomic `consumeSuspension` (`suspension_consume_required`, `suspension_already_used`, `suspension_consume_failed`), fail-fast configuration check on first run, static + runtime non-idempotent gated retry ban (`retry_on_gated_action` + `maxAttempts = 1`), and machine-readable `ValidationIssue.pattern` sourced from `flow.schema.json`.

## New document to create in R2

`spec/v1/HOST-PROFILE.md` — "Managed host profile". It collects the MUST rules for hosts that let customers or AI author flows (from `ADR-0010` §3, `ADR-0013` §5, `ADR-0014` §5, `ADR-0015` §5). Reason: it keeps the core spec small. An embedded single-owner use (your own apps) conforms to the core; a multi-customer platform conforms to core + profile. Give the profile its own section in `suite.json` (`profileCases`) so the 136 core cases stay the conformance gate.

## New surface, in one place

| Kind | Names |
|---|---|
| Static codes | `invalid_expression`, `budget_statically_exceeded`, `foreach_limit_required` |
| Run / resume codes | `flow_not_released`, `tenant_mismatch`, `suspension_expired`, `Failed:budget_exceeded`, `Failed:grant_expired` |
| Functions | `describeCatalog`, `describeFlow`, `diffFlows`, `regress`, `regressCorpus` |
| Hooks | `resolveRelease` (builds on shipped `authorizeResume`, `authorizeCall`, `consumeSuspension`) |
| Schemas | `issues.schema.json`, `catalog.schema.json`, `summary.schema.json`, `release.schema.json`, `regression.schema.json` |
| Descriptor fields | `ExecutorDescriptor.summary`, `.cost`, `.sharedLock`; `PortSpec.dataClass`; `ParamSpec.dataClass` |
| Trace fields | `release`, `usage`, `limits`, `tenantId`, `retention`, `digestKeyId`, per-event `grant` |
| Suite cases to write | `64a`–`69h` plus `describeVectors`, `diffVectors` (about 50 profile cases) |

## Remaining decisions for R2

1. **Trigger changes (`ADR-0010`):** covered by release approval, or left to host policy?
2. **Break-glass (`ADR-0010`):** may anyone run an unreleased digest in an emergency?
3. **Flow-declared budgets (`ADR-0013`):** defer to v2, or add in R2?
4. **Secrets as a data class (`ADR-0015`):** merge the two mechanisms, or keep redaction separate?
5. **Operator table (`ADR-0008`):** verify all **37** operators from `src/jsonlogic.ts` against the Kotlin engine before freezing `ADR-0008`.

## What has not been proven

- **AI authoring quality.** Your own "not yet proven" list has the benchmark. With this goal it is the main product risk. `ADR-0008` gives it a fixed interface: catalogue in, flow out, issues back. Measure two rates: first-pass validity, and **valid but wrong** (passes Phase 1, does not do what was asked, judged by which actions ran with what arguments). Only the second one is a safety number (gated-action-without-approval must stay `0%` by construction).
- **The catalogue is the root of trust.** Every guarantee here assumes executors are classified honestly (trust tier, data class, cost, summary phrase). A mislabelled executor defeats all of it. Reviewing the catalogue is a human job that no ADR removes.
- **External standards (`ADR-0009`)** are from 2026 and still moving. The facts in that ADR come from the primary pages linked in it; re-check before each release.

## How to explain it to a customer, in three sentences

> You or your AI assistant can write and change workflows, but only from building blocks we have classified, and nothing changes in production until a named person accepts that exact version.
> Before accepting, that person sees a summary generated from the workflow itself, and what the new version would have done on recent runs.
> Every run records which version ran, who accepted it, who approved each sensitive step, what it cost, and personal content is stored separately so it can be deleted without breaking the record.

Use it only once `ADR-0010`, `ADR-0011`, `ADR-0012`, `ADR-0013` and `ADR-0015` are implemented.
