<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0003: Static `call_cycle` Rejection & Derived-Secret / Error-Message Substring Redaction + Replay Semantics (RFC C & RFC E)

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-02
- **Continues:** `ADR-0002`
- **Affects:** `spec/v1/SEMANTICS.md`, `spec/v1/conformance/suite.json` (`45c`, `47a`), `src/types.ts`, `src/validate.ts`, `src/digest.ts`, `src/engine.ts`
- **Digest impact:** None.

## Decision

1. **RFC C (`call_cycle`):** When `subflows` / `FlowResolver` is supplied, Phase 1 detects direct and mutually recursive `NodeDef.Call` graphs and rejects them statically with `code: "call_cycle"` (Case `45c`).
2. **RFC E (Substring Secret Redaction):** `redactString()` replaces any non-empty `ParamType.Secret` value occurring as a substring inside `TraceEvent.outcome.value`, `TraceEvent.outcome.message`, `RunResult.Failed.message`, `Suspension.pins`, `Suspension.context`, `Suspension.gates`, and `Suspension.priorEvents` with `"[REDACTED:Secret]"` (Case `47a`). Host executors MUST still avoid logging secret inputs directly to stdout/stderr.
3. **Replay After Redaction (`SEMANTICS.md` §5.4):** Because `TraceEvent.outcome.digest` hashes raw values while `TraceEvent.outcome.value` stores `[REDACTED:Secret]`, offline `replayFlow(flow, trace, { env })` requires the caller to supply live secret values via `env` when verifying exact digests of nodes downstream of a `ParamNode(Secret)`. Without live `env`, only non-secret branches can reproduce exact output digests.
