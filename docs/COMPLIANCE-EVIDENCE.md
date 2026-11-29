# Why Replayable, Secret-Redacted Traces Support NEN 7510, GDPR & EU AI Act

> **Important Legal Framing:** Reflow is a **technical architecture and evidence layer**, NOT a standalone legal or organizational certification. Achieving NEN 7510, ISO 27001, GDPR, or EU AI Act compliance always requires organizational policies, DPAs, infrastructure hardening, and audits. What Reflow provides is the **verifiable engineering evidence** that ordinary AI/MCP glue code cannot produce.

---

## 1. The Compliance Problem With Ordinary AI & MCP Integrations

When organizations add AI or MCP tool-calling to healthcare, financial, or customer workflows using ad-hoc code or untyped automation tools, auditors immediately hit four recurring gaps:
1. **Unverifiable logic:** Nobody can prove *which exact version* of the workflow or prompt logic executed 4 months ago.
2. **Silent data loss or hidden branches:** When an exception is caught or a branch returns `null`, records quietly disappear without a reason.
3. **Unprovable human oversight:** Claims of *"human-in-the-loop"* fail audit when software or an AI agent can programmatically pass `{ approved: true }`.
4. **Log leakage vs. auditability conflict:** Logging full payloads for audit risks leaking patient PII, API tokens, or credentials; stripping logs destroys traceability.

---

## 2. Concrete Mapping: Reflow Primitives → Regulatory Controls

| Framework & Control Area | What Auditors Ask | How Reflow Provides Technical Evidence |
|---|---|---|
| **NEN 7510 / ISO 27001** *(A.12.4 Logging & Monitoring; A.12.2 / Integrity)* | *"Show tamper-evident execution records proving every patient/care event was processed completely and nothing vanished silently."* | **`documentDigest` (RFC 8785 + SHA-256)** pins the exact flow version; **`TraceEvent`** records every hop in deterministic structural `path` order with per-output SHA-256 `digest`; **`Accounting`** (`entered == left + dropped` + strict `reasons` enum) proves zero silent drops. |
| **GDPR** *(Art. 5(1)(c) Data Minimization; Art. 5(2) Accountability; Art. 22 Automated Decisions; Art. 32 Security)* | *"Prove you didn't leak credentials/secrets into logs, prove minimal state persistence, and prove meaningful human intervention on impactful decisions."* | **`ParamType.Secret`** automatically redacts secret values (`[REDACTED:Secret]`) from every `TraceEvent` while preserving the raw output digest; **`Suspension.pins`** persists *only* minimal upstream values required by not-yet-run nodes (data minimization); **`ownerAnswer`** enforces real human input (`NodeDef.Await`) before `T2`/`T3` actions. |
| **EU AI Act** *(Art. 12 Record-Keeping / Automatic Logging; Art. 14 Human Oversight)* | *"Show automatic, traceable logs of high-risk AI workflow runs and technical controls preventing unreviewed automated actions."* | Every run emits a machine-verifiable **`TraceRecord`** (`trace.schema.json`) with **`outputsDigest`** supporting offline **`replayFlow()`**; **`decision_not_an_answer`** statically blocks AI/expression nodes from forging human approval on `T2`/`T3` ports before execution even starts; **`repeat(maxTurns)`** bounds autonomous loops. |

---

## 3. Why Replayable + Secret-Redacted Together Matters

Most teams think they have to choose between **privacy** (don't log data) and **auditability** (log everything). Reflow resolves that tension:
* **Secrets never enter the trace value** (`[REDACTED:Secret]`), and `Suspension` drops upstream payloads that remaining steps no longer need.
* **Logic remains 100% replayable:** by storing the semantic `documentDigest`, typed `NodeOutcome` / `SkipReason`, and SHA-256 output digests, an engineer or auditor can verify offline that the exact decision logic (`expr`, `ready`, `deliver`, `Accounting`) behaves identically without re-calling live external APIs or exposing credentials.
* **Entropy caveat (known v1 limitation):** Because `TraceEvent.outcome.digest` hashes the raw value, low-entropy secrets (e.g., 4-digit PINs) are susceptible to offline dictionary confirmation attacks if an attacker obtains the trace. Deployments MUST restrict `ParamType.Secret` to high-entropy credentials (≥ 128 bits) and salt or exclude low-entropy PII from exported traces (see `spec/v1/SEMANTICS.md` §5.3).
