# Comparison Matrix & Roadmap to Reflow Studio

## 1. Fair Landscape Comparison (Strengths & Trade-Offs)

Reflow is not trying to replace Temporal at hyperscale or out-connector n8n on Day 1. Each tool excels in a different category:

| Tool | Where It Excels Today | Where It Falls Short for Viaalink's Use Case |
|---|---|---|
| **Reflow v1 (`@viaalink/reflow`)** | **Zero-dependency embeddable AI-safe IR (~55 KB TS source, zero DB):** static pre-run validation, unforgeable `ownerAnswer`, `Accounting` conservation (`entered == left + dropped`), local hardware `lock`, 20 ms offline replay, MIT license. | **Young ecosystem:** no mature visual canvas yet (Studio is roadmap), relies on MCP servers instead of native SaaS connectors, not built for 100k-worker distributed clusters. |
| **Temporal** | **Gold standard for hyperscale distributed sagas:** battle-tested multi-region clusters, long-running multi-month durable code execution, massive enterprise track record & SDK maturity. | Requires a dedicated server cluster + database; workflows are full imperative code (harder to inspect/edit as static data or embed on Android/browser). |
| **n8n** | **Unmatched connector & visual maturity:** 400+ turnkey SaaS integrations, polished drag-and-drop canvas, massive template library and community. | 300–500 MB Node server + DB; Sustainable Use License restricts commercial white-label embedding; untyped runtime execution & arbitrary JS nodes weaken AI safety guarantees. |
| **Windmill** | **Developer-speed internal tooling:** fast multi-language scripts (TS/Py/Go/Bash), built-in worker pools, auto-generated internal UIs, strong self-hosted ergonomics. | Server + Postgres architecture; full arbitrary scripts prioritize flexibility over static AI-safety invariants (`ownerAnswer`, bounded loops). |
| **Raw `via.yaml`** | **Zero-ceremony leaf task runner:** concise declarative local/SSH CLI commands and service orchestration. | Intentionally has no DAG state machine, no `Suspension`, no human approval gates, and no cryptographic trace replay — best kept as Reflow's **leaf executor (`via.task`)**. |

### When NOT to Use Reflow
* Don't use Reflow for ordinary 15-line pure application functions (overhead without value).
* Don't use Reflow if you need 100,000+ concurrent cloud saga workers across availability zones (use **Temporal**).
* Don't use Reflow today if you need a polished visual editor with 400 turnkey OAuth connectors out of the box (use **n8n** until **Reflow Studio** matures).

---

## 2. Positioning vs. n8n (Reflow Studio)

> **n8n** is a cloud-era Node.js automation server. **Reflow Studio** is the local-first, AI-safe, multi-device automation studio where every workflow is statically verified, phone-approved, and cryptographically replayable.

### Two-Layer Product Flywheel
* **Layer 1 — Open-Source Core (`viaalink/reflow`, MIT):** `reflow-spec`, `reflow-ts`, `reflow-kt`, `reflow-py`, `reflow-go`, `reflow-mcp`, `reflow-triggers`. Drives developer adoption, zero-friction embedding, and community templates.
* **Layer 2 — Reflow Studio (Viaalink Suite):** Visual drag-and-drop DAG editor running `reflow-ts` directly in the browser, time-travel trace replay viewer, visual `mcp.json` connector browser, biometric **"Ask the Phone"** approvals via Viaalink Mobile, and zero-open-port **NATS mesh** execution across desktop GPU, office servers, NAS, and phone.

---

## 3. Staged Validation & Release Plan

1. **Stage 0 (Current — Private Review):** Review the private spec portal (`site/`), schemas, 42-case + 6-vector conformance suite, `@viaalink/reflow` (core + `/mcp` + `/triggers`), and sanitized public examples inside `viaalink/reflow`. Internal production playbooks stay strictly in their respective private service repositories.
2. **Stage 1 (Prove Inside First-Party Ops):** Adapt our internal security & operations daemon to execute its private active-response playbooks (multi-node service recovery, storage recovery, GPU-locked AI forensics, inline mobile/UI `ownerAnswer` approvals) via `@viaalink/reflow` and validate real operational improvement.
3. **Stage 2 (Cross-Project Adoption):** Adopt the extracted `com.viaalink.reflow` library inside the Android app (`fnv1a64` → RFC 8785 SHA-256 digest migration, optional `Host.trust`, trace `placement`/`shortfalls`/`locks`, secret redaction/re-binding, authenticated NATS MCP dispatch, shared conformance suite in Gradle CI) and wire `via` CLI before deciding public release timing.
4. **Stage 3 (Reflow Studio Expansion & Open-Source Launch):** Expand the visual **Reflow Studio** canvas + `reflow-go` edge sensor + public `viaalink/reflow` v1.0 launch.
