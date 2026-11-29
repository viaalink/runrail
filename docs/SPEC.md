# Reflow Canonical Specification (`reflow-spec/v1`)

Machine-readable JSON Schemas live in [`spec/v1/`](../spec/v1/):
* [`flow.schema.json`](../spec/v1/flow.schema.json)
* [`protocols.schema.json`](../spec/v1/protocols.schema.json)
* [`trace.schema.json`](../spec/v1/trace.schema.json)
* [`suspension.schema.json`](../spec/v1/suspension.schema.json)
* [`conformance/suite.json`](../spec/v1/conformance/suite.json) (**42 executable cross-language cases + 6 RFC 8785 / Merkle vectors**)

---

## 1. The 6-Phase Execution Lifecycle

1. **Phase 1 — Static Validate:** Check unique node IDs, valid edge/after targets, registered `kind`s & port names, `env` required params (`secret_default` forbidden), outer DAG acyclicity (`cycle`), reachability (`unreachable`), required ports (`unbound_required_port`), positive `repeat.maxTurns`, `Call.pin` integrity (`call_pin_form` / `call_pin_mismatch`, `await_in_call`), and static `ownerAnswer` enforcement (`decision_not_an_answer` / `missing_owner_answer`). Zero side-effects.
2. **Phase 2 — Demand-Driven Plan:** Walk backwards from `targets ∪ outputs ∪ deliver.node`. Prune unreachable nodes. Compute level-based topological ordering, assign deterministic `seq`, and hash semantic shape into recursive Merkle `Shapes.document` (`documentDigest`).
3. **Phase 3 — Acquire Host Needs:** Reserve host capabilities declared in `needs` (`llm.gpu`, `asr.turbo`, `mesh.edge-primary`) per ADR 0018 before execution.
4. **Phase 4 — DAG Execute:** Run independent nodes in each level concurrently. Serialize nodes sharing a `lock` (or `resource`) string (measuring `timeoutMs` strictly on call execution, never lock queue wait). Evaluate `ready` JSONLogic gates (`$.bound`, `$.outcome`). Handle `retries` (exponential backoff) and `onError` (`Fail` | `Skip`). Record ADR 0018 `placement: { device, rung }` on each `TraceEvent`.
5. **Phase 5 — Suspend & Resume (`await`):** Freeze **minimal `pins`** (only upstream outputs read by not-yet-run downstream nodes or final targets) + `documentDigest` + redacted `context` + redacted `priorEvents` into a zero-DB `Suspension` JSON. On resume, verify `documentDigest` matches identically and re-bind live `ParamType.Secret` params in memory before continuing.
6. **Phase 6 — Dual Accounting, Deliver & Trace:** Enforce per-hop `Accounting.kt` unit conservation (`findings`) and run-level node conservation (`entered == left + dropped`), evaluate `deliver` JSONLogic contracts (`RunResult.Ok` vs `RunResult.Partial` with `trace.shortfalls` including `lost: true`), redact `ParamType.Secret` values, and emit a deterministic `TraceRecord` sorted by structural `path`.

---

## 2. Alignment With Kotlin `Flow.kt` & ADR 0018

`reflow-spec/v1` matches Kotlin `Flow.kt` 1:1 on all existing JSON wire fields (`Host.kind`, `Call.flow`/`output`/`pin`, `outputs: Map<String, String>`, `PortSpec.optional`, `Suspension.atNodeId`/`resumeAt`), with one optional additive security field on `NodeDef.Host` (omitted when `T0` so existing Android `Shapes.document` digests stay identical):

| Field | Type | Default | Purpose |
|---|---|---|---|
| `needs` | `string[]?` | `[]` | **ADR 0018:** Capabilities required (`"llm.gpu"`, `"asr.turbo"`, `"mesh.edge-primary"`). Never a hardcoded machine hostname; scheduler records chosen `placement` in the trace. |
| `trust` | `"T0" \| "T1" \| "T2" \| "T3"` | `"T0"` | Security tier. Static validator enforces `ownerAnswer` (`await`) or standing grant on `T2`/`T3`. |

> See [`spec/v1/KOTLIN-COMPATIBILITY.md`](../spec/v1/KOTLIN-COMPATIBILITY.md) for the exact Schema vs. SHA-256 Digest (`fnv1a64` → `sha256`) migration matrix.

---

## 3. The 7 Sealed Node Primitives

| `type` | Kotlin Sealed Class | Role |
|---|---|---|
| `host` | `NodeDef.Host` | Host capability call (`kind`, `config`, `configExpr`, `resource`, `lock`, `needs`, `trust`, `retries`, `timeoutMs`, `onError`, `ready`, `after`) |
| `param` | `NodeDef.Param` | Typed runtime input or `env` value (`Text \| Int \| Bool \| Choice \| Logic \| Secret`) |
| `expr` | `NodeDef.Expr` | Pure deterministic JSONLogic over bound ports (no `eval`, no side-effects) |
| `await` | `NodeDef.Await` | Durable suspension gate (`approval \| form \| webhook`); sole legal producer for `ownerAnswer: true` ports |
| `forEach` | `NodeDef.ForEach` | Maps a sub-body over a `Many` array (`over`, `scope`, `itemName`, `indexName`, `collect`, `onItemError`, `concurrency`, `limit`, `keyBy`, `carry`) |
| `repeat` | `NodeDef.Repeat` | Bounded cycle inside one node (`seed`, `scope`, `stateName`, `indexName`, `maxTurns >= 1` default 10, `whileTrue`, `onExhausted: Fail \| Stop`) |
| `call` | `NodeDef.Call` | Invokes a reusable sub-flow (`flow`, optional `output`, optional recursive Merkle `pin`) |

---

## 4. Conformance Contract (`suite.json`)

Every runtime implementation (`reflow-ts`, `reflow-kt`, `reflow-py`, `reflow-go`) must pass all **42 executable flow cases + 6 RFC 8785 / Merkle digest vectors** in [`suite.json`](../spec/v1/conformance/suite.json) in CI before release. Key groups:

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
