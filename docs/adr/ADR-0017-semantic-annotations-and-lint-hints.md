<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0017: Semantic Annotations on Nodes & Lint Hints

- **Status:** Accepted - implemented on `main` in `runrail-ts` and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-13
- **Affects:** `spec/v1/flow.schema.json` (new `$defs.Iri`, `$defs.Semantics`, `semantics` on all seven node types), `spec/v1/SEMANTICS.md` (§2.6, new §9), `spec/v1/CANONICALIZATION.md` §2, new `spec/v1/LINT.md`, `spec/v1/SEMANTIC-PROJECTION.md` §5, `spec/v1/conformance/suite.json` (new `semanticVectors.annotations` `65a` to `65j`, `semanticVectors.lint` `66a` to `66n`), `src/types.ts`, `src/validate.ts`, new `src/lint.ts`, `src/cli.ts`
- **Digest impact:** None for any existing flow. A flow that declares `semantics` on a reachable node gets a different `documentDigest` than the same flow without it, by design.

## Context

1. **`ADR-0016` makes the trace readable as PROV, but a step still cannot say what it means.** "This step obtains consent", "this step issues an ODRL Agreement", "the person answering acts as consenting party" are facts the author knows and the document cannot hold.
2. **A meaning that is not signed is a comment.** If the claim lived outside `documentDigest`, it could be changed after approval without invalidating anything.
3. **Authors do not know where a standard would fit.** A linter can point at the place: a human `await` with no role, a gated step whose output is used with no document class, a side effect with no duty.

## Decision

### 1. `semantics` on a node

Every node type accepts an optional `semantics` object with a closed shape:

```json
{ "fulfils": ["<IRI>"], "issues": ["<IRI>"], "role": "<IRI>", "context": "<IRI>" }
```

| Member | Meaning | Example |
|---|---|---|
| `fulfils` | Duties or obligations this step discharges | `http://www.w3.org/ns/odrl/2/inform` |
| `issues` | Classes of the document this step produces | `http://www.w3.org/ns/odrl/2/Agreement` |
| `role` | Party function of the acting subject | `http://www.w3.org/ns/odrl/2/consentingParty` |
| `context` | Policy, agreement or profile under which these claims are made | `https://example.org/policies/publication-2026` |

- Absolute IRIs only, checked against `$defs.Iri`. At least one member; lists are non-empty and hold no duplicates; no other member is allowed. A violation is the Phase 1 error `invalid_semantics` (precedence group 1), also inside `forEach` / `repeat` bodies and resolved callees.
- **Engine-inert.** A runtime MUST NOT dereference an IRI and MUST NOT change planning, execution, authorization, redaction or replay on `semantics` (vector `65c`).
- The vocabulary is open. ODRL is the first use, not a dependency.

### 2. Digest rule

`shape(id)` hashes `own = JCS(canonical(node))`, the whole node object. `semantics` is a member of that object, so no canonicalization rule changes:

- **Absent:** the node object is what it was, so `own`, `shape(id)` and `documentDigest` are byte-identical for every existing flow (vector `65a`; `test/annotations.test.ts` recomputes all 171 flow documents shipped before this ADR against digests recorded from the previous commit).
- **Present on a reachable node:** it is in `own`, so the claim is covered by `documentDigest`, by a `Call.pin`, by a standing grant on that node's shape, and by every stored `Suspension` (vector `65b` lists every intermediate).
- **Member order** inside `semantics` is not significant (JCS sorts object members, `65e`). **List order** is significant for the digest, like every array in a node.
- **Unreachable draft nodes** stay excluded, with their `semantics` (`65f`).

There is no `semantics` on the flow document itself. The document preimage is built from named fields, so a flow-level member would need a new preimage suffix; node-level annotations need none. A flow-level claim can be added later with its own suffix and ADR.

### 3. Annotations in the projection

When the flow is supplied to `traceToProv`, annotations are projected ([`SEMANTIC-PROJECTION.md`](../../spec/v1/SEMANTIC-PROJECTION.md) §5):

| Member | Projection | Why |
|---|---|---|
| `role` | `prov:hadRole` on the event's qualified association | PROV's own place for the function of an agent in an activity. |
| `issues` | Additional `rdf:type` of the output `prov:Entity` | The step states the class of what it produced. |
| `fulfils` | `runrail:fulfils` on the activity | **Not `prov:used`.** `prov:used` has range `prov:Entity` and means the activity consumed the thing. A duty such as `odrl:inform` is an action concept, not an input, and typing it as a used entity would let a reasoner infer something false. |
| `context` | `runrail:semanticsContext` on the activity | No PROV term states "under this policy" without also asserting a plan. |

The trace does not carry the flow, so the caller supplies it and MUST have checked that its `documentDigest` equals `trace.documentDigest`. The CLI does that check and refuses a mismatch.

### 4. Lint hints

A third issue severity, `Hint`, joins `Error` and `Info` in `ValidationIssue`.

- Hints come from `lintFlow(flow, { registry?, catalog?, humanChannels? })` and `lintTrace(trace)` only. `validateAndPlan()` never emits one, so no existing conformance outcome changes and `valid` cannot depend on a hint.
- Each hint carries a machine-readable `hint: { action, ... }` in the shape `ADR-0008` proposes for repair hints. `ADR-0008` is still a proposal; this ADR uses three actions (`add_semantics`, `use_schema`, `record_policy_version`), to be merged into its enum if it ships. Tools act on `code` and `hint`, never on `message`.
- **Hints never weaken safety**, the rule `ADR-0008` sets for repair hints: no hint suggests lowering trust, adding a grant, or registering a channel.

First rule set, normative in [`spec/v1/LINT.md`](../../spec/v1/LINT.md):

| Code | Fires on |
|---|---|
| `hint_await_without_role` | An `await` on a human channel with no `semantics.role` |
| `hint_gate_without_issues` | A host with effective trust `T2`/`T3` whose output feeds a later step, with no `semantics.issues` |
| `hint_side_effect_without_fulfils` | A host with effective trust `T2`/`T3` with no `semantics.fulfils` |
| `hint_untyped_output` | An `expr` with no `schemaId`, or an `expr`, `param` or `await` declared `Any@1` |
| `hint_decision_without_policy_version` | **Trace-level** (`lintTrace`): a resumed `await` or an authorized call whose recorded decision names no `policyVersion` |

"Gated" is recognised exactly as Phase 1 does: `effectiveTrust = max(descriptor.trust, node.trust)` in `{T2, T3}`.

The policy-version rule is trace-level because a flow document cannot express a policy version: it exists only as the return value of `authorizeResume` / `authorizeCall` at run time (`ADR-0007`).

### 5. CLI

- `runrail lint <flow.json | trace.json>` prints hints and exits `0`.
- `runrail validate <flow.json>` is unchanged; `--hints` appends the hints after the verdict line.

## Consequences

- A flow can state its meaning in the vocabulary of its domain, and that statement is signed with the flow.
- Annotating an existing flow changes its `documentDigest`: stored suspensions for the old document stop resuming and pins must be regenerated. That is the intended cost of a signed claim.
- A runtime that drops unknown node members when it parses computes a different digest for an annotated flow. This is an open gap for `runrail-kt` and `runrail-py` ([`KOTLIN-COMPATIBILITY.md` §3](../../spec/v1/KOTLIN-COMPATIBILITY.md), [`CONFORMANCE.md` §3](../../CONFORMANCE.md#3-known-gaps-per-runtime-public-always-current)).
- Hints are advice. A flow with hints is valid, runs, and may be exactly right.
