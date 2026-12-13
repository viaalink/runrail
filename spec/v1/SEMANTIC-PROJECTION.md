<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail v1 Semantic Projection of the Trace (W3C PROV-O, JSON-LD 1.1)

This document specifies how a `TraceRecord` is read as W3C PROV (`ADR-0016`) and how node `semantics` enter that reading (`ADR-0017`). The context is [`trace.context.jsonld`](./trace.context.jsonld). Where prose and `semanticVectors.projection` in [`conformance/suite.json`](./conformance/suite.json) disagree, **`suite.json` is canonical**.

---

## 1. Status of the Projection

1. **Pure function.** `project(trace, { base?, flow? })` depends on its arguments only. It MUST NOT read a clock, the network, a key, an environment, or any state of the runtime, and it MUST NOT modify its input.
2. **Not part of the trace.** The projection is not a member of `TraceRecord`, is not covered by `eventDigest` or `traceDigest`, and need not be stored. Storing one is a cache.
3. **A verifier recomputes it.** To rely on a projection, verify the trace chain (`SEMANTICS.md` §7), verify the signature or anchor if a tamper-evidence claim is made, then compute the projection from that trace. A projection received from elsewhere proves nothing until it is compared with a recomputed one.
4. **Input.** A finalized `TraceRecord` valid against `trace.schema.json`. Every digest it uses MUST have the form `sha256:<64 lowercase hex>`; any other form (for example legacy `fnv1a64:`) MUST be refused.
5. **No payload.** The projection MUST NOT contain `outcome.value`, `outcome.message`, `outcome.detail`, or any member of `extras` other than the two named in §3.3. This holds for every event, tainted or not.

---

## 2. Identifiers

All sorting in this document is UTF-16 code unit order, as in `CANONICALIZATION.md`.

| Thing | IRI |
|---|---|
| A digest `sha256:<hex>` | `urn:sha256:<hex>` (the digest string prefixed with `urn:`) |
| Bundle | `base` |
| Event `i` (0-based position in `TraceRecord.events`) | `base` + `/event/` + `i` in decimal |
| Association of event `i` | `base` + `/event/` + `i` + `/association` |
| Output of event `i` | `base` + `/event/` + `i` + `/output` |
| Plan | `urn:sha256:<hex of documentDigest>` |
| Subject `{ type, id }` | `urn:runrail:subject:` + `pct(type)` + `:` + `pct(id)` |

- **`base`** is the `base` option when given, used verbatim. Otherwise it is `urn:runrail:trace:<hex of traceDigest>`. A host SHOULD supply `base` when two runs can produce byte-identical traces (a trace has no timestamp) and must remain two bundles. `base` SHOULD NOT end in `/` or `#`.
- **`pct(s)`** encodes `s` as UTF-8 and writes every byte that is not an RFC 3986 `unreserved` character (`A-Z a-z 0-9 - . _ ~`) as `%` plus two uppercase hex digits.
- **Subject IRIs do not depend on the trace**, so the same authenticated subject is the same `prov:Agent` across bundles. They identify whatever the host authenticated; they carry no more assurance than `TraceEvent.approver` does.
- **Blank nodes** MUST NOT be given identifiers. The only blank nodes a projection produces are the RDF list cells of `path`.

---

## 3. Mapping

The result is one JSON object: the bundle. Members are omitted when their source is absent; `null` never appears.

### 3.1 Bundle (`TraceRecord`)

| `TraceRecord` field | Term | IRI / form |
|---|---|---|
| (the record) | `@type: "Bundle"` | `prov:Bundle`; `@id` is `base` |
| `documentDigest` | `flow` | `runrail:flow`, IRI of the plan |
| `traceDigest` | `traceDigest` | `runrail:traceDigest`, the digest string |
| `outputsDigest` | `outputsDigest` | `runrail:outputsDigest`, the digest string |
| `signature.alg` | `signatureAlg` | `runrail:signatureAlg` |
| `signature.keyId` | `signatureKeyId` | `runrail:signatureKeyId` |
| `signature.value` | `signatureValue` | `runrail:signatureValue` |
| `events` | `@graph` | see §4 |
| `findings`, `shortfalls`, `accounting`, `locks` | not projected | Conservation and lock accounting are checked on the trace (`verifyAccounting`), not restated. |

### 3.2 Plan (the flow document)

| `TraceRecord` field | Term | IRI / form |
|---|---|---|
| `documentDigest` | `@id`, `@type: "Plan"`, `documentDigest` | `prov:Plan`; `runrail:documentDigest` holds the digest string |
| `flowId` | `flowId` | `runrail:flowId` |
| `version` | `flowVersion` | `runrail:flowVersion`, integer |

### 3.3 Activity (each `TraceEvent`)

An activity is the engine settling one node. Read `outcome` before reading it as work done: a `Skipped` event is an activity that produced nothing.

| `TraceEvent` field | Term | IRI / form |
|---|---|---|
| (the event) | `@type: "Activity"` | `prov:Activity` |
| position `i > 0` | `wasInformedBy` | `prov:wasInformedBy`, IRI of event `i - 1` |
| (always) | `qualifiedAssociation` | `prov:qualifiedAssociation`, nested node of §3.4 |
| `nodeId` | `nodeId` | `runrail:nodeId` |
| `kind` | `kind` | `runrail:kind` |
| `path` | `path` | `runrail:path`, ordered list of integers |
| `outcome.kind` | `outcome` | `runrail:outcome`: `Produced`, `Skipped` or `Failed` |
| `outcome.reason` | `skipReason` | `runrail:skipReason` |
| `outcome.code` | `failureCode` | `runrail:failureCode` |
| `outcome.digest` | on the entity, §3.5 | |
| `outcome.value`, `outcome.message`, `outcome.detail` | never projected | §1.5 |
| `eventDigest` | `eventDigest` | `runrail:eventDigest` |
| `tainted: true` | `tainted: true` | `runrail:tainted`; omitted otherwise |
| `suspensionId` | `suspensionId` | `runrail:suspensionId` |
| `placement.device` | `placementDevice` | `runrail:placementDevice` |
| `placement.rung` | `placementRung` | `runrail:placementRung` |
| `executor.version` | `executorVersion` | `runrail:executorVersion` |
| `executor.digest` | `executorDigest` | `runrail:executorDigest` |
| `executor.model` | `executorModel` | `runrail:executorModel` |
| `approver.subject` | `wasAssociatedWith` | `prov:wasAssociatedWith`, IRI of the agent |
| `extras.authz.policyVersion`, `extras.authz.decisionId` | on the association, §3.4 | Only when the event has no `approver`, and only when the value is a string. |
| every other member of `extras` | never projected | §1.5 |

`TraceEvent` has no timestamp, so `prov:startedAtTime` and `prov:endedAtTime` are never emitted.

### 3.4 Association (one per event)

| Source | Term | IRI / form |
|---|---|---|
| (always) | `@type: "Association"`, `hadPlan` | `prov:Association`; `prov:hadPlan`, IRI of the plan |
| `approver.subject` | `agent` | `prov:agent`, IRI of the agent |
| `approver.channel` | `channel` | `runrail:channel` |
| `approver.policyVersion`, else `extras.authz.policyVersion` | `policyVersion` | `runrail:policyVersion` |
| `approver.decisionId`, else `extras.authz.decisionId` | `decisionId` | `runrail:decisionId` |

`TraceEvent.approver.subject` holds `type` and `id` only. Subject properties given to the authorization hooks are not in the trace, so `prov:actedOnBehalfOf` is never emitted. An authorized host call records no subject, so its association has no `agent`.

### 3.5 Agent and Entity

| Source | Node |
|---|---|
| Each distinct `approver.subject` | `{ "@id", "@type": "Agent", "subjectType": type, "subjectId": id }` (`prov:Agent`, `runrail:subjectType`, `runrail:subjectId`) |
| Each event with `outcome.kind === "Produced"` | `{ "@id", "@type": ["Entity"], "wasGeneratedBy": <activity>, "digest": outcome.digest, "specializationOf": urn:sha256 of outcome.digest }` (`prov:Entity`, `prov:wasGeneratedBy`, `runrail:digest`, `prov:specializationOf`) |

An output has its own IRI per event, because two events may produce the same value and one entity cannot be generated twice. `specializationOf` names the value by content, so equal values are still recognisably equal.

---

## 4. Determinism

Two conformant runtimes MUST produce values that are byte-identical after RFC 8785 (JCS) serialization.

1. **`@context`** is the value of the `@context` member of [`trace.context.jsonld`](./trace.context.jsonld), embedded whole. The projection is self-contained and needs no network to expand.
2. **`@graph` order:** the plan; then the agents sorted by `@id`; then, for each event in trace order, its activity followed by its entity when it has one.
3. **The association** is nested in its activity as the value of `qualifiedAssociation`. Every other reference is an IRI string.
4. **`@type`** is a string for bundle, plan, agent, activity and association. For an entity it is always an array: `"Entity"` first, then the `issues` IRIs of §5 sorted and without duplicates.
5. **Numbers** are the integers of `path` and `flowVersion` only.
6. **Member order** inside objects is not significant; JCS sorts it.

---

## 5. Annotations (`ADR-0017`)

When the `flow` option is given, the `semantics` of the node behind an event are projected. The caller MUST have verified that the flow's `documentDigest` equals `trace.documentDigest`; the projection does not hash.

**Resolving the node.** An event with `path.length === 1` resolves to the node in `flow.nodes` whose `id` is the event's `nodeId`. An event with a longer path resolves through its enclosing node: take the event whose `path` is the first `d` components (starting at `d = 1`), resolve that event's node in the current scope, and if it is a `forEach` or `repeat`, continue in its `body.nodes` with `d + 2`. An event inside a called flow resolves to no node. An event that resolves to no node has no annotations.

| `semantics` member | Term | IRI / form |
|---|---|---|
| `role` | `hadRole` on the association | `prov:hadRole` |
| `issues` | appended to `@type` of the output entity | `rdf:type`; sorted, without duplicates; nothing when the event produced no output |
| `fulfils` | `fulfils` on the activity | `runrail:fulfils`; array, sorted, without duplicates |
| `context` | `semanticsContext` on the activity | `runrail:semanticsContext` |

`fulfils` is a Runrail term and not `prov:used`: a duty is not an entity the activity consumed.

Annotations are claims of the flow author, signed with the flow. A `fulfils` on an activity whose `outcome` is `Skipped` or `Failed` is still projected: it says what the step is for, and `outcome` says it did not happen.

---

## 6. Secrets, Redaction and Taint

1. A redacted value stays a digest. The marker `[REDACTED:Secret]` never appears, because no value or message is projected at all.
2. `tainted: true` is carried on the activity, so a reader knows the stored value was changed by redaction and that replay treats the event as unverifiable (`SEMANTICS.md` §7.4).
3. The entity's `digest` and `specializationOf` are the digest of the **raw** value (`SEMANTICS.md` §5.3). The entropy requirement on secrets stated there is what keeps that digest from confirming a guess; the projection adds no new exposure and removes none.
4. Subject identifiers are projected as recorded. A host that must not disclose them hands out the trace and its projection under the same rules.

---

## 7. Vocabulary

Prefix `prov:` is `http://www.w3.org/ns/prov#`. Prefix `runrail:` is `https://runrail.dev/ns#`. A runtime never dereferences either. The Runrail terms are exactly those in the tables of §3 and §5; a projection MUST NOT contain a term that is not defined in `trace.context.jsonld`.
