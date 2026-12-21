<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0012: Regression by Replay - What Would the New Version Have Done? (RFC Q)

- **Status:** Proposed (R2)
- **Date:** 2026-12-02
- **Layer:** Core spec (pure function)
- **Affects:** `spec/v1/SEMANTICS.md` (future R2 section), new `spec/v1/regression.schema.json`, suite (planned R2 range `68a+`; original `58a`–`58g` placeholder was assigned to `ADR-0019` `R1b`), `src/replay.ts`
- **Digest impact:** None.
- **Depends on:** stored `FlowDefinition` per released digest (ADR-0010 §3.6). Benefits from redaction taint and the trace chain (shipped in `ADR-0006`), but does not require them.

## Context

`replayFlow(flow, trace)` re-checks a run against the **same** flow. For release approval the useful question is different: given the runs we already had, what would the **edited** flow have done? Runrail can answer part of that offline, because host outputs are recorded and everything between them is pure.

## Decision

### 1. `regress(oldFlow, newFlow, trace) → RegressionReport`

Never invokes an executor, a model, a hook or the network.

### 2. Which recorded outputs may be reused

For each node in `newFlow`, compute `shape(nodeId)` and compare with the shape of the same-id node in `oldFlow`:

| Node in new flow | Shape vs old | Treatment |
|---|---|---|
| Host, `param`, `await` | equal | **Reused:** take the recorded outcome. Equal shape means the node and its whole upstream wiring are unchanged, so with the same recorded inputs it would have received the same inputs. |
| `expr` and gates (`ready`, `whileTrue`, `deliver.expect`) | any | **Re-evaluated** on the values available in this regression. |
| Host | different, or node is new | **Undetermined:** the output cannot be known without calling the host. |
| Any node with an undetermined or unverifiable input it actually reads | - | **Undetermined** (propagates). A `ready` gate that evaluates without reading the undetermined value still resolves. |
| Any node whose recorded event is redacted (`tainted`) | - | **Undetermined.** |
| `forEach` / `repeat` / `call` | - | Applied recursively per item, turn and callee, matched by structural path. |

### 3. Report

```jsonc
{ "oldDigest": "sha256:…", "newDigest": "sha256:…", "traceDigest": "sha256:…",
  "nodes": [{ "path": ["restart"], "old": "Skipped:PredicateFalse", "new": "WouldRun", "class": "changed" }, …],
  "counts": { "same": 5, "changed": 1, "undetermined": 2 },
  "gated": { "newlyReached": ["restart"], "noLongerReached": [], "undetermined": [] },
  "deliver": { "old": "Ok", "new": "undetermined" } }
```

- `class` is one of `same`, `changed`, `undetermined`.
- A gated host that the new flow would reach is reported as `WouldRun`. Its effect is never simulated.
- `gated.newlyReached` is the headline: actions needing approval that this run would now trigger and previously did not.
- `regressionDigest = sha256(JCS(report))` is what the release record stores.

### 4. Corpus level

`regressCorpus(oldFlow, newFlow, traces[]) → { reports, totals, coverage }`, where `coverage` is the share of node evaluations that were determined. Hosts SHOULD show coverage next to the result, and SHOULD state how the traces were selected (for example "the last 50 runs").

### 5. Stated limits (normative wording for docs)

- Regression shows what the new logic does **on past inputs**. It does not predict future inputs.
- `undetermined` is a real answer, not a pass. A change that replaces a host node makes everything downstream undetermined by design.
- Low coverage means the change is too large to assess by replay; that is information for the approver.

## Conformance cases (to write)

- `58a` threshold change in an `expr` flips a `ready` gate ⇒ gated host `Skipped → WouldRun`, listed in `newlyReached`.
- `58b` layout-only edit ⇒ all `same`.
- `58c` host `config` changed ⇒ that node and its consumers `undetermined`.
- `58d` new host node added on a side branch ⇒ only that branch `undetermined`; the rest `same`.
- `58e` gate that does not read the undetermined input still resolves.
- `58f` `forEach` body `expr` changed ⇒ per-item classes reported by path.
- `58g` trace with a redacted event ⇒ dependants `undetermined`.

## Consequences

- Release approval gets evidence that is specific to the customer's own history.
- Traces and old flow definitions must be retained long enough to be useful, which pulls against data minimisation (ADR-0015). The retention period decides how much regression evidence exists.
- The Kotlin runtime needs the same function for parity, or regression is offered only where runrail-ts runs.
