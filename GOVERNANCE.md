<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Spec Governance

Version: `1.0-draft` · Status: proposal · Maintainer: Kelvin R. Wuite (Viaalink)

---

## 1. What This Governs

The normative contents of `spec/v1/`:
* The four JSON Schemas (`flow.schema.json`, `protocols.schema.json`, `trace.schema.json`, `suspension.schema.json`)
* The executable conformance suite (`spec/v1/conformance/suite.json`)
* The normative prose documents (`spec/v1/SEMANTICS.md`, `spec/v1/CANONICALIZATION.md`, `spec/v1/KOTLIN-COMPATIBILITY.md`, `spec/v1/SEMANTIC-PROJECTION.md`, `spec/v1/LINT.md`) and the JSON-LD context `spec/v1/trace.context.jsonld`
* The conformance status table in [`CONFORMANCE.md` §3](./CONFORMANCE.md#3-known-gaps-per-runtime-public-always-current)

Editorial and narrative content (`docs/PHILOSOPHY.md`, `docs/COMPARISON-AND-ROADMAP.md`, `docs/VIAALINK-ECOSYSTEM-AND-SDK.md`, `site/`) is governed informally.

---

## 2. Principles

1. **The spec is the contract, not the code.** Runtimes conform to the spec; the spec is never defined implicitly by one runtime's quirks. When prose and `spec/v1/conformance/suite.json` disagree, **`suite.json` is canonical** until reconciled via PR.
2. **No silent breaks.** After the first public `runrail-spec/v1 R1e` release, any change that can alter an existing `documentDigest`, invalidate a stored `Suspension`, or flip a canonical suite outcome is a breaking change and requires a new major spec version.
3. **Honest gaps.** Every runtime's open conformance gaps are documented publicly in [`CONFORMANCE.md` §3](./CONFORMANCE.md#3-known-gaps-per-runtime-public-always-current) alongside [`spec/v1/KOTLIN-COMPATIBILITY.md`](./spec/v1/KOTLIN-COMPATIBILITY.md). We never claim conformance we have not proven in CI.
4. **ADR-first.** Normative design decisions are recorded as Architecture Decision Records before they are encoded in the spec. `ADR-0001…` in `docs/adr/` is the **spec ADR series**; `ADR 0011` (suspension-on-failure) and `ADR 0018` (needs-not-hostnames) belong to the **Viaalink app ADR series**.

---

## 3. Versioning

* **`runrail-spec/v1 R1e`, `v2`, … (Major Versions):** Breaking wire changes or semantic-digest-affecting changes only.
* **Suite Revisions (`v1 R1`, `v1 R2`, …):** Within a major version, the schemas and suite advance by revision for wording clarifications, additional conformance cases, and non-digest-breaking schema fixes. Revisions MUST keep all previously passing conformant implementations passing unless explicitly documenting previously undefined behavior (which MUST be stated in the changelog).
* Every release publishes a changelog entry naming what changed, whether digests are affected, and which known gaps closed.

---

## 4. Change Process (RFC-Light)

1. **Proposal:** A GitHub issue titled `RFC: <change>` describing the problem, proposed normative text, and impact on digests, stored suspensions, and the conformance suite.
2. **ADR:** Accepted proposals receive an ADR (`ADR NNNN`) before any schema or suite change.
3. **Implementation:** PRs updating spec files MUST update `spec/v1/conformance/suite.json` in the same PR. *A normative change without an executable test case is not a change.*
4. **CI Gate:** The canonical suite MUST pass against `runrail-ts` on every spec PR. Cross-language parity (`runrail-kt`, `runrail-py`, `runrail-go`) is verified at release time and reflected immediately in [`CONFORMANCE.md` §3](./CONFORMANCE.md#3-known-gaps-per-runtime-public-always-current).
5. **Release:** Tagged with a changelog entry and, where relevant, a migration note.

During the pre-adoption phase, Kelvin R. Wuite is the sole approver (benevolent-dictator phase). Once a second independent implementation is maintained outside Viaalink and listed in [`CONFORMANCE.md` §4](./CONFORMANCE.md#4-conformance-register) with passing CI evidence, governance transitions to a lightweight working group (2+ maintainers; ADR majority; major spec versions require maintainer unanimity).

---

## 5. Deprecation Policy

* Nothing may be removed within a major spec version after public `v1.0` launch. Deprecated fields remain accepted, documented, and annotated with a `$comment` deprecation note in the JSON Schema.
* Removal occurs only in the next major version, announced at least one major version in advance with a migration guide.
* Because `v1` has **not yet been publicly released**, the `v1.0.0-alpha.0` → `v1.0.0-alpha.1` Kotlin wire reconciliation (`op` → `kind`, `target` → `needs`, `flowId` → `flow`, `outputs[]` → `Record`, `required` → `optional`) shipped **before** public `v1` and is documented in [`KOTLIN-COMPATIBILITY.md` §3](./spec/v1/KOTLIN-COMPATIBILITY.md#3-wire-changes-since-v100-alpha0-reconciliation-to-kotlin-production-wire-format). From the first public `v1.0` release onward, this deprecation policy is strictly binding.

---

## 6. Forks

Forks are welcome under [`LICENSE`](./LICENSE) (MIT) and [`LICENSE-SPEC`](./LICENSE-SPEC) (CC-BY-4.0). A fork that alters normative behavior should clearly label itself as a fork (e.g., *"fork of runrail-spec/v1"*) and should not claim conformance to `runrail-spec` versions whose canonical suite it modified (see [`CONFORMANCE.md` §5](./CONFORMANCE.md#5-naming--conformance-claims-no-trademark-registration-required)).
