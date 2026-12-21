<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0015: Personal Data in Traces - Classification, Minimisation, Retention & Erasure (RFC T)

- **Status:** Proposed (R2)
- **Date:** 2026-12-02
- **Layer:** Core spec (data classes, value store) + host profile (retention, erasure)
- **Affects:** `spec/v1/protocols.schema.json`, `spec/v1/flow.schema.json`, `spec/v1/trace.schema.json`, `spec/v1/suspension.schema.json`, `spec/v1/SEMANTICS.md` (§5, future R2 section), `spec/v1/HOST-PROFILE.md`, `docs/COMPLIANCE-EVIDENCE.md`, suite (planned R2 range `68a+`; original `61a`–`61h` placeholder was assigned to `ADR-0019` `R1c`)
- **Digest impact:** None on `documentDigest`. Changes how value digests are computed for classified data.
- **Not legal advice.** This ADR describes technical measures. Whether they meet GDPR or NEN 7510 obligations for a given deployment is for the controller and its privacy officer to decide.

## Context

Redaction covers values declared as `ParamType.Secret`. It does not cover personal data in ordinary step outputs: a transcript, a care note, a customer name in an API response. Today those are stored in full in `TraceEvent.outcome.value`, `Suspension.pins`, `Suspension.context` and `priorEvents`.

Three properties pull against each other:

- **Auditability** wants the trace kept and unchangeable.
- **Minimisation and storage limitation** want personal data stored only as long as needed, and erasable.
- **Value digests are not anonymous.** A plain SHA-256 of a short or guessable value (a name, a date of birth) can be confirmed by anyone holding the trace. That is the same weakness SEMANTICS §5.3 already notes for low-entropy secrets.

## Decision

### 1. Data classes

A closed enum, declared by the catalogue owner and the flow's env, never inferred:

`public < internal < personal < special` (`special` for health and other special-category data).

- `PortSpec.dataClass` (on executor `output` and `inputs`) and `ParamSpec.dataClass`. Default `internal`.
- **Propagation is static and conservative:** the class of a node's output is the maximum of its declared output class and the classes of everything it reads. An `expr` over personal data produces personal data. Phase 2 computes this once; it is part of the plan, not the digest.
- A flow author cannot lower a class. Like trust, the effective class is a floor.

### 2. Split storage: skeleton and value store

For events whose effective class is `personal` or `special`:

- The `TraceEvent` in the trace holds **no value**: `outcome.value` is replaced by `{ "$ref": "<valueId>", "dataClass": "personal" }`.
- The value is written to a host-provided **value store** (side-car), keyed by `valueId`, partitioned per tenant.
- `outcome.digest` is a **keyed** digest: `hmac-sha256:<64 hex>` computed with a per-run key (`TraceRecord.digestKeyId`). The key lives in the value store, not in the trace. The `Digest` pattern in `trace.schema.json` is widened to accept this prefix.
- Lower classes are stored inline as today.

The same split applies to `Suspension.pins`, `context` and `priorEvents`.

### 3. Why this keeps the audit trail intact

The trace chain (drafted as RFC J) is computed over the stored trace, which for classified events contains only a reference and a keyed digest. So:

- **Erasure** = delete the run's entries and its key from the value store. The trace skeleton, all outcome kinds, skip reasons, accounting, approvals and the chain stay valid and verifiable.
- After erasure the keyed digests cannot be confirmed against guessed values, because the key is gone.
- The trace header records `erasure: { erasedAt, classes, by }` in an **append-only erasure log outside the chain**, so the chain is not rewritten.

### 4. Replay and regression after minimisation

- With the value store present, replay and regression (ADR-0012) work as before, verifying keyed digests with the run key.
- After erasure, affected events are `unverifiable` / `undetermined`, exactly like redacted ones. The report says how many.
- This is the stated trade-off: the retention period chosen for values decides how long full replay evidence exists.

### 5. Host-profile rules (`HOST-PROFILE.md`)

A managed host MUST:

1. Set a retention period per data class and tenant, and record it in `TraceRecord.retention: { personal: "P90D", special: "P30D", … }`.
2. Delete value-store entries and run keys when the period ends, and on a verified erasure request.
3. Set `Suspension.expiresAt`; an expired suspension is deleted with its values and cannot be resumed (`suspension_expired`).
4. Restrict value-store access separately from trace access, so an auditor can be given the skeleton without the content.
5. Keep classified values out of approval prompts unless the approver's role needs them: `Suspension.context` entries of class `special` are shown only when the host's policy allows it for that subject (decision via the hook, ADR-0009).

### 6. What this does not do

- It does not detect personal data. An executor declared `internal` that returns names will be stored inline. The class is only as good as the catalogue.
- It does not cover executor logs, model-provider logs or the systems the executors call.
- It does not make data anonymous while the key exists; keyed digests are pseudonymous.

## Conformance cases (to write)

- `61a` output of a `personal` executor ⇒ trace holds `$ref`, no value; value store holds the value.
- `61b` `expr` over a `personal` input ⇒ its output is classified `personal` (propagation).
- `61c` flow cannot lower a class (declared `public` on an `expr` reading `special` ⇒ effective `special`).
- `61d` digest of a classified value has the `hmac-sha256:` prefix and differs between two runs with the same value.
- `61e` trace skeleton verifies with the value store absent.
- `61f` after erasure: replay reports the affected events `unverifiable`, others verified, no mismatch.
- `61g` `Suspension` with a `personal` pin stores a `$ref`; resume with the value store present succeeds.
- `61h` expired suspension ⇒ `suspension_expired`.

## Open questions

1. **Secrets and data classes.** Should `ParamType.Secret` become the top data class (`secret`) so there is one mechanism instead of two? Cleaner, but it changes existing redaction behaviour.
2. **Where the value store lives on a phone.** For Viaalink Mobile the side-car is local app storage; decide whether it is encrypted with a key held in the device keystore.

## Consequences

- "Replayable and secret-redacted" becomes "replayable, minimised and erasable", with an explicit retention window.
- Executor authors must classify outputs. For care and maternity-care deployments most content-bearing executors will be `special`.
- Hosts need one more storage component. A file directory per tenant is enough for an embedded deployment.
