<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail v1 Lint Hints

This document specifies the `Hint` severity and the first rule set (`ADR-0017`). Where prose and `semanticVectors.lint` in [`conformance/suite.json`](./conformance/suite.json) disagree, **`suite.json` is canonical**.

---

## 1. What a Hint Is

1. A hint is a `ValidationIssue` with `severity: "Hint"`. It points at a place where the document could say more. It is never an error and never a warning about safety.
2. **Hints never affect validity.** Phase 1 validation (`SEMANTICS.md` §2) MUST NOT emit a hint, and no hint may change `valid`, the plan, or execution. Hints come from two separate pure functions: `lintFlow(flow, options)` and `lintTrace(trace)`.
3. **Hints never weaken safety.** No hint may suggest lowering trust, adding a standing grant, registering a human channel, or changing an `ownerAnswer` port.
4. **Shape.** `{ code, severity: "Hint", nodeId, path?, message, hint: { action, member? } }`. `message` is non-normative; tools act on `code` and `hint`. `path` is the outer-to-inner node id path for a node inside a `forEach` / `repeat` body, and `nodeId` is that path joined with `.`.
5. **Order.** `lintFlow` reports nodes in declaration order, a body directly after its enclosing node's own hints, and per node in the rule order of §2. `lintTrace` reports in event order.
6. **Scope.** `lintFlow` lints `forEach` / `repeat` bodies in place. A called flow is its own document and is linted on its own.
7. **Options.** `registry` / `catalog` supply executor descriptors; `humanChannels` is the allowlist of `SEMANTICS.md` §2.2. Without a descriptor a host's effective trust is its own `trust` member (default `T0`), so a lint without a catalogue under-reports gated steps and never over-reports them.

---

## 2. Flow Rules (`lintFlow`)

"Gated" means effective trust `max(descriptor.trust, node.trust)` is `T2` or `T3`, exactly as in `SEMANTICS.md` §2.1.

| # | Code | Fires when | `hint` | Repair |
|---|---|---|---|---|
| 1 | `hint_await_without_role` | The node is an `await` whose `awaiting` is omitted, `"approval"`, or in `humanChannels`, and it has no `semantics.role`. | `{ "action": "add_semantics", "member": "role" }` | Add `semantics.role` with the IRI of the capacity in which the person answers. |
| 2 | `hint_gate_without_issues` | The node is a gated host, at least one edge in the same body has it as `from`, and it has no `semantics.issues`. | `{ "action": "add_semantics", "member": "issues" }` | Add `semantics.issues` with the class IRI of the document this step hands on. |
| 3 | `hint_side_effect_without_fulfils` | The node is a gated host and it has no `semantics.fulfils`. | `{ "action": "add_semantics", "member": "fulfils" }` | Add `semantics.fulfils` with the IRI of the duty this step discharges. |
| 4 | `hint_untyped_output` | The node is an `expr` with no `schemaId`, or an `expr`, `param` or `await` whose `schemaId` is `Any@1`. | `{ "action": "use_schema", "member": "schemaId" }` | Give the node a named `schemaId` so its edges are checked and readers know what flows there. |

Host outputs are typed by the executor descriptor, which the catalogue owner writes, so rule 4 does not fire on hosts.

---

## 3. Trace Rule (`lintTrace`)

| Code | Fires when | `hint` | Repair |
|---|---|---|---|
| `hint_decision_without_policy_version` | The event has `kind: "await"` and an `approver` or a `suspensionId` (it was resumed) and `approver.policyVersion` is not a string; **or** the event has an object `extras.authz` whose `policyVersion` is not a string. | `{ "action": "record_policy_version" }` | Return `policyVersion` from `authorizeResume` / `authorizeCall` so the trace names the rule that allowed the decision. |

This rule is trace-level because a flow document cannot express a policy version: it exists only in what the authorization hooks return at run time (`SEMANTICS.md` §8.1). A host call that ran without `authorizeCall` records no `extras.authz` and gets no hint; the trace cannot tell that case from a call that needed no decision.

---

## 4. Closed Sets

- Codes: the five above. A runtime MUST NOT emit another `hint_*` code under `runrail-spec/v1`.
- `hint.action`: `add_semantics`, `use_schema`, `record_policy_version`.
