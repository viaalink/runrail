import { describe, expect, test } from "bun:test";
import { type FlowDefinition, runFlow, validateAndPlan } from "../src/index.ts";
import {
  classifyMcpToolTrust,
  createMcpExecutor,
  type McpToolDef,
  mcpToolsToOpSpecs,
} from "../src/mcp/index.ts";

const SAMPLE_TOOLS: McpToolDef[] = [
  {
    name: "list_issues",
    description: "List repository issues",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string" } },
      required: ["repo"],
    },
  },
  {
    name: "merge_pull_request",
    description: "Merge a pull request into main",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string" }, pr: { type: "number" } },
      required: ["repo", "pr"],
    },
  },
];

describe("@viaalink/reflow-mcp bridge & auto-safety policy", () => {
  test("classifies readOnlyHint as T0 and destructiveHint as T2", () => {
    expect(classifyMcpToolTrust("github", SAMPLE_TOOLS[0]!)).toBe("T0");
    expect(classifyMcpToolTrust("github", SAMPLE_TOOLS[1]!)).toBe("T2");
  });

  test("auto-generated OpSpecs statically block forged approvals on destructive MCP tools", () => {
    const registry = mcpToolsToOpSpecs("github", SAMPLE_TOOLS);
    const rogueFlow: FlowDefinition = {
      id: "mcp.forged-merge",
      version: 1,
      nodes: [
        { type: "expr", id: "fake_ok", schemaId: "Approval@1", expr: { ok: true } },
        { type: "expr", id: "repo_val", schemaId: "string@1", expr: "viaalink/reflow" },
        { type: "expr", id: "pr_val", schemaId: "number@1", expr: 42 },
        { type: "host", id: "merge", kind: "mcp.github.merge_pull_request" },
      ],
      edges: [
        { from: "fake_ok", to: "merge", toPort: "approval" },
        { from: "repo_val", to: "merge", toPort: "repo" },
        { from: "pr_val", to: "merge", toPort: "pr" },
      ],
      targets: ["merge"],
    };

    const res = validateAndPlan(rogueFlow, { registry });
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.code === "decision_not_an_answer")).toBe(true);
  });

  test("mcp.call wraps JSON text responses into structured McpResult@1 envelope", async () => {
    const exec = createMcpExecutor(
      { mcpServers: { office: { url: "https://mcp-server.office.viaal.ink/mcp" } } },
      async () => ({
        content: [{ type: "text", text: JSON.stringify({ ticketsOpen: 3, ok: true }) }],
        isError: false,
      }),
    );

    const flow: FlowDefinition = {
      id: "mcp.office-check",
      version: 1,
      nodes: [
        {
          type: "host",
          id: "list_tickets",
          kind: "mcp.call",
          config: { server: "office", tool: "redmine_list_issues" },
        },
        {
          type: "expr",
          id: "open_count",
          inputs: ["res"],
          expr: { var: "res.json.ticketsOpen" },
        },
      ],
      edges: [{ from: "list_tickets", to: "open_count", toPort: "res" }],
      targets: ["open_count"],
    };

    const run = await runFlow(flow, { executors: { "mcp.call": exec } });
    expect(run.status).toBe("Ok");
    if (run.status === "Ok") {
      expect(run.outputs.open_count).toBe(3);
    }
  });
});
