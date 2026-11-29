# Reflow v1 Execution & Validation Semantics (Aligned With Kotlin `Flow.kt`, `Dag.kt`, `Accounting.kt`, `Deliveries.kt`, ADR 0011 & ADR 0018)

---

## 1. JSONLogic `var` Data-Root Semantics

| Location | Data Root Passed to JSONLogic | Example |
|---|---|---|
| `NodeDef.Expr.expr` | Bound incoming ports map: `{ <toPort>: <value>, ... }` | `{ "var": "resp.status" }` |
| `NodeDef.*.ready` | Bound incoming ports + `$`: `{ <toPort>: <value>, ..., $: { bound: string[], outcome: Record<string, string> } }` | `{ "in": ["booking", { "var": "$.bound" }] }` |
| `NodeDef.Host.configExpr` | Bound incoming ports map: `{ <toPort>: <value>, ... }` | `{ "url": { "cat": ["https://", { "var": "host" }] } }` |
| `NodeDef.Repeat.whileTrue` | `{ state: <currentState>, turn: <0-based int>, ...scope }` | `{ "<": [{ "var": "state.count" }, 3] }` |
| `Deliver.expect` | **Target node's produced value directly** (object, scalar, or array) | `{ "==": [{ "var": "status" }, 200] }` |

### `ready` Gate & `after` Precedence (Matches `Flow.kt` & `Dag.kt`)
1. **`ready` runs BEFORE the required-port check** and **a true `ready` gate overrides upstream skips** — enabling alternative-input merges (`$.bound`). If `ready` evaluates `false`, the outcome is `Skipped:PredicateFalse` (never `UnboundRequiredPort`). If `ready` throws during evaluation, the outcome is `Failed`.
2. **`after` is strictly ORDER-ONLY (`Flow.kt` E3b):** Predecessors listed in `after` are demanded and planned before this node, but bind no data and **do NOT skip** this node if they skipped or failed under `onError: Skip`. Only a fatal `onError: Fail` stops execution before reaching this node.

---

## 2. OwnerAnswer Resolution & Static Validation Precedence

1. **Normative source:** `PortSpec.ownerAnswer: true` inside `protocols.schema.json` (`ExecutorDescriptor.inputs[]`).
2. **Fallback default (only when no explicit `ExecutorDescriptor.inputs` covers the port):** A `T2`/`T3` host node with an incoming port named `"approval"` treats that port as `ownerAnswer: true`.
3. **Unwired `ownerAnswer` port vs. `UnboundRequiredPort`:** A missing edge into a required `ownerAnswer: true` port on a `T2`/`T3` node is **ALWAYS a Phase 1 static error (`missing_owner_answer`)**, never a Phase 4 runtime `Skipped:UnboundRequiredPort`.
4. **Static Error Precedence:**
   1. `unknown_kind` (unregistered `Host.kind`)
   2. `unknown_port` (edge `toPort` not declared in `ExecutorDescriptor.inputs`)
   3. `port_schema_mismatch` (concrete producer `schemaId` ≠ concrete target `schemaId`, neither `"Any@1"`; nominal versioned names per `reflow-port-names.md`)
   4. `decision_not_an_answer` (non-`await` feeding an `ownerAnswer: true` port; **beats `missing_owner_answer`**)
   5. `missing_owner_answer` (`T2`/`T3` host without `await` ownerAnswer edge and without standing grant)
   6. `secret_default` (`ParamType.Secret` env entry declaring a hardcoded `default`)
   7. `call_pin_mismatch` (`Call.pin` does not match callee's `Shapes.document` digest)

---

## 3. ADR 0018 Placement (`needs`, Not Hostnames) & `TraceRecord.locks`

* **ADR 0018:** A `NodeDef.Host` declares **what capability it `needs`** (`["llm.gpu"]`, `["asr.turbo"]`, `["mesh.office:9003"]`) — **never** a hardcoded machine hostname (`target` was intentionally removed from `flow.schema.json`). The host scheduler matches `needs` against paired devices and records the chosen `placement: { device, rung }` on each `TraceEvent`.
* **`TraceRecord.locks`:** Contains **only** lock names (`lock ?? resource`) acquired at least once during the run (`acquisitions >= 1`, `maxConcurrent >= 1`). `timeoutMs` measures call duration only, never lock wait time, and reports `node_timeout`.

---

## 4. Dual Accounting Conservation & `Deliveries.settle()`

1. **Per-hop Data-Unit Conservation (`Accounting.kt`):** Any hop carrying units may report `extras`: `accountedIn`, `accountedOut`, `accountedDropped`, `accountedBecause`. If `accountedIn - accountedOut - accountedDropped > 0`, Reflow emits `RunFinding(level = "Unaccounted")`. Summarizers declare no accounting and remain `Unstated` (never falsely flagged).
2. **Run-level Node Conservation (`TraceRecord.accounting`):** Every top-level planned node (`path.length === 1`) is accounted for (`entered == left + dropped` AND `sum(reasons) == dropped`), audited via `verifyAccounting(trace)`.
3. **`Deliveries.settle()` (`Deliveries.kt`):**
   * When `deliver` is declared, `RunResult.Ok` requires: (a) every delivery node `Produced` and met `expect`, (b) **zero upstream `Unaccounted` findings** (else `Shortfall(..., lost: true)`), AND (c) **zero non-forgiven top-level faults** (`Failed` or any `SkipReason` outside `{ PredicateFalse, UpstreamSkipped }`). Otherwise the run settles as **`RunResult.Partial`** with 1-sentence `shortfalls`.
   * A `deliver` clause on a `Skipped` or `Failed` node never crashes; it records a shortfall using `because` (or default explanation).

---

## 5. Known v1 Schema Limitations & Suite Conventions

1. **Nominal `schemaId` labels (`Fact@1`, `Any@1` wildcard):** `schemaId` is a versioned nominal label checked statically on edges, not an external JSON Schema URI.
2. **Open JSONLogic trees in JSON Schema:** `expr`, `ready`, `whileTrue`, `configExpr`, and `deliver.expect` are validated by runtime evaluators rather than static JSON Schema 2020-12.
3. **Runtime secret redaction:** Enforced normatively across `TraceEvent`, `Suspension.pins`, `Suspension.context`, and `Suspension.priorEvents` (verified in Cases `09b` and `14`).
4. **Suite harness inputs:** Case-level `env`, `params`, `subflows`, and `resumeAnswer` in `suite.json` are harness inputs, not `FlowDefinition` properties.
