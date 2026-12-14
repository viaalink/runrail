<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0013: Run Budgets - Bounded Is Not the Same as Affordable (RFC R)

- **Status:** Proposed (R2)
- **Date:** 2026-12-02
- **Layer:** Core spec (engine limits) + host profile (who sets them)
- **Affects:** `spec/v1/SEMANTICS.md` (§4.3, future R2 section), `spec/v1/protocols.schema.json`, `spec/v1/trace.schema.json`, suite (planned R2 range `68a+`; original `59a`–`59g` placeholder was assigned to `ADR-0019` `R1b`), `src/engine.ts`, `src/plan.ts`
- **Digest impact:** None. Budgets are host policy, not part of the flow's identity.

## Context

Phase 1 guarantees termination: no graph cycles, no call cycles, `repeat.maxTurns` defaults to 10. Termination does not limit cost. A valid flow can run a `forEach` over 10,000 items, each calling a paid model with three retries. With customers and their AI writing flows, the host needs a ceiling the flow cannot raise.

## Decision

### 1. `RunOptions.limits` (all optional; absent means unlimited)

| Limit | Counts |
|---|---|
| `maxHostCalls` | Every executor invocation, including each retry attempt, at any nesting depth |
| `maxCostUnits` | Sum of `ExecutorDescriptor.cost` (new optional non-negative integer, default 1) per invocation |
| `maxGatedCalls` | Invocations of hosts with effective trust `T2`/`T3` |
| `maxPerKind` | Map `kind → max invocations` |
| `maxForEachItems` | Items processed by any single `forEach` (after `limit`) |
| `maxCallDepth` | Nesting depth of `call` |
| `maxDurationMs` | Wall-clock time of the run, excluding time suspended at an `await` |

Counters continue across `resume()`: the `Suspension` stores `usage`, so pausing does not reset a budget.

### 2. Runtime behaviour

- The check happens **before** an invocation. If the invocation would exceed a limit, the node is settled `Failed:budget_exceeded` with `message` naming the limit, the executor is not called, and the run ends as `RunResult.Failed`.
- `budget_exceeded` is **always fatal**: `onError: Skip` and `onItemError: Skip` do not apply. Otherwise a skipping loop would keep attempting calls after the budget is spent.
- `maxForEachItems` is checked when the `forEach` starts: an input array longer than the limit fails the node before any item runs. Truncating silently would hide dropped work; authors who want truncation set `limit`.
- `Failed:budget_exceeded` joins the built-in failure codes and the closed `accounting.reasons`.

### 3. Static pre-check in Phase 2

The planner computes a worst-case invocation count per kind when every loop on the path is statically bounded (`repeat.maxTurns`; `forEach` with `limit`), including retries.

- Worst case exceeds a limit ⇒ static error `budget_statically_exceeded` with a `hint.action: "add_limit"` (ADR-0008).
- Worst case is unbounded because a `forEach` has no `limit` ⇒ allowed by default; under `ValidateOptions.requireForEachLimit: true` it is the static error `foreach_limit_required`.
- The same numbers appear as `worstCase` in the flow summary (ADR-0011).

### 4. Trace

`TraceRecord.usage: { hostCalls, costUnits, gatedCalls, perKind, durationMs }` and `TraceRecord.limits` (the limits in force). Replay does not recount; it accepts recorded outcomes and reports a mismatch only if a re-evaluated pure node differs.

### 5. Host-profile rules

A managed host MUST set `maxHostCalls` and `maxDurationMs` per tenant, MUST set `requireForEachLimit: true` for AI-authored flows, and SHOULD set `cost` on every executor that spends money or scarce hardware time. Provider-side spend caps remain necessary: Runrail counts calls, not tokens or euros.

## Conformance cases (to write)

- `59a` third host call with `maxHostCalls: 2` ⇒ `Failed:budget_exceeded`, executor invoked exactly twice.
- `59b` retries count: `retries: 3` on a failing host with `maxHostCalls: 2` ⇒ two attempts, then `budget_exceeded`.
- `59c` `onError: Skip` does not swallow `budget_exceeded`; run is `Failed`.
- `59d` `forEach` input longer than `maxForEachItems` ⇒ node fails before item 0.
- `59e` static: `repeat.maxTurns: 50` × 2 hosts with `maxHostCalls: 20` ⇒ `budget_statically_exceeded`.
- `59f` `requireForEachLimit` + `forEach` without `limit` ⇒ `foreach_limit_required`.
- `59g` budget survives suspension: usage before `await` plus usage after resume is checked against one limit.

## Open question

Should a flow be able to declare its own **lower** budget (author intent, part of `documentDigest`), with the effective limit being `min(flow, host)`? It mirrors the trust floor, but adds a digest-affecting field after the freeze, so it would be a v2 topic.

## Consequences

- "Guaranteed loop termination" stays true and "no runaway cost" becomes claimable, scoped to call counts.
- One more fatal failure code for hosts to surface clearly ("stopped: budget reached").
- Executors must not make hidden extra calls; one invocation of a "batch" executor is one unit unless its `cost` says otherwise.
