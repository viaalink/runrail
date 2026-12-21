<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0007: Authorization Hooks, Approval Binding (`gates`) & Approver / Executor Identity (RFC K, L, M)

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-02
- **Affects:** `spec/v1/SEMANTICS.md` §2.8 (+ §8), `spec/v1/suspension.schema.json`, `spec/v1/trace.schema.json`, `spec/v1/protocols.schema.json`, `spec/v1/conformance/suite.json` (`53a`–`55b`), `src/engine.ts`, subpath `@viaalink/runrail/authz`
- **Digest impact:** None.

## Context

1. **Who may resume is outside the engine (SEMANTICS §2.8).** That boundary is correct, but today the trace records nothing about who answered or which rule allowed it. "Who approved" is therefore not answerable from the trace.
2. **The approver sees what the flow author chose to show.** `Suspension.context` is author-selected. An AI-authored flow can show a harmless summary while the gated node's `config` / `configExpr` targets something else.
3. **`documentDigest` pins wiring, not executor code or model version** (ADR-0002 decision 3). An audit needs both.

The engine must stay zero-dependency and replay must never call an external service.

## Decision

### RFC K - Authorization hooks (interfaces only)

Two optional functions on `RunOptions`. The request and response follow the OpenID AuthZEN shape so any policy engine can sit behind them.

```ts
type AuthzRequest = {
  subject:  { type: string; id: string; properties?: Record<string, unknown> };
  action:   { name: "runrail.resume" | "runrail.call" };
  resource: { type: "runrail.node"; id: string;               // nodeId
              properties: { flowId: string; documentDigest: string; kind: string;
                            shape: string; effectiveTrust: "T0"|"T1"|"T2"|"T3" } };
  context?: Record<string, unknown>;                          // e.g. channel, gates
};
type AuthzDecision = { decision: boolean; channel?: string; policyVersion?: string; decisionId?: string };

authorizeResume?: (req: AuthzRequest) => Promise<AuthzDecision>;
authorizeCall?:   (req: AuthzRequest) => Promise<AuthzDecision>;
```

1. **`authorizeResume`** runs before `Approval@1` validation.
   - `decision: false` ⇒ `RunResult.Failed`, code `resume_not_authorized`; the `Suspension` stays resumable.
   - `decision.channel` present and different from `Suspension.awaiting` ⇒ `resume_channel_mismatch`.
   - `decision: true` ⇒ the engine records `approver` on the await `TraceEvent`: `{ subject: { type, id }, channel, policyVersion?, decisionId? }`.
2. **`authorizeCall`** runs before each host call whose effective trust is `T1` or higher, after the denial rule and `ready`. `decision: false` ⇒ `Failed:policy_denied` (new built-in code, added to the closed `accounting.reasons`), subject to the node's `onError`. `{ policyVersion, decisionId }` are recorded in `extras.authz`.
3. **Replay never invokes either hook.** It reads the recorded `approver`, `extras.authz` and outcomes.
4. **Normative host requirement (replaces the "MUST bind to an authenticated human channel" sentence in §2.8):** a deployment that claims human-in-the-loop enforcement MUST supply `authorizeResume`, MUST derive `subject` from an authenticated session and not from the answer payload, and MUST NOT expose `resume` to the supervised agent. A trace whose gated await has no `approver` MUST be treated as "approver unknown".
5. Adapters (Cedar, OPA, Cerbos, a NATS capability-token check) live in `@viaalink/runrail/authz/*` and are not part of the core package's dependency graph.

### RFC L - `Suspension.gates`: what you approve is what runs

When the suspended `await` feeds at least one `ownerAnswer: true` port, the `Suspension` MUST contain `gates`, one entry per gated consumer:

```json
{ "nodeId": "restart", "kind": "service.restart", "effectiveTrust": "T2",
  "port": "approval", "shape": "sha256:…",
  "config": { "service": "cache" },
  "dynamic": false }
```

- `config` is the node's static `config`, redacted like any other value.
- `dynamic: true` when the node has a `configExpr` or any bound input that is not yet pinned at suspension time. When all inputs are pinned, the engine MUST evaluate `configExpr` and put the **resolved** config in `config` with `dynamic: false`.
- Hosts MUST render `gates` in the approval UI in addition to the author-selected `context`, and MUST flag `dynamic: true` entries as "final parameters not yet known".
- `gates` is passed to `authorizeResume` as `context.gates`, so policy can refuse approvals of dynamic gates.

### RFC M - Executor and model identity

- `ExecutorDescriptor.version?: string` (free-form, for example a package version or git sha).
- `TraceEvent.executor?: { version?: string; digest?: Digest; model?: string }`. The engine copies `version` from the descriptor; an executor may return `digest` and `model` through its result metadata.
- Not part of `documentDigest`. Covered by the trace chain (ADR-0006), so it cannot be edited afterwards without breaking the chain.

## Required conformance cases (to be written)

- `53a` `authorizeResume` deny ⇒ `resume_not_authorized`, suspension still resumable.
- `53b` allow ⇒ `approver` on the await event; replay with no hook supplied still passes.
- `53c` channel mismatch ⇒ `resume_channel_mismatch`.
- `53d` `authorizeCall` deny on a T1 host with `onError: Skip` ⇒ `Failed:policy_denied`, downstream `UpstreamFailed`, accounting balanced.
- `54a` static config appears in `gates`, `dynamic: false`.
- `54b` `configExpr` with all inputs pinned ⇒ resolved config in `gates`.
- `54c` `configExpr` depending on a not-yet-run node ⇒ `dynamic: true`.
- `55a` descriptor `version` copied to `TraceEvent.executor.version`.
- `55b` changing `executor.model` in a stored trace ⇒ `trace_chain_mismatch` (depends on ADR-0006).

## Consequences

- "Who approved" becomes answerable from the trace when the host supplies the hook, and explicitly unknown when it does not.
- The policy engine is replaceable and optional; the static guarantees of ADR-0001 and ADR-0004 do not depend on it.
- Approval UIs in Viaalink Mobile / Desktop and fleet operations need a `gates` section.
