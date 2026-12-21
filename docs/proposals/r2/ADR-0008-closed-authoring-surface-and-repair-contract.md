<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0008: Closed Authoring Surface & Machine-Repairable Validation Issues (RFC N)

- **Status:** Proposed (R2; hint shape previewed in accepted `ADR-0017`)
- **Date:** 2026-12-02
- **Layer:** Core spec
- **Affects:** `spec/v1/SEMANTICS.md` (§2.6, §2.9, future R2 section), new `spec/v1/issues.schema.json`, new `spec/v1/catalog.schema.json`, `spec/v1/conformance/suite.json` (planned R2 range `68a+`; original `56a`–`56g` placeholder was assigned to `ADR-0019` `R1b`), `src/validate.ts`, `src/jsonlogic.ts`
- **Digest impact:** None.

## Context

Runrail's answer to "what may an AI author safely" is: a flow is data, written from a closed set of seven node types and one expression language with no code execution. Two things are needed to make that a contract rather than a description.

1. **The surface is closed in practice but not in text.** The seven node types are fixed by schema. The JSONLogic operator set is not listed normatively; unknown operators and multi-key objects fail only at runtime (`JsonLogicError`, SEMANTICS §2.9), so an AI-authored flow can pass Phase 1 and fail at step 7. That contradicts the first promise in PHILOSOPHY §1.
2. **Error codes are the repair protocol, but their shape is implementation-defined.** An AI repairs its draft from `unknown_port` or `missing_owner_answer`. Today the issue object, the number of issues returned and the wording are whatever `src/validate.ts` emits. Free text from the flow may also end up in messages, which is a prompt-injection path into the repairing model.

## Decision

### 1. The authoring surface is closed and enumerable

- **Node types:** exactly the seven in `flow.schema.json`. No node type is added within major version 1.
- **Expression language:** SEMANTICS gets a normative operator table (name, arity, result type). The set is closed within v1; additions require a suite revision and a case per operator.
- **Static expression check:** Phase 1 walks every expression tree (`expr`, `ready`, `whileTrue`, `configExpr`, `keyBy`, `deliver.expect`) and rejects unknown operators, wrong arity and multi-key objects with `invalid_expression` (precedence group 1). The runtime `JsonLogicError` remains as a guard.
- **No escape hatches:** an executor whose purpose is to evaluate caller-supplied code or shell text (`eval`, `sh -c`, SQL passthrough, template engines with code) MUST be registered at `T3`, and hosts offering AI authoring SHOULD NOT register one at all.

### 2. The catalogue is the only thing an author needs

`describeCatalog(options) → Catalog` returns one JSON document (`catalog.schema.json`):

```jsonc
{ "specVersion": "runrail-spec/v1", "revision": "R2",
  "nodeTypes": ["host","param","expr","await","forEach","repeat","call"],
  "operators": [{ "name": "==", "arity": 2 }, …],
  "executors": [{ "kind": "…", "trust": "T2", "description": "…", "inputs": […], "output": {…} }],
  "humanChannels": ["approval", …],
  "limits": { … },                    // ADR-0013
  "issueCodes": ["invalid_expression", "unknown_kind", …] }
```

A flow that validates against a catalogue is valid on any conformant runtime configured with that catalogue. The catalogue is produced by the host, never by the flow author.

### 3. `ValidationIssue` is normative

```jsonc
{ "code": "missing_owner_answer",          // closed enum, stable within v1
  "severity": "error",
  "path": ["restart_all", "restart"],      // node ids, outer to inner
  "port": "approval",                      // when relevant
  "edge": { "from": "ai_forge", "to": "restart", "toPort": "approval" },
  "expected": "Approval@1", "actual": "Text@1",
  "hint": { "action": "add_await_edge", "toNode": "restart", "toPort": "approval", "schemaId": "Approval@1" } }
```

- **All issues are returned**, sorted by precedence group and then by `path` in UTF-16 code-unit order. `firstErrorCode` keeps its meaning.
- **`message` is optional and non-normative.** Tools MUST act on `code` and `hint`, never on message text.
- **`hint.action` is a closed enum:** `add_await_edge`, `use_port` (with `candidates`: the target's declared ports), `use_kind` (with `candidates`: registered kinds, at most 5, by ascending edit distance then code-unit order), `use_schema`, `declare_env`, `remove_edge`, `add_limit`, `rename`.
- **Hints never weaken safety.** No hint may suggest lowering trust, adding a standing grant, registering a human channel, or changing a port to non-`ownerAnswer`.
- **No untrusted text in issues.** Issues MUST NOT contain `description`, `because`, `config` values, expression literals or env values. Identifiers are safe because they are pattern-restricted (ADR-0005 / RFC I).

### 4. Stated limit

Static validation proves a flow is **well-formed and safely wired**. It does not prove the flow does what the person asked. That gap is covered by release approval (ADR-0010), the rule-generated summary (ADR-0011) and regression by replay (ADR-0012). Documentation MUST NOT describe a validated flow as "correct".

### 5. Repair loop guidance (non-normative)

Hosts running an AI repair loop SHOULD cap attempts, SHOULD feed back only the issue array and the catalogue, and SHOULD record the attempt count with the release record.

## Conformance cases (to write)

- `56a` unknown operator ⇒ `invalid_expression` in Phase 1.
- `56b` multi-key object in `ready` ⇒ `invalid_expression`.
- `56c` three independent errors ⇒ three issues in the specified order.
- `56d` `missing_owner_answer` carries `hint.action: "add_await_edge"`.
- `56e` `unknown_port` carries `candidates` equal to the declared ports.
- `56f` a flow whose `description` and `because` contain instruction-like text ⇒ no issue field contains that text.
- `56g` catalogue vector: `describeCatalog` output for `fixtureRegistry` matches byte-for-byte after JCS.

## Consequences

- One more failure class moves from runtime to Phase 1.
- The operator table becomes a compatibility surface: Kotlin and TypeScript must agree on it exactly.
- The AI-authoring benchmark on the "not yet proven" list gets a fixed interface to measure against: catalogue in, issues out.
