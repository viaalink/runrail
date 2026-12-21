<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Comparison Matrix & Roadmap to Runrail Studio

## 1. Fair Landscape Comparison (Strengths & Trade-Offs)

Runrail is not trying to replace Temporal on massive cloud clusters or out-connector n8n on Day 1. Each tool excels in a different category *(landscape summary as of December 2026 - verify vendor licenses and architectures directly against current upstream docs)*:

| Tool | Where It Excels | Trade-Offs for Embeddable AI/MCP Flows |
|---|---|---|
| **Runrail v1 (`@viaalink/runrail`)** | **Zero-dependency embeddable AI-safe IR (~55 KB TS source, zero DB):** static pre-run validation, executor trust floor (`max(descriptor.trust, node.trust)`), run-level + opt-in per-hop `Accounting`, local hardware `lock`, offline deterministic replay, MIT license. | **Young ecosystem:** no visual canvas yet (**Runrail Studio** is roadmap), relies on MCP servers instead of native SaaS connectors, not built for 100k-worker distributed clusters. |
| **Temporal** | **Large-scale distributed workflows:** battle-tested multi-region backend, long-running multi-month durable code execution, mature multi-language SDK ecosystem. | Requires a dedicated Temporal server/backend; workflows are imperative code (harder to inspect/tune as static JSON data or embed directly inside desktop/mobile apps). |
| **n8n** | **Visual & connector maturity:** hundreds of turnkey SaaS integrations, polished drag-and-drop canvas, large template library and community. | Separate Node.js server + database; source-available licensing limits commercial white-label embedding; arbitrary JS `Code` nodes weaken static AI-safety invariants. |
| **Windmill** | **Developer-speed internal tooling:** fast multi-language scripts (TS/Py/Go/Bash), worker pools, auto-generated internal UIs, strong self-hosted ergonomics. | Server + Postgres architecture; arbitrary script execution prioritizes flexibility over static approval/loop invariants. |
| **Raw `via.yaml`** | **Zero-ceremony leaf task runner:** concise declarative local/SSH CLI commands and service orchestration. | Intentionally has no DAG state machine, no `Suspension`, no human approval gates, and no cryptographic trace replay - best kept as Runrail's **leaf executor (`via.task`)**. |
| **W3C ODRL 2.1 / 2.2** | **Rights & usage policy language:** standardized RDF/OWL ontology and deontic rules (`Permission`, `Prohibition`, `Duty`, `Constraint`) for European Data Spaces and cross-organization agreements. | Policy expression layer rather than a workflow execution engine or audit trace format; plugs cleanly behind Runrail's AuthZEN `authorizeCall` / `authorizeResume` hooks (see [`docs/ODRL-AND-SEMANTICS.md`](./ODRL-AND-SEMANTICS.md)). |

### When NOT to Use Runrail
* Don't use Runrail for ordinary 15-line pure application functions (overhead without value).
* Don't use Runrail if you need 100,000+ concurrent cloud workers coordinated across availability zones (use **Temporal**).
* Don't use Runrail today if you need a polished visual editor with hundreds of turnkey OAuth connectors out of the box (use **n8n** until **Runrail Studio** matures).

---

## 2. Positioning vs. n8n (Runrail Studio)

> **n8n** is a server-based automation platform. **Runrail Studio** *(roadmap)* is planned as a local-first, AI-safe, multi-device automation studio where every workflow is statically verified, human-approved, and cryptographically replayable.

### Two-Layer Product Flywheel
* **Layer 1 - Open-Source Core (`viaalink/runrail`, MIT code / CC-BY-4.0 spec):**
  * **Shipped (pre-release):** `runrail-spec/v1 R1e`, `runrail-ts` (150/150 flow cases + 7/7 JCS/Merkle + 30/30 ADR-0016/0017 + 6/6 ADR-0018), browser-safe WebCrypto core, fluent typed `defineFlow()` builder + `checkContractDrift()`, `@viaalink/runrail/authz`, `@viaalink/runrail/mcp`, `@viaalink/runrail/triggers`, and standalone `runrail-kt` (`com.viaalink.runrail`, **150/150 flow cases + 7/7 JCS/Merkle + 30/30 ADR-0016/0017 + 6/6 ADR-0018 + `RunrailDsl`** passing byte-identically).
  * **In progress / planned:** `runrail-py` (in progress, PR review), **NLgov AuthZEN alignment + Logius Authorization Decision Log (ADL) trace projection** (for Dutch healthcare and government audit compatibility alongside W3C PROV), `runrail-go` (planned - not yet implemented), and a project-aware **Typed Catalog Engine + Runrail Tools for VS Code** (following the same DX pattern Viaalink shipped in `Viaalink.vscode-caddy-tools` for `@viaalink/caddy-api-client`: indexing your codebase's own flowables so the editor autocompletes catalog kinds, input/output ports, schemas, and trust tiers as you extend your code, with live Phase 1 quick fixes and side-by-side Mermaid/DAG preview).
* **Layer 2 - Runrail Studio (Roadmap, Viaalink Suite):** Visual drag-and-drop DAG editor running `runrail-ts` in the browser, time-travel trace replay viewer, visual `mcp.json` connector browser, authenticated mobile approvals, and zero-open-port **NATS mesh** execution.

---

## 3. Staged Validation & Release Plan

1. **Stage 0 (Current - Private Review & Pre-Freeze Hardening):** Complete RFC A–M (`ADR-0001`–`ADR-0007`) and pre-freeze security hardening (`R1b`–`R1e`), verify 150 flow conformance cases + 6 JSON digest vectors + programmatic JCS `-0` + security/ADR/MCP/trigger suites (`178 tests`) via `just review-bundle`, and keep internal production playbooks strictly in their respective private service repositories.
2. **Stage 1 (First-Party Production Proof):** Run Viaalink's internal active-response playbooks and Digitale Kraamzorg's W3C ODRL 2.2 publication-consent flows via `@viaalink/runrail`, and benchmark real LLM flow authoring & self-repair before freezing public `v1.0`.
3. **Stage 2 (Kotlin & Android Parity):** Standalone `com.viaalink.runrail` (`viaalink/runrail-kt` `cbb5ced`) is now at **150/150** + `ADR-0016`..`ADR-0018` parity. Remaining Stage 2 work: migrate the Android app's in-tree `Trace.kt` from `fnv1a64:` onto conformant `com.viaalink.runrail` (`sha256:`, `Host.trust`, `placement`/`shortfalls`/`locks`, secret redaction/re-binding), and wire `via` CLI.
4. **Stage 3 (Public `v1.0` Launch & Runrail Studio):** Publish `viaalink/runrail` publicly with public CI conformance register, build **Runrail Studio**, and evaluate `runrail-go` for lightweight edge sensors.
