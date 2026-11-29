# Reflow Conformance Program

Version: `1.0-draft` · Spec Revision: `reflow-spec/v1 R1` · Status: pre-release proposal

---

## 1. The Suite Is the Gate

Conformance to `reflow-spec/v1` means passing **all** cases in the canonical [`spec/v1/conformance/suite.json`](./spec/v1/conformance/suite.json), unmodified, consisting of:
1. **All 42 flow conformance cases**, covering:
   * Static rejection & precedence (`unknown_kind`, `unknown_port`, `schema_mismatch`, `decision_not_an_answer`, `missing_owner_answer`, `unbound_required_port`, `cycle`, `unreachable`, `missing_required_env`, `secret_default`, `call_unresolved`, `call_pin_form`, `call_pin_mismatch`, `await_in_call`)
   * Execution & control flow (`ready` override with `$.bound`, order-only `after`, `onError: Skip`, `forEach` `Keyed`/`onItemError: Fail`/`carry`/`limit`/`scope`, bounded `repeat` `Fail`/`Stop`/`stateName`/`scope`, `resource`/`lock` serialization, ADR 0018 `needs` → `placement`, per-hop `Accounting.kt` + `Deliveries.settle()` `trace.shortfalls(lost: true)`, run-level accounting conservation + custom `Failed.code` normalization)
   * Suspension, resume & replay (`minimal pins`, `document_digest_mismatch`, secret redaction across `TraceEvent` / `Suspension.pins` / `context` / `priorEvents`, live secret param re-binding on `resume()`, deterministic `replayFlow()` + `outputsDigest`)
2. **All 5 RFC 8785 (JCS) digest vectors** (nested key sort, Unicode, minimal flow shape, IEEE 754 number formatting edge cases, UTF-16 code-unit vs. UTF-8 surrogate key sort).
3. **The recursive Merkle `documentDigest` exclusion vector** (including all intermediate preimages proving invariance under `layout`, `version`, `trigger`, `description`, and unreachable draft nodes).

Once `reflow-spec/v1` is publicly released, an implementation that passes every case with publicly verifiable CI evidence may claim **"Reflow-Spec Conformant v1"** and be listed in the conformance register below.

> **Canonical Rule:** Whenever normative prose and `spec/v1/conformance/suite.json` appear to conflict, **`suite.json` is the executable source of truth** until an RFC/PR reconciles both.

---

## 2. Harness Requirements

Implementations supply their own test harness; the harness MUST:
* Load `fixtureRegistry` directly from `suite.json` (no hidden registries).
* Treat case-level `env`, `params`, `subflows`, and `resumeAnswer` as harness inputs, never as `FlowDefinition` properties.
* Report every case as pass/fail with observed values; **no case may be skipped**, and every `expect` assertion MUST be verified in full (including `intermediates` on the Merkle exclusion vector).

---

## 3. Known Gaps Per Runtime (Public, Always Current)

This table is **normative** and MUST be updated in the same PR as any conformance change. **An implementation with open gaps — or without a public CI run once `v1` is launched — is NOT conformant and MUST NOT use the conformance mark.**

| Runtime | Location | Conformance Status (Today) | Verified Evidence | Open Gaps |
|---|---|---|---|---|
| **`reflow-ts`** | `@viaalink/reflow` (`viaalink/reflow`) | **Pre-release — 42/42 flow cases + 6/6 digest vectors passing** *(conformance mark withheld until public v1.0 launch)* | Private GitHub Actions `Reflow CI` (`bun test`: 54 pass, 0 fail, 221 assertions) | Public CI run required at public v1.0 launch |
| **`reflow-kt` (standalone)** | [`viaalink/reflow-kt`](https://github.com/viaalink/reflow-kt) (`main`, `com.viaalink.reflow`) | **Pre-release — 42/42 flow cases + 6/6 digest vectors + legacy `fnv1a64:` guard passing on `main`** *(conformance mark withheld until public v1.0 launch)* | `./gradlew clean test` + GitHub Actions `Reflow Kotlin CI` on `main` (`1cb3d4d`); verified in `viaalink/viaalink` PR #483 (255 suites / 1,224 Android tests → 1,193 passed, 0 failed, `desktopReportJar` + `lint-reflow-purity` 31/31 clean) | Public CI run required at public v1.0 launch |
| **`reflow-kt` (Android app)** | [`viaalink/viaalink` PR #483](https://github.com/viaalink/viaalink/pull/483) (`ext/reflow-kt` submodule) | **PR #483 green locally (1,193/1,193 tests)** — `develop` still on legacy embedded copy until PR #483 merges | Local Gradle + lint verification on PR #483; NATS MCP authentication hardening already merged in PR #482 (`bd5cab5`) | Merge PR #483 into `develop` (requires CI runner read access to private `viaalink/reflow-kt` or public visibility) |
| **`reflow-py`** | `viaalink/reflow-py` | **Not conformant yet** — suite status unpublished | None yet | Must wire `spec/v1/conformance/suite.json` into pytest CI and publish a passing run |
| **`reflow-go`** | Planned | **Not implemented** | — | Planned for Stage 3 |

Overstating any row in this table is a breach of the naming & conformance rules in §5 below.

---

## 4. Conformance Register

Upon public `v1.0` launch, a public append-only register of conformant implementations with links to verifiable CI evidence will be published at `https://viaalink.com/frameworks/reflow/conformance` (and mirrored in this repository). Any maintainer may list an implementation via PR with a passing CI link. Entries are never retroactively deleted on new suite revisions; they are annotated with the exact revision verified (e.g., `"Conformant to reflow-spec/v1 R1"`).

---

## 5. Naming & Conformance Claims (No Trademark Registration Required)

The **unmodified conformance suite and public CI register are the real gate** — not paid trademark registration or legal enforcement:
* Anyone may freely use **"Reflow"** and **"reflow-spec"** to refer to the specification, compatible implementations, or forks under [`LICENSE`](./LICENSE) (MIT) and [`LICENSE-SPEC`](./LICENSE-SPEC) (CC-BY-4.0).
* An implementation should claim **"Reflow-Spec Conformant v1"** (and display the public v1 badge once launched) **only** if it currently passes 100% of `spec/v1/conformance/suite.json` unmodified with a linked public CI run, naming the exact suite revision (e.g. `v1 R1`).
* Claiming conformance without passing the canonical suite is misleading and verifiable by anyone running a single failing case. Forks that alter normative behavior should clearly label themselves as a fork (e.g., *"fork of reflow-spec/v1"*).

---

## 6. Reporting Non-Conformance

If an implementation claims conformance and fails any canonical case in `suite.json`, open an issue in `viaalink/reflow` with the case ID, runtime version, and observed output. Listed maintainers have 60 days to fix the failure or withdraw the claim before the register entry is annotated.
