<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Across the Viaalink Suite, Regulated Sectors & `@viaalink/sdk`

> **Target Public Page:** `https://viaalink.com/runrail`  
> **Core Positioning:** *Runrail is a deterministic, fail-closed workflow IR, static verifier, and offline-replayable audit engine supporting NEN 7510, ISO 27001, and GDPR Art. 22 - proving which flow definition ran, why every branch fired, and that sensitive actions paused for human approval on an authenticated host channel even when invoked by untrusted external callers (scripts, MCP servers, or LLMs).*

---

## 1. The Question Every Team Should Ask: How Traceable Is Your Automation After Execution?

Automated scripts and external tool callers (including webhooks, MCP servers, and LLMs) touch customer data, finances, infrastructure, and care administration. Before trusting any automated workflow with sensitive state, ask one blunt question:

> **"Six months from now, when something goes wrong, how traceable is our automation after execution?"**

| Audit Question | Imperative Scripts / Untyped Glue | Runrail (`runrail-spec/v1`) |
|---|---|---|
| **Which exact workflow definition ran?** | Unknown - code or UI workflow was edited since; logs don't carry a semantic hash | **`documentDigest` (SHA-256)** over all demand-reachable `FlowDefinition` wiring, expressions, contracts & `|secrets:` (layout ignored; note: external host binary code & external service/model versions are outside `documentDigest` and recorded separately in `TraceEvent.executor`) |
| **Why did step 5 run or skip?** | Dig through unstructured `console.log` lines and guess | **Typed `NodeOutcome` + `SkipReason`** (`PredicateFalse`, `UpstreamSkipped`, `UpstreamFailed`, `Awaiting`, `OwnerDenied`) - never a silent `null` |
| **Were any steps or accounted items silently dropped?** | No guarantee - a try/catch or failed loop item vanishes quietly | **Run-level node conservation (`entered == left + dropped`)** on every run + **opt-in per-hop unit accounting (`accountedIn - accountedOut - accountedDropped`)** feeding `deliver` shortfalls |
| **Could an untrusted caller bypass human sign-off inside the flow?** | Weak - a script, expression, or external caller can pass `{ approved: true }` | **Executor trust floor (`max(descriptor.trust, node.trust)`) + static `ownerAnswer`** (`decision_not_an_answer` rejects non-`await` and `awaiting: "webhook"` sources before step 1; host binds `resume(answer)` to an authenticated human channel) |
| **Can you reproduce the decision logic offline?** | Almost never - live APIs changed, wall-clock races differ, external callers drift | **Offline `replayFlow()`**: path-ordered `TraceEvent` (`[seq, idx, childSeq]`) + hash-chained `traceDigest` + per-output SHA-256 `Digest` verifies byte-identical replay without calling live external APIs |
| **Are secrets safe in traces?** | Easy to leak accidentally into trace payloads or error messages | **`ParamType.Secret`** automatically substring-redacts `[REDACTED:Secret]` across `TraceEvent` values, `Failed.message`, and `Suspension` (executors must still keep raw `console.log` secret-free) |

---

## 2. What Auditable Determinism Delivers Across Real-World Sectors

### Care & Administrative Documentation (Care Notes, Handovers - Non-Diagnostic)
* **Explicit step & batch accounting:** Run-level node conservation (`entered == left + dropped`) proves no planned workflow step vanished silently, and opt-in per-hop unit accounting (`accountedIn - accountedOut - accountedDropped`) lets executors flag any dropped handover or intake item into `deliver` shortfalls.
* **Static clinician approval gates:** AI can transcribe, summarize, and draft administrative notes (`T0`), while any record mutation, referral dispatch, or notification (`T2`) is **statically blocked** until a human approves via `await` (`ownerAnswer`) over an authenticated host channel. *(Note: Runrail is workflow infrastructure, not medical-device or clinical-triage software.)*
* **Designed to support compliance (not a standalone certification):** Replayable hash-chained traces, semantic `documentDigest`, and `ParamType.Secret` redaction are designed to support **NEN 7510**, **ISO 27001**, and **GDPR Art. 22** auditability requirements alongside organizational controls.

### Enterprise, Legal & Financial Clients
* **Fail-closed external tool governance:** Register each external tool (including third-party MCP servers) as its own statically checked kind (`mcp.<server>.<tool>`); unverified external tools default to `T2` (requiring human approval) unless the host operator explicitly allowlists read-only servers (`trustedReadOnlyServers`).
* **Exact outcome guarantees (`deliver`):** Instead of "workflow finished (probably)", every flow declares its measurable success criteria and explains any gap in one human-readable sentence (`shortfalls`).

### Everyday Customers & Teams
* **Local-first privacy:** Runs in-process on your own desktop, server, or NAS - your voice, documents, and AI prompts do not need to pass through a third-party automation cloud.
* **Guaranteed loop termination:** Outer cycles (`cycle`) and recursive subflow calls (`call_cycle`) are rejected in Phase 1; `repeat` enforces `maxTurns` (default `10`). *(Note: bounded loops guarantee termination, not a financial cost ceiling - deployments running paid LLM calls over large `forEach` arrays should still set `forEach.limit` and provider spend caps.)*

---

## 3. How Runrail Powers Viaalink Products (Current Status vs. Roadmap)

| Viaalink Product | Current Verified Status | Planned Next Step |
|---|---|---|
| **Viaalink Mobile (Android)** | Runs an internal legacy Kotlin engine for voice capture → local ASR (`lock="asr"`) → meeting notes & summaries (currently `fnv1a64:` digests; optional `Host.trust` not yet wired in-tree). | Migrate in-tree engine onto standalone `com.viaalink.runrail` (`sha256:` + RFC A–E + authenticated mobile approval channel). |
| **SPATIA (Active Security & Fleet)** | Runs `@viaalink/runrail` (`runrail.ts`, 7 integration tests passing) for read-only probes, GPU-locked checks, and human-approved remediation playbooks via API & UI. | Wire live AI assistant flow drafting & empirical LLM-authoring benchmark. |
| **Viaalink Desktop, VS Code & Runrail Studio** | *Roadmap:* Typed catalog autocomplete (**Runrail Tools for VS Code**, following the `Viaalink.vscode-caddy-tools` pattern), local GPU compute host (`lock="gpu"`), local MCP hub, and visual **Runrail Studio** DAG editor + trace replay viewer. | Ship VS Code typed catalog IntelliSense + quick fixes, then visual canvas + time-travel trace replay debugger. |
| **Viaalink Social** | *Roadmap:* Publishing and moderation workflows gated by `ownerAnswer` before anything goes public. | Expose Social triggers and typed host actions. |
| **`via` CLI, Relay & Edge Fleet** | `@viaalink/runrail/triggers` supports allowlisted `via.task` leaf automation today; `runrail-go` is *planned (not implemented yet)*. | Wire `via` CLI trigger flows and evaluate `runrail-go` for lightweight edge hosts. |

### Roadmap / Vision (Not Yet Shipped): Mix & Match Across Every Viaalink App
> **Status:** *Vision / Roadmap (post-Stage 2).* Cross-app mesh flows and `@viaalink/sdk` are planned future milestones, not shipped in `v1.0.0-alpha.1`.

Because each app will speak the same `runrail-spec/v1` contract, users will eventually compose Viaalink apps into **one auditable flow** (recording on Mobile → local GPU transcription on Desktop → per-tool MCP ticket drafting → authenticated mobile approval → replayable `Trace`).

---

## 4. Roadmap Vision: `@viaalink/sdk`: Device Registration & Cross-Device Compute

> **Status:** *Design Vision (Not Yet Shipped).* Planned after Stage 2 Kotlin/Android parity and authenticated NATS MCP hardening.

```ts
import { ViaalinkSDK } from "@viaalink/sdk";
import { runFlow } from "@viaalink/runrail";

// Planned API sketch (not yet shipped):
const sdk = await ViaalinkSDK.connect({ identityKey: process.env.VIAALINK_DEVICE_KEY });
const meshExecutors = sdk.createRunrailExecutors(); // schedules HostNode.needs over authenticated NATS mesh
const result = await runFlow(crossAppFlow, { executors: meshExecutors });
```
