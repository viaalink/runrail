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

### `Deliver.expect` on Skipped or Failed Targets
If a `deliver` contract references a node whose outcome is `Skipped(...)` or `Failed(...)`, the engine **MUST NOT** crash or evaluate JSONLogic against `undefined`. Instead, the clause is marked unmet and its `because` sentence is appended to `RunResult.Partial.shortfalls` (verified by conformance case `13b`).

---

## 2. OwnerAnswer Resolution & Static Validation Precedence

### Normative Resolution Rule
1. **Normative source:** `PortSpec.ownerAnswer: true` inside `protocols.schema.json` (`OpSpec.ports[]`).
2. **Fallback safety default (only when no explicit `PortSpec` exists):** When a `NodeDef.Host` has effective `trust: "T2"` or `"T3"` and no `OpSpec.ports` declaration covers it, a port named `"approval"` defaults to `ownerAnswer: true`.
3. **Unwired `ownerAnswer` port vs. `UnboundRequiredPort`:** A missing edge into a `required: true, ownerAnswer: true` port on a `T2`/`T3` node is **ALWAYS a Phase 1 static error (`missing_owner_answer`)**, NEVER a Phase 4 runtime `Skipped:UnboundRequiredPort`. `Skipped:UnboundRequiredPort` applies strictly to non-`ownerAnswer` required ports (verified by Case 05 vs. Case 18).

### Static Validation Error Precedence (Deterministic)
When Phase 1 validates a `Host` node, checks execute in this exact order:
1. **`unknown_op`** — unregistered `node.op` (when a registry is supplied).
2. **`unknown_port`** — incoming edge `toPort` is not declared in `OpSpec.ports`.
3. **`port_schema_mismatch`** — concrete upstream `schemaId` ≠ concrete target `PortSpec.schemaId` (when neither is `"Any@1"`). Emitted **before** trust checks (`04b`).
4. **`decision_not_an_answer` (beats `missing_owner_answer`)** — ANY edge targeting an `ownerAnswer: true` port originates from a node whose `type !== "await"`.
5. **`missing_owner_answer`** — effective trust is `T2`/`T3`, no `decision_not_an_answer` was emitted for this node, no `await` feeds an `ownerAnswer` port, and no explicit standing grant covers `node.id` or `node.op`.

---

## 3. `HostNode.target` & `TraceRecord.locks` Semantics

* **`HostNode.target`:** Optional semantic routing address (default `"self"`) passed verbatim to the registered `HostExecutor` (verified by Case 21). Core runtimes never open network sockets directly.
* **`TraceRecord.locks`:** Contains **only** lock names acquired at least once during the run (hence `acquisitions >= 1` and `maxConcurrent >= 1`). Unacquired locks are omitted from `locks`.

---

## 4. `Accounting` Conservation (`entered == left + dropped`)

Every top-level planned node (`path.length === 1`) enters execution (`entered = plan.orderedNodeIds.length`):
* `left` = count of top-level nodes with `outcome.kind === "Produced"`.
* `dropped` = count of top-level nodes with `outcome.kind === "Skipped"` or `"Failed"`.
* `reasons` = strict histogram keyed ONLY by allowed canonical reason keys in `trace.schema.json`.
* `balanced` = `(entered === left + dropped)` AND `sum(values(reasons)) === dropped`.

Runtimes MUST expose `verifyAccounting(trace)` to detect tampered or imbalanced traces independently (Case 22).

---

## 5. Conformance Suite Harness Conventions (`suite.json`)

* `fixtureRegistry` (root of `suite.json`): self-contained `protocols.schema.json` registry used across all cases. Symbolic `*@1` schema IDs (e.g., `TargetEcho@1`, `Approval@1`) are fixture-local type tags, not external JSON Schema URLs.
* `case.flow`: the `FlowDefinition` validated against `flow.schema.json`.
* `case.env` / `case.params` / `case.resumeAnswer`: runtime inputs supplied by the test harness (NOT properties of `FlowDefinition`).

---

## 6. Known v1 Schema Limitations (Explicit)

1. **Open JSONLogic trees in JSON Schema:** `ExprNode.expr`, `ready`, `whileTrue`, `configExpr`, and `deliver.expect` are intentionally unconstrained JSON trees (`$comment` only) in JSON Schema v1; structural operator & runtime field checks are enforced by the Reflow evaluator rather than JSON Schema draft 2020-12.
2. **Runtime secret redaction cannot be enforced by static JSON Schema:** `Suspension.pins` and `Suspension.context` allow arbitrary node outputs (`additionalProperties: true`), so secret redaction is enforced normatively by the runtime and verified in conformance suite Case `09b` & Case `14`.
3. **`ExprNode.cardinality: "Many"`:** Declared for static planning and downstream documentation; JSON Schema does not statically infer whether an arbitrary JSONLogic expression evaluates to an array.
