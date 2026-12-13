<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Developer Guide & MCP Integration

This guide explains how to embed `@viaalink/runrail`, build reusable leaf Host Ops, connect MCP tools safely with fail-closed per-tool trust kinds, replay production traces offline, and set honest expectations for adopters.

---

## 1. 60-Second Quickstart

```ts
import {
  runFlow,
  replayFlow,
  validateAndPlan,
  type ExecutorDescriptor,
  type FlowDefinition,
} from "@viaalink/runrail";

const registry: Record<string, ExecutorDescriptor> = {
  "probe.http": {
    kind: "probe.http",
    trust: "T0",
    inputs: [],
    output: { name: "out", schemaId: "Any@1" },
  },
};

const flow: FlowDefinition = {
  id: "demo.health-check",
  version: 1,
  nodes: [
    { type: "host", id: "probe", kind: "probe.http", config: { url: "https://viaalink.com" } },
    { type: "expr", id: "is_ok", inputs: ["p"], expr: { "==": [{ var: "p.status" }, 200] } },
  ],
  edges: [{ from: "probe", to: "is_ok", toPort: "p" }],
  targets: ["is_ok"],
  deliver: [{ node: "probe", expect: { "==": [{ var: "status" }, 200] }, because: "Endpoint must return 200" }],
};

// Phase 1 & 2: Static validation + demand-driven plan (fail-closed: registry is required for host nodes)
const check = validateAndPlan(flow, { registry });
if (!check.valid) throw new Error(JSON.stringify(check.issues));

// Phase 3–6: Execute
const result = await runFlow(flow, {
  registry,
  executors: {
    "probe.http": async ({ config, signal }) => {
      const r = await fetch(String(config["url"]), { signal });
      return { status: r.status };
    },
  },
});

// Offline deterministic replay (never calls live HTTP; verifies hash chain & untainted output digests)
if (result.status === "Ok") {
  const replay = await replayFlow(flow, result.trace, { registry });
  console.log("Replay verified:", replay.digestMatch, replay.outputsDigest);
}
```

---

## 2. Writing Clean Building Blocks (Leaf Host Ops)

Keep every `HostExecutor` small, stateless, and focused strictly on its single capability:

* **Do:** Read typed `inputs` + `config`, call the underlying API/service/CLI, return JSON. Never print secret inputs to `console.log` / stderr.
* **Don't:** Write retry loops (`retries` / fixed `retryDelayMs` are handled by Runrail), manage mutex locks (`lock: "gpu"` is handled by Runrail), or check approval flags in custom DB tables (`await` + `ownerAnswer` handles it).
* **Secret Redaction Scope (Important):** `ParamType.Secret` automatically substring-redacts Runrail's own `TraceRecord`, `Suspension`, and `RunResult.Failed.message` (including derived strings such as `"Bearer " + token` per RFC E / `ADR-0003`). It does **NOT** intercept arbitrary `console.log` statements or external library stdout/stderr inside your `HostExecutor`: keep executor logging secret-free.
* **`HostExecutionResult` Return-Value Envelope (Gotcha):** If a `HostExecutor` returns a plain JSON object containing `value` plus `extras` and/or `executor`: and **no other keys**: the engine treats that object as a `HostExecutionResult` metadata envelope (`{ value, extras?, executor? }`), not as the node's raw output value. **Practical consequence:** if an action's genuine domain output happens to be an object whose only keys are `{ value, extras }` or `{ value, executor }` (or all three), wrap it explicitly as `{ value: realOutput, extras: {} }` so Runrail preserves your object intact as `outcome.value`.

### Writing Contracts From Code (`protocol` + `flowable` + `defineFlow` + `checkContractDrift`)

Define reusable typed data contracts once with `protocol()`, wrap each step with `flowable()` (giving `run()` typed inputs and return checking, plus optional runtime `validate` guards), register them with `createCatalog([...])`, and wire the contract with `defineFlow()`. TypeScript catches misspelled kinds, wrong port names, schema mismatches, and forged `ownerAnswer` edges at compile time before `.validate()` runs. Commit `.toJson()` as `<name>.runrail.json` and enforce sync in CI with `checkContractDrift()`:

```ts
import { readFileSync } from "node:fs";
import {
  checkContractDrift,
  createCatalog,
  defineFlow,
  flowable,
  protocol,
} from "@viaalink/runrail";

const Url = protocol("Text@1").type<string>();
const Check = protocol("Check@1").type<{ ok: boolean; url: string }>();
const Approval = protocol("Approval@1", { ownerAnswer: true }).type<{ approved: boolean }>();
const Sent = protocol("Sent@1").type<{ sent: boolean; report: { ok: boolean; url: string } }>();

const siteCheck = flowable("site.check", {
  trust: "T0",
  inputs: { url: Url },
  output: Check,
  async run({ url }) {
    return { ok: false, url };
  },
});

const mailSend = flowable("mail.send", {
  trust: "T2",
  inputs: { report: Check, approval: Approval },
  output: Sent,
  async run({ report, approval }) {
    return { sent: Boolean(approval.approved), report };
  },
});

const catalog = createCatalog([siteCheck, mailSend]);

const built = defineFlow("site-alert", { catalog })
  .env("targetUrl", "Text", { required: true })
  .param("url", "targetUrl", Url)
  .host("check", "site.check", { trust: "T0", inputs: { url: "url" } })
  .await("ask_human", { protocol: Approval, awaiting: "approval", context: { report: "check" } })
  .host("notify", "mail.send", { trust: "T2", inputs: { report: "check", approval: "ask_human" } })
  .target("notify");

// 1. Validate in memory
const check = await built.validate({ skipEnvCheck: true });
if (!check.valid) throw new Error(JSON.stringify(check.issues));

// 2. Verify committed contract matches code in CI (re-emit built.toJson() when intentionally changed)
const committed = readFileSync("contracts/site-alert.runrail.json", "utf8");
const drift = await checkContractDrift(check.flow, committed);
if (!drift.inSync) throw new Error(drift.reason);
```

---

## 3. Fail-Closed `mcp.json` Integration (`@viaalink/runrail/mcp`)

Why maintain hundreds of bespoke connector packages when MCP provides one JSON-RPC 2.0 protocol (`tools/list` + `tools/call`)?

### Protocol Compatibility vs. Conformance (Be Explicit)
`@viaalink/runrail/mcp` gives Runrail **protocol compatibility** with standard JSON-RPC 2.0 MCP servers - it does **not** mean third-party MCP servers have been individually certified by Viaalink.

### Fail-Closed Trust Policy & Per-Tool Kinds (RFC A / `ADR-0001`)
Because the MCP specification treats third-party server tool annotations (`readOnlyHint`, `destructiveHint`) as **untrusted**:
1. **Default `T2` for all third-party MCP tools:** `classifyMcpToolTrust()` defaults EVERY MCP tool to **`T2`** (requiring a human `ownerAnswer`). A tool is classified `T0` ONLY if:
   * the owner explicitly sets `policy.forceTrust["server.tool"] = "T0"` or `policy.allowAutoReadOnly`, **OR**
   * `tool.annotations?.readOnlyHint === true` **AND** the server name is explicitly in `policy.trustedReadOnlyServers`.
2. **One executor `kind` per MCP tool (no dynamic `configExpr` tool selection):** Register each tool as its own kind (`mcp.<server>.<tool>`) using `mcpToolsToDescriptors()` + `createMcpToolExecutors()`. Server and tool names are bound statically in code so an AI-authored flow can never pass a mutating tool name via `config` or `configExpr` under a `T0` kind.

```ts
import { mcpToolsToDescriptors, createMcpToolExecutors } from "@viaalink/runrail/mcp";

// 1. Register each MCP tool as its own kind (mcp.github.list_issues, mcp.github.merge_pull_request).
//    Third-party servers default to T2; only allowlisted servers may use readOnlyHint -> T0.
const policy = { trustedReadOnlyServers: ["github"] };
const registry = mcpToolsToDescriptors("github", githubToolsList, policy);

// 2. Bind per-tool executors statically in code (ignores any config.tool override).
const executors = createMcpToolExecutors(mcpJsonConfig, "github", githubToolsList);

// 3. Any flow trying to merge a PR without a human NodeDef.Await is statically blocked!
```

---

## 4. Production Pattern: Multi-Channel Human `await`, Always-Record `deliver` & Ed25519 Trace Signing

Real-world approval flows (such as editorial publication consent paired with W3C ODRL 2.2 policies; see [`docs/ODRL-AND-SEMANTICS.md`](./ODRL-AND-SEMANTICS.md)) often involve **two different human parties** (for example, an internal editor and an external named person) and must guarantee that **every decision, including a refusal, is recorded**.

### A. Separating Internal vs. External Human Channels (`humanChannels`)
Declare distinct human `await` channels in your flow and allowlist them explicitly in `validateAndPlan` / `runFlow` / `resumeFlow` (`humanChannels: ["consent"]` alongside the built-in `"approval"` channel):
- Internal reviewer steps use `"awaiting": "approval"` and verify an authenticated internal operator session inside `authorizeResume`.
- External subject steps use `"awaiting": "consent"` and verify a short-lived guest session exchanged from a single-use signed link (placed in the URL `#fragment` so tokens never hit HTTP access logs).
- Keep API keys strictly on non-deciding draft/proposal routes; never let an API key or webhook resume a human `await`.

### B. Guaranteeing an Audit Record Even on Refusal (`ready` + `deliver`)
When a person says no (`{ approved: false }`), downstream `T2` actions settle as `Skipped:OwnerDenied` and never run. To ensure your audit recorder step still executes and writes down the refusal, wire an always-ready `T0` recorder node and bind a `deliver` contract to it:

```json
{
  "id": "record",
  "type": "host",
  "kind": "consent.record",
  "trust": "T0",
  "ready": { "==": [1, 1] }
}
```

```json
"deliver": [
  {
    "node": "record",
    "expect": { "==": [{ "var": "recorded" }, true] },
    "because": "Every outcome, including a refusal, is written down before anything is published."
  }
]
```

### C. Signing `traceDigest` With Ed25519 for Independent Offline Verification
Per [`spec/v1/SEMANTICS.md`](../spec/v1/SEMANTICS.md) §7, the Runrail engine never holds signing keys: an unsigned trace detects partial edits only. When a counterparty downloads a record to verify it later without trusting your server, sign `trace.traceDigest` in the host with **Ed25519** (`trace.signature = { alg: "Ed25519", keyId: "ed25519:<base64url-pubkey>", value: "<base64url-sig>" }`) and publish the public key at a well-known URL alongside your policy profile. Any third party can then verify the signature, check `verifyTrace(trace)`, and run `replayFlow(flow, trace, ...)` completely offline.

### D. Strict TypeScript Compatibility
`@viaalink/runrail` compiles cleanly with `strict: true`, `noUncheckedIndexedAccess: true`, and `noPropertyAccessFromIndexSignature: true`, so strict TypeScript repositories can import `@viaalink/runrail` directly without dynamic-import shims.

---

## 5. Security Checklist Before Multi-Device Mesh Exposure

1. **Bind `standingGrants` strictly to `shape(nodeId)` (RFC A / `ADR-0001`):** Never pass raw `nodeId` or `kind` names; Runrail requires recursive Merkle `shape(nodeId)` digests (`sha256:...`) so any change to node config or upstream wiring invalidates the grant automatically.
2. **Authenticate the `resume(answer)` channel (`SEMANTICS.md` §2.8):** Never expose `resume()` or a `flow_answer` tool to the AI agent being supervised. Bind `resume(answer)` exclusively to an authenticated human UI/mobile session.
3. **Never feed `ownerAnswer` from `awaiting: "webhook"`:** External webhooks are rejected statically with `decision_not_an_answer` (Case `45a`).
4. **Authenticate NATS MCP doors:** Require a signed key profile / capability token on every mesh hop; never dispatch remote `mcp.request` subjects as an unauthenticated `"local"` caller.
5. **Allowlist `via.task` names:** `@viaalink/runrail/triggers` executes `via run <task>` using explicit `Bun.spawn` argv (never `sh -c`) and rejects any task not in `allowedTasks`.
6. **Never bypass `documentDigest` checks on `resume()`:** Runrail automatically enforces `suspension.documentDigest === plan.documentDigest` (`document_digest_mismatch`), including `|secrets:` (RFC B) and `outputs`/`deliver` demand roots (RFC D).

---

## 6. Honest Expectations for Open-Source Adopters

* **Protocol compatibility ≠ zero-click OAuth:** Users still provide API keys / OAuth tokens per MCP server (stored via `ParamType.Secret`).
* **MCP covers Actions & Reads, not Triggers:** Inbound webhooks, cron schedules, and events live in `@viaalink/runrail/triggers` (`trigger: { on, match, cron }`).
* **Community MCP output schemas vary:** Inputs are validated against `inputSchema`; text outputs are wrapped in `McpResult@1` (auto-parsing JSON into `.json` when valid).
* **Runnable examples matter most:** Validate and inspect the flows under `examples/` directly against `spec/v1/conformance/suite.json`.
