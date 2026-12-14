<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0004: Affirmative Approval, Human-Channel Allowlist & Gated Hosts Inside Bodies (RFC F, G, H)

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-02
- **Affects:** `spec/v1/SEMANTICS.md` §2, `spec/v1/protocols.schema.json`, `spec/v1/trace.schema.json`, `spec/v1/conformance/suite.json` (`48a`–`48d`, `49a`–`49d`, `50a`–`50e`; migrates `09`, `09c`), `src/validate.ts`, `src/engine.ts`
- **Digest impact:** None (`documentDigest` unchanged).
- **Supersedes:** ADR-0001 decision 3 (external-channel denylist).

## Context

Three gaps remain after ADR-0001:

1. **Presence, not consent (RFC F).** Phase 1 proves an `ownerAnswer` port is fed by an `await`. Nothing requires the answer to be affirmative. In cases `43e`, `09b` and `10` a human answering "no" would still let the T2 executor run, because only a flow-authored `ready` gate (case `09`) inspects the answer. Answer shapes also differ between cases (`{ ok }` vs `{ approved }`).
2. **Denylist of channels (RFC G).** ADR-0001 rejects four named external channels. Case `09c` shows any other string (`"owner_confirm"`) is accepted, so `"agent"`, `"api"` or `"Webhook"` pass too.
3. **Bodies and callees (RFC H).** Validation of trust and `ownerAnswer` is specified only for top-level nodes. A T2 host inside a `forEach` / `repeat` body or a called subflow is neither clearly rejected nor clearly gated.

## Decision

### RFC F - Approval is a typed, affirmative answer

1. **`Approval@1` is normative.** A JSON object with a required boolean `approved`. Additional keys (`actor`, `note`, …) are allowed and preserved.
2. **Resume-time validation.** When the suspended `await` feeds at least one `ownerAnswer: true` port, `resume()` MUST validate the answer as `Approval@1`. Truthy non-booleans (`"yes"`, `1`) are invalid. On failure the result is `RunResult.Failed` with code `invalid_owner_answer`, no node executes, and the `Suspension` remains resumable.
3. **Denial rule.** Before evaluating `ready`, a host node whose `ownerAnswer` port is bound to a value with `approved === false` is settled as `Skipped:OwnerDenied`. Its executor is never invoked and `retries` do not apply. A true `ready` gate MUST NOT override a denial.
4. **Propagation and settlement.** Downstream consumers follow the existing rules (`Skipped:UpstreamSkipped`). `OwnerDenied` is **not** in the forgiven set of `Deliveries.settle()`: a run in which the owner said no did not deliver, so it settles `Partial`.
5. **Trace.** `OwnerDenied` is added to `TraceEvent.outcome.reason` and `Skipped:OwnerDenied` to the closed `accounting.reasons` histogram. The await node's `Produced` value is the answer as given (subject to normal redaction).

### RFC G - Human channels are an allowlist

1. The set of human channels is `{"approval"} ∪ ValidateOptions.humanChannels`. An omitted `awaiting` means `"approval"`.
2. Only an `await` whose `awaiting` is in that set may feed an `ownerAnswer: true` port. Anything else fails Phase 1 with `decision_not_an_answer`. Matching is exact and case-sensitive.
3. Implementations MUST refuse to register `"webhook"`, any `"webhook:*"`, `"external"` or `"callback"` in `humanChannels` (configuration error, not a flow error).
4. The host MUST deliver a suspension only through the channel named in `Suspension.awaiting`.

### RFC H - Phase 1 recurses into bodies and callees

1. Effective trust, `decision_not_an_answer` and `missing_owner_answer` are evaluated for every host node in `forEach` / `repeat` bodies and, when a resolver is supplied, in every transitively called subflow. Issues are reported on the outer flow with a `path` of node ids (`["restart_all", "restart"]`).
2. Inside a body or callee, a `param` node (item, index, state, scope value, or callee input) feeding an `ownerAnswer: true` port is `decision_not_an_answer`. One outer approval cannot be forwarded into N body executions.
3. In v1 a gated host inside a body or callee can only be authorised by a shape-bound standing grant on its **enclosing top-level node**:
   - a grant on `shape(forEachId)` / `shape(repeatId)` covers the gated hosts in that body (the body is part of the node's canonical form);
   - a grant on `shape(callId)` covers the callee's gated hosts **only if `Call.pin` is set**, because an unpinned call node's shape does not bind the callee's content.
4. Batch approval ("approve these 12 restarts") is out of scope for v1 and reserved for a later ADR.

## Open questions

1. **`await` inside a `forEach` / `repeat` body.** v1 text does not say whether a body may suspend. Recommended default: reject statically with `await_in_body`, mirroring `await_in_call`, unless the Kotlin engine already supports it in production.
2. **Forgiving `OwnerDenied`.** If product flows treat a denial as a normal, successful end state, add an opt-in on `deliver` rather than forgiving it globally.

## Consequences

- Existing flows that relied on an author-written `ready: approval.ok == true` keep working; the engine rule runs first and gives the same result.
- Cases `09` and `09c` change their answers to `{ "approved": true }`; `09c` adds `humanChannels: ["owner_confirm"]`.
- Hosts get a new failure code to surface in approval UIs (`invalid_owner_answer`).
- Replay is unaffected: the answer is a recorded value and the denial rule is a pure function of it.
