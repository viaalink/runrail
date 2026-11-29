# Reflow v1 Execution & Validation Semantics

This normative document closes every semantic ambiguity across `flow.schema.json`, `protocols.schema.json`, `trace.schema.json`, `suspension.schema.json`, and `conformance/suite.json`.

---

## 1. JSONLogic `var` Data-Root Semantics

Every JSONLogic expression in Reflow evaluates against a strictly defined root object depending on where it appears:

| Location | Data Root Passed to JSONLogic | Example |
|---|---|---|
| `NodeDef.Expr.expr` | Bound incoming ports map: `{ <toPort>: <value>, ... }` | Edge `from: "fetch", toPort: "resp"` → `{ "var": "resp.status" }` |
| `NodeDef.*.ready` | Bound incoming ports + meta namespace `$`: `{ <toPort>: <value>, ..., $: { bound, outcome } }` | `{ "==": [{ "var": "probe.healthy" }, false] }` |
| `NodeDef.Host.configExpr` | Bound incoming ports map: `{ <toPort>: <value>, ... }` | `{ "url": { "cat": ["https://", { "var": "host" }] } }` |
| `NodeDef.Repeat.whileTrue` | Loop frame + bound outer ports: `{ state: <currentState>, turn: <0-based int>, <toPort>: <value>, ... }` | `{ "<": [{ "var": "state.count" }, 3] }` |
| `Deliver.expect` | **Target node's produced output directly** when it is a JSON object; otherwise `{ value: <scalarOrArray> }` | Node `verify` produces `{ "status": 200 }` → `{ "==": [{ "var": "status" }, 200] }` |

> **Why `Deliver.expect` binds directly to the target node's output:** A `deliver` clause already names `"node": "verify"` explicitly. Binding directly to that node's output avoids redundant repetition (`verify.status`) and keeps clauses readable as standalone assertions.

---

## 2. `T2` / `T3` Trust & `ownerAnswer` Single Source of Truth + Precedence

### Where `ownerAnswer` Lives
1. **Primary source of truth:** `PortSpec.ownerAnswer: true` inside `protocols.schema.json` (`OpSpec.ports[]`).
2. **Safety-by-default convention:** If a `NodeDef.Host` declares `trust: "T2"` or `"T3"` (either on the node or on its `OpSpec`) and has an incoming port named `"approval"`, that port is **always** treated as `ownerAnswer: true` even when no custom `OpSpec` overrides it.

### Static Validation Error Precedence (Deterministic)
When Phase 1 validates a `Host` node:
1. **`unknown_op`** — checked first if a registry is supplied and `node.op` is missing.
2. **`unknown_port`** — checked if the op declares explicit `ports` and an incoming edge targets an undeclared `toPort`.
3. **`port_schema_mismatch`** — checked when both the upstream node's declared `schemaId` and the target port's `schemaId` are concrete (neither is `"Any@1"`) and do not match.
4. **`decision_not_an_answer` (beats `missing_owner_answer`)** — if ANY edge targeting an `ownerAnswer: true` port originates from a node whose `type !== "await"`, Phase 1 MUST emit `decision_not_an_answer`.
5. **`missing_owner_answer`** — emitted ONLY if the node's effective trust is `T2` or `T3`, no `decision_not_an_answer` was emitted for that node, no `await` feeds an `ownerAnswer` port, and no explicit standing grant covers `node.id` or `node.op`.

---

## 3. `HostNode.target` Semantics

`HostNode.target` is an optional semantic routing address (default `"self"`) passed verbatim to the host executor / mesh dispatcher (e.g., `"office:9003"`, `"desktop"`, `"mobile"`, `"nas"`). The core engine does not open network sockets itself — it passes `target` through to the registered `HostExecutor`, keeping the core library 100% pure and embeddable in Browser, Android, Bun, Python, and Go.

---

## 4. `Accounting` Conservation (`entered == left + dropped`)

Every top-level planned node (`path.length === 1`) enters the execution phase (`entered = plan.orderedNodeIds.length`):
* `left` = count of top-level nodes with `outcome.kind === "Produced"`.
* `dropped` = count of top-level nodes with `outcome.kind === "Skipped"` or `"Failed"`.
* `reasons` = strict histogram keyed ONLY by allowed canonical reason keys in `trace.schema.json` (`Skipped:<SkipReason>` or `Failed:<ErrorCode>`).
* `balanced` = `(entered === left + dropped)` AND `sum(values(reasons)) === dropped`.

Runtimes MUST provide `verifyAccounting(trace)` so auditors and tests can independently detect tampered or imbalanced traces.

---

## 5. Conformance Suite Harness Conventions (`suite.json`)

To keep `FlowDefinition` pure, `suite.json` separates flow documents from test-harness inputs:
* `fixtureRegistry` (root of `suite.json`): canonical `protocols.schema.json` registry used across all cases so every fixture is 100% self-contained.
* `case.flow`: the `FlowDefinition` validated against `flow.schema.json`.
* `case.env` / `case.params` / `case.resumeAnswer`: runtime inputs supplied by the test harness (NOT properties of `FlowDefinition`).
