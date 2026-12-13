<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ODRL 2.1 / 2.2 and Runrail: Comparing Policy Semantics vs. Execution Semantics

This note explains how **W3C ODRL (Open Digital Rights Language)** relates to **`runrail-spec/v1`**, clarifies the two very different meanings of the word **"semantics"** in standards discussions, and shows how ODRL and Runrail fit together as complementary layers rather than competitors.

---

## 1. What Is ODRL 2.1 (and 2.2)?

**ODRL** is a W3C policy expression standard (v2.1 was published by the W3C ODRL Community Group; v2.2 became a W3C Recommendation) for expressing **machine-readable usage rights and obligations** over digital assets, datasets, and services. It is widely used in European Data Spaces (IDS, Gaia-X, Solid, healthcare and public-sector data sharing).

ODRL is organized around four layers:

1. **Core Model (Information Model):** Abstract entities rooted in **deontic logic**:
   - **Policy** (`Set`, `Offer`, `Agreement`, `Request`, `Privacy`, `Ticket`)
   - **Rules**: **Permission** (allowed action), **Prohibition** (forbidden action), and **Duty / Obligation** (required condition or consequence, such as attribution, payment, or deletion)
   - **Asset** (the target resource or dataset), **Party** (`assigner`, `assignee`, roles), **Action** (`use`, `read`, `modify`, `distribute`), and **Constraint** (time window, count, region, purpose)
2. **Common Vocabulary:** Standardized URIs under `http://www.w3.org/ns/odrl/2/` for actions, policy types, party roles, constraint operands, and comparison operators.
3. **RDF / OWL Ontology & JSON-LD Serialization:** Maps policy statements to RDF triples and OWL classes (via a JSON-LD `@context`), enabling knowledge graphs and semantic reasoners to interpret terms and action hierarchies (for example, `use` subsuming narrower actions) across organizational boundaries.
4. **Formal / Evaluation Semantics (later W3C CG / FORCE work):** ODRL 2.1 defined the Core Model, Vocabulary, and RDF/OWL encodings, while leaving runtime conflict resolution, duty lifecycles, and "State of the World" evaluation largely to informal prose. Formalizing unambiguous ODRL Evaluators became a dedicated follow-on effort in the W3C ODRL Community Group (such as the FORCE compliance evaluation framework).

---

## 2. The Two Meanings of "Semantics"

When someone from the ODRL or Semantic Web community asks *"do you also have the semantics?"*, they usually mean one (or both) of two distinct concepts:

| Meaning of "Semantics" | What It Answers | ODRL 2.1 / 2.2 | Runrail (`runrail-spec/v1`) |
|---|---|---|---|
| **1. Operational / Execution Semantics** | *"Given a document and inputs, what exact outcome, error code, and hash MUST every conforming engine compute?"* | Historically under-specified in ODRL 2.1 prose; formalized later by W3C ODRL Formal Semantics / FORCE test harnesses. | **Normative and strict.** Specified in [`spec/v1/SEMANTICS.md`](../spec/v1/SEMANTICS.md) and [`spec/v1/CANONICALIZATION.md`](../spec/v1/CANONICALIZATION.md), locked down by **150 executable conformance cases** in [`spec/v1/conformance/suite.json`](../spec/v1/conformance/suite.json), an exact 13-step static error precedence, and a closed 37-operator JSONLogic set. |
| **2. Semantic Web / Ontological Semantics** | *"Do terms map to global RDF/OWL URIs (e.g. via JSON-LD `@context`) so external organizations and reasoners share vocabulary meaning?"* | **Core design.** Every rule, action, party role, and constraint maps to an RDF/OWL IRI (`odrl:permission`, `odrl:target`, `odrl:duty`). | **Intentionally omitted from core execution.** Runrail's core engine runs on plain RFC 8785 canonical JSON with nominal `schemaId` labels (such as `Approval@1`, `Fact@1`) and Merkle `shape(nodeId)` digests, with zero RDF/OWL runtime dependencies. Optional JSON-LD / W3C PROV-O trace projection and engine-inert IRI annotations can be layered cleanly on top without altering core determinism. |

---

## 3. Side-by-Side Comparison: ODRL vs. Runrail

| Dimension | ODRL 2.1 / 2.2 | Runrail (`runrail-spec/v1`) |
|---|---|---|
| **Primary responsibility** | **Policy expression:** states *who may, must not, or must* perform an action on an asset under legal or contractual constraints. | **Deterministic execution and audit proof:** validates a DAG before step 1, enforces trust floors and human approval gates, redacts secrets, checks data conservation, and emits an offline-replayable hash-chained trace. |
| **Deontic rules (`Permission`, `Prohibition`, `Duty`)** | First-class constructs in the language. | Not modeled inside workflow syntax. Runrail enforces *structural* invariants (`T0`-`T3` trust floors, human-only `ownerAnswer` ports, single-use signed suspensions) and delegates business/legal policy decisions to external evaluators via **OpenID AuthZEN hooks** (`authorizeCall`, `authorizeResume`). |
| **Static pre-run verification** | Schema/ontology syntax validation; compliance depends on runtime State of the World. | Phase 1 statically rejects cycles (`cycle`, `call_cycle`), forged approval wires (`decision_not_an_answer`), missing gates (`missing_owner_answer`), unbounded loops, and non-idempotent gated retries before any side effect runs. |
| **Execution ledger & offline replay** | Outside core ODRL 2.1 (evaluators emit separate compliance reports). | Built into `TraceRecord`: SHA-256 hash chain (`eventDigest` -> `traceDigest`), `entered == left + dropped` conservation accounting, secret redaction taint flags, and deterministic offline `replayFlow()`. |
| **Canonical serialization** | RDF/OWL (Turtle, RDF/XML, JSON-LD). | Plain RFC 8785 (JCS) canonical JSON + SHA-256 Merkle preimages verifiable with standard CLI tools (`printf \| sha256sum`). |

---

## 4. How ODRL and Runrail Fit Together

ODRL and Runrail solve **adjacent, complementary layers** of a trustworthy data and automation stack:

1. **ODRL = Policy Decision Layer (PDP):** Evaluates agreements, permissions, prohibitions, constraints, and duties against the current State of the World to answer *"Is Party X allowed to perform Action Y on Asset Z right now?"*
2. **Runrail = Fail-Closed Execution & Proof Layer (PEP + Audit Ledger):**
   - Calls the external policy decision point before every `T1`-`T3` host execution via **`authorizeCall`** and before every gated human resume via **`authorizeResume`** (OpenID AuthZEN 1.0 shape; see [`spec/v1/SEMANTICS.md`](../spec/v1/SEMANTICS.md) §8).
   - Records `policyVersion`, `decisionId`, `approver`, and `executor` identity inside the SHA-256 hash-chained `TraceRecord`.
   - Guarantees that even if a workflow author is untrusted, no `T2`/`T3` step can bypass its human gate or silently drop data units (`entered == left + dropped`).
   - Leaves room for optional, engine-inert semantic projections (for example, projecting a finished `TraceRecord` to W3C PROV-O JSON-LD or attaching ODRL vocabulary IRIs to steps for external compliance tooling) without coupling the zero-dependency core engine to RDF reasoners.

```text
  [ ODRL Policy / Agreement ]  --->  [ ODRL / AuthZEN Policy Evaluator (PDP) ]
                                                    |
                                     authorizeCall / authorizeResume
                                                    v
  [ Runrail Flow JSON (IR) ]   --->  [ Runrail Engine (Phase 1..6) ]  --->  [ SHA-256 TraceRecord ]
                                     (static gates, human await,            (offline replayable proof
                                      secret redaction, accounting)          + optional PROV-O / ODRL export)
```

---

## 5. Short Summary (30-Second Answer)

- **Operational / execution semantics:** **Yes, strictly.** `runrail-spec/v1` defines normative execution rules (`SEMANTICS.md`, `CANONICALIZATION.md`) backed by a **150-case language-agnostic conformance suite** (`suite.json`) so every runtime computes the exact same static rejections, approval enforcement, accounting totals, and SHA-256 digests.
- **Semantic Web / RDF / OWL ontology (ODRL style):** **No in the core runtime, by design.** Runrail stays on plain RFC 8785 canonical JSON with nominal schema IDs and does not re-invent a deontic rights language.
- **Together:** Plug an ODRL evaluator behind Runrail's AuthZEN hooks (`authorizeCall` / `authorizeResume`) so ODRL governs *what rights and duties apply*, and Runrail enforces *deterministic execution, human sign-off, and verifiable audit proof*.
