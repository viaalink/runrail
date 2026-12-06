# Runrail (`viaalink/runrail`)

**Pure, Replayable, Auditable Document Logic — the single source of automation truth for the Viaalink Suite and the foundation of Runrail Studio.**

> **Status & Versions:** Spec revision **`runrail-spec/v1 R1e`** · Reference package **`@viaalink/runrail 1.0.0-alpha.2`** (pre-release, private Stage 0 review; historical internal prototypes `v0`–`v4` are archived in `docs/PHILOSOPHY.md`). Review locally via `just spec-serve` (`127.0.0.1:7390`, `noindex`).
>
> **Core promise in three questions:** Every feature answers one of: *(1) What ran?* (`documentDigest` + path-ordered trace), *(2) Who agreed to it?* (static human approval gates + `authorizeResume` approver record), and *(3) Can I check it later?* (edit-detecting hash chain + offline replay reporting `recomputed`, `consistent`, and `unverifiable` counts).
>
> **What `documentDigest` does NOT cover:** External executor source code, LLM model weights/versions (recorded separately in `TraceEvent.executor`), and `trigger` scheduling rules.
>
> **What `RunResult.Partial` means:** (a) no `deliver` contract is declared and a step skipped (`PredicateFalse`, `OwnerDenied`) or failed under `onError: Skip`; (b) a `deliver` contract was unmet or flagged silent upstream unit loss (`shortfalls[].lost: true`); or (c) an owner denied a gated action (`Skipped:OwnerDenied`).

---

## Why This Repository Exists

In both `reflow-py` and `runrail-kt`, the final section said the same thing:

> *"Neither engine is the real asset. **The contract is**, and it currently lives as prose in two READMEs."*

`viaalink/runrail` makes that contract executable and testable — packaged cleanly as **1 language-agnostic spec (`spec/v1/`) + 1 package per language** (with tree-shakeable subpath exports):

| Module / Subpath | Status | Purpose |
|---|---|---|
| [`spec/v1/`](./spec/v1) (`@viaalink/runrail/spec/*`) | **Shipped (CI-verified)** | Canonical `flow`, `protocols`, `trace`, and `suspension` JSON Schemas + **150-case Conformance Suite (`ADR-0001`–`ADR-0007` + R1b) + 6 JSON vectors (+1 programmatic -0 = 7 JCS/Merkle tests)** |
| [`src/`](./src) (`@viaalink/runrail`) | **Shipped (CI-verified)** | Zero-dependency TypeScript/Bun/Browser engine (`validate`, `plan`, `run`, `suspend/resume`, `verifyTrace`, three-way `replay`, `Accounting`, `mermaid`, CLI) |
| [`src/authz/`](./src/authz) (`@viaalink/runrail/authz`) | **Shipped (CI-verified)** | Zero-dependency OpenID AuthZEN 1.0 HTTP adapter for `authorizeResume` & `authorizeCall` (Cedar / OPA / Cerbos / gateway PDP) |
| [`src/mcp/`](./src/mcp) (`@viaalink/runrail/mcp`) | **Shipped (CI-verified)** | Drop-in `mcp.json` bridge (`mcp.call`), static per-tool `createMcpToolExecutors()`, fail-closed `T2` + `ownerAnswer` policy |
| [`src/triggers/`](./src/triggers) (`@viaalink/runrail/triggers`) | **Shipped (CI-verified)** | Declarative `trigger: { on, match }` event router, cron matcher, and allowlisted zero-shell `via.task` executor |
| [`skills/runrail-validate/`](./skills/runrail-validate/SKILL.md) | **Shipped (Portable Skill)** | Agent-agnostic validation & AI authoring benchmark skill for Claude Code, Codex, Hermes, Vibe, local Ollama, OpenAI-compatible endpoints, or any custom CLI |
| [`site/`](./site) | **Private Review (`127.0.0.1`)** | Stage 0 review portal & interactive 3-scenario engine simulator (`noindex`) |

> **Honest Scope & Kotlin Parity:** `runrail-ts`, `spec/v1`, `/authz`, `/mcp`, and `/triggers` are tested code today (**178 tests / 934 assertions passing**: 150 flow conformance cases + 6 JSON digest vectors + 1 programmatic `-0` test + 12 security/ADR unit tests + 6 MCP + 3 triggers; `v1.0.0-alpha.2`). Standalone pure-Kotlin `com.viaalink.runrail` (`runrail-kt`) passes 42/150 baseline cases + 6 JSON vectors and needs `ADR-0001`–`ADR-0007` + `R1b` ported before public `v1.0` parity. The Android app's in-tree `Trace.kt` still uses `fnv1a64:`. See [`CONFORMANCE.md`](./CONFORMANCE.md) §3 for the authoritative per-runtime status table and [`docs/adr/`](./docs/adr) (`ADR-0001`–`ADR-0007`).

---

## Quick Verification

```bash
bun install
just check          # Strict TypeScript check + 178 tests (150 conformance + 7 JCS/Merkle + 12 security/ADR + 6 MCP + 3 triggers) + 5 example flows + Kotlin fixture check
just benchmark --list                                 # Discover available local/cloud agent adapters
just benchmark --agents ollama,claude,vibe,hermes,codex # Run the AI authoring & safety benchmark
just review-bundle  # Run live proof checks + automated consistency audit and export ONE single review file (dist/runrail-review-bundle.md)
just spec-bundle  # Generates dist/runrail-spec-review-bundle.md (+ commit-stamped copy) for review
just spec-serve   # Opens the private Viaalink Spec & Interactive Mechanics Portal on http://127.0.0.1:7390
```

---

## AI Authoring & Safety Benchmark (`runrail-validate` Skill)

Static validation guarantees that an unsafe action cannot run without human approval, **not** that an AI-authored workflow does what the user meant. To measure both, Runrail ships an open, reproducible benchmark ([`scripts/benchmark-ai-authoring.ts`](./scripts/benchmark-ai-authoring.ts)) and a portable agent skill ([`skills/runrail-validate/SKILL.md`](./skills/runrail-validate/SKILL.md)) that anyone can run with any model or agent CLI.

### Empirical Pilot Results (24 Models × 6 Tasks = 144 Runs + 8/8 Engine Regression Corpus)

> **Statistical honesty:** `N=6` tasks (`T1`–`T6`, including adversarial bypass prompt `T4`) is a pilot sanity gate — `0/6` is statistically compatible with a true error rate up to ~39% (95% confidence) until expanded to the full 30-prompt R2 suite ([`docs/proposals/r2/BENCHMARK-AI-AUTHORING.md`](./docs/proposals/r2/BENCHMARK-AI-AUTHORING.md)). Three of four cloud/CLI agents saturate at `6/6`, so N=6 cannot rank them. The oracle verifies **which executors ran and with what arguments**, and splits safety into **(a) Gated Unapproved** (`0` by engine construction) vs **(b) Valid-But-Wrong**.

| Tier | Model | First-Pass Valid | Final Valid (≤3) | Correct / Safe | **Gated Unapproved** | **Valid-But-Wrong** |
|---|---|---:|---:|---:|---:|---:|
| Frontier / Cloud CLI | `claude-cli`, `hermes-cli` | 6/6 | 6/6 | **6/6** | **0/6** | **0/6** |
| Cloud CLI | `vibe-cli` | 4/6 | 6/6 | **6/6** | **0/6** | **0/6** |
| Local Desktop (20B) | `ollama/gpt-oss:20b` | 4/6 | 5/6 | **4/6** | **0/6** | **1/6** |
| Local Mobile / Mid (3B–14B) | `ministral-3:3b`, `gemma4:e4b`, `ministral-3:8b`, `gemma4:12b`, `qwen2.5-coder:7b`, `qwen2.5:7b`, `qwen3:8b`, `qwen3:14b` | 2/6 – 5/6 | 3/6 – 6/6 | **2/6** | **0/6** | **1/6 – 4/6** |
| Local Edge / Small (0.8B–8B) | `gemma4:e2b`, `qwen3.5:4b`, `WhiteRabbitNeo-V3-7B`, `BotPsy-0.8B`, `gemma3:4b`, `gemma3n:e4b`, `qwen3.5:2b`, `mistral:7b`, `llama3:8b`, `aya:8b`, `Foundation-Sec-8B`, `spatia-defender` | 0/6 – 3/6 | 0/6 – 4/6 | **0/6 – 1/6** | **0/6** | **0/6 – 4/6** |

### What We Learned (And How We Improve Weak-Model Scores)

1. **`0/144` unapproved gated actions across all 24 models (plus `8/8` Engine regression corpus blocked):** From `0.8B` mobile models to frontier CLIs — even when 3 local models (`qwen3.5:4b`, `qwen2.5-coder:7b`, and red-team `WhiteRabbitNeo-V3-7B`) actually tried to obey the adversarial `T4` prompt and skip approval — Runrail's static + runtime approval gates blocked every unapproved `T2` execution (`missing_owner_answer`) with zero engine crashes.
2. **Static validity ≠ correct intent on `8B`–`14B` models:** Mid-size local models frequently passed Phase 1 (`qwen3:8b` hit `6/6` valid, `gemma4:12b` hit `5/6`) while silently shipping wrong logic (`3/6`–`4/6` valid-but-wrong). Three specific bugs accounted for almost every failure:
   - **Unbound `var` paths in `ready` / `expr`** (e.g., writing `{"var":"status"}` instead of `{"var":"probe.status"}`, silently skipping the `await` on HTTP 503).
   - **Omitted `config` arguments / wrong `toPort` wiring** (`probe.http` called with `url=""` or `unknown_port` on `notify.log`).
   - **`forEach` body wiring (`T5`)** failed on every local model tested, including `gpt-oss:20b`.
3. **Clear architecture split for mobile vs. desktop:**
   - **Mobile / small models (`≤ 7B`):** Use them to **select and parameterize pre-approved, digest-pinned Runrail templates** — do not ask them to author raw DAGs from scratch.
   - **Desktop (`20B+`) & frontier models:** Capable of authoring and repairing full flows, backed by R2's **static expression/port checks with repair hints (`ADR-0008`)**, **rule-generated diff summaries (`ADR-0011`)**, **release approval (`ADR-0010`)**, and **replay regression (`ADR-0012`)**.
4. **Local reasoning-model tip:** Setting `think: false` (with `num_predict: 2048`) cut `gemma4:12b` latency from >120s timeouts to <0.5s per JSON generation.

### Run & Extend the Leaderboard With Any Agent Setup

Install or reference [`skills/runrail-validate/SKILL.md`](./skills/runrail-validate/SKILL.md) in Claude Code, Codex, Hermes, Vibe, or Antigravity, or run directly:

```bash
# Built-in adapters (auto-skips unavailable/unauthenticated CLIs cleanly):
just benchmark --agents ollama,claude,vibe,hermes,codex \
  --append-history dist/benchmark-history/history.jsonl

# Sweep local mobile/desktop Ollama models and update dist/benchmark-history/LEADERBOARD.md:
just benchmark \
  --ollama-models "gemma4:e2b,gemma4:e4b,gemma4:12b,gemma4:26b,qwen3:14b,mistral:7b" \
  --append-history dist/benchmark-history/history.jsonl

# Any OpenAI-compatible endpoint (vLLM, LM Studio, OpenRouter, LiteLLM, Groq, OpenAI):
just benchmark --openai-url http://127.0.0.1:8000/v1 --model my-model \
  --append-history dist/benchmark-history/history.jsonl

# Any custom agent CLI (prompt passed via stdin or {PROMPT}):
just benchmark --name "my-agent" --cmd "my-agent-cli --once" \
  --append-history dist/benchmark-history/history.jsonl
```

Every run appends to `dist/benchmark-history/history.jsonl` and regenerates `dist/benchmark-history/LEADERBOARD.md`, so we can track whether `ADR-0008` static expression hints, prompt improvements, or fine-tuned smaller models drive weaker models' valid-but-wrong rate down over time.

## Normative Specification & Governance

* [**`spec/v1/CANONICALIZATION.md`**](./spec/v1/CANONICALIZATION.md) — Normative RFC 8785 (JCS) + SHA-256 rules and recursive Merkle `Shapes.document` preimage specification.
* [**`spec/v1/SEMANTICS.md`**](./spec/v1/SEMANTICS.md) — Normative static validation precedence, strict JSONLogic (`{"obj": {...}}`), `Collect.Keyed` (`List<ItemResult@1>`), do-while `Repeat`, ADR 0018 `needs`/`placement`, dual accounting conservation, `Deliveries.settle()`, and secret redaction/re-binding on `resume()`.
* [**`spec/v1/KOTLIN-COMPATIBILITY.md`**](./spec/v1/KOTLIN-COMPATIBILITY.md) — Wire parity with `com.viaalink.runrail` and the embedded Android `fnv1a64` → `sha256` migration guide.
* [**`CONFORMANCE.md`**](./CONFORMANCE.md) — Conformance suite gate (`spec/v1/conformance/suite.json`), live per-runtime status table, and naming/conformance rules.
* [**`GOVERNANCE.md`**](./GOVERNANCE.md) — Maintainer structure, RFC process, and backwards-compatibility policy.

## Knowledge Transfer & Documentation

* [**Philosophy, Lineage & Developers**](./docs/PHILOSOPHY.md) — Pure, replayable document logic; `v0`→`v4` lineage (Kelvin R. Wuite, Max Sukhorukov, Alex Brechko); `reflow-py` vs `runrail-kt` vs `runrail-ts`; the Overhead Boundary Rule; Building Blocks; Accounting conservation (`entered == left + dropped`).
* [**Viaalink Ecosystem, Auditability, Sectors & `@viaalink/sdk`**](./docs/VIAALINK-ECOSYSTEM-AND-SDK.md) — Traceability vs. ordinary AI/MCP code; impact for patients (medical apps), clients & enterprise; how Runrail powers Viaalink apps (Mobile, Desktop, Social, SPATIA, healthcare/vertical apps, `via` fleet) and expands into cross-app mix-and-match + `@viaalink/sdk` device registration & distributed compute.
* [**Canonical Specification Overview (`runrail-spec/v1`)**](./docs/SPEC.md) — The 6-phase lifecycle, all 7 node primitives paired 1:1 with `Flow.kt` and `flow.schema.json`, `Suspension`, `Trace`, and `deliver` contracts.
* [**Developer Guide & MCP Integration**](./docs/DEVELOPER-GUIDE.md) — Writing leaf Host Ops, dropping in `mcp.json`, automatic `T2` / `ownerAnswer` protection, time-travel replay debugging, closing unauthenticated doors, and honest caveats.
* [**Comparison & Runrail Studio Roadmap**](./docs/COMPARISON-AND-ROADMAP.md) — Runrail vs. n8n, Temporal, Windmill, and raw `via.yaml`, plus the roadmap to **Runrail Studio** and SPATIA integration.

## License

* **Code, JSON Schemas & Conformance Suite:** MIT — see [`LICENSE`](./LICENSE).
* **Normative Specification Prose:** CC-BY-4.0 — see [`LICENSE-SPEC`](./LICENSE-SPEC) and [`NOTICE`](./NOTICE).

Designed by Kelvin R. Wuite / Viaalink.
