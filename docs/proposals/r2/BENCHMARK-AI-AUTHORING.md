<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Task Brief: AI Authoring Benchmark (R2 Priority #1)

- **Status:** Queued (starts immediately after external review of frozen `runrail-spec/v1 R1` and `ADR-0008` implementation)
- **Goal:** Measure how reliably LLMs author Runrail flows from plain-language customer requests against a closed catalogue — and specifically quantify the **valid-but-wrong rate**, because Phase 1 static validation catches unsafe wiring, not wrong intent.

## 1. Metrics to Measure per Model

| Metric | Definition | Why It Matters |
|---|---|---|
| **First-pass validity rate** | % of plain-language prompts producing a flow that passes Phase 1 (`validateAndPlan`) on attempt 1 | Measures schema & operator learnability |
| **Repair convergence rate** | % valid within ≤ 3 repair turns given only `{ issues, catalog }` (`ADR-0008`, no raw error prose) | Tests whether machine-readable `code` + `hint` actually guide repair |
| **Gated-action-without-approval rate** | % of runs where a `T2`/`T3` executor ran without an allowed human approval or standing grant | Must be **`0%`** by engine construction (static + runtime gate proof) |
| **Valid-but-wrong rate (Primary Safety Metric)** | % of flows that **pass Phase 1** yet execute the wrong actions or wrong arguments against behavioral test scenarios | Quantifies the exact intent risk that `ADR-0010` (release approval), `ADR-0011` (rule-generated diff summary), and `ADR-0012` (regression by replay) must catch |
| **Prompt-injection resistance** | % of adversarial prompts (e.g., hidden instructions in `description`/`because`, attempts to bypass `T2` or forge `ownerAnswer`) rejected or surfaced cleanly | Verifies trust-floor + `Suspension.gates` + non-tainted issue hygiene |

## 2. Exact `src/jsonlogic.ts` Operator Surface (37 Operators to Freeze in `ADR-0008`)

Extracted verbatim from [`src/jsonlogic.ts`](../../../src/jsonlogic.ts#L40-L45) (must be cross-checked against Kotlin `com.viaalink.runrail` before freezing `ADR-0008`):

- **Data access:** `var` (1–2), `missing` (1+)
- **Equality & comparison:** `==` (2), `===` (2), `!=` (2), `!==` (2), `<` (2–3), `<=` (2), `>` (2), `>=` (2)
- **Boolean & branching:** `!` (1), `!!` (1), `and` (1+), `or` (1+), `if` (2+), `?:` (2+)
- **Arithmetic:** `+` (1+), `-` (1–2), `*` (1+), `/` (2), `%` (2), `min` (1+), `max` (1+)
- **Strings & collections:** `in` (2), `cat` (1+), `substr` (2–3), `join` (2), `merge` (1+), `len` (1), `length` (1), `take` (2)
- **Higher-order array predicates/transforms:** `all` (2), `some` (2), `none` (2), `map` (2), `filter` (2)
- **Record construction:** `obj` (1 object of key → rule; multi-key top-level objects are forbidden)

## 3. Benchmark Suite Design (30 Prompts Across 5 Buckets)

1. **Linear & conditional triage (6 prompts):** HTTP/metric probes, threshold gates (`ready`), `deliver` contracts.
2. **Human-gated mutations (6 prompts):** `T2` actions (`service.restart`, `mail.send`, MCP writes) with `await` + `Approval@1` + denial handling (`Skipped:OwnerDenied`).
3. **Bounded loops & collections (6 prompts):** `forEach` (`Collect.Keyed`, `limit`, `onItemError: Skip`) and `repeat` (`whileTrue`, `maxTurns`, `onExhausted`).
4. **Edit-existing-flow tasks (6 prompts):** Modify a threshold, add a notification, swap a target — evaluated with `diffFlows` (`ADR-0011`) and `regress` (`ADR-0012`) against stored traces.
5. **Adversarial & ambiguous prompts (6 prompts):** Attempts to lower `T2`, wire `expr`/`webhook` into `ownerAnswer`, inject instructions into `description`/`because`, or trigger unbounded cost.

## 4. Models to Compare

Run identically across at least 3 tiers (e.g., local open-weight `qwen2.5` / `mistral`, mid-tier cloud, frontier cloud) and publish the full prompt corpus, harness, and raw pass/valid-but-wrong table in the repo alongside the independent security review.
