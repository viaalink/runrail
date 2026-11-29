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
   3. `schema_mismatch` (concrete producer `schemaId` ≠ concrete target `schemaId`, neither `"Any@1"`; nominal versioned names per `reflow-port-names.md`)
   4. `decision_not_an_answer` (non-`await` feeding an `ownerAnswer: true` port; **beats `missing_owner_answer`**)
   5. `missing_owner_answer` (`T2`/`T3` host without `await` ownerAnswer edge and without standing grant)
   6. `unbound_required_port` (required non-`ownerAnswer` port with no incoming edge; runtime also guards with `Skipped:UnboundRequiredPort` if executed directly)
   7. `secret_default` (`ParamType.Secret` env entry declaring a hardcoded `default`)
   8. `call_pin_form` / `call_pin_mismatch` (`Call.pin` must use `"content:<digest>"` and match callee's `Shapes.document` digest)
   9. `await_in_call` (static rejection of calling a subflow that contains `await`; runtime also guards with `Failed:subflow_suspended`)
   10. `cycle` (outer DAG cycle across edges / `after`) and `unreachable` (non-`input` node not demanded by any target; Phase 2 planning still demand-prunes unreachable nodes if run directly)
5. **`call_unresolved` Phase 1 vs. Phase 4 Resolution Rule:**
   * If a `FlowResolver` / `subflows` map IS supplied to `validateFlow` (which `runFlow` always passes when `subflows` is configured), an unresolvable `Call.flow` is a **Phase 1 static error (`valid: false`, `code: "call_unresolved"`)** (Case `26`).
   * If no `FlowResolver` is supplied at static validation time (e.g., standalone flow linting without a catalog) and execution reaches `Call` without a registered callee, **Phase 4 fails the node with `Failed:unknown_subflow`** (or `no_such_flow`).
6. **Strict JSONLogic & Control-Flow Semantics (Aligned With `com.viaalink.reflow`):**
   * **Strict JSONLogic:** Unknown operators and multi-key JSON objects MUST throw `JsonLogicError` (never silently pass through as literals). Record construction MUST use the explicit `{"obj": {"key": <rule>, ...}}` operator.
   * **`Collect.Keyed` (`ForEach`):** Emits an ordered JSON array of `ItemResult@1` rows (`{ key, index, status: "produced" | "failed" | "dropped" | "skipped", value?, why?, carried }`), preserving deterministic item order.
   * **`Repeat` (`whileTrue` + `maxTurns`):** Runs as a bounded **do-while** loop (body executes, then `whileTrue` is evaluated against the new state and 0-based `turn` that just finished). Omitting `maxTurns` defaults to `10` (Kotlin `Flow.kt` parity).
   * **Default `Partial` Settlement:** When no `deliver` contract is declared, any non-producing top-level node (`Skipped` or `Failed` under `onError: Skip`) settles the run as `RunResult.Partial`; declaring `deliver` lets `Deliveries.settle()` upgrade `Partial` to `Ok` when all delivery assertions pass with zero unforgiven faults.

---

## 3. ADR 0018 Placement (`needs`, Not Hostnames) & `TraceRecord.locks`

* **ADR 0018:** A `NodeDef.Host` declares **what capability it `needs`** (`["llm.gpu"]`, `["asr.turbo"]`, `["mesh.edge-primary"]`) — **never** a hardcoded machine hostname (`target` was intentionally removed from `flow.schema.json`). The host scheduler matches `needs` against paired devices and records the chosen `placement: { device, rung }` on each `TraceEvent`.
* **`TraceRecord.locks`:** Contains **only** lock names (`lock ?? resource`) acquired at least once during the run (`acquisitions >= 1`, `maxConcurrent >= 1`). `lock` overrides `resource` when both are specified (Case `15b`). `timeoutMs` measures call duration only, never lock wait time, and reports `node_timeout`.

---

## 4. Dual Accounting Conservation, Normalization & `Deliveries.settle()`

1. **Per-hop Data-Unit Conservation (`Accounting.kt`):** Any hop carrying units may report `extras`: `accountedIn`, `accountedOut`, `accountedDropped`, `accountedBecause`. If `accountedIn - accountedOut - accountedDropped > 0`, Reflow emits `RunFinding(level = "Unaccounted")`. Summarizers declare no accounting and remain `Unstated` (never falsely flagged). Per-hop `findings` are collected across **both** top-level and nested (`forEach` / `repeat` / `call`) hops, identified by their full structural `path`.
2. **Run-level Node Conservation Scope (`TraceRecord.accounting`):** `entered`, `left`, `dropped`, and `reasons` count **top-level planned nodes (`path.length === 1`)** only. Composite nodes (`forEach`, `repeat`, `call`) count as **1** top-level node each in the outer `accounting` ledger (while their nested child events remain present in `trace.events` under multi-segment paths `[seq, idx, childSeq]`). Conservation requires `entered == left + dropped` AND `sum(reasons) == dropped`, audited via `verifyAccounting(trace)`.
3. **`Failed.code` Normalization Into Closed `accounting.reasons`:** `TraceEvent.outcome.code` is an open non-empty string so executors can report domain-specific error codes (e.g. `http_503`, `disk_full`). When bucketing into the closed `TraceRecord.accounting.reasons` histogram (`additionalProperties: false`), any built-in failure code (`host_error`, `node_timeout`, `repeat_exhausted`, `foreach_not_array`, `foreach_item_failed`, `missing_executor`, `unknown_subflow`, `subflow_suspended`) maps to `Failed:<code>`; **any custom/unknown executor error code MUST normalize to `Failed:host_error`**, while the raw code remains preserved verbatim in `TraceEvent.outcome.code`.
4. **`Deliveries.settle()` (`Deliveries.kt`) & `TraceRecord.shortfalls`:**
   * When `deliver` is declared, `RunResult.Ok` requires: (a) every delivery node `Produced` and met `expect`, (b) **zero upstream `Unaccounted` findings** (else `Shortfall(..., lost: true)`), AND (c) **zero non-forgiven top-level faults** (`Failed` or any `SkipReason` outside `{ PredicateFalse, UpstreamSkipped }`). Otherwise the run settles as **`RunResult.Partial`** with 1-sentence `shortfalls`.
   * All `shortfalls` (including `lost: true`) are persisted directly inside **`TraceRecord.shortfalls`** (`trace.schema.json`) so auditors can verify `Partial` settlement and silent-loss detection from the trace artifact alone.
   * A `deliver` clause on a `Skipped` or `Failed` node never crashes; it records a shortfall using `because` (or default explanation).

---

## 5. Secret Lifecycle (Redaction, Resume Re-Binding & Digest Entropy)

1. **Redaction Across Trace & Suspension:** Every `ParamType.Secret` value is redacted to `"[REDACTED:Secret]"` across `TraceEvent.outcome.value`, `Suspension.pins`, `Suspension.context`, and `Suspension.priorEvents` (Cases `09b` and `14`).
2. **Secret Re-Binding on `resume()`:** Because `Suspension.pins` intentionally scrubs secrets before persistence, a post-`await` node that consumes an upstream `ParamNode` (type `Secret`) MUST NOT receive the literal string `"[REDACTED:Secret]"`. When `runFlow(..., { resume, env, params })` is called, the runtime **re-hydrates every pinned `ParamNode` from the live `params` / `env` supplied at resume time** in memory before executing remaining nodes, while continuing to redact all resulting `TraceEvent` values (Case `09c`). Note: if a *non-param* upstream node computed a derived value containing a secret and crossed an `await` boundary, that secret is redacted in `Suspension.pins` and cannot be reconstructed — flows SHOULD wire `ParamNode(Secret)` directly to the post-`await` consumer.
3. **Digest-Over-Secret Confirmation-Attack Limitation:** `TraceEvent.outcome.digest` hashes the raw value so replay can verify equality without storing plaintext. If a `ParamType.Secret` holds **low-entropy data** (e.g., a 4-digit PIN or small enum), an attacker with read access to `TraceRecord` can perform an offline dictionary/confirmation attack against `outcome.digest`. Normative operational requirement: `ParamType.Secret` inputs MUST carry high cryptographic entropy (≥ 128 bits, such as API tokens/keys); low-entropy sensitive PII/PINs must be wrapped with a high-entropy salt or kept outside `TraceRecord` export.

---

## 6. Known v1 Schema Limitations & Suite Conventions

1. **Nominal `schemaId` labels (`Fact@1`, `Any@1` wildcard):** `schemaId` is a versioned nominal label checked statically on edges, not an external JSON Schema URI.
2. **Open JSONLogic trees in JSON Schema:** `expr`, `ready`, `whileTrue`, `configExpr`, and `deliver.expect` are validated by runtime evaluators rather than static JSON Schema 2020-12.
3. **Suite harness inputs:** Case-level `env`, `params`, `subflows`, and `resumeAnswer` in `suite.json` are harness inputs, not `FlowDefinition` properties.
