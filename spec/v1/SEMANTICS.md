<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail v1 Normative Semantics

This document specifies normative runtime, static-validation, redaction, trace-chain, and authorization semantics for `runrail-spec/v1 R1e`. Where prose and [`spec/v1/conformance/suite.json`](./conformance/suite.json) ever disagree, **`suite.json` is canonical**.

---

## 1. Execution Model, `ready` Precedence & Order-Only `after`

1. **Order of Checks on a Host Node (`ADR-0004`):**
   - **(a) Authorization & denial rule (§2.10):** If an `ownerAnswer: true` port is bound to an `Approval@1` answer with `approved === false`, the node is settled as `Skipped:OwnerDenied` and its executor is never invoked. Furthermore, before executing any effective `T2`/`T3` host, the runtime MUST verify EITHER a covering standing grant OR a bound `Approval@1` with `approved === true` on an `ownerAnswer` port - **regardless of `ready`** (so `ready: true` can never bypass a skipped `await`).
   - **(b) `ready` predicate:** Evaluated over `{ <toPort>: value, ..., $: { bound: string[], outcome: Record<string, string> } }`. When `ready` evaluates to `false`, the node settles as `Skipped:PredicateFalse` (ahead of `UnboundRequiredPort`, Case `07`). When `ready` evaluates to `true`, it overrides non-owner upstream skips (never an `OwnerDenied` refusal or missing `T2`/`T3` authorization).
   - **(c) Required-port check:** Any required non-`ownerAnswer` port without a bound value settles as `Skipped:UnboundRequiredPort` (or `UpstreamSkipped` / `UpstreamFailed` if the feeder skipped/failed). Standing-granted `T2`/`T3` hosts skip the `ownerAnswer` edge check so granted nodes execute cleanly.
   - **(d) Same-level awaits, fail-fast config & single-use suspensions (`R1b-1`, `R1c-1`, `R1c-2`, `R1d`):**
     - **Fail-fast config check (`R1c-2`, `R1d`):** On a first run (not a resume), after planning and before any executor runs, if the plan contains a top-level `await` at level `L` and an ungranted effective-`T2`/`T3` host at any level `> L` (including inside bodies/callees of nodes at those levels), the engine MUST fail with `suspension_unauthenticated` if neither a strong `suspensionSecret` (at least **16 bytes**) nor `verifySuspension` is supplied (authentication checked first, Cases `61d`, `61e`), and otherwise with `suspension_consume_required` if `consumeSuspension` is not supplied (Cases `61a`–`61e`). This check is deliberately conservative and also fires when the `await` would later be skipped at runtime.
     - **Same-level awaits:** When several `await` nodes trigger in one level, the runtime settles all non-`await` nodes of the level first (so sibling hosts never re-execute on resume, Case `56c`), then suspends at the `await` that comes first in plan order. Plan order within a level is declaration order in `FlowDefinition.nodes`, **not** lexical ID order (Case `56d`). Deferred `await` nodes have no outcome and no `TraceEvent` until they are asked (Case `56e`). `Suspension.priorEvents` holds only settled prior events (excluding the suspended `await` itself). Every `Suspension` receives a fresh `suspensionId` matching `spec/v1/suspension.schema.json` (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, forbidding dot-prefixed / path-traversal IDs like `".."`, Case `60l`) from `RunOptions.newSuspensionId` (default `crypto.randomUUID()`, Case `60i`) and is sealed with `suspensionDigest` plus an optional host HMAC/signature.
     - **Single-use & authenticated resume (`R1b-1`, `R1c-1`, `R1d`):** On `resume()`, check order is: `document_digest_mismatch` → `invalid_suspension` (structural check of `pins`/`context`/`priorEvents`/`gates` containers plus valid `suspensionId` and await metadata, Cases `60k`, `60l`) → `suspension_unauthenticated` (plan-based across levels `>= atLevel` and unsettled nodes so forged `priorEvents` cannot suppress auth gating, when neither non-empty `suspensionSecret` nor `verifySuspension` is supplied) → `suspension_consume_required` (directly after `suspension_unauthenticated`, when unsettled `T2`/`T3` without grant and no `consumeSuspension`) → tamper checks (level bounds, `suspensionDigest`, HMAC with ≥ 16-byte key, `verifySuspension` requiring strict boolean `=== true`) → `authorizeResume` (`missing_authz_subject` / `resume_not_authorized` / `resume_channel_mismatch`, requiring strict `decision === true`) → `invalid_owner_answer` → `secret_rebind_mismatch` → `consumeSuspension` (called last before any node executes, also invoked on ungated resumes if supplied). Every security hook (`verifySuspension`, `authorizeResume`, `authorizeCall`, `consumeSuspension`) MUST fail closed on thrown exceptions and on non-boolean truthy return values: if `consumeSuspension` returns strict `false`, fail with `suspension_already_used`; if it throws or returns a non-boolean value (Case `60j`), fail with `suspension_consume_failed`; zero nodes run in either case (Cases `60a`–`60l`). Once `consumeSuspension` returns strict `true`, the suspension is spent whatever happens next (including a valid `{ approved: false }` denial or a later executor failure - at-most-once by design). The resumed await `TraceEvent` records `suspensionId` (covered by `eventDigest`).
   - **(e) Run-time retry & pin guards (`R1c-3`, `R1d`):** When executing a `host` node whose descriptor is missing OR whose effective trust is `T2`/`T3` with `descriptor.idempotent !== true`, `maxAttempts` MUST be clamped to `1` even when `skipValidation: true` is passed (Cases `62a`–`62c`); non-integer or negative `retries` are sanitized to `0`. When executing a `call` node under a standing grant, the runtime MUST verify that `Call.pin` matches `computeDocumentDigest(callee, subflows)` before propagating the enclosing grant (Case `62d`). When both `catalog` and `registry` are supplied, a `registry` override MUST NOT lower a catalog descriptor's trust floor or flip `idempotent` to `true`.
2. **Order-Only `after` (`E3b`):** Predecessors listed in `after` are demanded by Phase 2 planning and scheduled before the node, but bind no data and do **not** cause the node to skip when a predecessor skips or fails under `onError: Skip`.
3. **Strict JSONLogic & Control-Flow Semantics:**
   - **Strict JSONLogic (`R1e`):** Unknown operators, multi-key JSON objects, and non-finite numeric outputs (`NaN`, `Infinity`, `-Infinity`, including empty `min`/`max`) MUST throw `JsonLogicError` (settling the node as `Failed:invalid_expression` with a valid trace; Case `62f`). `var` lookup MUST check own properties only (`Object.hasOwn`, preventing prototype traversal like `constructor.constructor`), and `obj` MUST define own data properties safely without `__proto__` prototype mutation. Record construction MUST use `{"obj": {"key": <rule>, ...}}`.
   - **`Collect.Keyed` (`ForEach`, `R1e`):** Emits an ordered JSON array of `ItemResult@1` rows (`{ key, index, status: "produced" | "failed" | "dropped" | "skipped", value?, why?, carried }`), preserving deterministic item order. `keyBy` and `limit` are optional; when `limit` is specified, Phase 1 MUST require an integer `>= 1` (`invalid_foreach_limit`, Case `62i`). In `runrail-spec/v1`, `forEach` executes items sequentially (the optional `concurrency` field is reserved for future parallel execution when `carry` is empty).
   - **`Repeat` (`whileTrue` + `maxTurns`):** Runs as a bounded **do-while** loop (body executes, then `whileTrue` is evaluated against the new state and 0-based `turn` that just finished). Omitting `maxTurns` defaults to `10`.
   - **Default `Partial` Settlement:** When no `deliver` contract is declared, any non-producing top-level node (`Skipped` or `Failed` under `onError: Skip`) settles the run as `RunResult.Partial`; declaring `deliver` lets `Deliveries.settle()` upgrade `Partial` to `Ok` when all delivery assertions pass with zero unforgiven faults.

---

## 2. Phase 1 Static Validation, Risk/Trust Tiers & Human Approval Gates

### Risk / Trust Tier Definitions (`T0`–`T3`)

| Tier | Plain Label | Example Action | What the Engine Enforces |
|---|---|---|---|
| **`T0`** | Read-only | HTTP health probe, read-only lookup | Runs without human approval and without invoking `authorizeCall`. |
| **`T1`** | Low-risk write | Operational log, cache warm, non-destructive update | Runs without human approval; invokes `authorizeCall` when configured (`Failed:policy_denied` on deny). |
| **`T2`** | Gated action | Service restart, email send, MCP write tool | Requires an allowlisted human `await` edge (`Approval@1` with `approved === true`) or a covering shape-bound standing grant; invokes `authorizeCall` when configured. |
| **`T3`** | Critical action | Database drop, production deploy, irreversible mutation | All `T2` rules apply; hosts claiming enforcement MUST supply `authorizeResume` and a signed/verified `Suspension` (`suspensionSecret` or `verifySuspension`). |

### Trust Boundary (Who Is Trusted)
- **Flow author (human or AI):** **Untrusted.** Can never lower a catalog tier, forge an approval edge, bypass a `T2`/`T3` gate with `ready: true`, or read undeclared secrets.
- **Catalog owner:** **Trusted.** Classifies executor tiers (`T0`–`T3`) and ports; every static guarantee rests on accurate catalog classification.
- **Host application:** **Trusted.** Authenticates `subject` from the user session (never from the answer payload), binds `resume()`, stores/anchors traces, and protects executor code.

1. **Executor Trust Floor (`ADR-0001`):** Every `HostNode` has an **effective tier**:
   $$\text{effectiveTrust} = \max(\text{descriptor.trust} \mathbin{??} \text{"T0"},\; \text{node.trust} \mathbin{??} \text{"T0"})$$
   A flow may **raise** a `T0` executor to `T2` (Case `43d`, which emits `missing_owner_answer` when no allowlisted human `await` approval or shape-bound standing grant is present), but can **NEVER lower or omit away** a `T2`/`T3` descriptor floor (Cases `43a`, `43b`, `43c`, `43e`).
2. **Normative `ownerAnswer` Source & Human-Channel Allowlist (`ADR-0004` / RFC G):** `PortSpec.ownerAnswer: true` is declared in `ExecutorDescriptor.inputs[]`. The set of human channels is `{"approval"} ∪ ValidateOptions.humanChannels`; an omitted `awaiting` means `"approval"`. Only a `NodeDef.Await` whose `awaiting` is in that set may feed an `ownerAnswer: true` port. Any other source, including an `await` on any other channel, MUST fail Phase 1 with `decision_not_an_answer` (Cases `45a`, `49a`, `49b`, `49d`). Matching is exact and case-sensitive. Implementations MUST refuse to register `"webhook"`, `"webhook:*"`, `"external"`, or `"callback"` as human channels (configuration error).
3. **Shape-Bound Standing Grants (`ADR-0001` & `ADR-0004` / RFC H):** `ValidateOptions.standingGrants` entries MUST be recursive Merkle `shape(nodeId)` digests (`sha256:...`). Raw `nodeId` or `kind` names are NOT accepted (Case `45b`). Editing a granted node's `config`, `kind`, or upstream wiring changes `shape(nodeId)` and immediately revokes the grant. A standing grant on `shape(forEachId)` or `shape(repeatId)` covers gated hosts inside that node's body. A standing grant on `shape(callId)` covers gated hosts inside the callee **only if `Call.pin` is set** and matches.
4. **Gated Hosts Inside `forEach`, `repeat` & Resolved `Call` Bodies (`ADR-0004` / RFC H):** Checks 3–9 below recurse into `forEach` / `repeat` bodies and, when a resolver is supplied, into every transitively called subflow. Issues carry `path: string[]` of node ids from the outer flow to the offending node. A `param` (item, index, state, scope value, or callee input) feeding an `ownerAnswer: true` port MUST fail with `decision_not_an_answer` (Cases `50b`, `50d`); an ungated `T2`/`T3` host fails with `missing_owner_answer` (Cases `50a`, `50c`, `50e`).
5. **Fallback Default & Unwired `ownerAnswer` Port:** Only when no explicit `ExecutorDescriptor.inputs` covers the port, an effective `T2`/`T3` host treats `"approval"` as `ownerAnswer: true`. A missing edge into a required `ownerAnswer: true` port on an effective `T2`/`T3` node is ALWAYS a Phase 1 static error (`missing_owner_answer`), never a runtime `Skipped:UnboundRequiredPort`.
6. **Complete Phase 1 Static Error Precedence:**
   1. `invalid_node_id` / `duplicate_node_id` / `invalid_repeat_bound` / `invalid_foreach_limit` / `invalid_env_name` / `invalid_port_name` / `invalid_output_name` / `invalid_flow_name` / `invalid_semantics` (structural declarations; `invalid_semantics` rejects a node `semantics` member outside the closed shape of §9, `ADR-0017`, vectors `65g` to `65j`; `ADR-0005` / RFC I; identifier errors attach machine-readable `ValidationIssue.pattern` sourced directly from `spec/v1/flow.schema.json` per `R1c-4`, Cases `63a`, `63b`; `invalid_foreach_limit` rejects non-integer or `< 1` `forEach.limit`, Case `62i`)
   2. `call_cycle` (direct or mutually recursive `NodeDef.Call` cycle when `subflows` is supplied, Case `45c`), `call_unresolved` (§2.7), `call_pin_form` / `call_pin_mismatch`, `await_in_call`, `await_in_body` (`await` inside a `forEach` or `repeat` body)
   3. `unknown_kind`
   4. `unknown_target` / `unknown_node`
   5. `unknown_port`
   6. `schema_mismatch`
   7. `decision_not_an_answer` (non-`await` source, `await` on a channel outside the human-channel allowlist, or a body / callee `param` feeding an `ownerAnswer: true` port; beats `missing_owner_answer`)
   8. `unbound_required_port`
   9. `missing_owner_answer` (effective `T2`/`T3` host, at top level or inside a body / resolved callee, without a human `await` ownerAnswer edge and without a covering shape-bound standing grant), `retry_on_gated_action` (`R1b-2`: effective `T2`/`T3` host declaring `retries > 0` unless its `ExecutorDescriptor` sets `idempotent: true`; default `false`; one approval covers one attempt; Cases `58a`–`58f`)
   10. `secret_default`, `missing_required_env`
   11. `unknown_deliver_node`
   12. `cycle`
   13. `unreachable` (emitted only when no earlier errors exist; non-`input` node not demanded by any root in `targets ∪ outputs ∪ deliver.node`)

   Checks 3–9 recurse into `forEach` / `repeat` bodies and, when a resolver is supplied, into every transitively called subflow. Nested issues carry `path: string[]` of node ids from the outer flow to the offending node.
7. **`call_unresolved` Phase 1 vs. Phase 4 Resolution Rule:**
   - If a `FlowResolver` / `subflows` map IS supplied to `validateAndPlan`, an unresolvable `Call.flow` is a **Phase 1 static error (`valid: false`, `code: "call_unresolved"`)** (Case `26`).
   - If no `FlowResolver` is supplied at static validation time and execution reaches `Call` without a registered callee, **Phase 4 fails the node with `Failed:unknown_subflow`**.
8. **Answer-Channel Authentication Boundary (`ADR-0001` & `ADR-0007`):**
   - Runrail statically enforces that a `T2`/`T3` action cannot run without an allowlisted human `await` edge (or shape-bound standing grant), and refuses resume if the flow digest changed (`document_digest_mismatch`) or the suspension integrity check failed (`suspension_tampered`).
   - **Scope of approval:** An `await` approval covers **one step in one run**. Editing a workflow changes `documentDigest` and invalidates saved suspensions; governing workflow edits across runs requires release approval (planned R2 `ADR-0010`).
   - **Normative host requirement (`R1b-1`, `R1c-1`):** A deployment that claims human-in-the-loop enforcement MUST supply `authorizeResume` (requiring an authenticated `subject`, never derived from the answer payload), MUST authenticate stored suspensions (`suspensionSecret` or `verifySuspension`, else `suspension_unauthenticated`), MUST supply an atomic check-and-set `consumeSuspension` hook (where two concurrent resumes for the same `suspensionId` produce exactly one `true` winner, else `suspension_consume_required` / `suspension_already_used`, Cases `60a`–`60g`), and MUST NOT expose `resume(answer)` / `flow_answer` to the supervised agent. Because `consumeSuspension` runs once before execution, gated resumes are intentionally at-most-once (including on `{ approved: false }` or later executor failure). A gated `await` trace event without `approver` MUST be read as `"approver unknown"`.
9. **Affirmative Approval & Denial Path (`ADR-0004`):**
    1. **`Approval@1`** is a JSON object with a required boolean `approved`. Additional keys (`actor`, `note`, …) are allowed and preserved.
    2. **Resume validation:** When the suspended `await` feeds at least one `ownerAnswer: true` port (or has `schemaId: "Approval@1"`), the answer MUST validate as `Approval@1`. Otherwise `resume()` returns `RunResult.Failed` with code `invalid_owner_answer`, executes no node, and leaves the `Suspension` resumable (Cases `48b`, `48c`).
    3. **Denial rule:** Before `ready` is evaluated, a host node whose `ownerAnswer` port is bound to a value with `approved === false` is settled as `Skipped:OwnerDenied`. Its executor is never invoked and `retries` do not apply. A true `ready` gate MUST NOT override a denial or a missing approval (Cases `48a`, `48d`). Downstream required consumers settle as `Skipped:UpstreamSkipped` and the run settles as `Partial`.
    4. `OwnerDenied` is **not** an expected skip reason in delivery settlement.

---

## 3. Placement (`needs`, Not Hostnames) & `TraceRecord.locks`

- **Placement (`ADR 0018`, Viaalink app series):** A `NodeDef.Host` declares **what capability it `needs`** (`["llm.gpu"]`, `["asr.turbo"]`) - never a hardcoded machine hostname. The host scheduler matches `needs` against paired devices and records `placement: { device, rung }` on each `TraceEvent`.
- **`TraceRecord.locks`:** Contains **only** lock names (`lock ?? resource`) acquired at least once during the run (`acquisitions >= 1`, `maxConcurrent >= 1`). The lock pool is **run-wide**, shared across nested `forEach`, `repeat`, and `call` bodies so identical lock names serialize across composite boundaries and report total acquisitions in top-level `TraceRecord.locks` (Case `15c`). `lock` overrides `resource` when both are specified (Case `15b`). `timeoutMs` measures call duration only, never lock wait time, and reports `node_timeout`.

---

## 4. Dual Accounting Conservation, Normalization & `Deliveries.settle()`

1. **Per-hop Data-Unit Conservation:** Any hop carrying units may report `extras`: `accountedIn`, `accountedOut`, `accountedDropped`, `accountedBecause`. If `accountedIn - accountedOut - accountedDropped > 0`, Runrail emits `RunFinding(level = "Unaccounted")`. Summarizers declare no accounting and remain `Unstated`. Per-hop `findings` are collected across top-level and nested hops under their full structural `path`.
2. **Run-level Node Conservation Scope (`TraceRecord.accounting`):** `entered`, `left`, `dropped`, and `reasons` count **top-level planned nodes (`path.length === 1`)** only. Composite nodes (`forEach`, `repeat`, `call`) count as **1** top-level node each. Conservation requires `entered == left + dropped` AND `sum(reasons) == dropped`, audited via `verifyAccounting(trace)`.
3. **`Failed.code` Normalization Into Closed `accounting.reasons`:** Built-in failure codes (`host_error`, `node_timeout`, `repeat_exhausted`, `foreach_not_array`, `foreach_item_failed`, `missing_executor`, `unknown_subflow`, `subflow_suspended`, `policy_denied`, `invalid_expression`) map to `Failed:<code>`; any custom/unknown executor error code MUST normalize to `Failed:host_error` while preserving the raw code in `TraceEvent.outcome.code`.
4. **`Deliveries.settle()` & `TraceRecord.shortfalls`:**
   - When `deliver` is declared, `RunResult.Ok` requires: (a) every delivery node `Produced` and met `expect`, (b) **zero upstream `Unaccounted` findings** (else `Shortfall(..., lost: true)`), AND (c) **zero non-forgiven top-level faults** (`Failed` or any `SkipReason` outside `{ PredicateFalse, UpstreamSkipped }`; **`OwnerDenied` is not forgiven**). Otherwise the run settles as **`RunResult.Partial`** with `shortfalls` persisted inside `TraceRecord.shortfalls`.

---

## 5. Secret Lifecycle (Redaction, Resume Re-Binding, Entropy & Taint)

1. **Secret Sources & Redaction (`ADR-0003` / RFC E / `R1b` / `ADR-0018`):** Secret values are collected into the run-wide `secretValues` set (shared across nested `forEach`, `repeat`, and `call` subflows) from four sources:
   - `FlowDefinition.env` entries with `type: "Secret"`,
   - any `param` node with `schemaId: "Secret@1"` (whether or not `env` declares it; Cases `59a`–`59d`),
   - any settled `host` node whose `descriptor.output.schemaId === "Secret@1"` or any resumed `await` node with `schemaId === "Secret@1"` (`ADR-0018`, Vector `67a`), and
   - any non-empty string leaves at dot-separated paths declared in `PortSpec.redact` on a `host` node's `descriptor.output` or bound `descriptor.inputs` (traversing arrays transparently; `ADR-0018`, Vectors `67b`–`67e`).
   Every collected secret string is substring-redacted to `"[REDACTED:Secret]"` across `TraceEvent.outcome.value`, `TraceEvent.outcome.message`, `RunResult.Failed.message`, `Suspension.pins`, `Suspension.context`, `Suspension.gates`, and `Suspension.priorEvents`, withheld from `ctx.env` of executors it is not wired to, tainted for offline replay (`tainted: true`), and (for entry secrets) fingerprint-checked on `resume()` (`secret_rebind_mismatch`, Case `59c`). Runrail does NOT intercept arbitrary stdout/stderr logging inside custom host executors.
2. **Secret Re-Binding on `resume()`:** Because `Suspension.pins` scrubs secrets before persistence, `runFlow(..., { resume, env, params })` re-hydrates pinned `ParamNode` values from live `params`/`env` in memory while continuing to redact resulting trace events (Case `09c`). Mid-flow secrets produced before an `await` are likewise scrubbed from `Suspension.pins` (fail-closed) and are not re-hydrated automatically; workflows that need a short-lived token after human approval should fetch it after the `await` gate or pass a long-lived key via `env`.
3. **Digest-Over-Secret Entropy Requirement:** `TraceEvent.outcome.digest` hashes the raw value. `ParamType.Secret` inputs MUST carry high cryptographic entropy (≥ 128 bits) to resist offline confirmation attacks.
4. **Redaction Taint (`ADR-0006` / RFC J):** A `TraceEvent` whose `outcome.value` or `outcome.message` was changed by redaction MUST carry `tainted: true` (omitted otherwise). `outcome.digest` remains the digest of the raw value.

---

## 6. Known v1 Schema Limitations & Suite Conventions

1. **Nominal `schemaId` labels (`Fact@1`, `Any@1` wildcard):** Checked statically on edges, not external JSON Schema URIs.
2. **Open JSONLogic trees in JSON Schema:** `expr`, `ready`, `whileTrue`, `configExpr`, and `deliver.expect` are validated by runtime evaluators against the closed 37-operator set in **Appendix A** (and `suite.json#operators`) rather than static JSON Schema 2020-12.
3. **Suite harness inputs:** Case-level `env`, `params`, `subflows`, `humanChannels`, and `resumeAnswer` in `suite.json` are harness inputs, not `FlowDefinition` properties.
4. **`Suspension.reason` (`await` vs. reserved `failure`):** `Suspension.reason` is optional in `v1`; when omitted, conformant runtimes MUST treat it as `"await"`. The value `"failure"` is reserved for host-specific failure-resume extensions (`ADR 0011`, out of normative `v1` scope): a strict `v1` runtime receiving `reason: "failure"` without an explicit host extension MUST reject `resume()` with `invalid_suspension` rather than resuming as an `"await"`.

---

## 7. Trace Integrity & Replay Verification Levels (`ADR-0006` / RFC J)

1. **Chain:** `eventDigest[i] = sha256("event|" + prev + "|" + JCS(event[i] without eventDigest))`, where `prev` is `documentDigest` for the first event and `eventDigest[i-1]` otherwise, in final path order over the stored (redacted) events. `traceDigest = sha256("trace|" + lastEventDigest + "|" + JCS(header))`, where `header` is the `TraceRecord` without `events`, `traceDigest`, and `signature`; with zero events `lastEventDigest` is `documentDigest`.
2. **Signature:** `TraceRecord.signature` is an optional host-supplied signature over the `traceDigest` string (`{ alg, keyId, value }`). The engine never holds keys and never signs.
3. **Claim Scope:** An unsigned, unanchored chain detects partial edits only. `"Tamper-evident"` may be claimed **only** for traces that are signed or whose `traceDigest` is anchored outside the trace.
4. **Replay:** `replayFlow()` first verifies the chain (`trace_chain_mismatch` on failure). An event is *unverifiable* if it is tainted or any transitive upstream event is tainted; unverifiable events are accepted as recorded and counted. All other events are *verified*: host outputs are checked against `outcome.digest`, pure nodes are re-evaluated. `digestMatch` is `true` only when no verified event mismatches. `outputsDigest` is compared only when no output node is unverifiable (else `"unverifiable"`).

---

## 8. Authorization Hooks, Approval Binding (`gates`) & Identity (`ADR-0007` / RFC K, L, M)

1. **RFC K - Authorization Hooks (AuthZEN Shape):**
   - `authorizeResume?: (req: AuthzRequest) => Promise<AuthzDecision> | AuthzDecision` runs before `Approval@1` validation. `decision: false` ⇒ `RunResult.Failed` with code `resume_not_authorized` (`Suspension` stays resumable, Case `53a`). `decision.channel` present and ≠ `Suspension.awaiting` ⇒ `resume_channel_mismatch` (Case `53c`). `decision: true` ⇒ records `approver: { subject: { type, id }, channel, policyVersion?, decisionId? }` on the `await` `TraceEvent` (Case `53b`).
   - `authorizeCall?: (req: AuthzRequest) => Promise<AuthzDecision> | AuthzDecision` runs before each host call with `effectiveTrust >= T1`, after the denial rule and `ready`. `decision: false` ⇒ `Failed:policy_denied`, subject to `onError` (Case `53d`). `{ policyVersion, decisionId }` are recorded in `extras.authz`.
   - **Replay never invokes either hook.**
2. **RFC L - `Suspension.gates`:** When a suspended `await` feeds at least one `ownerAnswer: true` port, `Suspension.gates` lists every gated consumer (`{ nodeId, kind, effectiveTrust, port, shape, config?, dynamic }`). When all non-await inputs are pinned at suspension time, `configExpr` is evaluated and placed in `config` (redacted) with `dynamic: false` (Case `54b`); otherwise `dynamic: true` (Case `54c`). Hosts MUST render `gates` alongside `context` and pass `gates` to `authorizeResume` in `context.gates`.
3. **RFC M - Executor & Model Identity:** `ExecutorDescriptor.version` is copied into `TraceEvent.executor.version`; executors may also return `digest` and `model`. Covered by the trace hash chain (Cases `55a`, `55b`).

---

## 9. Node `semantics`, Semantic Projection & Lint Hints (`ADR-0016`, `ADR-0017`)

1. **`semantics` (optional, every node type):** `{ fulfils?: IRI[], issues?: IRI[], role?: IRI, context?: IRI }`, a closed shape with at least one member; lists are non-empty and without duplicates; every value matches `$defs.Iri` in `flow.schema.json` (absolute IRI). Anything else fails Phase 1 with `invalid_semantics` (precedence group 1), also inside bodies and resolved callees.
2. **Engine-inert:** A runtime MUST NOT dereference these IRIs and MUST NOT change planning, execution, authorization, redaction, accounting or replay on `semantics` (vector `65c`).
3. **Digest:** `semantics` is a member of the node object, so it is part of `own = JCS(canonical(node))`, of `shape(id)` and of `documentDigest` when present on a reachable node, and absent from all three when omitted (`CANONICALIZATION.md` §2, vectors `65a` to `65f`). There is no flow-level `semantics`.
4. **Projection:** A `TraceRecord` can be read as a W3C PROV bundle by a pure function specified in [`SEMANTIC-PROJECTION.md`](./SEMANTIC-PROJECTION.md). The projection is not part of the trace and is not covered by `traceDigest`.
5. **Hints:** `ValidationIssue.severity` has a third value, `Hint`. Phase 1 MUST NOT emit it. The rules are specified in [`LINT.md`](./LINT.md).

---

## Appendix A - Normative Closed JSONLogic Operator Set (37 Operators)

Every conformant `runrail-spec/v1` runtime MUST implement **exactly** these **37** operators (mirrored normatively in `spec/v1/conformance/suite.json#operators`) and MUST fail closed (`Failed:invalid_expression`) on any unlisted operator, multi-key expression object, or non-finite numeric result (`NaN`, `Infinity`, `-Infinity`):

| Category | Operators (37 total) |
|---|---|
| **Data Access (2)** | `var`, `missing` |
| **Equality & Comparison (8)** | `==`, `===`, `!=`, `!==`, `<`, `<=`, `>`, `>=` |
| **Boolean & Branching (6)** | `and`, `or`, `!`, `!!`, `if`, `?:` |
| **Finite Arithmetic (7)** | `+`, `-`, `*`, `/`, `%`, `min`, `max` |
| **Strings & Containment (4)** | `in`, `cat`, `substr`, `join` |
| **Collections & Higher-Order (9)** | `merge`, `all`, `some`, `none`, `map`, `filter`, `len`, `length`, `take` |
| **Structured Record Construction (1)** | `obj` |

- `var` MUST perform own-property lookup only (`Object.hasOwn` semantics; prototype properties such as `constructor` or `toString` resolve to fallback/`null`).
- `obj` MUST define own data properties safely (never mutating object prototypes via `"__proto__"`).
- `/` and `%` return `null` on zero denominator and throw on non-finite operands; `min`/`max` reject empty argument lists.
