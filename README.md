# Reflow (`viaalink/reflow`)

**Pure, Replayable, Auditable Document Logic — the single source of automation truth for the Viaalink Suite and the foundation of Reflow Studio.**

> **Status:** Private Stage 0 technical review (`reflow-spec/v1`, `v1.0.0-alpha.1`, 2026-11-29). Review locally via `just spec-serve` (loopback `127.0.0.1:7390`, `noindex`) before adapting SPATIA.

---

## Why This Repository Exists

In both `reflow-py` and `reflow-kt`, the final section said the same thing:

> *"Neither engine is the real asset. **The contract is**, and it currently lives as prose in two READMEs."*

`viaalink/reflow` makes that contract executable and testable — packaged cleanly as **1 language-agnostic spec (`spec/v1/`) + 1 package per language** (with tree-shakeable subpath exports, never 4 separate packages per language):

| Module / Subpath | Status | Purpose |
|---|---|---|
| [`spec/v1/`](./spec/v1) (`@viaalink/reflow/spec/*`) | **Shipped (CI-verified)** | Canonical `flow`, `protocols`, `trace`, and `suspension` JSON Schemas + **42-case Conformance Suite + 6 RFC 8785 / Merkle vectors** |
| [`src/`](./src) (`@viaalink/reflow`) | **Shipped (CI-verified)** | Zero-dependency TypeScript/Bun/Browser engine (`validate`, `plan`, `run`, `suspend/resume`, `replay`, `Accounting`, `mermaid`, CLI) |
| [`src/mcp/`](./src/mcp) (`@viaalink/reflow/mcp`) | **Shipped (CI-verified)** | Drop-in `mcp.json` bridge (`mcp.call`), `tools/list` → `PortSpec` schema import, automatic `T2` + `ownerAnswer` safety policy |
| [`src/triggers/`](./src/triggers) (`@viaalink/reflow/triggers`) | **Shipped (CI-verified)** | Declarative `trigger: { on, match }` event router, cron matcher, and allowlisted zero-shell `via.task` executor |
| [`site/`](./site) | **Private Review (`127.0.0.1`)** | Stage 0 review portal, Interactive 3-Scenario Engine Simulator, and 5-page PDF booklet (`noindex`; requires SSO/auth if ever hosted remotely) |

> **Honest Scope & Kotlin Parity:** `reflow-ts`, `spec/v1`, `/mcp`, and `/triggers` are real, tested code today (**54 tests / 221 assertions passing**). The standalone Kotlin library (`com.viaalink.reflow`, PR #1) passes the full 42+6 suite in Gradle CI, while the embedded Android copy in `ext/viaalink` is **100% schema-compatible** and tracked for library adoption (`fnv1a64` → RFC 8785 `sha256` migration) in [`spec/v1/KOTLIN-COMPATIBILITY.md`](./spec/v1/KOTLIN-COMPATIBILITY.md). Cross-app mix-and-match, **`@viaalink/sdk`**, and **`reflow-go`** are Roadmap / Vision items.

---

## 60-Second Verification

```bash
bun install
just check        # Strict TypeScript check + 54 tests (42 conformance + 6 digest vectors + MCP + triggers) + 5 golden flows + Kotlin fixture check
just spec-bundle  # Generates dist/reflow-spec-review-bundle.md (+ commit-stamped copy) for parallel AI review
just spec-serve   # Opens the private Viaalink Spec & Interactive Mechanics Portal on http://127.0.0.1:7390
```

## Knowledge Transfer & Documentation

* [**Philosophy, Lineage & Developers**](./docs/PHILOSOPHY.md) — Pure, replayable document logic; `v0`→`v4` lineage (Kelvin R. Wuite, Max Sukhorukov, Alex Brechko); `reflow-py` vs `reflow-kt` vs `reflow-ts`; the Overhead Boundary Rule; Building Blocks; Accounting conservation (`entered == left + dropped`).
* [**Viaalink Ecosystem, Auditability, Sectors & `@viaalink/sdk`**](./docs/VIAALINK-ECOSYSTEM-AND-SDK.md) — Traceability vs. ordinary AI/MCP code; impact for patients (medical apps), clients & enterprise; how Reflow powers Viaalink apps (Mobile, Desktop, Social, SPATIA, healthcare/vertical apps, `via` fleet) and expands into cross-app mix-and-match + `@viaalink/sdk` device registration & distributed compute.
* [**Canonical Specification (`reflow-spec/v1`)**](./docs/SPEC.md) — The 6-phase lifecycle, all 7 node primitives paired 1:1 with `Flow.kt` and `flow.schema.json`, `Suspension`, `Trace`, and `deliver` contracts.
* [**Developer Guide & MCP Integration**](./docs/DEVELOPER-GUIDE.md) — Writing leaf Host Ops, dropping in `mcp.json`, automatic `T2` / `ownerAnswer` protection, time-travel replay debugging, closing unauthenticated doors, and honest caveats.
* [**Comparison & Reflow Studio Roadmap**](./docs/COMPARISON-AND-ROADMAP.md) — Reflow vs. n8n, Temporal, Windmill, and raw `via.yaml`, plus the roadmap to **Reflow Studio** and SPATIA integration.

## License

MIT — see [LICENSE](./LICENSE). Designed by Kelvin R. Wuite / Viaalink.
