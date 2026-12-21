<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0010: Flow Release Approval - Only Approved Digests Run (RFC O)

- **Status:** Proposed (R2)
- **Date:** 2026-12-02
- **Layer:** Core hook + host profile
- **Affects:** `spec/v1/SEMANTICS.md` (future R2 section), new `spec/v1/release.schema.json`, `spec/v1/trace.schema.json`, new `spec/v1/HOST-PROFILE.md`, suite (planned R2 range `68a+`; original `57a`–`57f` placeholder was assigned to `ADR-0019` `R1b`), `src/engine.ts`
- **Digest impact:** None. This ADR *uses* `documentDigest`; it does not change it.

## Context

Per-action approval (`ownerAnswer`) guards one gated step in one run. When a customer's AI may also **edit the flow**, that is not enough:

- Between two runs the AI can rewrite thresholds, targets, loop bounds or the `context` shown to the approver.
- A flow with only `T0`/`T1` steps has no human gate at all, and can still read and move data.
- The person approving an action sees one prompt, not the workflow it sits in.

`documentDigest` already identifies exactly what will run, including every called subflow (`callsPart`). What is missing is a rule that says who accepted that digest.

## Decision

### 1. `ReleaseRecord`

```jsonc
{ "flowId": "service-recovery",
  "documentDigest": "sha256:…",
  "previousDigest": "sha256:…",              // absent for the first release
  "tenantId": "acme",                         // ADR-0014
  "approvedBy": { "type": "user", "id": "…" },
  "approvedAt": "2026-12-02T09:14:00Z",
  "authoredBy": { "type": "agent", "id": "…" }, // optional
  "summaryDigest": "sha256:…",                // digest of the change summary shown (ADR-0011)
  "regressionDigest": "sha256:…",             // digest of the regression report shown (ADR-0012), optional
  "decisionId": "…", "policyVersion": "…",    // from the "runrail.release" decision (ADR-0009)
  "expiresAt": "…" }                          // optional
```

### 2. Engine hook

`RunOptions.resolveRelease?: (documentDigest, scope) => Promise<ReleaseRecord | null>`

- When the hook is supplied and returns `null`, or a record that is expired or for another tenant, `runFlow` and `resume` fail **before Phase 3** with `flow_not_released`. Validation and planning (Phases 1–2), `describeFlow`, `diffFlows` and replay remain available, because none of them calls an executor.
- When a record is returned, the engine writes `release: { approvedBy, approvedAt, decisionId? }` into the `TraceRecord` header.
- Approving a caller's digest covers its callees: any edit to a called subflow changes the caller's digest and needs a new release.
- A `Suspension` resumes only under the digest it was created with (existing rule), so a new release never silently applies to a paused run.

### 3. Host-profile rules (`HOST-PROFILE.md`)

A host that lets customers or AI author flows ("managed host") MUST:

1. Supply `resolveRelease` for every non-dry execution.
2. Derive `approvedBy` from an authenticated session.
3. Refuse a release where `approvedBy` equals `authoredBy`, when the author is an agent.
4. Show the approver the rule-generated change summary (ADR-0011) and record its digest in `summaryDigest`.
5. Keep release records append-only. Revocation is a new record (`revokedAt`), never a deletion.
6. Store the `FlowDefinition` for every released digest, so old traces can be re-read and regression-replayed (ADR-0012).

### 4. What counts as a change

Release is keyed on `documentDigest`, so edits to `layout`, `description`, `version` and `trigger` do **not** require a new release. `trigger` is the exception worth a host rule: changing *when* a flow fires can matter as much as what it does. Managed hosts SHOULD require approval for trigger changes separately.

## Conformance cases (to write)

- `57a` hook returns `null` ⇒ `flow_not_released`, zero executors invoked.
- `57b` valid record ⇒ run proceeds; `release` present in trace header.
- `57c` layout-only edit ⇒ same digest ⇒ existing record still valid.
- `57d` editing a called subflow ⇒ caller's digest changes ⇒ `flow_not_released`.
- `57e` expired record ⇒ `flow_not_released`.
- `57f` record for another tenant ⇒ `flow_not_released`.

## Open questions

1. **Trigger changes.** Put `trigger` into a second digest (`triggerDigest`) covered by the release record, or leave it to host policy?
2. **Emergency path.** Should a named break-glass role be able to run an unreleased digest once, with a mandatory trace flag?

## Consequences

- The AI can propose any number of edits; nothing changes in production until a named person accepts a specific digest.
- Every trace answers "who accepted this version of the workflow", in addition to "who approved this action".
- Customers need a small release UI: summary, regression result, approve.
