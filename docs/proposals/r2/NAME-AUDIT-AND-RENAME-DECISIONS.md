<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Pre-Release Brand Name Audit & Wire Rename Decision Matrix

Prepared from `Reflow naming and explanation improvements (1).pdf` (Dec 2, 2026) + live web/GitHub/npm conflict checks so Kelvin can sign off on all 9 pre-freeze decisions in one pass.

---

## 1. Brand & Trademark Conflict Audit: Why `"Reflow"` Needs a Rename Before Public Launch

Live GitHub, npm, and domain searches confirmed **direct, category-exact naming collisions** with `"Reflow"` and `"reflow-ts"`:

| Existing Project / Brand | Category | Conflict Severity |
|---|---|---|
| **`reflow-ts` (GitHub & npm)** | TypeScript durable workflow engine (lightweight Temporal alternative with retries & crash recovery) | **CRITICAL — identical name & category** |
| **`offbit-ai/reflow` (GitHub)** | Actor-based DAG workflow execution engine for agentic AI | **CRITICAL — identical category (AI DAG workflow engine)** |
| **`grailbio/reflow` (GitHub)** | Functional, memoized distributed data-processing workflow language & runtime | **HIGH — established open-source workflow runtime** |
| **`reflow.ai` / `reflow.io` / `reflowhq.com` / `reflow-labs.com`** | Enterprise workflow intelligence, AI testing workflows, commerce toolkit | **HIGH — domains all taken** |
| **`reaflow` (npm) & `mceSystems/reflow`** | Workflow/diagram libraries & flow management | **MEDIUM** |
| **CSS layout reflow & PCB solder reflow** | Ubiquitous engineering terms | **HIGH SEO noise** |

### Final Selected Brand Name (Signed Off Dec 2, 2026): **`Runrail`**

| Candidate | Web / npm / GitHub Status | Positioning Fit | Status |
|---|---|---|---|
| **`Runrail`** (`@viaalink/runrail`, `runrail-spec/v1`) | **Selected** — clean, embeds **`AI`** inside `rAIl`, avoids both `reflow-ts` and `Runpod`/`Pact` phonetic overlap | Captures both the **executioner** (`run`) and **static guardrails** (`rail`) for human + AI workflows | **SELECTED — renamed 100% everywhere** *(verify Benelux/EU trademark register before public v1 launch)* |
| **`Runpact`** (`@viaalink/runpact`) | Phonetic proximity to `Runpod` (AI compute cloud) and `Pact` (contract testing) | Strong meaning, superseded by `Runrail` | Superseded |
| **`ViaPact`** (`@viaalink/viapact`) | Clean — Viaalink-branded fallback | Ties directly to Viaalink | Superseded |
| *(Rejected after check)* | `Gateflow`, `Flowpact`, `Stepgate`, `Verigate`, `KedgeFlow`, `ClearRun`, `Sluice`, `Plumbline`, `Lockstep` | **All already taken** on GitHub/npm in AI-agent governance / workflow categories | **Do NOT use** |

---

## 2. The 9 Open Pre-Freeze Decisions (From PDF Section 9)

| # | Decision | Recommended Choice | Notes |
|---|---|---|---|
| 1 | **Product name** (`Reflow` vs rename) | **DONE — Renamed to `Runrail`** (`@viaalink/runrail`, `runrail-spec/v1`) | Avoids direct collision with existing npm `reflow-ts`, `offbit-ai/reflow`, and `Runpod`/`Pact`; verify Benelux/EU trademark register before public launch |
| 2 | **Wire aliases for Kotlin Android** | Keep temporary normalization aliases (`trust`↔`risk`, `ownerAnswer`↔`humanApproval`, `awaiting`↔`channel`, `ready`↔`when`) during migration, normalize BEFORE hashing | Android `Trace.kt` is still on `fnv1a64:`, so old device suspensions are already invalidated on cutover to `sha256:` |
| 3 | **`Partial` split** | Add `skippedCount` on `Ok` for intended `PredicateFalse` skips; reserve `Partial` for unmet `deliver` contracts or `OwnerDenied`/non-expected faults | Align both `reflow-ts` and `reflow-kt` together in one PR |
| 4 | **`Waiting` outcome kind** | Keep `Skipped:Awaiting` in `v1` (avoid ledger accounting break) OR make `Waiting` a 4th outcome kind (`planned == completed + dropped + waiting`) | Recommend keeping `Skipped:Awaiting` in `v1` unless we update `accounting` in the same PR |
| 5 | **Risk level values** (`R0–R3` vs words) | Use **`R0`–`R3`** in wire JSON (sorts cleanly, concise) with canonical plain-word labels (`read`, `write`, `gated`, `critical`) in prose & catalog UI | Solves the "trust reads backwards" confusion cleanly |
| 6 | **Define `T1`/`R1` and `T3`/`R3`** | **DONE in `SEMANTICS.md` & `README.md`:** `T0`/`R0` read-only (no policy hook); `T1`/`R1` low-risk write (invokes `authorizeCall` when configured); `T2`/`R2` mutating action (requires human `await` + `authorizeCall`); `T3`/`R3` critical action (requires human `await` + `authorizeCall` + host MUST require `authorizeResume` & signed/verified `Suspension`) | Now unambiguously defined across all 4 tiers |
| 7 | **Canonical Dutch glossary terms** | **DONE in `spec/v1/GLOSSARY.md`** (1 Dutch word per concept) | Ready for website & portal sync |
| 8 | **Suite case renumbering** (`approval-01`, `digest-03`) | Apply **only** in the single dedicated Rename PR alongside the Rename Map ADR (after external `src/` review completes!) | Keeps external reviewer references (`43a`–`55b`) intact during current `src/` audit |
| 9 | **Glossary owner** | Kelvin R. Wuite (sole spec maintainer during pre-adoption phase per `GOVERNANCE.md` §4) | Prevents drift |

---

## 3. Priority-Ordered Wire & Code Rename Map (Ready for Single Pre-Freeze Rename PR)

### Batch A — Do First (Before Public v1.0 Freeze, After External `src/` Review)
| Current | Proposed | Touches `documentDigest`? | Alias Needed? |
|---|---|---|---|
| `trust: T0..T3` | `risk: R0..R3` | Yes (node JSON) | Yes (normalize `trust` → `risk` before hashing) |
| `ownerAnswer` | `humanApproval` | No (catalog only) | Optional |
| `decision_not_an_answer` / `missing_owner_answer` / `invalid_owner_answer` | `approval_not_from_human` / `approval_missing` / `approval_invalid` | No | No |
| `Skipped:OwnerDenied` | `Skipped:ApprovalDenied` | No | No |
| `accounting.left` / `accounting.entered` | `accounting.completed` / `accounting.planned` | No | No |
| `TraceEvent.tainted` | `TraceEvent.redacted` | No (trace chain only) | No |
| `registry` + `executors` | Unified `catalog` *(non-breaking `createCatalog` already shipped today!)* | No | Keep legacy until v1.0 |

### Batch B — Do If Time Allows Before Freeze
| Current | Proposed | Touches `documentDigest`? |
|---|---|---|
| `ready` / `whileTrue` | `when` / `while` | Yes (node JSON — normalize before hashing) |
| `awaiting` | `channel` | Yes (node JSON — normalize before hashing) |
| `standingGrants` | `preApprovals` | No |
| `shape(nodeId)` / `documentDigest` | `nodeDigest` / `flowDigest` | No (keep hash preimage prefixes) |
| `Skipped:PredicateFalse` / `UnboundRequiredPort` / `UnboundParam` | `Skipped:ConditionFalse` / `RequiredInputMissing` / `ParamMissing` | No |
| `unknown_subflow` (runtime) | `call_unresolved` (unified static + runtime) | No |

### Batch C — Already Shipped Today (Non-Breaking)
- **`validateFlow`**, **`resumeFlow`**, and **`createCatalog` (`catalog`)** exported in `@viaalink/reflow`.
- **`subject` required** when `authorizeResume` or `authorizeCall` is set (`missing_authz_subject` / `policy_denied`, no silent `unknown:anonymous`).
- **`ReplayResult`** now reports `{ recomputed, consistent, unverifiable, mismatched, noMismatch }` alongside `verified` and `digestMatch`.
- **`spec/v1/GLOSSARY.md`** added as canonical plain-words EN/NL glossary.
- **All 4 risk/trust tiers (`T0`–`T3`)**, **trust boundary**, **`Partial` semantics**, **what `documentDigest` does NOT cover**, and **deny path** explicitly documented in `SEMANTICS.md` & `README.md`.

### Batch D — Defer to v2
- Merging `targets` + `outputs`, merging `env` + `params`, renaming `deliver` → `contracts`.
