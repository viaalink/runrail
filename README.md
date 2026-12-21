<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail (`viaalink/runrail`)

**Runrail** is an open, language-agnostic workflow format and small embeddable engine for running sensitive multi-step tasks safely. It checks every workflow before step 1, stops for a real person before risky actions, and writes a tamper-evident record you can verify offline later.

> **Runrail is Pure, Replayable, Auditable Document Logic.** A workflow is not an opaque script that crashes halfway through production: it is a static, inspectable document whose safety, termination bounds, hardware locks, and human approvals are verified *before* a single side effect occurs. ([Philosophy](./docs/PHILOSOPHY.md))

**Status:** Spec revision `runrail-spec/v1 R1e` · Reference package `@viaalink/runrail 1.0.0-alpha.2` (pre-release, public review).

## Language Runtimes & Links

| Language | Package / Artifact | Repository | Status |
|---|---|---|---|
| **TypeScript / JS** (Reference + Spec) | `@viaalink/runrail` | [`viaalink/runrail`](https://github.com/viaalink/runrail) *(this repo)* | Pre-release · 150/150 flow cases + 7/7 JCS/Merkle + ADR-0016..0018 passing |
| **Kotlin / JVM** | `com.viaalink.runrail` | [`viaalink/runrail-kt`](https://github.com/viaalink/runrail-kt) | Pre-release · 150/150 flow cases + 7/7 JCS/Merkle + ADR-0016..0018 byte-identical |
| **Python** | `viaalink-runrail` | [`viaalink/runrail-py`](https://github.com/viaalink/runrail-py) | In progress · parity PR in review (v1.0 freeze gate) |
| **Go** | `runrail-go` | Planned | Planned for Stage 3 (see [`CONFORMANCE.md`](./CONFORMANCE.md)) |

- **Overview & interactive live tour:** [viaalink.com/runrail](https://viaalink.com/runrail) ([NL](https://viaalink.com/nl/runrail))
- **Real-world case study:** [Publication consent you can verify (Runrail + W3C ODRL 2.2)](https://viaalink.com/blog/publication-consent-runrail-odrl)

---

## When to Use Runrail

- **Use it** when a workflow touches real infrastructure, customer data, or external tools, needs a person to approve risky steps, or must leave an auditable record without running a separate workflow server.
- **Use it** when you want living workflow diagrams generated straight from your code or JSON without running side effects.
- **Skip it** for simple helper functions, or for massive distributed jobs running across thousands of cloud workers where a dedicated server cluster (such as Temporal) makes more sense (see [Comparison & Roadmap](./docs/COMPARISON-AND-ROADMAP.md)).

## First Run (Under 10 Lines)

```bash
bun install
bun run src/cli.ts validate examples/01-multi-node-service-recovery.runrail.json
bun run src/cli.ts validate examples/04-forged-ai-approval-blocked.runrail.json
just check
```

The first command validates a service-recovery workflow with a human approval gate. The second blocks a forged approval before step 1 runs. `just check` runs the full conformance suite and repository audits.

---

## How the 4 Pieces Fit Together (Flowables + `*.runrail.json`)

Runrail is not only a workflow engine: it is **a way of writing software**. Instead of burying retries, locks, approvals, and audit logging inside tangled functions across a codebase, you write small, single-purpose **flowables** (30 to 80 line functions with explicit typed inputs and outputs) and stitch them together declaratively in **`<name>.runrail.json`**.

Because **what a component does** is strictly separated from **how components are wired together**, unit testing, living diagrams, static safety checks, human pauses, and offline-verifiable traces all fall out of the same clean architecture.

A `*.runrail.json` file holds only the **wiring contract and non-secret options**, never your application code or live run data. Filenames are non-normative (never hashed); `<name>.runrail.json` is the recommended pattern so editors can attach the schema automatically, while bare `runrail.json` is reserved for optional repo-level config.

| Piece | What It Holds |
|---|---|
| **Flowables (Host Catalog)** | Your real TypeScript, Kotlin, Go, or Python code components, registered by capability name and risk tier (`T0`-`T3`). |
| **`*.runrail.json`** | The wiring contract and static options that stitch flowables together: order, data wires, human pauses, loop bounds, and success checks. |
| **Inputs & Pause Snapshot** | Live data for one run, plus the minimal redacted snapshot saved while waiting for a person to decide. |
| **Trace Record** | The hash-chained record of what actually ran, who approved it, and what came out (with secrets scrubbed). |

A single step in a `*.runrail.json` file looks small because it does three jobs at once without holding application code:

```json
{ "id": "send_request", "type": "host", "kind": "mail.send_consent_request", "trust": "T2" }
```

1. **Binds** this slot to the real host function registered under `"mail.send_consent_request"`.
2. **Enforces a risk floor** so the flow is rejected before step 1 unless a human approval step is wired into it.
3. **Seals** the step's position, risk level, and incoming wires into the flow fingerprint so nobody can swap it out while a person is paused.

### How Your Code Connects

```text
Flowables (normal code)  --->  defineFlow() in code  --->  <name>.runrail.json  --->  Live Diagram (Mermaid)
                               (in-memory validate)        (committed contract)
                                                                   |
                                                            Runrail Engine  --->  Suspension / TraceRecord (in memory)
```

- **Normal code:** Write small single-purpose flowables in plain TS, Kotlin, Go, or Python; they never import Runrail.
- **Code writes the contract:** Author flows with `defineFlow()`, validate them in memory, commit `.toJson()` as `<name>.runrail.json`, and catch drift in CI with `checkContractDrift()`.
- **Live diagrams:** Generate an always-current Mermaid diagram straight from `<name>.runrail.json` without running any code.
- **Zero engine I/O:** Runrail returns small in-memory JSON records (2 to 20 KB) for your app to save; pass file hashes, not large blobs.

Details on code wiring, storage, flow edits, and consent revocations live in [`docs/FAQ.md`](./docs/FAQ.md).

---

## One Small End-to-End Example

This short example shows the entire path in one place: reusable typed `protocol()` data contracts, two `flowable()` steps in a catalog, `defineFlow()` writing and validating the contract in memory, live data going in, a human pause, and the engine calling your functions.

### 1. Define protocols and flowables (Catalog)

```ts
import {
  protocol,
  flowable,
  createCatalog,
  defineFlow,
  runFlow,
  resumeFlow,
} from "@viaalink/runrail";

// Reusable typed data contracts shared across flowables and flows
const Url = protocol("Text@1").type<string>();
const Check = protocol("Check@1").type<{ ok: boolean; url: string }>();
const Approval = protocol("Approval@1", { ownerAnswer: true }).type<{ approved: boolean }>();
const Sent = protocol("Sent@1").type<{ sent: boolean; report: { ok: boolean; url: string } }>();

const siteCheck = flowable("site.check", {
  trust: "T0",
  inputs: { url: Url },
  output: Check,
  async run({ url }) {
    return { ok: false, url };
  },
});

const mailSend = flowable("mail.send", {
  trust: "T2",
  inputs: { report: Check, approval: Approval },
  output: Sent,
  async run({ report, approval }) {
    return { sent: Boolean(approval.approved), report };
  },
});

const catalog = createCatalog([siteCheck, mailSend]);
```

### 2. Write the contract in code (`defineFlow` -> `alert.runrail.json`)

```ts
const alertContract = defineFlow("site-alert", { catalog })
  .env("targetUrl", "Text", { required: true })
  .param("url", "targetUrl", Url)
  .host("check", "site.check", { trust: "T0", inputs: { url: "url" } })
  .await("ask_human", { protocol: Approval, awaiting: "approval", context: { report: "check" } })
  .host("notify", "mail.send", { trust: "T2", inputs: { report: "check", approval: "ask_human" } })
  .target("notify");

// Validate in memory before anything runs; write alertContract.toJson() to commit alert.runrail.json.
const checked = await alertContract.validate({ skipEnvCheck: true });
if (!checked.valid) throw new Error(JSON.stringify(checked.issues));
const flow = checked.flow;
```

### 3. Pass live data and run

```ts
const used = new Set<string>();
const consumeSuspension = ({ suspensionId }: { suspensionId: string }) =>
  used.has(suspensionId) ? false : (used.add(suspensionId), true);
const secret = "demo-hmac-secret-at-least-16-bytes!";

// Start: Runrail validates the contract, calls site.check("https://example.org"), and pauses at ask_human.
const paused = await runFlow(flow, {
  catalog,
  env: { targetUrl: "https://example.org" },
  suspensionSecret: secret,
  consumeSuspension,
});

// Later, after a real person clicks Approve: Runrail calls mail.send and returns the trace.
if (paused.status === "Suspended") {
  const done = await resumeFlow(flow, paused.suspension, { approved: true }, {
    catalog,
    env: { targetUrl: "https://example.org" },
    suspensionSecret: secret,
    consumeSuspension,
    subject: { type: "operator", id: "oncall@example.org" },
    authorizeResume: async () => ({ decision: true, channel: "approval" }),
  });
  // done.status === "Ok"
  // done.outputs["notify"] === { sent: true, report: { ok: false, url: "https://example.org" } }
  // done.trace.events.length === 4 (hash-chained -> done.trace.traceDigest)
}
```

---

## What Runrail Guarantees

Every rule below is proven by the [normative semantics](./spec/v1/SEMANTICS.md) and the [150-case conformance suite](./spec/v1/conformance/suite.json).

### 1. Nothing runs until the flow is checked

A flow with a loop that cannot end, a missing input, or a retry on an approval-gated action is refused before step 1. No external command or network call runs when a flow fails this check.

```text
$ bun run src/cli.ts validate examples/04-forged-ai-approval-blocked.runrail.json
INVALID security.forged-ai-approval-blocked:
  - [decision_not_an_answer] Port 'approval' on 'contain_host' requires
    ownerAnswer=true from an allowlisted human NodeDef.Await (found 'expr').
```

### 2. A flow cannot lower its own approval level

Every tool declares its own risk level in the host catalog. An action that changes a system always needs a person's explicit yes, and a flow cannot route around that check or downgrade it. If the person says no, the action never runs.

```json
{
  "nodes": [
    { "id": "probe", "type": "host", "kind": "probe.http", "trust": "T0" },
    { "id": "ask_human", "type": "await", "schemaId": "Approval@1", "awaiting": "approval" },
    { "id": "restart", "type": "host", "kind": "service.restart", "trust": "T2" }
  ],
  "edges": [
    { "from": "probe", "to": "ask_human", "toPort": "evidence" },
    { "from": "ask_human", "to": "restart", "toPort": "approval" }
  ],
  "targets": ["restart"]
}
```

### 3. A pause cannot be replayed or altered

When a flow pauses for approval, the snapshot is sealed to that exact flow and the data the person saw. Each approval works once. Replaying an old approval or editing the flow while paused fails with zero steps executed.

```text
Run 1  -> Suspended (id: susp_demo_01, waiting at: ask_human, unlocks: restart [T2])
Resume -> Ok (approved by oncall@example.org)
Replay -> Failed: Refused resume at 'ask_human':
          suspension 'susp_demo_01' has already been consumed.
```

### 4. Every run leaves a record you can check later

Each step is chained to the step before it, so editing an earlier step breaks every link that follows. Secrets are scrubbed from the record automatically, and you can verify a past run offline without calling live services again.

```json
{
  "documentDigest": "sha256:a0958aee6b66e887...",
  "traceDigest": "sha256:156c0a891647fae9...",
  "accounting": { "entered": 3, "left": 3, "dropped": 0, "balanced": true },
  "events": [
    { "nodeId": "probe", "outcome": "Produced", "eventDigest": "sha256:b1bef1b38962336d..." },
    { "nodeId": "ask_human", "outcome": "Produced", "approver": "oncall@example.org", "eventDigest": "sha256:c07bad4228d6933e..." },
    { "nodeId": "restart", "outcome": "Produced", "eventDigest": "sha256:ea92252393594869..." }
  ],
  "verifyTrace": { "ok": true },
  "replay": { "digestMatch": true, "verified": 3, "mismatched": 0 }
}
```

### Specification & Identifier Reference

| Identifier / Rule | Plain Meaning | Specified In |
|---|---|---|
| `cycle`, `call_cycle`, `invalid_repeat_bound`, `invalid_foreach_limit` | Rejects endless graph loops, recursive subflow loops, and unbounded iterations before step 1 | [`SEMANTICS.md` §2.6](./spec/v1/SEMANTICS.md), [`suite.json`](./spec/v1/conformance/suite.json) |
| `retry_on_gated_action` | Blocks automatic retries on non-idempotent approval-gated actions (one approval covers one attempt) | [`SEMANTICS.md` §1.1e, §2.6](./spec/v1/SEMANTICS.md), cases `58a`-`58f`, `62a`-`62c` |
| `effectiveTrust = max(descriptor.trust, node.trust)` | A flow may raise a tool's trust tier (`T0`-`T3`), never lower it | [`SEMANTICS.md` §2.1](./spec/v1/SEMANTICS.md), cases `43a`-`43e` |
| `decision_not_an_answer`, `missing_owner_answer` | Blocks missing approvals and non-human sources (expressions, hosts, webhooks) on `ownerAnswer` ports | [`SEMANTICS.md` §2.2, §2.5](./spec/v1/SEMANTICS.md), cases `04`, `05`, `45a`, `49a`-`49d` |
| `Skipped:OwnerDenied` | Enforces human refusal (`{ approved: false }`) ahead of any `ready` predicate | [`SEMANTICS.md` §1.1a, §2.9](./spec/v1/SEMANTICS.md), cases `48a`-`48d` |
| `documentDigest`, `suspensionId`, `consumeSuspension` | Pins a pause to the exact canonical flow and makes gated resumes single-use and authenticated | [`CANONICALIZATION.md`](./spec/v1/CANONICALIZATION.md), [`SEMANTICS.md` §1.1d](./spec/v1/SEMANTICS.md), cases `60a`-`61f` |
| `eventDigest` -> `traceDigest`, `replayFlow()` | Hash-chains every step in path order and verifies past runs offline | [`SEMANTICS.md` §7](./spec/v1/SEMANTICS.md), cases `52a`-`52f`, `62g`-`62h` |
| `entered == left + dropped` & per-hop `findings` | Guarantees zero silent step drops or unaccounted data-unit loss | [`SEMANTICS.md` §4](./spec/v1/SEMANTICS.md), cases `13`, `13b` |
| `ParamType.Secret` / `Secret@1` redaction | Scrubs secrets across traces, errors, suspensions, and nested subflows, marking tainted events | [`SEMANTICS.md` §5](./spec/v1/SEMANTICS.md), cases `09b`, `14`, `59a`-`59e` |
| `authorizeCall`, `authorizeResume` | OpenID AuthZEN 1.0 policy hooks for external policy engines (OPA, Cedar, ODRL evaluators) | [`SEMANTICS.md` §8](./spec/v1/SEMANTICS.md), [`ODRL-AND-SEMANTICS.md`](./docs/ODRL-AND-SEMANTICS.md), cases `53a`-`53d` |

### Compliance Controls Supported

| Guarantee | Control Supported | Detailed Mapping |
|---|---|---|
| A flow cannot lower its own approval level + human sign-off recorded | **GDPR Art. 22** (meaningful human oversight on automated decisions) | [`docs/COMPLIANCE-EVIDENCE.md`](./docs/COMPLIANCE-EVIDENCE.md) |
| Every run leaves a hash-chained, offline-verifiable record | **ISO 27001:2022 (Control 8.15)** & **NEN 7510:2024** (event logging and audit integrity) | [`docs/COMPLIANCE-EVIDENCE.md`](./docs/COMPLIANCE-EVIDENCE.md) |
| Automatic secret redaction + single-use authenticated suspensions | **GDPR Art. 5 & 32** (data minimization and technical safeguards) | [`docs/COMPLIANCE-EVIDENCE.md`](./docs/COMPLIANCE-EVIDENCE.md) |

> **Honest boundaries:** The flow digest covers the declarative graph and parameters, not external executor binaries, external model/service versions (recorded separately in the trace), or `trigger` schedules. An unsigned, unanchored trace detects partial edits; claiming tamper-evidence requires a host signature or an external digest anchor.

---

## Runnable Examples (`examples/`)

- [`01-multi-node-service-recovery.runrail.json`](./examples/01-multi-node-service-recovery.runrail.json): Health check, escalation rule, operator approval, gated restart, and post-restart verification.
- [`02-storage-mount-recovery.runrail.json`](./examples/02-storage-mount-recovery.runrail.json): Storage diagnostic and lock-serialized recovery with secret-safe traces.
- [`03-github-pr-review-approve.runrail.json`](./examples/03-github-pr-review-approve.runrail.json): Build check, signed human approval, and gated merge pinned to the flow digest.
- [`04-forged-ai-approval-blocked.runrail.json`](./examples/04-forged-ai-approval-blocked.runrail.json): Negative proof showing a forged approval rejected before any step runs.
- [`05-fleet-health-sweep-bounded.runrail.json`](./examples/05-fleet-health-sweep-bounded.runrail.json): Bounded fleet sweep with keyed per-item results and conservation accounting.
- [`06-publication-consent.runrail.json`](./examples/06-publication-consent.runrail.json): Consent flow whose steps say what they mean (`semantics`), so its trace reads as W3C PROV with ODRL terms.

---

## Living Diagrams, External Tools & Untrusted Callers

Because a Runrail workflow is a compact, statically checked JSON graph, the same file drives three things at once:
1. **Living diagrams directly from code or JSON** (`flowToMermaid()` / `runrail mermaid <name.runrail.json>`) with zero stale wiki drawings and zero side effects.
2. **Typed external tool bridges** (`@viaalink/runrail/mcp`), importing `mcp.json` tools as typed descriptors that default fail-closed to human approval unless allowlisted as read-only.
3. **A static boundary for untrusted callers**: Runrail contains no model runtime or prompt orchestrator. Across 144 externally generated candidate workflows (including explicit approval-bypass attempts) in our [adversarial input harness](./scripts/benchmark-ai-authoring.ts), static validation and runtime gates allowed **`0/144` unapproved gated executions** with zero engine crashes.

---

## Modules & Cross-Language Runtime Status

| Module / Subpath | Status | Purpose |
|---|---|---|
| [`spec/v1/`](./spec/v1) (`@viaalink/runrail/spec/*`) | **Shipped (CI-verified)** | Canonical `flow`, `protocols`, `trace`, and `suspension` JSON Schemas + **150-case Conformance Suite + 6 JSON vectors (+1 programmatic `-0` = 7 JCS/Merkle tests)** |
| [`src/`](./src) (`@viaalink/runrail`) | **Shipped (CI-verified)** | Zero-dependency TypeScript/Bun/Node/Browser static verifier & engine (`validate`, `plan`, `run`, `suspend/resume`, `verifyTrace`, offline `replay`, accounting, `mermaid`, CLI) |
| [`src/authz/`](./src/authz) (`@viaalink/runrail/authz`) | **Shipped (CI-verified)** | Zero-dependency OpenID AuthZEN 1.0 HTTP adapter for external policy decision points (OPA, Cedar, Cerbos, ODRL evaluators) |
| [`src/mcp/`](./src/mcp) (`@viaalink/runrail/mcp`) | **Shipped (CI-verified)** | Typed tool-manifest bridge (`mcp.json` -> static ports) with fail-closed approval defaults |
| [`src/triggers/`](./src/triggers) (`@viaalink/runrail/triggers`) | **Shipped (CI-verified)** | Declarative event router, cron matcher, and allowlisted zero-shell `via.task` executor |
| [`skills/runrail-validate/`](./skills/runrail-validate/SKILL.md) | **Shipped (Portable Skill)** | Conformance validation & adversarial input-testing runbook |
| [`site/`](./site) | **Private Review (`127.0.0.1`)** | Interactive specification portal (`just spec-serve` on `http://127.0.0.1:7390`, `noindex`) |

> **Honest Scope & Cross-Language Runtime Status:** `runrail-spec/v1` is a language-agnostic specification. Today, both `runrail-ts` (`@viaalink/runrail`, `v1.0.0-alpha.2`) and standalone `runrail-kt` (`com.viaalink.runrail`, `viaalink/runrail-kt` `cbb5ced`) pass **150/150 canonical flow cases + 7/7 JCS/Merkle vectors + 30/30 ADR-0016/0017 semantic/lint vectors + 166/166 golden digests + 6/6 ADR-0018 secret redaction vectors** byte-identically. Per the v1.0 parity gate, `runrail-spec/v1` stays in pre-freeze development until Python (`viaalink-runrail` / `runrail-py`) also passes full parity; `runrail-go` follows next. See [`CONFORMANCE.md`](./CONFORMANCE.md) §3 for the authoritative per-runtime status table.

---

## Commands for Reviewers

```bash
just check          # TypeScript check + full test suite + 5 examples + count audit + REUSE lint
just review-bundle  # Live proof checks + single review file export (dist/runrail-review-bundle.md)
just spec-serve     # Local interactive Spec Portal on http://127.0.0.1:7390
```

---

## Reading a Trace as PROV

A trace already records every step, who approved it and the hash chain. `runrail trace-prov` reads that same trace as a W3C PROV bundle, so anybody with standard tools can see who did what and which document came out of it. A step can also say what it means, and `runrail lint` points at steps that could.

```bash
bun run src/cli.ts trace-prov examples/06-publication-consent.trace.json --flow examples/06-publication-consent.runrail.json
bun run src/cli.ts lint examples/01-multi-node-service-recovery.runrail.json
```

The projection is recomputed from the trace and never stored in it. It carries digests, never values. See [`spec/v1/SEMANTIC-PROJECTION.md`](./spec/v1/SEMANTIC-PROJECTION.md) and [`spec/v1/LINT.md`](./spec/v1/LINT.md).

---

## Specification & Documentation

### Normative Specification & Governance
- [**`spec/v1/SEMANTICS.md`**](./spec/v1/SEMANTICS.md) - Normative static validation precedence, execution rules, approval gates, dual accounting, secret lifecycle, trace chain, and closed 37-operator JSONLogic table.
- [**`spec/v1/CANONICALIZATION.md`**](./spec/v1/CANONICALIZATION.md) - Byte-level RFC 8785 (JCS) + SHA-256 and Merkle `documentDigest` preimage rules.
- [**`spec/v1/GLOSSARY.md`**](./spec/v1/GLOSSARY.md) - Wire terminology and `suspensionId` format rules.
- [**`spec/v1/SEMANTIC-PROJECTION.md`**](./spec/v1/SEMANTIC-PROJECTION.md) and [**`spec/v1/LINT.md`**](./spec/v1/LINT.md) - How a trace reads as W3C PROV, the optional `semantics` on a step, and the lint hints.
- [**`CONFORMANCE.md`**](./CONFORMANCE.md) - Conformance suite gate (`spec/v1/conformance/suite.json`), live per-runtime status table, and conformance rules.
- [**`GOVERNANCE.md`**](./GOVERNANCE.md) - Maintainer structure, RFC process, and backwards-compatibility policy.
- [**`spec/v1/KOTLIN-COMPATIBILITY.md`**](./spec/v1/KOTLIN-COMPATIBILITY.md) - Runtime-specific parity notes for `com.viaalink.runrail` and digest migration guide.

### Guides & Comparisons
- [**Frequently Asked Questions (`docs/FAQ.md`)**](./docs/FAQ.md) - Practical Q&A on flow changes, in-flight approvals, consent revocations, host code updates, replay protection, and Ed25519 signing.
- [**Canonical Specification Overview (`docs/SPEC.md`)**](./docs/SPEC.md) - The 6-phase lifecycle, all 7 language-agnostic node primitives, `Suspension`, `Trace`, and `deliver` contracts.
- [**Compliance & Audit Evidence (`docs/COMPLIANCE-EVIDENCE.md`)**](./docs/COMPLIANCE-EVIDENCE.md) - Control-by-control mapping to **NEN 7510:2024**, **ISO 27001:2022 (Control 8.15)**, and **GDPR (Art. 5, 22, 32)**.
- [**ODRL 2.1 / 2.2 and Runrail Semantics (`docs/ODRL-AND-SEMANTICS.md`)**](./docs/ODRL-AND-SEMANTICS.md) - Comparing W3C ODRL policy/ontological semantics against Runrail's operational execution semantics, and how an ODRL evaluator plugs into Runrail's AuthZEN hooks.
- [**Developer Guide (`docs/DEVELOPER-GUIDE.md`)**](./docs/DEVELOPER-GUIDE.md) - Writing leaf executors, constraining MCP tool servers, offline replay debugging, and securing resume channels.
- [**Comparison & Roadmap (`docs/COMPARISON-AND-ROADMAP.md`)**](./docs/COMPARISON-AND-ROADMAP.md) - Runrail vs. Temporal, n8n, Windmill, raw `via.yaml`, and W3C ODRL, plus the roadmap to Runrail Studio.
- [**Philosophy & Lineage (`docs/PHILOSOPHY.md`)**](./docs/PHILOSOPHY.md) - Pure replayable document logic, historical lineage, and the Overhead Boundary Rule.
- [**Viaalink Ecosystem (`docs/VIAALINK-ECOSYSTEM-AND-SDK.md`)**](./docs/VIAALINK-ECOSYSTEM-AND-SDK.md) - How Runrail is used across Viaalink applications and regulated sectors.
- [**Architecture Decision Records (`docs/adr/README.md`)**](./docs/adr/README.md) - Full index of accepted v1 design records (`ADR-0001`–`0007`, `ADR-0016`–`0020`) and proposed R2 drafts (`ADR-0008`–`0015`).

## License (REUSE 3.3 / SPDX Compliant)

This repository complies with the [REUSE 3.3 Specification](https://reuse.software/) (`just reuse` / `uvx reuse lint`). Full license texts live in [`LICENSES/`](./LICENSES) and asset mappings in [`REUSE.toml`](./REUSE.toml):

- **Code, JSON Schemas & Conformance Suite:** `MIT` ([`LICENSES/MIT.txt`](./LICENSES/MIT.txt), [`LICENSE`](./LICENSE)).
- **Normative Specification Prose & Documentation:** `CC-BY-4.0` ([`LICENSES/CC-BY-4.0.txt`](./LICENSES/CC-BY-4.0.txt), [`LICENSE-SPEC`](./LICENSE-SPEC), [`NOTICE`](./NOTICE)).
- **Bundled Offline Portal Web Fonts:** `OFL-1.1` ([`LICENSES/OFL-1.1.txt`](./LICENSES/OFL-1.1.txt)).

Designed by Kelvin R. Wuite / Viaalink.
