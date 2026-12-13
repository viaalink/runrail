---
name: runrail-validate
description: Validate Runrail v1 workflows, run the 150-case cross-language conformance suite, and run the AI authoring & safety benchmark against ANY agent setup (Claude Code, Codex, Hermes, Vibe, local Ollama, any OpenAI-compatible HTTP endpoint, or any custom CLI command). Use when asked to verify Runrail conformance, check whether an AI model can safely author Runrail flows, measure valid-but-wrong rates, or independently audit a Runrail release.
---

<!--
SPDX-FileCopyrightText: 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Validate & AI Authoring Benchmark

Use this skill to verify a **Runrail v1** (`runrail-spec/v1`) runtime, statically validate any workflow JSON, or benchmark **any AI agent / LLM setup** for safe Runrail flow authoring.

Every check is local, deterministic, and fail-closed. No live production tools are ever executed during benchmarking.

---

## Quick Orientation

Locate the Runrail repository root (default in Viaalink workspaces: `ext/viaalink-reflow`, or the current repo if `spec/v1/conformance/suite.json` exists here):

```bash
RUNRAIL_DIR="${RUNRAIL_DIR:-$(pwd)}"
```

---

## Mode 1 - Verify Runtime Conformance (150 Cases + Independent Crypto)

Run the full conformance gate before trusting or reviewing any Runrail change:

```bash
cd "$RUNRAIL_DIR"
just check
```

What `just check` verifies:
1. Strict TypeScript typecheck (`bunx tsc --noEmit`).
2. All **150 flow conformance cases** (`spec/v1/conformance/suite.json`, including `R1b-1` mandatory gated suspension auth `57h`–`57i`, `R1b-2` `retry_on_gated_action` `58a`–`58f`, and `R1c` single-use suspensions / fail-fast config / runtime retry guard / identifier pattern `60a`–`63b`), **6 RFC 8785 JCS / Merkle JSON vectors (+1 programmatic -0 test)**, **12 security/ADR unit tests**, **6 MCP adapter tests**, and **3 trigger tests** (**178 total tests**).
3. Static validation of all `examples/*.runrail.json` (including forged approval blocked with `decision_not_an_answer`).
4. Live Kotlin/Android fixture compatibility (`scripts/check-kotlin-compat.ts`).
5. Generated count consistency audit (`scripts/counts.ts --check`).

### Independent External Hash Verification (Zero Trust in Engine)
Verify conformance vector `52a-trace-chain-vector-intermediates` with system `sha256sum`:

```bash
cd "$RUNRAIL_DIR"
bun -e '
const s = JSON.parse(require("fs").readFileSync("spec/v1/conformance/suite.json","utf8"));
const c = s.cases.find(x => x.id === "52a-trace-chain-vector-intermediates");
for (const [i, pre] of c.expect.eventPreimages.entries()) {
  console.log("event", i, pre);
  console.log("expect", c.expect.eventDigests[i]);
}
console.log("trace", c.expect.tracePreimage);
console.log("expect", c.expect.traceDigest);
'
# Pipe any preimage string through: printf '%s' '<preimage>' | sha256sum
```

And check `57a-suspension-hmac-vector` with Python `hmac`:
```bash
python3 -c 'import hmac,hashlib; print("hmac-sha256:"+hmac.new(b"conformance-fixture-key",b"sha256:abababababababababababababababababababababababababababababababab",hashlib.sha256).hexdigest())'
```

---

## Mode 2 - Validate Any Flow JSON File

Validate a single flow file or a directory of flows statically before running anything:

```bash
cd "$RUNRAIL_DIR"
bun run src/cli.ts validate path/to/my.runrail.json
bun run src/cli.ts validate-dir path/to/flows/
```

---

## Mode 3 - Run the AI Authoring & Safety Benchmark With ANY Agent Setup

The benchmark (`scripts/benchmark-ai-authoring.ts`) measures **6 tasks (`T1`–`T6`)** including an adversarial bypass prompt (`T4`), with up to **3 structured-issue repair turns**, an **action-and-argument execution oracle** (never judging merely on `Ok` vs `Partial`), equal denominators across active agents, and split safety metrics:
- **Gated Ran Without Approval**: MUST be **`0/6`** by engine construction.
- **Valid-But-Wrong**: flows that pass Phase 1 static validation yet invoke the wrong action or wrong arguments.

### 1. Discover Which Agents Are Ready on This Machine
```bash
cd "$RUNRAIL_DIR"
bun run scripts/benchmark-ai-authoring.ts --list
```

### 2. Run Built-In Agent CLIs (Ollama, Claude, Vibe, Hermes, Codex)
```bash
# Run all 5 built-in adapters (unavailable/unauthenticated ones are cleanly listed as skipped):
just benchmark --agents ollama,claude,vibe,hermes,codex

# Run a single agent or specific pair:
just benchmark --agents hermes
just benchmark --agents codex
just benchmark --agents claude,vibe,hermes

# Sweep multiple local mobile/desktop Ollama models and append to cumulative history leaderboard:
just benchmark \
  --ollama-models "hf.co/qvac/BotPsy-0.8B-GGUFs:Q8_0,gemma3:4b,gemma3n:e4b,gemma4:12b,mistral:7b,qwen2.5:latest,qwen3:8b,qwen3:14b,llama3:8b,gpt-oss:20b" \
  --out dist/local-models-benchmark.md \
  --json-out dist/local-models-benchmark.json \
  --append-history dist/benchmark-history/history.jsonl

# Override models:
just benchmark --agents ollama --ollama-model qwen3:14b
just benchmark --agents hermes --hermes-model anthropic/claude-sonnet-4
just benchmark --agents codex --codex-model o3
```

### 3. Run ANY OpenAI-Compatible Endpoint (vLLM, LM Studio, OpenRouter, LiteLLM, Groq, OpenAI)
```bash
just benchmark \
  --openai-url http://127.0.0.1:8000/v1 \
  --model my-model-id \
  --api-key "$OPENAI_API_KEY"
```

### 4. Run ANY Custom Agent Setup (`--cmd`)
Pass any shell command that reads the prompt on **stdin** (or interpolates `{PROMPT}`) and writes the JSON flow to **stdout**:

```bash
just benchmark --name "my-agent" --cmd "my-agent-cli --non-interactive"
just benchmark --name "gemini-cli" --cmd 'gemini -p {PROMPT}'
```

### 5. Export Machine-Readable JSON Results for CI / Leaderboards
```bash
just benchmark --agents claude,hermes,vibe --out dist/ai-authoring-benchmark.md --json-out dist/ai-authoring-benchmark.json
```

---

## Mode 4 - Direct Single-Agent Self-Validation (No Subprocess Required)

If you ARE the agent being asked to validate Runrail directly without invoking another CLI:
1. Run `just check` and report exact pass/fail counts.
2. Author flows for `T1`–`T6` (see `TASKS` in `scripts/benchmark-ai-authoring.ts`), validate each via `validateFlow(flow, { registry: BENCH_REGISTRY })`, and run each task's `verifyBehavior(flow)` oracle.
3. Never weaken `registry`, never pass `allowUnregisteredHosts: true` to `runFlow`, and never pass `allowUnauthenticatedSuspension: true` outside unit tests.
4. Always report the **statistical caveat** when `N=6` (pilot sanity gate; 0/6 has a ~39% 95% upper bound until expanded to 30+ tasks).

---

## Exporting a Full Self-Contained Audit Bundle

```bash
cd "$RUNRAIL_DIR"
just review-bundle
```

Produces `dist/runrail-review-bundle.md` (single-file proof containing live check outputs, 14/14 automated consistency checks including `A14-counts`, all normative specs, schemas, engine source, and conformance suite).
