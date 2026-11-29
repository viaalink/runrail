# Comparison Matrix & Roadmap to Reflow Studio

## 1. Landscape Comparison

| Capability | Reflow v1 (Viaalink) | n8n | Temporal | Windmill | Raw `via.yaml` |
|---|---|---|---|---|---|
| **Mobile + Desktop + Server + Browser** | **Yes** — 1 JSON spec, 4 runtimes (ts/kt/go/py) | No (Node server) | No (Cluster) | No (Server) | CLI hosts only |
| **Static validation before running** | **Yes** — ports, cycles, env, trust | No (fails mid-run) | Code compiler | Partial | Schema only |
| **Unforgeable human approval gate** | **Yes** — static `ownerAnswer` | No (bypassable) | Manual signal | Partial | No |
| **Local GPU / ASR serialization** | **Yes** — built-in `lock` + `needs` | No | Task queues | Worker tags | No |
| **Zero-DB durable suspend** | **Yes** — single JSON (`Suspension`) | Postgres/SQLite | Postgres/Cass. | Postgres | No |
| **Accounting conservation (`entered == left + dropped`)** | **Yes** — built into engine | No | No | No | No |
| **AI-safe flow authoring** | **Yes** — bounded `repeat`, JSONLogic only | Arbitrary JS nodes | Full code | Full scripts | Shell scripts |
| **Embeddable in commercial SaaS** | **Yes** — MIT core (~150 KB lib) | Restricted (SUL) | Heavy server | Heavy server | CLI only |
| **Connector ecosystem** | Native `mcp.call` (1,000+ MCPs) + `via.task` | 400+ bespoke | SDK code | Hub scripts | CLI tasks |
| **Edge / Sensor footprint** | **~15 MB** (Go) / **~150 KB** lib (TS) | 300–500 MB | 1+ GB cluster | 500+ MB | Tiny leaf |

---

## 2. Positioning vs. n8n (Reflow Studio)

> **n8n** is a cloud-era Node.js automation server. **Reflow Studio** is the local-first, AI-safe, multi-device automation studio where every workflow is statically verified, phone-approved, and cryptographically replayable.

### Two-Layer Product Flywheel
* **Layer 1 — Open-Source Core (`viaalink/reflow`, MIT):** `reflow-spec`, `reflow-ts`, `reflow-kt`, `reflow-py`, `reflow-go`, `reflow-mcp`, `reflow-triggers`. Drives developer adoption, zero-friction embedding, and community templates.
* **Layer 2 — Reflow Studio (Viaalink Suite):** Visual drag-and-drop DAG editor running `reflow-ts` directly in the browser, time-travel trace replay viewer, visual `mcp.json` connector browser, biometric **"Ask the Phone"** approvals via Viaalink Mobile, and zero-open-port **NATS mesh** execution across desktop GPU, office servers, NAS, and phone.

---

## 3. Staged Validation & Release Plan

1. **Stage 0 (Current — Private Review):** Review the private spec portal (`site/`), schemas, 16-fixture conformance suite, `reflow-ts`, `reflow-mcp`, `reflow-triggers`, and golden flows inside private repo `viaalink/reflow`.
2. **Stage 1 (Prove Inside SPATIA):** Adapt SPATIA to run active-response flows (`dkz-studio` & `nas-mount` self-heal, Brain 3 forensics under `lock="gpu"`, inline phone/UI `ownerAnswer` approvals) via `@viaalink/reflow` and validate real operational improvement.
3. **Stage 2 (Cross-Project Adoption):** Align `reflow-kt` (`+target`, `+trust` + conformance runner), close Door 4 NATS MCP auth (`mcp-access-control.md`), and wire `via` CLI + `asd-manager` before deciding public release timing.
4. **Stage 3 (Reflow Studio & Open-Source Launch):** Ship the visual **Reflow Studio** canvas + `reflow-go` edge sensor + public `viaalink/reflow` v1.0 launch.
