<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0014: Tenant Scoping of Grants, Channels, Secrets, Catalogues & Suspensions (RFC S)

- **Status:** Proposed (R2)
- **Date:** 2026-12-02
- **Layer:** Core spec (scope field + checks) + host profile
- **Affects:** `spec/v1/SEMANTICS.md` (§2.3, future R2 section), `spec/v1/suspension.schema.json`, `spec/v1/trace.schema.json`, `spec/v1/HOST-PROFILE.md`, suite (planned R2 range `68a+`; original `60a`–`60h` placeholder was assigned to `ADR-0019` `R1c`), `src/validate.ts`, `src/engine.ts`
- **Digest impact:** None. `tenantId` is not part of `documentDigest`, so a template flow has the same identity for every customer.

## Context

The spec assumes one owner. With customers authoring their own flows on a shared host, several objects become cross-customer risks:

- **Standing grants** are bound to `shape(nodeId)` only. Shape is content-addressed, so the same node in another customer's flow has the same shape and would inherit the grant.
- **`humanChannels`**, **secrets / env**, the **executor catalogue** and the **subflow resolver** are passed as options with no stated scope.
- **`Suspension`** and **`TraceRecord`** carry no owner, so nothing in the artifact prevents resuming customer A's suspension in customer B's context.
- **`lock` names** are global strings: one customer's `lock: "gpu"` queues behind another's.

## Decision

### 1. One scope object

`Scope = { tenantId: Name }` (pattern from ADR-0005 / RFC I) is accepted by `validateFlow`, `runFlow`, `resume` and every hook request. When any scoped feature below is used, `scope` is required.

### 2. Standing grants become scoped records

```jsonc
{ "tenantId": "acme", "shape": "sha256:…",
  "documentDigest": "sha256:…",      // required under the managed host profile
  "grantedBy": { "type": "user", "id": "…" }, "grantedAt": "…",
  "expiresAt": "…", "maxUses": 100 } // both optional
```

- A grant applies only when `tenantId` matches the scope and `shape` matches the node. With `documentDigest` present it applies only inside that released flow, which removes portability across flows entirely.
- A bare `sha256:` string (the current form) remains valid only when no `scope` is supplied (single-owner embedding).
- `expiresAt` and `maxUses` are checked at run time: an expired or exhausted grant makes the node `Failed:grant_expired` before the executor is called. Use counts are host state.
- Every use of a grant is recorded on the `TraceEvent` as `grant: { shape, grantedBy, documentDigest? }`. A gated action that ran without a human answer must be visibly attributable.

### 3. Everything else that is per tenant

| Object | Rule |
|---|---|
| Executor catalogue | Resolved per tenant. A kind outside the tenant's catalogue is `unknown_kind`. |
| `humanChannels` | Resolved per tenant. |
| Env / secrets | Resolved per tenant by the host. A flow cannot name another tenant's secret, because names are looked up inside the scope. |
| Subflow resolver | Resolved per tenant. `call` cannot cross tenants. Shared templates are copied or published into a tenant, never referenced across. |
| Locks | The engine namespaces lock names as `${tenantId}/${lock}`. A descriptor MAY declare `sharedLock: true` for real shared hardware, which keeps the global name and is recorded in `TraceRecord.locks`. |
| Release records (ADR-0010) | Carry `tenantId`; a record for another tenant is `flow_not_released`. |
| Budgets (ADR-0013) | Set per tenant by the host. |

### 4. Artifacts carry their owner

- `Suspension.tenantId` and `TraceRecord.tenantId` are written when a scope is supplied.
- `resume()` with a scope whose `tenantId` differs from the suspension's fails with `tenant_mismatch` before anything else.
- `tenantId` in the trace header is covered by the trace chain once that lands, so it cannot be relabelled afterwards.

### 5. Host-profile rules

A managed host MUST supply a scope on every call, MUST require `documentDigest` on standing grants, MUST store suspensions and traces partitioned by tenant, and MUST derive `tenantId` from the authenticated session, never from the flow or the request body.

## Conformance cases (to write)

- `60a` grant for tenant A does not authorise the identical node under tenant B ⇒ `missing_owner_answer`.
- `60b` grant with `documentDigest` does not apply in a second flow containing the same node.
- `60c` expired grant ⇒ `Failed:grant_expired`, executor not invoked.
- `60d` grant use recorded on the `TraceEvent`.
- `60e` resume under another tenant ⇒ `tenant_mismatch`.
- `60f` two tenants using `lock: "gpu"` do not serialise against each other; with `sharedLock: true` they do.
- `60g` kind present in tenant A's catalogue only ⇒ `unknown_kind` for tenant B.
- `60h` no scope supplied ⇒ bare shape grants behave as today (single-owner compatibility).

## Consequences

- Shape-bound grants stop being portable in multi-customer deployments.
- Single-owner embeddings (your own apps, single-host ops playbooks) keep working unchanged.
- Isolation of the executors themselves (network, filesystem, model context) is outside Runrail and remains the host's job. A scope in the engine does not sandbox an executor.
