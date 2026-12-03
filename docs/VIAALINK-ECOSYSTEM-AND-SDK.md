# Runrail Across the Viaalink Suite, Regulated Sectors & `@viaalink/sdk`

> **Target Public Page:** `https://viaalink.com/runrail`  
> **Core Positioning:** *Runrail is the auditable, deterministic automation engine behind how Viaalink works with AI and MCP — proving which flow definition ran, why every branch fired, and that sensitive actions paused for human approval on an authenticated host channel.*

---

## 1. The Question Every Team Should Ask: How Traceable Is Your Code After Execution?

AI and MCP tool-calling are creeping into every application. Before trusting an AI-assisted workflow with customer data, money, infrastructure, or care administration, ask one blunt question:

> **"Six months from now, when something goes wrong, how traceable is our automation after execution?"**

| Audit Question | Ordinary AI / MCP / Script Glue | Runrail (`runrail-spec/v1`) |
|---|---|---|
| **Which exact workflow definition ran?** | Unknown — code or UI workflow was edited since; logs don't carry a semantic hash | **`documentDigest` (SHA-256)** over all demand-reachable `FlowDefinition` wiring, expressions, contracts & `|secrets:` (layout ignored; note: external host binary code & LLM model weights are outside `documentDigest` and should be logged by the host) |
| **Why did step 5 run or skip?** | Dig through unstructured `console.log` lines and guess | **Typed `NodeOutcome` + `SkipReason`** (`PredicateFalse`, `UpstreamSkipped`, `UpstreamFailed`, `Awaiting`) — never a silent `null` |
| **Were any steps or accounted items silently dropped?** | No guarantee — a try/catch or failed loop item vanishes quietly | **Run-level node conservation (`entered == left + dropped`)** on every run + **opt-in per-hop unit accounting (`accountedIn - accountedOut - accountedDropped`)** feeding `deliver` shortfalls |
| **Could an AI bypass human sign-off inside the flow?** | Weak — an LLM or JS node can pass `{ approved: true }` | **Executor trust floor (`max(descriptor.trust, node.trust)`) + static `ownerAnswer`** (`decision_not_an_answer` rejects non-`await` and `awaiting: "webhook"` sources before step 1; host binds `resume(answer)` to an authenticated human channel) |
| **Can you reproduce the decision logic offline?** | Almost never — live APIs changed, wall-clock races differ, LLM outputs drift | **Offline `replayFlow()`** — path-ordered `TraceEvent` (`[seq, idx, childSeq]`) + per-output SHA-256 `Digest` verifies byte-identical replay without calling live external APIs |
| **Are secrets safe in traces?** | Easy to leak accidentally into trace payloads or error messages | **`ParamType.Secret`** automatically substring-redacts `[REDACTED:Secret]` across `TraceEvent` values, `Failed.message`, and `Suspension` (executors must still keep raw `console.log` secret-free) |

---

## 2. What Auditable Determinism Delivers Across Real-World Sectors

### Care & Administrative Documentation (Care Notes, Handovers — Non-Diagnostic)
* **Explicit step & batch accounting:** Run-level node conservation (`entered == left + dropped`) proves no planned workflow step vanished silently, and opt-in per-hop unit accounting (`accountedIn - accountedOut - accountedDropped`) lets executors flag any dropped handover or intake item into `deliver` shortfalls.
* **Static clinician approval gates:** AI can transcribe, summarize, and draft administrative notes (`T0`), while any record mutation, referral dispatch, or notification (`T2`) is **statically blocked** until a human approves via `await` (`ownerAnswer`) over an authenticated host channel. *(Note: Runrail is workflow infrastructure, not medical-device or clinical-triage software.)*
* **Designed to support compliance (not a standalone certification):** Replayable traces, semantic `documentDigest`, and `ParamType.Secret` redaction are designed to support GDPR, NEN 7510 / ISO 27001, and EU AI Act auditability requirements alongside organizational controls.

### Enterprise, Legal & Financial Clients
* **Fail-closed AI & MCP governance:** Register each MCP tool as its own statically checked kind (`mcp.<server>.<tool>`); third-party MCP tools default to `T2` (requiring human approval) unless the owner explicitly allowlists read-only servers (`trustedReadOnlyServers`).
* **Exact outcome guarantees (`deliver`):** Instead of "workflow finished (probably)", every flow declares its measurable success criteria and explains any gap in one human-readable sentence (`shortfalls`).

### Everyday Customers & Teams
* **Local-first privacy:** Runs in-process on your own desktop, server, or NAS — your voice, documents, and AI prompts do not need to pass through a third-party automation cloud.
* **Guaranteed loop termination:** Outer cycles (`cycle`) and recursive subflow calls (`call_cycle`) are rejected in Phase 1; `repeat` enforces `maxTurns` (default `10`). *(Note: bounded loops guarantee termination, not a financial cost ceiling — deployments running paid LLM calls over large `forEach` arrays should still set `forEach.limit` and provider spend caps.)*

---

## 3. How Runrail Powers Viaalink Products (Current Status vs. Roadmap)

| Viaalink Product | Current Verified Status | Planned Next Step |
|---|---|---|
| **Viaalink Mobile (Android)** | Runs in-tree `host.asd.vialink.reflow` for voice capture → local ASR (`lock="asr"`) → meeting notes & summaries (currently `fnv1a64:` digests; optional `Host.trust` not yet wired in-tree). | Migrate in-tree engine onto standalone `com.viaalink.runrail` (`sha256:` + RFC A–E + authenticated mobile approval channel). |
| **SPATIA (Active Security & Fleet)** | Runs `@viaalink/runrail` (`runrail.ts`, 7 integration tests passing) for read-only probes, GPU-locked checks, and human-approved remediation playbooks via API & UI. | Wire live AI assistant flow drafting & empirical LLM-authoring benchmark. |
| **Viaalink Desktop & Runrail Studio** | *Roadmap:* Local GPU compute host (`lock="gpu"`), local MCP hub, and visual **Runrail Studio** DAG editor + trace replay viewer. | Ship visual canvas + time-travel trace replay debugger. |
| **Viaalink Social** | *Roadmap:* Publishing and moderation workflows gated by `ownerAnswer` before anything goes public. | Expose Social triggers and typed host actions. |
| **`via` CLI, Relay & Edge Fleet** | `@viaalink/runrail/triggers` supports allowlisted `via.task` leaf automation today; `runrail-go` is *planned (not implemented yet)*. | Wire `via` CLI trigger flows and evaluate `runrail-go` for lightweight edge hosts. |

### Roadmap / Vision (Not Yet Shipped): Mix & Match Across Every Viaalink App
> **Status:** *Vision / Roadmap (post-Stage 2).* Cross-app mesh flows and `@viaalink/sdk` are planned future milestones, not shipped in `v1.0.0-alpha.1`.

Because each app will speak the same `runrail-spec/v1` contract, users will eventually compose Viaalink apps into **one auditable flow** (recording on Mobile → local GPU transcription on Desktop → per-tool MCP ticket drafting → authenticated mobile approval → replayable `Trace`).

---

## 4. Roadmap Vision: `@viaalink/sdk` — Device Registration & Cross-Device Compute

> **Status:** *Design Vision (Not Yet Shipped).* Planned after Stage 2 Kotlin/Android parity and authenticated NATS MCP hardening.

```ts
import { ViaalinkSDK } from "@viaalink/sdk";
import { runFlow } from "@viaalink/runrail";

// Planned API sketch (not yet shipped):
const sdk = await ViaalinkSDK.connect({ identityKey: process.env.VIAALINK_DEVICE_KEY });
const meshExecutors = sdk.createRunrailExecutors(); // schedules HostNode.needs over authenticated NATS mesh
const result = await runFlow(crossAppFlow, { executors: meshExecutors });
```
