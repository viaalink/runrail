# Reflow Developer Guide & MCP Integration

This guide explains how to embed `@viaalink/reflow`, build reusable leaf Host Ops, connect 100+ / 1,000+ tools via standard `mcp.json`, replay production traces offline, and set honest expectations for open-source adopters.

---

## 1. 60-Second Quickstart

```ts
import { runFlow, replayFlow, validateAndPlan, type FlowDefinition } from "@viaalink/reflow";

const flow: FlowDefinition = {
  id: "demo.health-check",
  version: 1,
  nodes: [
    { type: "host", id: "probe", op: "http.probe", trust: "T0", config: { url: "https://viaal.ink" } },
    { type: "expr", id: "is_ok", inputs: ["p"], expr: { "==": [{ var: "p.status" }, 200] } },
  ],
  edges: [{ from: "probe", to: "is_ok", toPort: "p" }],
  targets: ["is_ok"],
  deliver: [{ node: "probe", expect: { "==": [{ var: "status" }, 200] }, because: "Endpoint must return 200" }],
};

// Phase 1 & 2: Static validation + demand-driven plan (zero side-effects)
const check = validateAndPlan(flow);
if (!check.valid) throw new Error(JSON.stringify(check.issues));

// Phase 3–6: Execute
const result = await runFlow(flow, {
  executors: {
    "http.probe": async ({ config }) => {
      const r = await fetch(String(config.url));
      return { status: r.status };
    },
  },
});

// Time-travel replay (never calls live HTTP; verifies byte-identical output digests!)
if (result.status === "Ok") {
  const replay = await replayFlow(flow, result.trace);
  console.log("Replay identical:", replay.digestMatch);
}
```

---

## 2. Writing Clean Building Blocks (Leaf Host Ops)

Keep every `HostExecutor` small, stateless, and focused strictly on its single capability:

* **Do:** Read typed `inputs` + `config`, call the underlying API/service/CLI, return JSON.
* **Don't:** Write retry loops (`retries` / `retryDelayMs` are handled by Reflow), don't manage mutex locks (`lock: "gpu"` is handled by Reflow), don't check approval flags in custom DB tables (`await` + `ownerAnswer` handles it), and don't manually scrub secrets from logs (`ParamType.Secret` auto-redacts traces).

---

## 3. Drop-In `mcp.json` Integration (`@viaalink/reflow/mcp`)

Why maintain 400 bespoke n8n connector packages when MCP provides one JSON-RPC 2.0 protocol (`tools/list` + `tools/call`)?

### Protocol Compatibility vs. Conformance (Be Explicit)
`mcp.call` gives Reflow **protocol compatibility** with any JSON-RPC 2.0 MCP server — it does **not** mean 1,000+ third-party MCP servers have been individually certified by Viaalink. What Reflow *does* guarantee is:
1. **Viaalink & ASD Internal Servers (tested first-party):**
   * **85 native Viaalink Device/Desktop MCP tools** (`McpHandler.TOOLS` in `ext/viaalink`)
   * **Office Viaalink MCP Hub** (`mcp-server.office.viaal.ink`), **ASD PMA**, **Hostinger**, **AFFiNE**, **SPATIA**, and allowlisted **`via.yaml` tasks**.
2. **Third-Party Vendor & Community MCP Servers (protocol-compatible):** GitHub, GitLab, Linear, Jira, Sentry, Grafana, Cloudflare, Postgres, Slack, Notion, Stripe, Playwright, Home Assistant, and any standard `stdio` / Streamable HTTP MCP server. Reflow validates inputs against each server's `tools/list` schema, enforces `T2 + ownerAnswer` on destructive tools, and wraps outputs in `McpResult@1`.

### Why MCP Inside Reflow Is Safer Than Raw MCP Agents
```ts
import { mcpToolsToOpSpecs, createMcpExecutor } from "@viaalink/reflow/mcp";

// 1. Auto-import MCP server's tools/list schemas into Reflow's static PortSpec registry
//    -> destructiveHint=true or mutating verbs automatically get trust="T2" + ownerAnswer=true!
const registry = mcpToolsToOpSpecs("github", githubToolsList);

// 2. Any flow trying to merge a PR without a real NodeDef.Await is statically blocked!
// 3. Wrap results into predictable McpResult@1 ({ ok, server, tool, content, json, isError })
const mcpExec = createMcpExecutor(mcpJsonConfig);
```

---

## 4. Security Checklist Before Multi-Device Mesh Exposure

1. **Always enforce `ownerAnswer` on T2/T3 ports:** Never grant `standingGrants` globally — scope standing grants strictly to explicit `(flowId, nodeId)` pairs after owner opt-in.
2. **Authenticate NATS MCP doors:** As documented in Viaalink's internal `mcp-access-control.md` audit, never dispatch NATS `mcp.request` subjects as an unauthenticated `"local"` caller. Require a signed key profile / capability token on every mesh hop.
3. **Allowlist `via.task` names:** `@viaalink/reflow/triggers` executes `via run <task>` using explicit `Bun.spawn` argv (never `sh -c`) and rejects any task not in `allowedTasks`.
4. **Never resume against mutated documents:** Reflow automatically enforces `suspension.documentDigest === plan.documentDigest` (`document_digest_mismatch`). Never bypass this check.

---

## 5. Honest Expectations for Open-Source Adopters

Be completely transparent in public docs:
* **Protocol compatibility ≠ zero-click OAuth:** Users still provide API keys / OAuth tokens per MCP server (stored cleanly via `ParamType.Secret` or Viaalink Desktop's OAuth UI).
* **MCP covers Actions & Reads, not Triggers:** Inbound webhooks, cron schedules, and SPATIA/NATS events live in `@viaalink/reflow/triggers` (`trigger: { on, match, cron }`).
* **Community MCP output schemas vary:** Inputs are strictly validated against `inputSchema`; text outputs are wrapped cleanly in `McpResult@1` (auto-parsing JSON into `.json` when valid).
* **Golden Flows matter most:** Always ship runnable, tested flows (`examples/`) so any developer experiences static validation, `decision_not_an_answer`, suspend/resume, and replay in under 60 seconds.
