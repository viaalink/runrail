<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0011: Rule-Generated Flow Summary & Change Summary (RFC P)

- **Status:** Proposed (R2)
- **Date:** 2026-12-02
- **Layer:** Core spec (pure functions)
- **Affects:** new `spec/v1/summary.schema.json`, `spec/v1/protocols.schema.json`, `spec/v1/SEMANTICS.md` (future R2 section), suite (new `describeVectors`, `diffVectors`), new `src/describe.ts`
- **Digest impact:** None.

## Context

A customer approving a release (ADR-0010) cannot review a JSON diff. If the AI that wrote the change also writes the description of the change, the description is not evidence: it can be wrong, or steered by text inside the flow. The summary has to come from the flow by fixed rules.

## Decision

### 1. Two pure functions

- `describeFlow(def, catalog) → FlowSummary`
- `diffFlows(before, after, catalog) → ChangeSummary`

Both are deterministic, call no executor and no model, and produce JSON defined by `summary.schema.json`. Identical inputs give byte-identical output after JCS on every conformant runtime. `summaryDigest = sha256(JCS(summary))`.

### 2. `FlowSummary` content

| Section | Derived from |
|---|---|
| `gatedActions` | Host nodes with effective trust `T2`/`T3`: `kind`, trust, static `config`, whether `configExpr` is present, which `await` gates it, or which standing grant would be needed |
| `ungatedActions` | Host nodes at `T1` |
| `reads` | Host nodes at `T0` |
| `humanGates` | `await` nodes: channel, `context` sources |
| `loops` | `forEach` (`limit`, `concurrency`, bounded or not) and `repeat` (`maxTurns`), with the hosts inside |
| `subflows` | `call` nodes: flow name, pinned or not, callee digest |
| `data` | Declared `env` names, which are `Secret`, which nodes consume them |
| `contracts` | `deliver` entries (node, has `expect`) |
| `trigger` | `on`, `match`, `cron` |
| `worstCase` | Static upper bound of host calls per kind where all loops are bounded; `"unbounded"` otherwise (feeds ADR-0013) |

### 3. `ChangeSummary` content

Nodes are matched by id; a node is **changed** when its `shape` differs. Each change gets one or more classes from a closed enum:

| Class | Meaning |
|---|---|
| `cosmetic` | `documentDigest` unchanged (layout, description, version) |
| `logic` | An `expr`, `ready`, `whileTrue` or `deliver.expect` changed |
| `capability` | A host `kind` was added, or the set of kinds at any trust tier grew |
| `gate` | A gated action was added or removed, or the source of an `ownerAnswer` port changed |
| `target` | `config` / `configExpr` of an existing host node changed |
| `bounds` | A loop bound, `retries`, `timeoutMs` or `concurrency` changed |
| `data` | An `env` entry was added, removed, or changed type (including `Secret`) |
| `contract` | A `deliver` entry was added, removed or changed |
| `trigger` | The trigger changed (digest-neutral, reported anyway) |

`ChangeSummary.severity` is the highest class present, ordered `cosmetic < logic < bounds < contract < data < target < capability < gate`. Hosts MAY require stronger approval above a severity.

### 4. Rendering to language

- Text is produced from the summary by **fixed templates per locale** (`nl`, `en`), shipped with the runtime.
- The human-readable phrase for an action comes from the **catalogue owner**: new optional `ExecutorDescriptor.summary: { nl, en }` (for example "sends an e-mail", "restarts a service"). A kind without one renders as its `kind` string.
- **Flow-authored free text is never part of the summary.** `description`, `because` and node ids may be displayed, but only in a separate, visibly marked "author's notes" area, as plain text.
- An AI-written explanation MAY be shown next to the rule-generated summary. It MUST be labelled as AI-written, and MUST NOT be what `summaryDigest` covers.

### 5. Example (non-normative rendering)

> **This version, compared with the released one:**
> - adds a step that **sends an e-mail** (`mail.send`, needs approval), gated by the existing approval step `ask_owner`;
> - changes the condition of `needs_fix`;
> - raises the retry count of `probe` from 0 to 3.
> Highest change class: **gate**.

## Conformance

- `describeVectors`: flows with expected `FlowSummary` JSON and `summaryDigest`.
- `diffVectors`: flow pairs with expected `ChangeSummary` (classes, severity).
- Required pairs: layout-only ⇒ `cosmetic`; `Secret → Text` ⇒ `data`; new T2 host ⇒ `capability` + `gate`; approval edge moved to another `await` ⇒ `gate`; `configExpr` edited ⇒ `target`.
- A flow whose `description` contains instruction-like text ⇒ summary JSON does not contain it.

## Consequences

- The approver sees facts derived from the document, not a story about it.
- Catalogue owners must write short action phrases for the kinds they register.
- The summary is only as good as the catalogue: a `T0` executor that secretly mutates will be described as a read. The trust floor (ADR-0001) is still the root of the guarantee.
