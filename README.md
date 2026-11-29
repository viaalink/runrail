# Reflow (`viaalink/reflow`)

**Pure, Replayable, Auditable Document Logic — the single source of automation truth for the Viaalink Suite and the foundation of Reflow Studio.**

> **Status:** Private pre-release (`reflow-spec/v1`). Review the private visual spec & interactive simulator via `just spec-serve` before adapting SPATIA and other Viaalink products.

---

## Why This Repository Exists

In both `reflow-py` and `reflow-kt`, the final section said the same thing:

> *"Neither engine is the real asset. **The contract is**, and it currently lives as prose in two READMEs."*

`viaalink/reflow` makes that contract real, executable, and zero-weak-spot on Day 1 — packaged cleanly as **1 language-agnostic spec (`spec/v1/`) + 1 batteries-included package per language** (with tree-shakeable subpath exports, never 4 separate packages per language):

| Module / Subpath | Purpose | Weak Spot Eliminated |
|---|---|---|
| [`spec/v1/`](./spec/v1) (`@viaalink/reflow/spec/*`) | Canonical `flow`, `protocols`, `trace`, and `suspension` JSON Schemas + **16-fixture cross-language Conformance Suite** | Stops `reflow-ts`, `reflow-kt`, `reflow-py`, and `reflow-go` from ever drifting apart |
| [`src/`](./src) (`@viaalink/reflow`) | Zero-dependency TypeScript/Bun/Browser engine (`validate`, `plan`, `run`, `suspend/resume`, `replay`, `mermaid`, CLI) | Frees Reflow from being trapped inside one Android/Kotlin app; installable anywhere in 1 command |
| [`src/mcp/`](./src/mcp) (`@viaalink/reflow/mcp`) | Drop-in `mcp.json` bridge (`mcp.call`), auto `tools/list` → `PortSpec` schema sync, automatic `T2` + `ownerAnswer` safety enforcement | Instant compatibility with 1,000+ MCP servers + Viaalink's 85 native device tools without maintaining 400 connector packages |
| [`src/triggers/`](./src/triggers) (`@viaalink/reflow/triggers`) | Declarative `trigger: { on, match }` event router, cron matcher, webhook bridge, and allowlisted `via.task` leaf executor | Closes the trigger / live-ops ergonomics gap |
| [`site/`](./site) | Private Viaalink-branded Spec Portal (`viaalink.com/frameworks/reflow`), Interactive 3-Scenario Engine Simulator, and 5-page PDF Booklet | Instant 60-second visual "aha" experience & Reflow Studio preview |

---

## 60-Second Verification

```bash
bun install
just check        # Strict TypeScript check + 22 tests (16 conformance + MCP + triggers) + 5 golden flows
just spec-serve   # Opens the private Viaalink Spec & Interactive Mechanics Portal on http://127.0.0.1:7390
```

## Knowledge Transfer & Documentation

* [**Philosophy, Lineage & Developers**](./docs/PHILOSOPHY.md) — Pure, replayable document logic; `v0`→`v4` lineage (Kelvin R. Wuite, Max Sukhorukov, Alex Brechko); `reflow-py` vs `reflow-kt` vs `reflow-ts`; the Overhead Boundary Rule; Building Blocks; Accounting conservation (`entered == left + dropped`).
* [**Viaalink Ecosystem, Auditability, Sectors & `@viaalink/sdk`**](./docs/VIAALINK-ECOSYSTEM-AND-SDK.md) — Traceability vs. ordinary AI/MCP code; impact for patients (medical apps), clients & enterprise; how Reflow powers every Viaalink app (Mobile, Desktop, Social, SPATIA, Digitale Kraamzorg, `via` fleet) and expands into cross-app mix-and-match + `@viaalink/sdk` device registration & distributed compute.
* [**Canonical Specification (`reflow-spec/v1`)**](./docs/SPEC.md) — The 6-phase lifecycle, all 7 node primitives paired 1:1 with `Flow.kt` and `flow.schema.json`, `Suspension`, `Trace`, and `deliver` contracts.
* [**Developer Guide & MCP Integration**](./docs/DEVELOPER-GUIDE.md) — Writing leaf Host Ops, dropping in `mcp.json`, automatic `T2` / `ownerAnswer` protection, time-travel replay debugging, closing unauthenticated doors, and honest caveats.
* [**Comparison & Reflow Studio Roadmap**](./docs/COMPARISON-AND-ROADMAP.md) — Reflow vs. n8n, Temporal, Windmill, and raw `via.yaml`, plus the roadmap to **Reflow Studio** and SPATIA integration.

## License

MIT — see [LICENSE](./LICENSE). Designed by Kelvin R. Wuite / Viaalink.
