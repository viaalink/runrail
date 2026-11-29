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
  /** Tools explicitly allowed to run without T2 approval even if readOnlyHint is absent. */
  allowAutoReadOnly?: string[];
  /** Force specific tools to T2/T3 regardless of MCP server hints. */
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

const MUTATING_VERBS =
  /(^|[._-])(create|delete|remove|drop|merge|update|write|set|put|post|patch|restart|kill|stop|exec|run|send|refund|deploy|publish|revoke|transfer|approve)($|[._-])/i;

/**
 * Classifies an MCP tool's default Reflow TrustTier safely:
 * - Explicit policy override wins.
 * - destructiveHint=true -> T2 (requires static ownerAnswer await gate!)
 * - readOnlyHint=true -> T0 (safe automatic probe)
 * - Otherwise inspects verb heuristics: mutating verbs -> T2, ambiguous -> T1.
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
  if (tool.annotations?.readOnlyHint === true) return "T0";
  if (MUTATING_VERBS.test(tool.name)) return "T2";
  return "T1";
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

    const inputs: PortSpec[] = Object.entries(props).map(([name, schema]) => ({
      name,
      schemaId: `${schema.type ?? "Any"}@1`,
      optional: !requiredSet.has(name),
    }));

    if (trust === "T2" || trust === "T3") {
      inputs.push({
        name: "approval",
        schemaId: "Approval@1",
        optional: false,
        ownerAnswer: true,
      });
    }

    descriptors[kind] = {
      kind,
      description: tool.description,
      trust,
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
 * so downstream Reflow `expr` nodes can read structured fields cleanly.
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

/**
 * Creates a generic `mcp.call` Reflow HostExecutor backed by a standard `mcp.json` config
 * (or custom transport callback for testing / NATS mesh forwarding).
 */
export function createMcpExecutor(
  config: McpConfigFile,
  transport?: (
    server: string,
    serverCfg: McpServerConfig,
    tool: string,
    args: Record<string, JsonValue>,
  ) => Promise<{ content?: Array<{ type?: string; text?: string }>; isError?: boolean }>,
): HostExecutor {
  return async ({ config: nodeCfg, inputs }) => {
    const server = String(nodeCfg.server ?? "");
    const tool = String(nodeCfg.tool ?? "");
    const serverCfg = config.mcpServers[server];
    if (!serverCfg) {
      throw new Error(`Unknown MCP server '${server}' in mcp.json`);
    }
    const { approval: _approval, ...toolInputs } = inputs;
    const mergedArgs: Record<string, JsonValue> = {
      ...((nodeCfg.arguments as Record<string, JsonValue>) ?? {}),
      ...toolInputs,
    };

    const raw = transport
      ? await transport(server, serverCfg, tool, mergedArgs)
      : serverCfg.url
        ? ((await callHttpMcp(
            serverCfg.url,
            "tools/call",
            { name: tool, arguments: mergedArgs },
            serverCfg.headers,
          )) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean })
        : (() => {
            throw new Error(
              `Server '${server}' uses stdio transport; supply a stdio transport adapter or Streamable HTTP url.`,
            );
          })();

    return wrapMcpCallResult(server, tool, raw) as unknown as JsonValue;
  };
}
