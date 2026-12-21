<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0002: Secret Parameters, Demand-Root Coverage & Delimiter-Safe Preimages in `documentDigest` (RFC B, RFC D & RFC I)

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-02
- **Continues:** `ADR-0001`
- **Affects:** `spec/v1/flow.schema.json`, `spec/v1/CANONICALIZATION.md`, `spec/v1/SEMANTICS.md`, `spec/v1/conformance/suite.json` (`44a`–`44e`, `46a`, `46b`, `51a`–`51e`), `src/validate.ts`, `src/digest.ts`
- **Digest impact:**
  - Flows with **no** `ParamType.Secret` env params and **no** `outputs`/`deliver` clauses keep **100% byte-identical** `documentDigest` values (Cases `44d`, `51c`, `documentDigestExclusionVector`).
  - Flows declaring `ParamType.Secret` env params append `|secrets:<sorted-names>`.
  - Flows declaring `outputs` or `deliver` include `shape(nodeId)` per entry, JCS-encode `deliver.because`, and walk `reachableCallsIn` from `targets ∪ outputs ∪ deliver.node`.

## Decision

1. **RFC B (`|secrets:` suffix):** Append `|secrets:<sorted Secret env names>` regardless of `required`; omit when empty (Cases `44a`–`44e`). Cosmetic env fields remain invariant (`44c`).
2. **RFC D (Full Demand-Root Coverage):** `reachableCallsIn` walks backwards from `targets ∪ outputs ∪ deliver.node`; `|outputs:` encodes `${k}=${v}=${shape(v)}`; `|deliver:` encodes `${d.node}=${shape(d.node)}:${expect}:${because}` (Cases `46a`, `46b`).
3. **RFC I (Delimiter Injection Prevention):**
   - `ParamSpec.name` and `ParamNode.name` MUST match `^[A-Za-z_][A-Za-z0-9_.-]{0,63}$` (rejecting `|`, `,`, etc. at Phase 1 precedence 1 with `invalid_env_name`, Cases `51a`–`51c`).
   - `deliver.because` is interpolated as `JCS(because)` (quoted, escaped JSON string) so free text containing `, : | =` cannot spoof adjacent entries or suffixes (Cases `51d`, `51e`).
4. **Scope Boundary:** `documentDigest` pins declarative flow wiring, expressions, contracts, and secret declarations - not external host binary code or LLM model weights.
