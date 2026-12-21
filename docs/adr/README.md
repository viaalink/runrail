<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Architecture Decision Records (ADRs)

This directory holds every **accepted** design decision for `runrail-spec/v1`.

**Why numbering jumps from `0007` to `0016`:** `ADR-0008` through `ADR-0015` are **proposed R2 drafts** stored in [`docs/proposals/r2/`](../proposals/r2/). They keep their reserved numbers so links and reviews never break, while accepted v1 decisions continue at `ADR-0016`.

## Accepted Decisions (`runrail-spec/v1`)

| ADR | Decision | Status | Suite Coverage |
|---|---|---|---|
| [ADR-0001](./ADR-0001-trust-floor-standing-grants-and-human-channels.md) | Executor trust floor, shape-bound standing grants, human channels, and fail-closed MCP defaults | Accepted (`TS`, `KT`, `PY` PR `#6`) | `43a`–`43e`, `45a`–`45b`, `49a`–`49d` |
| [ADR-0002](./ADR-0002-secret-demand-root-and-delimiter-safe-digest.md) | Secret parameters, full demand-root coverage, and delimiter-safe preimages in `documentDigest` | Accepted (`TS`, `KT`, `PY` PR `#6`) | `44a`–`44e`, `46a`–`46b`, `51a`–`51e` |
| [ADR-0003](./ADR-0003-call-cycles-secret-redaction-and-replay.md) | Static `call_cycle` rejection, substring secret redaction, and replay after redaction | Accepted (`TS`, `KT`, `PY` PR `#6`) | `45c`, `47a` |
| [ADR-0004](./ADR-0004-approval-semantics-channels-and-gated-bodies.md) | Affirmative `Approval@1` semantics, human-channel allowlist, and gated hosts inside loop/call bodies | Accepted (`TS`, `KT`, `PY` PR `#6`) | `48a`–`48d`, `49a`–`49d`, `50a`–`50e` |
| [ADR-0005](./ADR-0005-unambiguous-digest-preimages.md) | Unambiguous `documentDigest` preimages and identifier patterns | Accepted (`TS`, `KT`, `PY` PR `#6`) | `51a`–`51e` |
| [ADR-0006](./ADR-0006-trace-chain-taint-and-replay.md) | Hash-chained `TraceRecord` (`eventDigest` to `traceDigest`), redaction taint, and offline replay | Accepted (`TS`, `KT`, `PY` PR `#6`) | `52a`–`52f` |
| [ADR-0007](./ADR-0007-authorization-hooks-gates-and-identity.md) | OpenID AuthZEN authorization hooks, `Suspension.gates`, and approver/executor identity | Accepted (`TS`, `KT`, `PY` PR `#6`) | `53a`–`55b` |
| [ADR-0016](./ADR-0016-semantic-projection-of-the-trace.md) | Pure W3C PROV-O JSON-LD 1.1 projection of a finalized `TraceRecord` | Accepted (`TS`, `KT`, `PY` PR `#6`) | `semanticVectors.projection` (`64a`–`64f`) |
| [ADR-0017](./ADR-0017-semantic-annotations-and-lint-hints.md) | Optional `semantics` annotations on flow nodes and advisory lint hints | Accepted (`TS`, `KT`, `PY` PR `#6`) | `semanticVectors.annotations` (`65a`–`65j`), `lint` (`66a`–`66n`) |
| [ADR-0018](./ADR-0018-mid-flow-and-field-level-secret-redaction.md) | Mid-flow and field-level secret redaction via `PortSpec.redact` and `Secret@1` | Accepted (`TS`, `KT`, `PY` PR `#6`) | `secretRedactionVectors` (`67a`–`67f`) |
| [ADR-0019](./ADR-0019-authenticated-single-use-suspensions-and-runtime-hardening.md) | Authenticated single-use suspensions, retry clamping, and R1b–R1e runtime hardening | Accepted (`TS`, `KT`, `PY` PR `#6`) | `56a`–`63b`, `15c`, `59e` |
| [ADR-0020](./ADR-0020-typed-contract-dsl-and-runrail-json-convention.md) | Typed `protocol()` / `flowable()` / `defineFlow()` authoring DSL and `<name>.runrail.json` convention | Accepted (`TS`, `KT`, `PY` PR `#6`) | Unit & DX suites per runtime |

## Proposed R2 Decisions (`docs/proposals/r2/`)

Planned case IDs in R2 proposals use the next free range (`68a+`) after the shipped v1 suite (`01`–`67f`).

| ADR | Proposal | Status |
|---|---|---|
| [ADR-0008](../proposals/r2/ADR-0008-closed-authoring-surface-and-repair-contract.md) | Closed authoring surface and machine-repairable validation issues | Proposed (R2; lint hint shape previewed in `ADR-0017`) |
| [ADR-0009](../proposals/r2/ADR-0009-alignment-with-authorization-standards.md) | Alignment with external authorization standards (AuthZEN and MCP enterprise auth) | Partially implemented (AuthZEN hooks shipped in `ADR-0007`; MCP enterprise auth Proposed R2) |
| [ADR-0010](../proposals/r2/ADR-0010-flow-release-approval.md) | Flow release approval (only approved digests run) | Proposed (R2) |
| [ADR-0011](../proposals/r2/ADR-0011-rule-generated-flow-and-change-summary.md) | Rule-generated flow summary and change summary | Proposed (R2) |
| [ADR-0012](../proposals/r2/ADR-0012-regression-by-replay.md) | Regression by replay across flow versions | Proposed (R2) |
| [ADR-0013](../proposals/r2/ADR-0013-run-budgets.md) | Run budgets (time, call count, and cost limits) | Proposed (R2) |
| [ADR-0014](../proposals/r2/ADR-0014-tenant-scoping.md) | Tenant scoping of grants, channels, secrets, catalogs, and suspensions | Proposed (R2) |
| [ADR-0015](../proposals/r2/ADR-0015-personal-data-in-traces.md) | Personal data classification, minimization, retention, and erasure in traces | Proposed (R2) |

See [`CONFORMANCE.md`](../../CONFORMANCE.md) for the authoritative per-runtime parity matrix and [`GOVERNANCE.md`](../../GOVERNANCE.md) for how new ADRs are proposed and ratified.
