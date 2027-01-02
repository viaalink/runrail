<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Conformance Program

Version: `1.0-draft` · Spec Revision: `runrail-spec/v1 R1e` · Status: pre-release proposal

---

## 1. The Suite Is the Gate

Conformance to `runrail-spec/v1 R1e` means passing **all** cases in the canonical [`spec/v1/conformance/suite.json`](./spec/v1/conformance/suite.json), unmodified, consisting of:
1. **All 150 flow conformance cases (baseline + RFC A–M + R1b/R1c security rules 56a–63b)**, covering:
   - Static rejection, trust floor & human-channel allowlist (`ADR-0001`, `ADR-0004` RFC G), call cycles (`ADR-0003` RFC C), T2 in bodies/callees (`ADR-0004` RFC H), delimiter-safe identifier names (`ADR-0005` RFC I) & precedence (`invalid_env_name`, `invalid_port_name`, `invalid_output_name`, `invalid_flow_name`, `unknown_kind`, `unknown_port`, `schema_mismatch`, `decision_not_an_answer`, `missing_owner_answer`, `unbound_required_port`, `cycle`, `call_cycle`, `unreachable`, `missing_required_env`, `secret_default`, `call_unresolved`, `call_pin_form`, `call_pin_mismatch`, `await_in_call`; cases `43a`–`43e`, `45a`–`45c`, `49a`–`49d`, `50a`–`50e`, `51a`–`51c`)
   - Execution, engine-enforced denial (`ADR-0004` RFC F) & control flow (`Approval@1` `{ approved: boolean }` validation + `invalid_owner_answer`, `Skipped:OwnerDenied` ahead of `ready`, `ready` override with `$.bound`, order-only `after`, `onError: Skip`, `forEach` `Keyed`/`onItemError: Fail`/`carry`/`limit`/`scope`, bounded `repeat` `Fail`/`Stop`/`stateName`/`scope`, `resource`/`lock` serialization, `needs` → `placement`, per-hop accounting + `Deliveries.settle()` `trace.shortfalls(lost: true)`, run-level accounting conservation + custom `Failed.code` normalization; cases `48a`–`48d`)
   - Suspension, resume, secret/demand-root/JCS-`because` digests (`ADR-0002`, `ADR-0005`), derived secret redaction (`ADR-0003`), hash-chained traces & redaction taint (`ADR-0006` RFC J, `52a`–`52f`), and AuthZEN authorization hooks, `Suspension.gates`, and approver/executor identity (`ADR-0007` RFC K/L/M, `53a`–`55b`).
2. **All 5 RFC 8785 (JCS) JSON digest vectors** (including `inputText` for `-0 → 0` + programmatic IEEE 754 `-0` check) and the **recursive Merkle `documentDigest` exclusion vector** (all intermediate preimages verified).
3. **All 30 semantic vectors in `semanticVectors`** (unreleased, `ADR-0016` and `ADR-0017`): 6 projection vectors (`64a` to `64f`: `traceToProv` output and its JCS digest), 10 annotation vectors (`65a` to `65j`: `documentDigest` with and without node `semantics`, `invalid_semantics`), and 14 lint vectors (`66a` to `66n`: the exact hint list of `lintFlow` / `lintTrace`). They are pure-function vectors with their input inline, not flow cases, and are not part of the 150.

Once `runrail-spec/v1 R1e` is publicly released, an implementation that passes every case with publicly verifiable CI evidence may claim **"Runrail-Spec Conformant v1"** and be listed in the conformance register below.

> **Canonical Rule:** Whenever normative prose and `spec/v1/conformance/suite.json` appear to conflict, **`suite.json` is the executable source of truth** until an RFC/PR reconciles both.

---

## 2. Harness Requirements

Implementations supply their own test harness; the harness MUST:
- Load `fixtureRegistry` directly from `suite.json` (no hidden registries).
- Treat case-level `env`, `params`, `subflows`, `humanChannels`, and `resumeAnswer` as harness inputs, never as `FlowDefinition` properties.
- For `semanticVectors.projection`: call the projection with the vector's `trace`, and its `flow` and `base` when present; the result MUST equal `expect.prov` plus the `@context` of `spec/v1/trace.context.jsonld`, and `sha256(JCS(result))` MUST equal `expect.jcsDigest`. For `semanticVectors.annotations`: `kind: "digestVector"` checks `expect.documentDigest` (and every listed intermediate), `kind: "digestPair"` checks `expect.digestsEqual` (and, when `expect.outputsEqual` is set, that both flows run to the same outputs), `kind: "validity"` checks `expect.valid` and the first issue code. For `semanticVectors.lint`: lint the vector's `flow` with `fixtureRegistry` and its `humanChannels` (or its `trace`); the hint list MUST equal `expect.hints` exactly, in order, and Phase 1 validation of the same flow MUST contain no hint.
- Report every case as pass/fail with observed values; **no case may be skipped**, and every `expect` assertion MUST be verified in full (including `intermediates` on the Merkle exclusion vector and `52a` hash-chain vector).

---

## 3. Known Gaps Per Runtime (Public, Always Current)

This table is **normative** and MUST be updated in the same PR as any conformance change. **An implementation with open gaps - or without a public CI run once `v1` is launched - is NOT conformant and MUST NOT use the conformance mark.**

> **v1.0 Parity Gate:** `v1.0` means verified cross-language parity, not TypeScript alone. Until TypeScript (`runrail-ts`), Kotlin (`runrail-kt`), and Python (`runrail-py`) all pass the canonical conformance suite with byte-identical digests, `runrail-spec/v1` remains explicitly **in development (`v1.0.0-alpha.x`, pre-freeze)**.

| Runtime | Location | Conformance Status (Today) | Verified Evidence | Open Gaps |
|---|---|---|---|---|
| **`runrail-ts`** | `@viaalink/runrail` (`viaalink/runrail` `v1.0.0-alpha.2`) | **Pre-release - 150/150 flow cases + 6/6 JSON vectors passing** *(conformance mark withheld until public v1.0 launch)* | Local + Private CI `bun test`: **178 pass, 0 fail, 934 assertions** (150 flow cases + 6 JSON vectors + 1 programmatic `-0` JCS test + 12 security/ADR unit tests + 6 MCP + 3 triggers) | Public CI run required at public v1.0 launch. Additive pre-1.0 vectors passing locally: `ADR-0016`/`ADR-0017` (30/30 in `test/semantics.test.ts`, `test/annotations.test.ts`, `test/lint.test.ts`) and `ADR-0018` (`67a`–`67f`, 6/6 in `test/secret-redaction.test.ts`) |
| **`runrail-kt` (standalone)** | `viaalink/runrail-kt` (`main`, `com.viaalink.runrail`) | **Pre-release - 150/150 flow cases + 7/7 JCS/Merkle + 30/30 ADR-0016/0017 + 6/6 ADR-0018 passing** *(conformance mark withheld until public v1.0 launch)* | `./gradlew check` on `viaalink/runrail-kt` (`cbb5ced`, PR #25): **224 tests pass, 0 fail** (150 flow cases + 7 JCS/Merkle + 6 PROV-O + 10 annotation + 14 lint + 166 golden digests + 6 ADR-0018 secret redaction + 195 pure Kotlin semantics + `RunrailDsl`, Kover 89.67%, REUSE 3.3 compliant) | Public CI run required at public v1.0 launch (and Android app cutover off legacy in-tree `fnv1a64:`) |
| **`runrail-kt` (Android in-tree)** | Viaalink Android app (legacy in-tree engine) | **Not yet conformant to `sha256:`**: in-tree `Trace.kt` still uses `fnv1a64:` | `scripts/check-kotlin-compat.ts` confirms 2 production fixtures parse cleanly with 4 upgrade warnings (`fnv1a64:` digest, placement, trust, suspension) | Replace legacy in-tree engine with conformant `com.viaalink.runrail` (`sha256:` + `ADR-0001`–`0007`). Additive vectors `64a` to `67f` not implemented |
| **`runrail-py`** | `viaalink/runrail-py` | **Not conformant yet**: suite status unpublished | None yet | Wire `spec/v1/conformance/suite.json` into pytest CI and publish a passing run. Additive vectors `64a` to `67f` (`ADR-0016`, `ADR-0017`, `ADR-0018`) not implemented |
| **`runrail-go`** | `github.com/viaalink/runrail/go` (`go/`, pure Go, zero external deps) | **Pre-release - 150/150 flow cases + 6/6 JSON vectors passing** *(conformance mark withheld until public v1.0 launch)* | `go vet ./... && go test -race -count=1 ./...`: **150/150 flow cases + 5/5 RFC 8785 JCS vectors + 1/1 programmatic `-0` test + 1/1 Merkle `documentDigest` exclusion vector (with intermediates), 0 fail, 0 skips, 0 races** | Public CI run required at public v1.0 launch |

Overstating any row in this table is a breach of the naming & conformance rules in §5 below.

---

## 4. Conformance Register

Upon public `v1.0` launch, a public append-only register of conformant implementations with links to verifiable CI evidence will be published at `https://viaalink.com/frameworks/runrail/conformance` (and mirrored in this repository). Any maintainer may list an implementation via PR with a passing CI link. Entries are never retroactively deleted on new suite revisions; they are annotated with the exact revision verified (e.g., `"Conformant to runrail-spec/v1 R1e"`).

---

## 5. Naming & Conformance Claims (No Trademark Registration Required)

The **unmodified conformance suite and public CI register are the real gate**: not paid trademark registration or legal enforcement:
- Anyone may freely use **"Runrail"** and **"runrail-spec"** to refer to the specification, compatible implementations, or forks under [`LICENSE`](./LICENSE) (MIT) and [`LICENSE-SPEC`](./LICENSE-SPEC) (CC-BY-4.0).
- An implementation should claim **"Runrail-Spec Conformant v1"** (and display the public v1 badge once launched) **only** if it currently passes 100% of `spec/v1/conformance/suite.json` unmodified with a linked public CI run, naming the exact suite revision (e.g. `v1 R1`).
- Claiming conformance without passing the canonical suite is misleading and verifiable by anyone running a single failing case. Forks that alter normative behavior should clearly label themselves as a fork (e.g., *"fork of runrail-spec/v1"*).

---

## 6. Reporting Non-Conformance

If an implementation claims conformance and fails any canonical case in `suite.json`, open an issue in `viaalink/runrail` with the case ID, runtime version, and observed output. Listed maintainers have 60 days to fix the failure or withdraw the claim before the register entry is annotated.
