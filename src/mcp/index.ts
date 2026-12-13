// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import type {
  ExecutorDescriptor,
  HostExecutor,
  JsonValue,
  PortSpec,
  TrustTier,
} from "../types.ts";

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpConfigFile {
  mcpServers: Record<string, McpServerConfig>;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
  annotations?: McpToolAnnotations;
}

export interface McpPolicyOptions {
  /**
   * Owner-allowlisted MCP server names whose `readOnlyHint: true` annotations may be
   * trusted to classify a tool as T0. Because the MCP spec treats third-party server
   * annotations as untrusted, every server NOT listed here defaults all tools to T2.
   */
  trustedReadOnlyServers?: string[];
  /** Specific `server.tool` keys explicitly allowlisted by the owner to run as T0. */
  allowAutoReadOnly?: string[];
  /** Force specific `server.tool` keys to a declared TrustTier regardless of hints. */
  forceTrust?: Record<string, TrustTier>;
}

export interface McpResultEnvelope {
  ok: boolean;
  server: string;
  tool: string;
  content: JsonValue;
  json: JsonValue | null;
  isError: boolean;
}

/**
 * Classifies an MCP tool's Runrail TrustTier with fail-closed defaults:
 * 1. Explicit `policy.forceTrust["server.tool"]` wins.
 * 2. Explicit `policy.allowAutoReadOnly` exact match ("server.tool") -> T0.
 * 3. `destructiveHint === true` -> T2 (always requires ownerAnswer).
 * 4. `readOnlyHint === true` ONLY produces T0 when `serverName` is in
 *    `policy.trustedReadOnlyServers` (owner allowlist).
 * 5. All other / untrusted third-party MCP tools default to T2 (fail closed).
 */
export function classifyMcpToolTrust(
  serverName: string,
  tool: McpToolDef,
  policy: McpPolicyOptions = {},
): TrustTier {
  const fullKey = `${serverName}.${tool.name}`;
  if (policy.forceTrust?.[fullKey]) return policy.forceTrust[fullKey]!;
  if (policy.allowAutoReadOnly?.includes(fullKey)) return "T0";
  if (tool.annotations?.destructiveHint === true) return "T2";
  if (
    tool.annotations?.readOnlyHint === true &&
    policy.trustedReadOnlyServers?.includes(serverName)
  ) {
    return "T0";
  }
  return "T2";
}

const MCP_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

function mapJsonSchemaTypeToRunrail(jsonType?: string): string {
  switch (jsonType) {
    case "string":
      return "Text@1";
    case "integer":
      return "Int@1";
    case "number":
      return "Number@1";
    case "boolean":
      return "Bool@1";
    case "array":
      return "List@1";
    case "object":
      return "Record@1";
    default:
      return "Any@1";
  }
}

/**
 * Converts an MCP server's `tools/list` output directly into Kotlin-compatible `ExecutorDescriptor`
 * entries so Phase 1 Static Validation checks tool names, required arguments, and `ownerAnswer`
 * gates before a single live tool call is made.
 */
export function mcpToolsToDescriptors(
  serverName: string,
  tools: McpToolDef[],
  policy: McpPolicyOptions = {},
): Record<string, ExecutorDescriptor> {
  const descriptors: Record<string, ExecutorDescriptor> = {};
  for (const tool of tools) {
    const kind = `mcp.${serverName}.${tool.name}`;
    const trust = classifyMcpToolTrust(serverName, tool, policy);
    const props = tool.inputSchema?.properties ?? {};
    const requiredSet = new Set(tool.inputSchema?.required ?? []);

    const inputs: PortSpec[] = [];
    for (const [name, schema] of Object.entries(props)) {
      if (!MCP_NAME_RE.test(name)) continue;
      inputs.push({
        name,
        schemaId: mapJsonSchemaTypeToRunrail(schema.type),
        optional: !requiredSet.has(name),
      });
    }

    if (trust === "T2" || trust === "T3") {
      inputs.push({
        name: "approval",
        schemaId: "Approval@1",
        optional: false,
        ownerAnswer: true,
      });
    }

    const idempotent =
      tool.annotations?.idempotentHint === true &&
      Boolean(policy.trustedReadOnlyServers?.includes(serverName));

    descriptors[kind] = {
      kind,
      description: tool.description,
      trust,
      ...(idempotent ? { idempotent: true } : {}),
      inputs,
      output: { name: "out", schemaId: "McpResult@1" },
    };
  }
  return descriptors;
}

/** Backwards-compatible alias */
export const mcpToolsToOpSpecs = mcpToolsToDescriptors;

/**
 * Wraps raw MCP `tools/call` output into a predictable `McpResult@1` envelope.
 * If the MCP server returns JSON text inside `content[0].text`, parses it safely into `.json`
 * so downstream Runrail `expr` nodes can read structured fields cleanly.
 */
export function wrapMcpCallResult(
  server: string,
  tool: string,
  raw: { content?: Array<{ type?: string; text?: string }>; isError?: boolean },
): McpResultEnvelope {
  const isError = Boolean(raw.isError);
  const items = raw.content ?? [];
  let parsedJson: JsonValue | null = null;
  if (items.length === 1 && typeof items[0]?.text === "string") {
    try {
      parsedJson = JSON.parse(items[0].text) as JsonValue;
    } catch {
      parsedJson = null;
    }
  }
  return {
    ok: !isError,
    server,
    tool,
    content: items as unknown as JsonValue,
    json: parsedJson,
    isError,
  };
}

/**
 * Calls a Streamable HTTP MCP endpoint via JSON-RPC 2.0 (`tools/list` or `tools/call`).
 */
export async function callHttpMcp(
  url: string,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status} calling ${method} on ${url}`);
  }
  const data = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (data.error) {
    throw new Error(`MCP RPC error ${data.error.code}: ${data.error.message}`);
  }
  return data.result;
}

export type McpTransportFn = (
  server: string,
  serverCfg: McpServerConfig,
  tool: string,
  args: Record<string, JsonValue>,
) => Promise<{ content?: Array<{ type?: string; text?: string }>; isError?: boolean }>;

async function invokeMcpTool(
  config: McpConfigFile,
  server: string,
  tool: string,
  args: Record<string, JsonValue>,
  transport?: McpTransportFn,
): Promise<JsonValue> {
  const serverCfg = config.mcpServers[server];
  if (!serverCfg) {
    throw new Error(`Unknown MCP server '${server}' in mcp.json`);
  }
  const raw = transport
    ? await transport(server, serverCfg, tool, args)
    : serverCfg.url
      ? ((await callHttpMcp(
          serverCfg.url,
          "tools/call",
          { name: tool, arguments: args },
          serverCfg.headers,
        )) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean })
      : (() => {
          throw new Error(
            `Server '${server}' uses stdio transport; supply a stdio transport adapter or Streamable HTTP url.`,
          );
        })();

  const wrapped = wrapMcpCallResult(server, tool, raw);
  if (wrapped.isError) {
    const errText =
      (raw.content ?? [])
        .map((c) => c.text ?? "")
        .filter(Boolean)
        .join(" ") || `MCP tool '${server}.${tool}' returned isError=true`;
    const err = new Error(errText) as Error & { code: string };
    err.code = "mcp_tool_error";
    throw err;
  }
  return wrapped as unknown as JsonValue;
}

/**
 * Recommended RFC A safe executor factory: registers ONE dedicated HostExecutor per
 * MCP tool (`mcp.<server>.<tool>`), binding server & tool statically in code so neither
 * `config` nor dynamic `configExpr` can switch the target tool at runtime.
 */
export function createMcpToolExecutors(
  config: McpConfigFile,
  serverName: string,
  tools: McpToolDef[],
  transport?: McpTransportFn,
): Record<string, HostExecutor> {
  const out: Record<string, HostExecutor> = {};
  for (const tool of tools) {
    const kind = `mcp.${serverName}.${tool.name}`;
    out[kind] = async ({ config: nodeCfg, inputs }) => {
      const { approval: _approval, ...toolInputs } = inputs;
      const mergedArgs: Record<string, JsonValue> = {
        ...((nodeCfg["arguments"] as Record<string, JsonValue>) ?? {}),
        ...toolInputs,
      };
      return invokeMcpTool(config, serverName, tool.name, mergedArgs, transport);
    };
  }
  return out;
}

/**
 * Legacy generic `mcp.call` Runrail HostExecutor backed by a standard `mcp.json` config.
 * Security note (RFC A): For static per-tool trust enforcement, prefer per-tool kinds via
 * `mcpToolsToDescriptors()` + `createMcpToolExecutors()` so `configExpr` cannot alter the tool.
 */
export function createMcpExecutor(
  config: McpConfigFile,
  transport?: McpTransportFn,
): HostExecutor {
  return async ({ node, config: nodeCfg, inputs }) => {
    // Medium #16: Prevent configExpr from dynamically overriding server or tool on generic mcp.call.
    if (node.configExpr && ("server" in node.configExpr || "tool" in node.configExpr)) {
      const err = new Error(
        `mcp.call node '${node.id}' forbids dynamic configExpr for 'server' or 'tool'; use static config or per-tool executors.`,
      ) as Error & { code: string };
      err.code = "mcp_dynamic_target_forbidden";
      throw err;
    }
    const staticCfg = node.config ?? {};
    const server = String(staticCfg["server"] ?? "");
    const tool = String(staticCfg["tool"] ?? "");
    const { approval: _approval, ...toolInputs } = inputs;
    const mergedArgs: Record<string, JsonValue> = {
      ...((nodeCfg["arguments"] as Record<string, JsonValue>) ?? {}),
      ...toolInputs,
    };
    return invokeMcpTool(config, server, tool, mergedArgs, transport);
  };
}
