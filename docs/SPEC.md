<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Canonical Specification (`runrail-spec/v1 R1e`)

Machine-readable JSON Schemas live in [`spec/v1/`](../spec/v1/):
* [`flow.schema.json`](../spec/v1/flow.schema.json)
* [`protocols.schema.json`](../spec/v1/protocols.schema.json)
* [`trace.schema.json`](../spec/v1/trace.schema.json)
* [`suspension.schema.json`](../spec/v1/suspension.schema.json)
* [`conformance/suite.json`](../spec/v1/conformance/suite.json) (**150 executable cross-language cases + 6 JSON vectors + 1 `-0` JCS test**)

---

## 1. The 6-Phase Execution Lifecycle

1. **Phase 1 - Static Validate:** Check unique node IDs, valid edge/after targets, registered `kind`s & port names, `env` required params (`secret_default` forbidden), outer DAG acyclicity (`cycle`), subflow call acyclicity (`call_cycle`, RFC C), reachability (`unreachable`), required ports (`unbound_required_port`), positive `repeat.maxTurns` (default `10`), `Call.pin` integrity (`call_pin_form` / `call_pin_mismatch`, `await_in_call`), executor trust floor (`max(descriptor.trust, node.trust)`, RFC A), shape-bound `standingGrants`, and static human-only `ownerAnswer` enforcement (`decision_not_an_answer` / `missing_owner_answer`, blocking `awaiting: "webhook"`). Zero side-effects.
2. **Phase 2 - Demand-Driven Plan:** Walk backwards from `targets ∪ outputs ∪ deliver.node`. Prune unreachable nodes. Compute level-based topological ordering, assign deterministic `seq`, and hash semantic shape across all demand roots + `|secrets:` into recursive Merkle `Shapes.document` (`documentDigest`, RFC B & D).
3. **Phase 3 - Lock & Scheduler Setup:** Initialize per-run `lock`/`resource` mutual-exclusion pools and capability scheduler (ADR 0018 `needs`). Capabilities are resolved per node at execution time in Phase 4 so scarce resources like GPUs are not held idle across the entire run.
4. **Phase 4 - DAG Execute:** Run independent nodes in each level concurrently. Serialize nodes sharing a `lock` (or `resource`) string (measuring `timeoutMs` strictly on call execution, never lock queue wait). Evaluate `ready` JSONLogic gates (`$.bound`, `$.outcome`). Handle `retries` with fixed `retryDelayMs` delay (constant interval only in v1) and `onError` (`Fail` | `Skip`). Record ADR 0018 `placement: { device, rung }` on each `TraceEvent`.
5. **Phase 5 - Suspend & Resume (`await`):** Freeze **minimal `pins`** (only upstream outputs read by not-yet-run downstream nodes or final targets) + `documentDigest` + redacted `context` + redacted `priorEvents` into a zero-DB `Suspension` JSON. On resume (via an authenticated human host channel per `SEMANTICS.md` §2.8), verify `documentDigest` matches identically and re-bind live `ParamType.Secret` params in memory before continuing.
6. **Phase 6 - Dual Accounting, Deliver & Trace:** Enforce run-level node conservation (`entered == left + dropped`) and opt-in per-hop unit conservation accounting (`findings`), evaluate `deliver` JSONLogic contracts (`RunResult.Ok` vs `RunResult.Partial` with `trace.shortfalls` including `lost: true`), substring-redact `ParamType.Secret` values across trace values & `Failed.message` (RFC E), and emit a deterministic `TraceRecord` sorted by structural `path` (`[seq, idx, childSeq]`).

---

## 2. Wire Contract & Capability-Based Execution

`runrail-spec/v1 R1e` defines one language-agnostic JSON wire contract across all runtimes (`Host.kind`, `Call.flow`/`output`/`pin`, `outputs: Map<string, string>`, `PortSpec.optional`, `Suspension.atNodeId`/`resumeAt`). Two optional fields on `host` nodes control capability placement and trust enforcement (both are omitted when unused so canonical `documentDigest` hashes stay compact and stable):

| Field | Type | Default | Purpose |
|---|---|---|---|
| `needs` | `string[]?` | `[]` | Capabilities required (`"llm.gpu"`, `"asr.turbo"`, `"mesh.edge-primary"`). Never a hardcoded machine hostname; the host scheduler records the chosen `placement` in the trace. |
| `trust` | `"T0" \| "T1" \| "T2" \| "T3"` | `"T0"` | Optional per-node trust override. Effective trust is ALWAYS `max(descriptor.trust, node.trust)` (RFC A): a workflow may raise trust, never lower it. |

> See [`CONFORMANCE.md`](../CONFORMANCE.md) §3 for the current conformance status of every runtime implementation (TypeScript, Kotlin, Python, Go).

### Recommended File Naming Convention (Non-Normative)

- **Workflow files:** `<name>.runrail.json` (for example `service-recovery.runrail.json`, `publication-consent.runrail.json`). This avoids collisions with other tools in editors and SchemaStore while scaling cleanly to multiple flows per directory.
- **Reserved root filename:** Bare `runrail.json` is reserved for optional repository-level CLI or registry configuration.
- **Non-normative rule:** Filenames are **not** part of the wire schema or `documentDigest`. Runtimes and `runrail validate-dir` accept both `*.runrail.json` and legacy `*.flow.json` without affecting hashes or conformance.

---

## 3. The 7 Sealed Node Primitives

| `type` | Schema Variant | Role |
|---|---|---|
| `host` | `Host` | Host capability call (`kind`, `config`, `configExpr`, `resource`, `lock`, `needs`, `trust`, `retries`, `retryDelayMs`, `timeoutMs`, `onError`, `ready`, `after`) |
| `param` | `Param` | Typed runtime input or `env` value (`Text \| Int \| Bool \| Choice \| Logic \| Secret`) |
| `expr` | `Expr` | Pure deterministic JSONLogic over bound ports (no `eval`, no side-effects) |
| `await` | `Await` | Durable suspension gate (`awaiting` defaults to `"approval"`; only human approval channels - NEVER `"webhook"`: may feed `ownerAnswer: true` ports) |
| `forEach` | `ForEach` | Maps a sub-body over a `Many` array (`over`, `scope`, `itemName`, `indexName`, `collect`, `onItemError`, `concurrency`, optional `limit`, optional `keyBy`, `carry`) |
| `repeat` | `Repeat` | Bounded cycle inside one node (`seed`, `scope`, `stateName`, `indexName`, `maxTurns >= 1` default `10`, `whileTrue`, `onExhausted: Fail \| Stop`) |
| `call` | `Call` | Invokes a reusable sub-flow (`flow`, optional `output`, optional recursive Merkle `pin`; recursive cycles rejected statically with `call_cycle`) |

---

## 4. Conformance Contract (`suite.json`)

Every conformant runtime must pass all **150 executable flow cases + 6 RFC 8785 / Merkle JSON vectors (+ `-0` normalization)** in [`suite.json`](../spec/v1/conformance/suite.json) in CI before claiming conformance. Key groups:

1. `01`–`31`, `15c`: Baseline linear execution, demand-driven pruning, outer `cycle`, forged/missing `ownerAnswer`, `ready`/`after`, `onError: Skip`, `await` suspend/resume & secret re-binding, `forEach`/`repeat`, `deliver` shortfalls & per-hop accounting, run-wide `lock`/`resource` serialization across nested bodies (`15c`), ADR 0018 placement, `call` pins, and `replayFlow()`.
2. `43a`–`43e`, `45a`–`45b`, `49a`–`49d`: **RFC A & G (`ADR-0001`)**: Executor trust floor (`max(descriptor.trust, node.trust)`), exact case-sensitive `humanChannels` allowlist, and shape-bound `standingGrants`.
3. `44a`–`44e`, `46a`–`46b`, `51a`–`51e`: **RFC B, D & I (`ADR-0002`, `ADR-0005`)**: `|secrets:` suffix, `outputs`/`deliver` demand-root shapes, `invalid_env_name` delimiter guard, and JCS-encoded `deliver.because`.
4. `45c`, `47a`, `59a`–`59e`: **RFC C & E (`ADR-0003`, `R1b`/`R1e`)**: Static `call_cycle` rejection, `Secret@1` param redaction, and upward callee-to-caller secret redaction (`59e`).
5. `48a`–`48d`, `50a`–`50e`: **RFC F & H (`ADR-0004`)**: Normative `Approval@1` (`{ approved: boolean }`), `invalid_owner_answer`, engine-enforced `Skipped:OwnerDenied` ahead of `ready`, `Suspension.gates`, and recursive T2 validation in `forEach`/`repeat`/`call` bodies.
6. `52a`–`55b`: **RFC J, K, L & M (`ADR-0006`, `ADR-0007`)**: Hash-chained traces (`eventDigest` / `traceDigest`), redaction taint & offline replay classification, AuthZEN `authorizeResume` / `authorizeCall`, `Suspension.gates`, and `TraceEvent.approver` / `TraceEvent.executor`.
7. `56a`–`63b`: **Pre-Freeze Security Hardening (`R1b`–`R1e`)**: Mandatory authenticated single-use suspensions (`suspensionId`, `consumeSuspension`, 16-byte HMAC floor, strict boolean hooks, container checks), fail-fast config (`61a`–`61f`), `retry_on_gated_action` & runtime retry/pin/JSONLogic/replay/`forEach.limit` guards (`58a`–`58f`, `62a`–`62i`), and schema-sourced `ValidationIssue.pattern` (`63a`, `63b`).
