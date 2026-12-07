<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Why Replayable, Secret-Redacted Traces Support NEN 7510, ISO 27001 & GDPR Art. 22

> **Important Legal Framing:** Runrail is a **technical verification and audit-evidence layer**, NOT a standalone legal or organizational certification. Achieving NEN 7510, ISO 27001, or GDPR compliance always requires organizational policies, DPAs, infrastructure hardening, and audits. What Runrail provides is **deterministic, formally verifiable engineering evidence** that ordinary imperative scripts and ad-hoc external tool glue cannot produce.

---

## 1. The Compliance Problem With Imperative Scripts & External Tool Integrations

When organizations automate care, financial, or infrastructure workflows using ad-hoc imperative code or untyped external tool callers (such as webhooks, MCP servers, or external LLMs), auditors immediately hit four recurring gaps:
1. **Unverifiable wiring:** Nobody can prove *which exact version* of the declarative workflow logic executed months ago.
2. **Silent drops or hidden branches:** When an exception is caught or a branch returns `null`, steps or items quietly disappear without a reason.
3. **Unprovable human oversight:** Claims of *"human-in-the-loop"* (GDPR Art. 22) fail audit when a script or untrusted external caller can programmatically pass `{ approved: true }` inside the workflow.
4. **Log leakage vs. auditability conflict:** Logging full payloads risks leaking sensitive credentials; stripping logs destroys traceability.

---

## 2. Concrete Mapping: Runrail Primitives → Regulatory Controls

| Framework & Control Area | What Auditors Ask | How Runrail Provides Technical Evidence |
|---|---|---|
| **NEN 7510:2024 / ISO 27001:2022** *(Control 8.15 Logging)* | *"Show deterministic, reproducible execution records proving which workflow definition ran and whether every planned step or accounted batch completed cleanly."* | **`documentDigest` (RFC 8785 + SHA-256)** pins all demand-reachable flow wiring, expressions, contracts, and `|secrets:` declarations (external host binary code & LLM weights remain outside `documentDigest`); **`TraceRecord` v1 (`ADR-0006`)** records every step in deterministic structural `path` order (`[seq, idx, childSeq]`) linked by a per-event SHA-256 **hash chain (`eventDigest` → `traceDigest`)** plus optional host `signature` for tamper-evidence; **`TraceEvent.approver` & `TraceEvent.executor` (`ADR-0007`)** record authenticated approver and executor/model metadata inside the chain; **run-level `Accounting`** (`entered == left + dropped`) plus **opt-in per-hop unit accounting** (`accountedIn - accountedOut - accountedDropped`) detect unreported drops. |
| **GDPR** *(Art. 5(1)(c) Data Minimization; Art. 5(2) Accountability; Art. 22 Automated Decisions; Art. 32 Security)* | *"Prove you minimize persisted state, prevent secret leaks in traces, and enforce human intervention on impactful decisions."* | **`ParamType.Secret`** automatically substring-redacts secret values (`[REDACTED:Secret]`) across `TraceEvent` values, `Failed.message`, and `Suspension` (host executors must still avoid printing secrets directly to stdout/stderr); **`Suspension.pins`** persists *only* minimal upstream values needed by remaining steps; **`ownerAnswer` + executor trust floor (`ADR-0001` / `ADR-0004`)** enforces a human `NodeDef.Await` boundary with engine-enforced `Skipped:OwnerDenied` refusal handling (paired with an authenticated host `resume(answer)` channel). |
| **Automated Decision Governance** *(EU AI Act Art. 12 Record-Keeping & Art. 14 Human Oversight, where applicable)* | *"Show automatic, traceable logs of automated runs and technical controls preventing unreviewed side effects when external callers or models participate."* | Every run emits a machine-verifiable **`TraceRecord`** (`trace.schema.json`) with **`outputsDigest`** supporting offline **`replayFlow()`**; **`decision_not_an_answer`** statically blocks untrusted expression, host, or `webhook` nodes from feeding `ownerAnswer` on effective `T2`/`T3` ports before execution starts; **`repeat(maxTurns)`** (default `10`) and static `cycle` / `call_cycle` checks guarantee loop termination. |

---

## 3. Why Replayable + Secret-Redacted Together Matters

Most teams think they have to choose between **privacy** (don't log data) and **auditability** (log everything). Runrail resolves that tension:
* **Secrets never enter trace values or failure messages** (`[REDACTED:Secret]`, RFC E), and `Suspension` drops upstream payloads that remaining steps no longer need.
* **Logic remains replayable offline:** by storing the semantic `documentDigest`, typed `NodeOutcome` / `SkipReason`, and SHA-256 output digests, an engineer or auditor can verify offline that the exact decision logic (`expr`, `ready`, `deliver`, `Accounting`) behaves identically without re-calling live external APIs or exposing credentials.
* **Known v1 boundaries (explicit):**
  1. **Low-entropy secrets (`SEMANTICS.md` §5.3):** Because `TraceEvent.outcome.digest` hashes the raw value, low-entropy secrets (e.g., a 4-digit PIN) are vulnerable to offline dictionary confirmation if an attacker obtains the trace. Restrict `ParamType.Secret` to high-entropy credentials (≥ 128 bits).
  2. **Host-side signing & anchoring (`ADR-0006` / `ADR-0007`):** `TraceRecord` v1 computes the SHA-256 hash chain (`eventDigest` + `traceDigest`) and carries `TraceEvent.approver` (when `authorizeResume` is supplied) and `TraceEvent.executor` (`version`/`digest`/`model`), but tamper-evidence against an attacker with write access to storage still requires the host to sign `traceDigest` (`TraceRecord.signature`) and/or anchor it in append-only storage.
