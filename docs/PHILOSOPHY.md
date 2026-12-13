<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Philosophy, Lineage & Developer Principles

> **Core Thesis:** Runrail is **Pure, Replayable, Auditable Document Logic**. A workflow is not an opaque script that crashes halfway through production - it is a static, inspectable document whose safety, termination bounds, hardware locks, and human approvals are verified *before* a single side-effect occurs.

---

## 1. What Every Conformant Runrail Engine Owes You

Across conformant engines in the Runrail family (`runrail-ts`, standalone `runrail-kt`, with `reflow-py` in progress and `runrail-go` planned - see [`CONFORMANCE.md`](../CONFORMANCE.md) §3 for live status), the specification makes **six non-negotiable promises**:

1. **The plan is computed once, before execution**: never rediscovered mid-flight.
2. **Validation is its own static phase**: a broken flow, misspelled port, outer `cycle`, recursive `call_cycle`, missing secret, or forged approval is an exact error code before step 0 runs, never a stack trace at step 7.
3. **Every node reports an explicit `NodeOutcome`, never a silent `null`**: `Produced(value, digest)`, `Skipped(reason)`, or `Failed(code, message)`. Every skip names its exact `SkipReason` (`Awaiting`, `PredicateFalse`, `UpstreamSkipped`, `UpstreamFailed`, `UnboundRequiredPort`, `UnboundParam`).
4. **Dual conservation accounting**: the engine enforces **run-level node conservation** (`entered == left + dropped` across top-level planned nodes) on every run. **Per-hop data-unit accounting** (`accountedIn - accountedOut - accountedDropped`, emitting `Unaccounted` findings) is opt-in per executor (`extras`); summarizers remain `Unstated` by design.
5. **Resolution and hashing are demand-driven**: nodes unreachable from `targets`, `outputs`, or `deliver` contracts are pruned from the plan and never run, while every node reachable from those demand roots is pinned in `documentDigest` (RFC D / `ADR-0002`).
6. **Every run leaves a deterministic, path-ordered `Trace`**: ordered by structural `path` (`[seq, idx, childSeq]`), never wall-clock timestamps, with a SHA-256 `Digest` per output (on SHA-256 conformant runtimes; Android's in-tree engine is still migrating from `fnv1a64:`) so decision logic can be replayed offline without re-calling live external APIs.

---

## 2. The Overhead Boundary Rule (When to Use Runrail - And When Not To)

Good frameworks are honest about their boundaries.

* **Do NOT use Runrail for ordinary in-process code.** A 15-line tax calculator or a simple database CRUD helper belongs in plain TypeScript/Kotlin/Python. Wrapping trivial functions in a workflow graph adds overhead without payoff.
* **DO use Runrail at the messy orchestration boundary**: whenever work crosses:
  * **External APIs, tool servers (such as MCP), or CLI tasks** that fail, time out, or need fixed-delay retries (`retries` + `retryDelayMs`)
  * **Scarce hardware & compute resources** (GPUs, local audio transcription, shared DB connections) that must be serialized via `lock` without starving timeouts
  * **Human-in-the-loop approvals** that pause for minutes or hours across process restarts (`Suspension`)
  * **Multi-device / fleet boundaries** (edge monitor node, heavy compute on a workstation, allowlisted `via.task` on an edge server, approval on mobile)
  * **Audit, compliance, and externally generated workflows** where you must cryptographically prove *which exact flow definition* ran, *why* each branch fired, and that sensitive steps paused at a human `await` gate (with approver identity recorded by the host's authenticated channel).

---

## 3. A Way of Writing Code: The "Flowables" Architecture (Code vs. Wiring)

Runrail began in Python (from our early `asq` / WeMeet work) as a disciplined **way of writing maintainable software**: separating **what a component does** from **how components are stitched together**.

Instead of writing tangled imperative services that mix business logic with retries, mutex locks, approval state machines, and audit logging, you write small, isolated **flowables** (30 to 80 line single-purpose functions) and wire them declaratively in `<name>.runrail.json`. Unit testability, living diagrams (`flowToMermaid()`), static validation, human pauses, and verifiable audit traces all fall out naturally from this separation:

| Layer | Authored In | Responsibility |
|---|---|---|
| **Flowables (`Host Ops`)** | Plain code (`http.probe`, `via.task`, `fhir.read`, `sepa.send`, per-tool `mcp.<server>.<tool>`) | 30-80 line single-purpose functions. Zero retry loops, zero lock boilerplate, zero approval state machines, zero trace-redaction plumbing. Trivial to unit test and reuse. |
| **Workflow Wiring (`*.runrail.json`)** | Canonical JSON (authored from typed code, JSON, or visual canvas in **Runrail Studio**, roadmap) | Parallel levels, `ready` JSONLogic gates, hardware `lock`s, `timeoutMs`, `retries`/`retryDelayMs`, bounded `repeat`, keyed `forEach`, `await` human gates, `deliver` contracts. |
| **Composable Super-Blocks (`NodeDef.Call`)** | Reusable sub-flows (`flow` + optional Merkle `pin`) | Any verified multi-step workflow becomes a single reusable flowable you can drop into another contract (and, once **Runrail Studio** ships, onto the visual canvas). |

Every building block you write for a security agent, voice notetaker, care app, or ops CLI **will be** a drag-and-drop node in **Runrail Studio** (roadmap) with zero throwaway glue.

---

## 4. The Runrail Family & Lineage (Historical Narrative - Non-Normative)

> *Note: This section is historical context for contributors and reviewers, not part of the normative `runrail-spec/v1` contract. Historical generations are numbered `Gen 0`–`Gen 5` so they are never confused with `runrail-spec/v1`.*

Runrail did **not** start as an LLM or agent project - its architecture originated years ago in production at **WeMeet** to solve deterministic workflow wiring, explicit failure/skip outcomes, auditability, and replay across real services. It evolved across **six generations (`Gen 0`–`Gen 5`)** of production engineering and honest lessons:

* **`Gen 0` (Derived Python Annotations, retired):** Automatically derived graph relations from Python type annotations. Preserved whole in `reflow-py/museum/runrailmode/` along with the two one-line bugs that taught why an engine without static validation and explicit outcomes cannot be trusted.
* **`Gen 1` (WeMeet Production):** Original production engine built for **WeMeet** with hand-declared relations to coordinate real services and protocols deterministically. **Designed by Kelvin R. Wuite**, **programmed by Max Sukhorukov**.
* **`Gen 2` (Derived Execution Tree & `v3` Design):** Hand-declared relations plus a derived tree beside them - the generation that learned, in production, what a derived execution tree must contain (**carried through by Alex Brechko**, followed by a joint architecture design by **Kelvin R. Wuite, Max Sukhorukov, and Alex Brechko**).
* **`Gen 3` (Kotlin Data-First Engine, Viaalink Android production):** Where the design went when a flow needed to be edited, stored, suspended, and transmitted as **serializable JSON data** rather than Python classes. Built by **Kelvin R. Wuite** inside `ext/viaalink` (`Flow.kt`, `Dag.kt`, `Engine.kt`, `Accounting.kt`, `Suspension.kt`, `JsonLogic.kt`, `Executor.kt`, `Mermaid.kt`, `TraceJson.kt`). Introduced `ownerAnswer`, minimal `Suspension.pins` + `Shapes.document` digest, bounded `Repeat`, keyed `ForEach`, `Accounting` conservation, and `Deliver` contracts.
* **`Gen 4` (`reflow-py` Redesign - in progress):** Carried the lessons of Kotlin back to Python - outcomes instead of nulls, static validation before execution, stable level planning, and re-entrant components. *(Not yet conformant to `suite.json`; see `CONFORMANCE.md` §3.)*
* **`Gen 5` (`runrail-spec/v1` + `runrail-ts` + standalone `runrail-kt` + `runrail-mcp` + `runrail-triggers`):** The unified canonical contract and cross-language conformance suite connecting the family and powering SPATIA, `via` CLI, and future **Runrail Studio**.

### Two Authoring Models, One Contract

| Dimension | `reflow-py` (Code-First · *in progress*) | `runrail-ts` / standalone `runrail-kt` (Document-First; `runrail-go` *planned*) |
|---|---|---|
| **Source of truth** | Python class type annotations | Explicit `FlowDefinition` JSON document |
| **Best suited for** | Backend services where developers author pipelines in Python and mypy is the first reviewer | Products, API contracts, visual editors (**Runrail Studio**, roadmap), SPATIA remediation, cross-device mesh |
| **Shared contract** | Targets `runrail-spec/v1` conformance suite | Authors, validates, suspends, replays, and executes `runrail-spec/v1` documents |

---

## 5. Constraining Untrusted External Callers (A Feature, Not the Goal)

Runrail was built to make workflow execution statically verifiable, deterministic, and replayable across real protocols - originally for WeMeet production pipelines and now as a general open specification. A valuable **security feature** of this closed static-IR design is that it safely constrains any untrusted external caller (whether an automated script, third-party tool generator, MCP server, or LLM) without giving it arbitrary JS `Code` nodes, unbounded loops, or raw shell execution:

1. **No `eval()` / no raw JS:** `NodeDef.Expr` executes a pure, prototype-safe, finite-number JSONLogic subset only.
2. **Guaranteed termination:** Outer graph cycles fail Phase 1 (`cycle`); direct or mutual subflow recursion fails Phase 1 (`call_cycle`, RFC C); `NodeDef.Repeat` enforces an integer `maxTurns >= 1` (defaulting to `10` when omitted, so loops are always bounded even without an explicit value).
3. **Statically enforced human approval wiring (with authenticated host channel):** The executor's `ExecutorDescriptor.trust` sets an un-downgradeable trust floor (`max(descriptor.trust, node.trust)`, RFC A). Any effective `T2`/`T3` host port marked `ownerAnswer: true` can *only* be fed by an allowlisted human `NodeDef.Await` (never `expr`, `host`, or `awaiting: "webhook"`, else `decision_not_an_answer`). Standing grants are bound to `shape(nodeId)`. *Security assumption (`SEMANTICS.md` §2.8):* the host application MUST bind `resume(answer)` exclusively to an authenticated human channel and MUST NOT expose `resume` to any untrusted external caller (including automated scripts or LLMs).
4. **Machine-readable static diagnostics:** When an untrusted caller or generator produces a bad port name, omits a required `env` key, or introduces a cycle, Phase 1 fails closed with exact structured error codes (`unknown_port`, `missing_owner_answer`, `decision_not_an_answer`, `cycle`, `call_cycle`) before any side effect can execute.
