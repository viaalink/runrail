# Reflow Across the Viaalink Suite, Regulated Sectors & `@viaalink/sdk`

> **Target Public Page:** `https://viaalink.com/frameworks/reflow`  
> **Core Positioning & SEO USP:** *Reflow is the auditable, deterministic automation engine behind how Viaalink works with AI and MCP — proving what ran, why every branch fired, and who approved every sensitive action.*

---

## 1. The Question Every Team Should Ask: How Traceable Is Your Code After Execution?

AI and MCP tool-calling are creeping into every application. Before trusting an AI-assisted workflow with customer data, money, infrastructure, or patient care, ask one blunt question:

> **"Six months from now, when something goes wrong, how traceable is our code after execution?"**

| Audit Question | Ordinary AI / MCP / n8n Code | Reflow (`reflow-spec/v1`) |
|---|---|---|
| **Which exact version of the logic ran?** | Unknown — code or UI workflow was edited since; logs don't carry a semantic hash | **`documentDigest` (SHA-256)** over the exact `FlowDefinition` (visual layout ignored; semantic changes always change the hash) |
| **Why did step 5 run or skip?** | Dig through unstructured `console.log` lines and guess | **Typed `NodeOutcome` + `SkipReason`** (`PredicateFalse`, `UpstreamSkipped`, `UpstreamFailed`, `Awaiting`) — never a silent `null` |
| **Were any items or records silently dropped?** | No guarantee — a try/catch or failed loop item vanishes quietly | **Engine-enforced `Accounting` conservation (`entered == left + dropped`)** + keyed `ItemResult@1` per item |
| **Did a real human approve the sensitive action?** | Weak — an LLM or JS node can pass `{ approved: true }` | **Statically unforgeable `ownerAnswer`** (`decision_not_an_answer` rejects any non-`await` source before execution starts) |
| **Can you reproduce the exact run offline?** | Almost never — live APIs changed, wall-clock races differ, LLM outputs drift | **Deterministic `replayFlow()` in 20 ms** — path-ordered `TraceEvent` + per-output SHA-256 `Digest` verifies byte-identical replay |
| **Are secrets & credentials safe in logs?** | Easy to leak accidentally into stack traces or debug payloads | **`ParamType.Secret`** automatically redacted (`[REDACTED:Secret]`) across every `TraceEvent` |

---

## 2. What Auditable Determinism Delivers Across Real-World Sectors

### Patients & Medical Applications (Clinical Care, Maternity Care, Triage)
* **Zero silent drops:** When processing patient intakes, shift handovers, or care notes, `Accounting` conservation (`entered == left + dropped`) proves no record disappeared silently between steps.
* **Unforgeable clinician sign-off:** AI can transcribe, summarize, and draft care plans automatically (`T0`), while any clinical record mutation, referral dispatch, or patient notification (`T2`) is **statically blocked** until a real clinician approves via `await` (`ownerAnswer`).
* **Designed to support compliance (not a standalone certification):** Replayable traces, semantic `documentDigest`, and `ParamType.Secret` redaction are designed to support GDPR, NEN 7510 / ISO 27001, and EU AI Act auditability requirements alongside organizational controls.

### Enterprise, Legal & Financial Clients
* **Audit-ready AI & MCP governance:** Connect MCP tools via `mcp.call` while statically gating destructive tools (`merge`, `delete`, `refund`, `transfer`) behind human approval.
* **Exact outcome guarantees (`deliver`):** Instead of "workflow finished (probably)", every flow declares its measurable success criteria and explains any gap in one human-readable sentence (`shortfalls`).

### Everyday Customers & Teams
* **Local-first privacy:** Runs on your own phone, desktop, or NAS — your voice, documents, and AI prompts do not need to pass through a third-party automation cloud.
* **Zero runaway AI costs:** Outer cycles are rejected at Phase 1; bounded `repeat(maxTurns)` guarantees termination.

---

## 3. How Reflow Powers Every Viaalink Project (And Expands to Full Mix-and-Match)

Reflow is not a side project — it is the **common nervous system** uniting every Viaalink product:

| Viaalink Product | What Reflow Does Inside It | Next Expansion |
|---|---|---|
| **Viaalink Mobile (Android / iOS)** | Runs `reflow-kt` in production today: voice capture → local ASR (`lock="asr"`) → meeting notes & summaries → biometric `ownerAnswer` approvals for paired devices. | Adopt extracted `com.viaalink.reflow` library (`fnv1a64` → `sha256`, optional `Host.trust`, shared conformance suite in Gradle CI). |
| **Viaalink Desktop** | Local GPU compute host (`lock="gpu"`), file/document pipelines, local MCP hub, and host for **Reflow Studio** visual editor. | Expand visual **Reflow Studio** canvas + time-travel trace replay debugger. |
| **Viaalink Social** | Safe publishing, moderation, cross-posting, and community interaction workflows gated by `ownerAnswer` before anything goes public. | Expose Social triggers (`post.drafted`, `mention.received`) and typed actions to user flows. |
| **SPATIA (Active Security & Fleet)** | Autonomous service/security monitoring, multi-stage AI forensics under `lock="gpu"`, containment quorums, and multi-node self-healing (private operational playbooks live in SPATIA's own repo). | **Stage 1 (Next):** Migrate SPATIA active-response playbooks directly onto `@viaalink/reflow` (core + `/triggers` + `/mcp`). |
| **Healthcare & Client Vertical Apps** | Auditable care/operations workflows combining local AI, human sign-off, and verifiable delivery contracts (vertical templates stay private per customer deployment). | Package domain-specific vertical flow templates with built-in trace archival. |
| **`via` CLI, Relay & Edge Fleet** | Zero-open-port NATS mesh routing, allowlisted `via.task` leaf automation, and lightweight edge execution (`reflow-go`, ~15 MB). | Ship `reflow-go` edge sensor for NAS/Linux/Raspberry Pi nodes. |

### Roadmap / Vision (Not Yet Shipped): Mix & Match Across Every Viaalink App
> **Status:** *Vision / Roadmap (post-Stage 1).* Today `reflow-kt` runs inside Viaalink Mobile and `reflow-ts` is ready for SPATIA Stage 1. Cross-app mesh flows and `@viaalink/sdk` are planned future milestones, not shipped in `v1.0.0-alpha.1`.

Because every app will speak the same `reflow-spec/v1` contract, users will eventually compose any Viaalink app into **one auditable flow**:

> **Example Cross-App Flow:**
> 1. **Viaalink Mobile** records a client meeting (`trigger: meeting.ended`).
> 2. **Viaalink Desktop (`needs: ["llm.gpu"]`, `lock: "gpu"`)** transcribes & extracts action items locally on your GPU workstation.
> 3. **Tracker MCP (`mcp.call`)** drafts Linear/Jira/Redmine tickets & client follow-up notes.
> 4. **Viaalink Social** prepares an optional community/team update draft.
> 5. **Viaalink Mobile (`await` `ownerAnswer`)** sends one tap-to-approve summary to your phone.
> 6. On approval, actions execute across apps and archive a **cryptographically replayable `Trace`**.

---

## 4. Roadmap Vision: `@viaalink/sdk` — Device Registration & Cross-Device Compute

> **Status:** *Design Vision (Not Yet Shipped).* Planned for Stage 2/3 after SPATIA validation and NATS MCP authentication hardening.

### What `@viaalink/sdk` Enables
1. **Register Any Device Once:** Pair your phone, laptop, desktop GPU workstation, edge server, or NAS with a cryptographic key profile (closing unauthenticated doors via scoped capabilities) and advertise its hardware `needs` (`llm.gpu`, `asr.turbo`, `camera`, `storage`, `network`).
2. **Talk Programmatically to Social, Desktop, Mobile & Fleet:** Address capabilities (`needs: ["llm.gpu"]`, `needs: ["social.publish"]`, `needs: ["mesh.edge-primary"]`) over Viaalink's zero-open-port NATS mesh per ADR 0018.
3. **Offload Heavy Computation to Your Own Hardware:** Let a lightweight web app, phone, or CI script dispatch heavy LLM reasoning, Whisper transcription, PDF/video processing, or security forensics to your registered GPU workstation — serialized safely via Reflow's `lock: "gpu"`, with full deterministic traces and zero cloud token bills.

```ts
import { ViaalinkSDK } from "@viaalink/sdk";
import { runFlow } from "@viaalink/reflow";

// 1. Register a workstation as a private GPU compute & automation node
const sdk = await ViaalinkSDK.connect({ identityKey: process.env.VIAALINK_DEVICE_KEY });
await sdk.registerDevice({
  id: "gpu-workstation-1",
  apps: ["desktop", "security-agent"],
  capabilities: ["llm.gpu", "asr.turbo", "mcp.local"],
  locks: { gpu: { maxConcurrent: 1 } },
});

// 2. Programmatically call Mobile, Social, Desktop GPU, or run full Reflow flows across them
const meshExecutors = sdk.createReflowExecutors(); // schedules HostNode.needs over authenticated NATS mesh
const result = await runFlow(crossAppFlow, { executors: meshExecutors });
```
