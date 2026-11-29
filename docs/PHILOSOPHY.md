# Reflow Philosophy, Lineage & Developer Principles

> **Core Thesis:** Reflow is **Pure, Replayable, Auditable Document Logic**. A workflow is not an opaque script that crashes halfway through production — it is a static, inspectable document whose safety, termination bounds, hardware locks, and human approvals are verified *before* a single side-effect occurs.

---

## 1. What Every Reflow Engine Owes You

Across every language in the Reflow family (`reflow-ts`, `reflow-kt`, `reflow-py`, and future `reflow-go`), the engine makes **six non-negotiable promises**:

1. **The plan is computed once, before execution** — never rediscovered mid-flight.
2. **Validation is its own static phase** — a broken flow, misspelled port, cycle, missing secret, or forged approval is an exact error code before step 0 runs, never a stack trace at step 7.
3. **Every node reports an explicit `NodeOutcome`, never a silent `null`** — `Produced(value, digest)`, `Skipped(reason)`, or `Failed(code, message)`. Every skip names its exact `SkipReason` (`Awaiting`, `PredicateFalse`, `UpstreamSkipped`, `UpstreamFailed`, `UnboundRequiredPort`, `UnboundParam`).
4. **Conservation / Accounting is enforced by the engine (`entered == left + dropped`)** — every planned unit either leaves a node as `Produced` or is accounted for in a named drop reason. *"A rule you can forget to add is absent from exactly the flows that need it."*
5. **Resolution is demand-driven** — nodes unreachable from `targets`, `outputs`, or `deliver` contracts are pruned from the plan and never run.
6. **Every run leaves a deterministic, path-ordered `Trace`** — ordered by structural `path` (`[outerSeq, itemIdx, innerSeq, seq]`), never wall-clock timestamps, with a SHA-256 `Digest` per output so any production incident can be replayed offline in milliseconds.

---

## 2. The Overhead Boundary Rule (When to Use Reflow — And When Not To)

Good frameworks are honest about their boundaries.

* **Do NOT use Reflow for ordinary in-process code.** A 15-line tax calculator or a simple database CRUD helper belongs in plain TypeScript/Kotlin/Python. Wrapping trivial functions in a workflow graph adds overhead without payoff.
* **DO use Reflow at the messy orchestration boundary** — whenever work crosses:
  * **External APIs, MCP servers, or CLI tasks** that fail, time out, or need exponential retries
  * **Local AI / hardware resources** (RTX GPUs, local Whisper ASR, shared DB connections) that must be serialized via `lock` without starving timeouts
  * **Human-in-the-loop approvals** that pause for minutes or hours across process restarts (`Suspension`)
  * **Multi-device / fleet boundaries** (edge monitor node, AI reasoning on a GPU workstation, allowlisted `via.task` on an edge server, approval on mobile)
  * **Audit, compliance, and AI-authored workflows** where you must cryptographically prove *which exact flow version* ran, *why* each branch fired, and *who* approved any mutating step.

---

## 3. The "Building Blocks" Architecture (Code vs. Wiring)

Reflow separates **what a step does** from **how steps are orchestrated**:

| Layer | Authored In | Responsibility |
|---|---|---|
| **Leaf Building Blocks (`Host Ops`)** | Plain code (`http.probe`, `via.task`, `mcp.call`, `llm.reason`) | 30–80 line single-purpose functions. Zero retry loops, zero lock boilerplate, zero approval state machines, zero audit plumbing. Trivial to unit test. |
| **Workflow Wiring (`FlowDefinition`)** | Canonical JSON (or visual canvas in **Reflow Studio**) | Parallel levels, `ready` JSONLogic gates, hardware `lock`s, `timeoutMs`, retries, bounded `repeat`, keyed `forEach`, `await` human gates, `deliver` contracts. |
| **Composable Super-Blocks (`NodeDef.Call`)** | Reusable sub-flows (`flow` + optional Merkle `pin`) | Any verified multi-step workflow (e.g., *"diagnose + AI summarize + phone approve + restart"*) becomes a single reusable block you can drop into another flow or onto the Reflow Studio canvas. |

Every building block you write for a security agent, voice notetaker, clinical care app, or ops CLI is **automatically a drag-and-drop node in Reflow Studio** — zero throwaway glue.

---

## 4. The Reflow Family & Lineage (Historical Narrative — Non-Normative)

> *Note: This section is historical context for contributors and reviewers, not part of the normative `reflow-spec/v1` contract.*

Reflow did not appear overnight; it evolved across **five generations** of real production pain and honest lessons:

* **`v0` (Derived Annotations, retired 2026-09-12):** Automatically derived graph relations from Python type annotations. Preserved whole in `reflow-py/museum/reflowmode/` along with the two one-line bugs that taught why an engine without static validation and explicit outcomes cannot be trusted.
* **`v1` (WeMeet Production):** Original production engine with hand-declared relations. **Designed by Kelvin R. Wuite**, **programmed by Max Sukhorukov**.
* **`v1.1` & `v2`:** Hand-declared relations plus a derived tree beside them — the generations that learned, in production, what a derived execution tree must contain. **Carried through by Alex Brechko**; **Kelvin R. Wuite, Max Sukhorukov, and Alex Brechko** designed **`v3`** jointly.
* **`v1 Kotlin` (`reflow-kt`, Viaalink Android production):** Where `v3` went when a flow needed to be edited, stored, suspended, and transmitted as **serialisable data** rather than Python classes. Built by **Kelvin R. Wuite** inside `ext/viaalink` (`Flow.kt`, `Dag.kt`, `Engine.kt`, `Accounting.kt`, `Suspension.kt`, `JsonLogic.kt`, `Executor.kt`, `Mermaid.kt`, `TraceJson.kt`). Introduced `ownerAnswer`, minimal `Suspension.pins` + `Shapes.document` digest, bounded `Repeat`, keyed `ForEach`, `Accounting` conservation, and `Deliver` contracts.
* **`v4 Python` (`reflow-py`):** Carried the lessons of Kotlin back to Python — outcomes instead of nulls, static validation before execution, stable level planning, and re-entrant components.
* **`reflow-spec/v1` + `reflow-ts` + `reflow-mcp` + `reflow-triggers` (`viaalink/reflow`):** The unified canonical contract and cross-language conformance suite connecting the entire family and powering SPATIA, `via` CLI, browser dry-runs, and **Reflow Studio**.

### Two Authoring Models, One Contract

| Dimension | `reflow-py` (Code-First) | `reflow-kt` / `reflow-ts` / `reflow-go` (Document-First) |
|---|---|---|
| **Source of truth** | Python class type annotations | Explicit `FlowDefinition` JSON document |
| **Best suited for** | Backend services where developers author pipelines in Python and mypy is the first reviewer | Products, agents, visual editors (**Reflow Studio**), SPATIA self-healing, cross-device mesh |
| **Shared contract** | Consumes `reflow-spec/v1` conformance cases | Authors, validates, suspends, replays, and executes `reflow-spec/v1` documents identically |

---

## 5. Why Reflow Is Built for the AI-Agent Era

Letting an LLM generate n8n workflows (arbitrary JS `Code` nodes + unrestricted loops) or raw shell scripts is a security gamble. Reflow is a **mathematically safe Intermediate Representation (IR) for AI-authored automations**:

1. **No `eval()` / no raw JS:** `NodeDef.Expr` executes pure, sandboxed JSONLogic only.
2. **No infinite loops:** Outer graph cycles fail Phase 1 (`cycle_detected`); `NodeDef.Repeat` requires an explicit positive integer `maxTurns`.
3. **Unforgeable human approval:** Any `T2`/`T3` host port marked `ownerAnswer: true` can *only* be fed by `NodeDef.Await`. If an AI wires an `expr({ ok: true })` into it, Phase 1 refuses with `decision_not_an_answer` before a single node runs.
4. **Machine-readable static feedback:** When an LLM hallucinates a port name or omits a required `env` key, Phase 1 returns exact structured error codes (`unknown_port`, `missing_owner_answer`, `cycle_detected`) that let the AI self-correct *before* touching production.
