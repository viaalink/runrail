# Reflow Canonical Specification (`reflow-spec/v1`)

Machine-readable JSON Schemas live in [`packages/reflow-spec/v1/`](../packages/reflow-spec/v1/):
* [`flow.schema.json`](../packages/reflow-spec/v1/flow.schema.json)
* [`protocols.schema.json`](../packages/reflow-spec/v1/protocols.schema.json)
* [`trace.schema.json`](../packages/reflow-spec/v1/trace.schema.json)
* [`suspension.schema.json`](../packages/reflow-spec/v1/suspension.schema.json)
* [`conformance/suite.json`](../packages/reflow-spec/v1/conformance/suite.json) (16 executable cross-language fixtures)

---

## 1. The 6-Phase Execution Lifecycle

1. **Phase 1 — Static Validate:** Check unique node IDs, valid edge/after targets, registered `op`s & port names, `env` required params, outer DAG acyclicity (`cycle_detected`), positive `repeat.maxTurns`, and static `ownerAnswer` enforcement (`decision_not_an_answer` / `missing_owner_answer`). Zero side-effects.
2. **Phase 2 — Demand-Driven Plan:** Walk backwards from `targets ∪ outputs ∪ deliver.node`. Prune unreachable nodes. Compute level-based topological ordering, assign deterministic `seq`, and hash semantic shape into `Shapes.document` (`documentDigest`).
3. **Phase 3 — Acquire Host Needs:** Reserve host capacities declared in `needs` (`gpu`, `asr`, `mesh`, `tunnel`) before execution.
4. **Phase 4 — DAG Execute:** Run independent nodes in each level concurrently. Serialize nodes sharing a `lock` string (measuring `timeoutMs` strictly on call execution, never lock queue wait). Evaluate `ready` JSONLogic gates (`$.bound`, `$.outcome`). Handle `retries` (exponential backoff) and `onError` (`Fail` | `Skip`).
5. **Phase 5 — Suspend & Resume (`await`):** Freeze **minimal `pins`** (only upstream outputs read by not-yet-run downstream nodes or final targets) + `documentDigest` + `context` into a zero-DB `Suspension` JSON. On resume, verify `documentDigest` matches identically before continuing.
6. **Phase 6 — Accounting, Deliver & Trace:** Enforce `Accounting` conservation (`entered == left + dropped`), evaluate `deliver` JSONLogic contracts (`RunResult.Ok` vs `RunResult.Partial` with 1-sentence shortfalls), redact `ParamType.Secret` values, and emit a deterministic `TraceRecord` sorted by structural `path`.

---

## 2. Minimal Additive Alignment With Kotlin `Flow.kt`

`reflow-spec/v1` matches `ext/viaalink/.../reflow/model/Flow.kt` 1:1 with only **two optional additive fields** on `NodeDef.Host` (omitted when unset, preserving byte-identical `Shapes.document` digests on existing Android flows):

| Field | Type | Default | Purpose |
|---|---|---|---|
| `target` | `string?` | `null` (`"self"`) | Mesh routing target (`"desktop"`, `"office:9003"`, `"dev2"`, `"nas"`, `"phone"`, `"any:gpu"`). |
| `trust` | `"T0" \| "T1" \| "T2" \| "T3"` | `"T0"` | Security tier. Static validator enforces `ownerAnswer` (`await`) or standing grant on `T2`/`T3`. |

---

## 3. The 7 Sealed Node Primitives

| `type` | Kotlin Sealed Class | Role |
|---|---|---|
| `host` | `NodeDef.Host` | Host capability call (`op`, `config`, `configExpr`, `lock`, `needs`, `target`, `trust`, `retries`, `timeoutMs`, `onError`, `ready`, `after`) |
| `param` | `NodeDef.Param` | Typed runtime input or `env` value (`Text \| Int \| Bool \| Choice \| Logic \| Secret`) |
| `expr` | `NodeDef.Expr` | Pure deterministic JSONLogic over bound ports (no `eval`, no side-effects) |
| `await` | `NodeDef.Await` | Durable suspension gate (`approval \| form \| webhook`); sole legal producer for `ownerAnswer: true` ports |
| `forEach` | `NodeDef.ForEach` | Maps a sub-body over a `Many` array; `Collect.Keyed` wraps every item in `ItemResult@1` |
| `repeat` | `NodeDef.Repeat` | Bounded cycle inside one node (`maxTurns >= 1`, `whileTrue` JSONLogic, `onExhausted: Fail \| Stop`) |
| `call` | `NodeDef.Call` | Invokes a versioned reusable sub-flow (`flowId`, `version`) |

---

## 4. Conformance Contract (`suite.json`)

Every runtime implementation (`reflow-ts`, `reflow-kt`, `reflow-py`, `reflow-go`) must pass all 16 fixtures in [`suite.json`](../packages/reflow-spec/v1/conformance/suite.json) in CI before release:

1. `01-happy-linear`
2. `02-demand-driven-pruning`
3. `03-cycle-rejected-statically`
4. `04-forged-owner-answer-rejected`
5. `05-t2-without-owner-answer-rejected`
6. `06-missing-required-env-rejected`
7. `07-ready-predicate-skip-and-propagation`
8. `08-on-error-skip-propagates-upstream-failed`
9. `09-await-suspend-minimal-pins-and-resume`
10. `10-resume-rejects-mutated-document-digest`
11. `11-forEach-keyed-item-result`
12. `12-repeat-bounded-stop-and-fail`
13. `13-deliver-ok-vs-partial-shortfalls`
14. `14-secret-redaction-in-trace`
15. `15-resource-lock-serializes-and-call-only-timeout`
16. `16-deterministic-replay-matches-digests`
