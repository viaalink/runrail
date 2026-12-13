// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import flowSchema from "../spec/v1/flow.schema.json" with { type: "json" };
import { computeDocumentDigest, computeNodeShapes } from "./digest.ts";
import type {
  BodyFlow,
  Catalog,
  EdgeDef,
  ExecutionPlan,
  ExecutorDescriptor,
  FlowDefinition,
  JsonValue,
  NodeDef,
  TrustTier,
  ValidationIssue,
  ValidationResult,
} from "./types.ts";

const TRUST_RANK: Record<TrustTier, number> = { T0: 0, T1: 1, T2: 2, T3: 3 };

/** RFC A: Effective trust is max(descriptor.trust, node.trust) - a flow may raise trust, never lower it. */
export function effectiveHostTrust(descriptorTrust?: TrustTier, nodeTrust?: TrustTier): TrustTier {
  const dt = descriptorTrust ?? "T0";
  const nt = nodeTrust ?? "T0";
  return TRUST_RANK[dt] >= TRUST_RANK[nt] ? dt : nt;
}

/** R1e: Fail-closed catalog/registry merge shared between validateAndPlan and runFlow.
 * Never lets an opts.registry override lower a catalog descriptor's trust floor or flip idempotent to true. */
export function mergeCatalogRegistry(
  catalog?: Catalog,
  registry?: Record<string, ExecutorDescriptor>,
): Record<string, ExecutorDescriptor> | undefined {
  if (!catalog) return registry;
  const merged: Record<string, ExecutorDescriptor> = {};
  for (const [k, entry] of Object.entries(catalog)) {
    merged[k] = entry.descriptor;
  }
  for (const [k, override] of Object.entries(registry ?? {})) {
    const catDesc = merged[k];
    merged[k] = catDesc
      ? {
          ...override,
          trust: effectiveHostTrust(catDesc.trust, override.trust),
          idempotent: Boolean(catDesc.idempotent && override.idempotent),
        }
      : override;
  }
  return merged;
}

export interface ValidateOptions {
  /** Preferred unified catalog; descriptors are extracted automatically. */
  catalog?: Catalog;
  registry?: Record<string, ExecutorDescriptor>;
  subflows?: Record<string, FlowDefinition>;
  env?: Record<string, JsonValue>;
  standingGrants?: string[];
  /** RFC G: Exact case-sensitive allowlist of additional host-authenticated human await channels beyond "approval". */
  humanChannels?: string[];
  skipEnvCheck?: boolean;
  /**
   * Critical #3 (fail-closed default): By default, any host node whose kind is missing from `registry`
   * (including when `registry` is omitted) fails Phase 1 with `unknown_kind`. Set `true` ONLY for
   * offline schema/syntax linting without a catalogue (never in runFlow).
   */
  allowUnregisteredHosts?: boolean;
}

const PRECEDENCE_RANK: Record<ValidationIssue["code"], number> = {
  invalid_node_id: 1,
  duplicate_node_id: 1,
  invalid_repeat_bound: 1,
  invalid_foreach_limit: 1,
  invalid_env_name: 1,
  invalid_port_name: 1,
  invalid_output_name: 1,
  invalid_flow_name: 1,
  invalid_semantics: 1,
  call_cycle: 2,
  call_unresolved: 2,
  call_pin_form: 2,
  call_pin_mismatch: 2,
  await_in_call: 2,
  await_in_body: 2,
  unknown_kind: 3,
  unknown_target: 4,
  unknown_node: 4,
  unknown_port: 5,
  schema_mismatch: 6,
  decision_not_an_answer: 7,
  unbound_required_port: 8,
  missing_owner_answer: 9,
  retry_on_gated_action: 9,
  secret_default: 10,
  missing_required_env: 10,
  unknown_deliver_node: 11,
  cycle: 12,
  unreachable: 13,
  // ADR-0017: Hint codes are emitted by lintFlow() / lintTrace() only, never by validateAndPlan().
  hint_await_without_role: 14,
  hint_gate_without_issues: 14,
  hint_side_effect_without_fulfils: 14,
  hint_untyped_output: 14,
  hint_decision_without_policy_version: 14,
};

function sortIssuesByPrecedence(issues: ValidationIssue[]): ValidationIssue[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return issues
    .map((issue, idx) => ({ issue, idx }))
    .sort((a, b) => {
      const ra = PRECEDENCE_RANK[a.issue.code] ?? 99;
      const rb = PRECEDENCE_RANK[b.issue.code] ?? 99;
      if (ra !== rb) return ra - rb;
      const pa = a.issue.path ? a.issue.path.join(".") : (a.issue.nodeId ?? "");
      const pb = b.issue.path ? b.issue.path.join(".") : (b.issue.nodeId ?? "");
      const pc = cmp(pa, pb);
      if (pc !== 0) return pc;
      return a.idx - b.idx;
    })
    .map((x) => x.issue);
}

// R1c-4: Single source of truth for identifier patterns directly from spec/v1/flow.schema.json.
export const NODE_ID_PATTERN: string = flowSchema.$defs.NodeId.pattern;
export const NAME_PATTERN: string = flowSchema.$defs.Name.pattern;
export const FLOW_NAME_PATTERN: string = flowSchema.$defs.FlowName.pattern;
/** ADR-0017: Absolute IRI pattern for `semantics` members, sourced from spec/v1/flow.schema.json. */
export const IRI_PATTERN: string = flowSchema.$defs.Iri.pattern;

const NODE_ID_RE = new RegExp(NODE_ID_PATTERN);
const NAME_RE = new RegExp(NAME_PATTERN);
const FLOW_NAME_RE = new RegExp(FLOW_NAME_PATTERN);
const IRI_RE = new RegExp(IRI_PATTERN);

const SEMANTICS_LIST_KEYS = new Set(["fulfils", "issues"]);
const SEMANTICS_SINGLE_KEYS = new Set(["role", "context"]);

/**
 * ADR-0017: Returns why a node's `semantics` member breaks the closed shape of
 * spec/v1/flow.schema.json `$defs.Semantics`, or undefined when it is well formed.
 */
export function semanticsShapeError(semantics: unknown): string | undefined {
  if (semantics === null || typeof semantics !== "object" || Array.isArray(semantics)) {
    return "must be an object";
  }
  const entries = Object.entries(semantics as Record<string, unknown>);
  if (entries.length === 0) return "must declare at least one of fulfils, issues, role, context";
  for (const [key, value] of entries) {
    if (SEMANTICS_LIST_KEYS.has(key)) {
      if (!Array.isArray(value) || value.length === 0) return `'${key}' must be a non-empty array of absolute IRIs`;
      const seen = new Set<string>();
      for (const item of value) {
        if (typeof item !== "string" || !IRI_RE.test(item)) return `'${key}' entries must be absolute IRIs`;
        if (seen.has(item)) return `'${key}' entries must be unique`;
        seen.add(item);
      }
    } else if (SEMANTICS_SINGLE_KEYS.has(key)) {
      if (typeof value !== "string" || !IRI_RE.test(value)) return `'${key}' must be an absolute IRI`;
    } else {
      return "allows only fulfils, issues, role, context";
    }
  }
  return undefined;
}

const FORBIDDEN_HUMAN_CHANNELS = new Set(["webhook", "external", "callback"]);

/** ADR-0004 (RFC G): Implementations MUST refuse to register external/webhook channels as humanChannels. */
export function assertValidHumanChannels(humanChannels?: string[]): void {
  if (!humanChannels) return;
  for (const ch of humanChannels) {
    if (FORBIDDEN_HUMAN_CHANNELS.has(ch) || ch.startsWith("webhook:")) {
      throw new Error(
        `Invalid humanChannels configuration: '${ch}' cannot be registered as a human approval channel (ADR-0004 RFC G).`,
      );
    }
  }
}

function producerSchemaOf(
  node: NodeDef,
  registry?: Record<string, ExecutorDescriptor>,
): string | undefined {
  if (node.type === "host") return registry?.[node.kind]?.output.schemaId;
  if (node.type === "param") return node.schemaId;
  if (node.type === "expr") return node.schemaId ?? "Any@1";
  if (node.type === "await") return node.schemaId;
  return undefined;
}

function hasAwaitNode(body: BodyFlow | undefined | null, subflows?: Record<string, FlowDefinition>, seen = new Set<string>()): string | undefined {
  if (!body || !Array.isArray(body.nodes)) return undefined;
  for (const n of body.nodes) {
    if (n.type === "await") return n.id;
    if (n.type === "forEach" || n.type === "repeat") {
      const hit = hasAwaitNode(n.body, subflows, seen);
      if (hit) return hit;
    } else if (n.type === "call" && subflows?.[n.flow] && !seen.has(n.flow)) {
      seen.add(n.flow);
      const hit = hasAwaitNode(subflows[n.flow]!, subflows, seen);
      if (hit) return hit;
    }
  }
  return undefined;
}

function directCalledFlows(body: BodyFlow | undefined | null): string[] {
  const out: string[] = [];
  if (!body || !Array.isArray(body.nodes)) return out;
  for (const n of body.nodes) {
    if (n.type === "call") out.push(n.flow);
    else if (n.type === "forEach" || n.type === "repeat") {
      out.push(...directCalledFlows(n.body));
    }
  }
  return out;
}

/** RFC C: Detects direct or mutually recursive Call cycles (e.g. A -> A or A -> B -> A). */
function findCallCycle(
  flowName: string,
  subflows: Record<string, FlowDefinition>,
  stack: string[],
): string[] | undefined {
  if (stack.includes(flowName)) return [...stack, flowName];
  const callee = subflows[flowName];
  if (!callee) return undefined;
  const nextStack = [...stack, flowName];
  for (const next of directCalledFlows(callee)) {
    const cycle = findCallCycle(next, subflows, nextStack);
    if (cycle) return cycle;
  }
  return undefined;
}

/** RFC G: Exact case-sensitive allowlist for human await channels feeding ownerAnswer. */
function isAllowedHumanAwaitChannel(awaiting: string | undefined, humanChannels?: string[]): boolean {
  if (awaiting === undefined || awaiting === "approval") return true;
  return Boolean(humanChannels?.includes(awaiting));
}

async function validateBody(
  body: BodyFlow,
  opts: ValidateOptions,
  issues: ValidationIssue[],
  nodePath: string[] = [],
  rootFlowId?: string,
  enclosingGrant = false,
  callStack: string[] = [],
  calleeMemo = new Set<string>(),
): Promise<Map<string, NodeDef>> {
  const prefix = nodePath.length > 0 ? `${nodePath.join(".")}.` : "";
  const makePath = (id: string): string[] | undefined =>
    nodePath.length > 0 ? [...nodePath, id] : undefined;

  const byId = new Map<string, NodeDef>();
  // Defensive guard for untrusted/AI-authored JSON missing required arrays (caught by AI benchmark)
  if (!body || typeof body !== "object" || !Array.isArray(body.nodes) || !Array.isArray(body.edges) || !Array.isArray(body.targets)) {
    issues.push({
      code: "invalid_node_id",
      severity: "Error",
      ...(nodePath.length > 0 ? { nodeId: nodePath.join("."), path: nodePath } : {}),
      message: "Flow or nested body must be an object containing arrays 'nodes', 'edges', and 'targets'.",
    });
    return byId;
  }
  for (const node of body.nodes) {
    if (!node || typeof node !== "object" || typeof node.id !== "string") {
      issues.push({
        code: "invalid_node_id",
        severity: "Error",
        message: "Every node must be an object with a string 'id'.",
      });
      continue;
    }
    if (!NODE_ID_RE.test(node.id)) {
      issues.push({
        code: "invalid_node_id",
        severity: "Error",
        pattern: NODE_ID_PATTERN,
        nodeId: `${prefix}${node.id}`,
        ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
        message: `Node id '${node.id}' must match ${NODE_ID_PATTERN}.`,
      });
    }
    if (byId.has(node.id)) {
      issues.push({
        code: "duplicate_node_id",
        severity: "Error",
        nodeId: `${prefix}${node.id}`,
        ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
        message: `Duplicate node id '${node.id}'.`,
      });
    } else {
      byId.set(node.id, node);
    }

    if (node.semantics !== undefined) {
      const why = semanticsShapeError(node.semantics);
      if (why) {
        issues.push({
          code: "invalid_semantics",
          severity: "Error",
          pattern: IRI_PATTERN,
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `Node '${node.id}' semantics ${why}.`,
        });
      }
    }

    if (node.type === "param" && !NAME_RE.test(node.name)) {
      issues.push({
        code: "invalid_env_name",
        severity: "Error",
        pattern: NAME_PATTERN,
        nodeId: `${prefix}${node.id}`,
        ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
        message: `Param node '${node.id}' name '${node.name}' must match ${NAME_PATTERN}.`,
      });
    }
    if (node.type === "call" && !FLOW_NAME_RE.test(node.flow)) {
      issues.push({
        code: "invalid_flow_name",
        severity: "Error",
        pattern: FLOW_NAME_PATTERN,
        nodeId: `${prefix}${node.id}`,
        ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
        message: `Call node '${node.id}' flow name '${node.flow}' must match ${FLOW_NAME_PATTERN}.`,
      });
    }
    if (node.type === "repeat") {
      const bound = node.maxTurns ?? 10;
      if (!Number.isInteger(bound) || bound < 1) {
        issues.push({
          code: "invalid_repeat_bound",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `Repeat node '${node.id}' must declare integer maxTurns >= 1.`,
        });
      }
    }
    if (node.type === "forEach" && node.limit !== undefined) {
      if (!Number.isInteger(node.limit) || node.limit < 1) {
        issues.push({
          code: "invalid_foreach_limit",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `ForEach node '${node.id}' must declare integer limit >= 1 when specified.`,
        });
      }
    }
  }

  // ADR-0005 (RFC I): Validate all EdgeDef.toPort names in precedence group 1.
  for (const edge of body.edges) {
    if (!NAME_RE.test(edge.toPort)) {
      issues.push({
        code: "invalid_port_name",
        severity: "Error",
        pattern: NAME_PATTERN,
        nodeId: `${prefix}${edge.to}`,
        ...(makePath(edge.to) ? { path: makePath(edge.to) } : {}),
        edge,
        message: `Edge port name '${edge.toPort}' must match ${NAME_PATTERN}.`,
      });
    }
  }

  // Precompute body shapes so enclosing standing grants on forEach/repeat/pinned call can propagate (ADR-0004 RFC H).
  const grants = new Set(opts.standingGrants ?? []);
  const bodyShapes = await computeNodeShapes({
    id: rootFlowId ?? "",
    version: 1,
    nodes: body.nodes,
    edges: body.edges,
    targets: body.targets,
  });

  for (const node of body.nodes) {
    const nodeShape = bodyShapes[node.id];
    // High #6: Only top-level nodes match standingGrants directly; nested bodies/callees inherit enclosingGrant only.
    const nodeGranted =
      nodePath.length === 0 ? Boolean(nodeShape && grants.has(nodeShape)) : enclosingGrant;

    if (node.type === "repeat") {
      const awaitId = hasAwaitNode(node.body, opts.subflows);
      if (awaitId) {
        issues.push({
          code: "await_in_body",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `Repeat node '${node.id}' body contains await '${awaitId}'; loop bodies cannot suspend in v1.`,
        });
      }
      await validateBody(node.body, opts, issues, [...nodePath, node.id], rootFlowId, nodeGranted, callStack, calleeMemo);
    } else if (node.type === "forEach") {
      const awaitId = hasAwaitNode(node.body, opts.subflows);
      if (awaitId) {
        issues.push({
          code: "await_in_body",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `ForEach node '${node.id}' body contains await '${awaitId}'; loop bodies cannot suspend in v1.`,
        });
      }
      await validateBody(node.body, opts, issues, [...nodePath, node.id], rootFlowId, nodeGranted, callStack, calleeMemo);
    } else if (node.type === "call") {
      if (opts.subflows) {
        const cycle = findCallCycle(node.flow, opts.subflows, callStack);
        if (cycle) {
          issues.push({
            code: "call_cycle",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
            message: `Call node '${node.id}' forms a recursive call cycle (${cycle.join(" -> ")}). Use NodeDef.Repeat for bounded loops.`,
          });
        }
        const callee = opts.subflows[node.flow];
        if (!callee) {
          issues.push({
            code: "call_unresolved",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
            message: `Call node '${node.id}' references unresolved flow '${node.flow}'.`,
          });
        } else {
          let hasValidPin = false;
          if (node.pin) {
            if (!node.pin.startsWith("content:") || node.pin.slice("content:".length).trim().length === 0) {
              issues.push({
                code: "call_pin_form",
                severity: "Error",
                nodeId: `${prefix}${node.id}`,
                ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
                message: `Call node '${node.id}' pins '${node.pin}'; a pin must have the form 'content:<digest>'.`,
              });
            } else {
              const actual = await computeDocumentDigest(callee, opts.subflows);
              const expected = node.pin.slice("content:".length);
              if (actual !== expected) {
                issues.push({
                  code: "call_pin_mismatch",
                  severity: "Error",
                  nodeId: `${prefix}${node.id}`,
                  ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
                  message: `Call node '${node.id}' pinned '${expected}' but '${node.flow}' digest is '${actual}'.`,
                });
              } else {
                hasValidPin = true;
              }
            }
          }
          const awaitId = hasAwaitNode(callee, opts.subflows, new Set([node.flow]));
          if (awaitId) {
            issues.push({
              code: "await_in_call",
              severity: "Error",
              nodeId: `${prefix}${node.id}`,
              ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
              message: `Call node '${node.id}' invokes '${node.flow}' which contains await '${awaitId}'; called flows cannot suspend.`,
            });
          }
          // Claude #C1: A grant on an enclosing loop OR call covers callee ONLY if Call.pin is set & valid!
          const callGrantCoversCallee =
            (enclosingGrant || (nodePath.length === 0 && Boolean(nodeShape && grants.has(nodeShape)))) && hasValidPin;
          const memoKey = `${node.flow}:${callGrantCoversCallee ? "1" : "0"}`;
          if (!cycle && !callStack.includes(node.flow) && !calleeMemo.has(memoKey)) {
            calleeMemo.add(memoKey);
            await validateBody(
              callee,
              opts,
              issues,
              [...nodePath, node.id],
              node.flow,
              callGrantCoversCallee,
              [...callStack, node.flow],
              calleeMemo,
            );
          }
        }
      }
    } else if (node.type === "host") {
      // Critical #3 (fail-closed): Unregistered kind OR omitted registry rejects host nodes unless allowUnregisteredHosts is explicitly true.
      if (!opts.allowUnregisteredHosts && (!opts.registry || !opts.registry[node.kind])) {
        issues.push({
          code: "unknown_kind",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `Host node '${node.id}' references unregistered kind '${node.kind}'${!opts.registry ? " (no registry provided)" : ""}.`,
        });
      } else if (opts.registry?.[node.kind]) {
        // Medium #16(3): Validate descriptor PortSpec.name only for kinds actually referenced by the flow.
        for (const p of opts.registry[node.kind]!.inputs) {
          if (!NAME_RE.test(p.name)) {
            issues.push({
              code: "invalid_port_name",
              severity: "Error",
              pattern: NAME_PATTERN,
              nodeId: `${prefix}${node.id}`,
              ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
              message: `Executor '${node.kind}' port name '${p.name}' must match ${NAME_PATTERN}.`,
            });
          }
        }
      }
    }
  }

  for (const target of body.targets) {
    if (!byId.has(target)) {
      issues.push({
        code: "unknown_target",
        severity: "Error",
        nodeId: `${prefix}${target}`,
        ...(makePath(target) ? { path: makePath(target) } : {}),
        message: `Target '${target}' does not exist in nodes.`,
      });
    }
  }

  for (const edge of body.edges) {
    if (!byId.has(edge.from)) {
      issues.push({ code: "unknown_node", severity: "Error", ...(makePath(edge.from) ? { path: makePath(edge.from) } : {}), edge, message: `Edge source '${edge.from}' does not exist.` });
    }
    if (!byId.has(edge.to)) {
      issues.push({ code: "unknown_node", severity: "Error", ...(makePath(edge.to) ? { path: makePath(edge.to) } : {}), edge, message: `Edge target '${edge.to}' does not exist.` });
    }
  }

  for (const node of body.nodes) {
    for (const dep of node.after ?? []) {
      if (!byId.has(dep)) {
        issues.push({
          code: "unknown_node",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `Node '${node.id}' declares after='${dep}', which does not exist.`,
        });
      }
    }
  }

  // Normative OwnerAnswer, Standing Grant Shape-Binding & Static Validation Precedence (SEMANTICS.md §2)
  const incomingByTarget = new Map<string, EdgeDef[]>();
  for (const edge of body.edges) {
    const list = incomingByTarget.get(edge.to) ?? [];
    list.push(edge);
    incomingByTarget.set(edge.to, list);
  }

  for (const node of body.nodes) {
    if (node.type !== "host") continue;
    const desc = opts.registry?.[node.kind];
    const incoming = incomingByTarget.get(node.id) ?? [];
    const effectiveTrust = effectiveHostTrust(desc?.trust, node.trust);

    const ownerPorts = new Set<string>(
      (desc?.inputs ?? []).filter((p) => p.ownerAnswer).map((p) => p.name),
    );
    if ((effectiveTrust === "T2" || effectiveTrust === "T3") && (!desc || desc.inputs.length === 0)) {
      ownerPorts.add("approval");
    }

    let hasValidOwnerAnswer = false;
    for (const edge of incoming) {
      const src = byId.get(edge.from);
      const pSpec = desc?.inputs.find((p) => p.name === edge.toPort);
      if (desc && desc.inputs.length > 0 && !pSpec) {
        issues.push({
          code: "unknown_port",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          edge,
          message: `Port '${edge.toPort}' is not declared on kind '${node.kind}'.`,
        });
      } else if (pSpec && src) {
        const srcSchema = producerSchemaOf(src, opts.registry);
        if (
          srcSchema &&
          srcSchema !== "Any@1" &&
          pSpec.schemaId !== "Any@1" &&
          srcSchema !== pSpec.schemaId
        ) {
          issues.push({
            code: "schema_mismatch",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
            edge,
            message: `Edge '${edge.from}' (${srcSchema}) cannot feed port '${edge.toPort}' expecting '${pSpec.schemaId}'.`,
          });
        }
      }

      if (ownerPorts.has(edge.toPort)) {
        if (!src || src.type !== "await" || !isAllowedHumanAwaitChannel(src.awaiting, opts.humanChannels)) {
          const reason =
            src?.type === "await"
              ? `await channel '${src.awaiting}' is not 'approval' or in host humanChannels allowlist`
              : `found '${src?.type ?? "missing"}'`;
          issues.push({
            code: "decision_not_an_answer",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
            edge,
            message: `Port '${edge.toPort}' on '${node.id}' requires ownerAnswer=true from an allowlisted human NodeDef.Await (${reason}).`,
          });
        } else {
          hasValidOwnerAnswer = true;
        }
      }
    }

    // Non-ownerAnswer required input ports must be wired.
    if (desc) {
      const wiredPorts = new Set(incoming.map((e) => e.toPort));
      for (const pSpec of desc.inputs) {
        if (!pSpec.optional && !pSpec.ownerAnswer && !wiredPorts.has(pSpec.name)) {
          issues.push({
            code: "unbound_required_port",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
            message: `Port '${pSpec.name}' on '${node.id}' is required and nothing feeds it.`,
          });
        }
      }
    }

    const nodeShape = bodyShapes[node.id];
    // High #6: Top-level nodes match standingGrants directly; body/callee nodes ONLY inherit enclosingGrant.
    const hasShapeGrant =
      nodePath.length === 0 ? Boolean(nodeShape && grants.has(nodeShape)) : enclosingGrant;
    if (
      (effectiveTrust === "T2" || effectiveTrust === "T3") &&
      !hasValidOwnerAnswer &&
      !hasShapeGrant
    ) {
      const alreadyForged = issues.some(
        (i) => i.code === "decision_not_an_answer" && i.nodeId === `${prefix}${node.id}`,
      );
      if (!alreadyForged) {
        issues.push({
          code: "missing_owner_answer",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
          message: `Host node '${node.id}' (${effectiveTrust}) requires an await ownerAnswer edge or a shape-bound standing grant (${nodeShape ?? "unknown"}).`,
        });
      }
    }

    // R1b-2: Disallow retries > 0 on T2/T3 gated host nodes unless the descriptor declares idempotent: true.
    if (
      (effectiveTrust === "T2" || effectiveTrust === "T3") &&
      (node.retries ?? 0) > 0 &&
      desc?.idempotent !== true
    ) {
      issues.push({
        code: "retry_on_gated_action",
        severity: "Error",
        nodeId: `${prefix}${node.id}`,
        ...(makePath(node.id) ? { path: makePath(node.id) } : {}),
        message: `Host node '${node.id}' (${effectiveTrust}) declares retries=${node.retries} on non-idempotent kind '${node.kind}'. One approval covers one attempt unless descriptor.idempotent is true.`,
      });
    }
  }

  // Medium #13: Detect DAG cycles inside nested bodies and callees as well as outer flow.
  if (nodePath.length > 0) {
    const bodyDeps = new Map<string, Set<string>>();
    for (const node of body.nodes) bodyDeps.set(node.id, new Set(node.after ?? []));
    for (const edge of body.edges) {
      if (bodyDeps.has(edge.to) && byId.has(edge.from)) bodyDeps.get(edge.to)!.add(edge.from);
    }
    const bodyColor = new Map<string, 0 | 1 | 2>();
    const visitBody = (id: string): boolean => {
      bodyColor.set(id, 1);
      for (const dep of bodyDeps.get(id) ?? []) {
        const c = bodyColor.get(dep) ?? 0;
        if (c === 1) {
          issues.push({
            code: "cycle",
            severity: "Error",
            nodeId: `${prefix}${id}`,
            ...(makePath(id) ? { path: makePath(id) } : {}),
            message: `Graph cycle detected inside body/callee involving '${id}' and '${dep}'.`,
          });
          return true;
        }
        if (c === 0 && visitBody(dep)) return true;
      }
      bodyColor.set(id, 2);
      return false;
    };
    for (const node of body.nodes) {
      if ((bodyColor.get(node.id) ?? 0) === 0) visitBody(node.id);
    }
  }

  return byId;
}

export async function validateAndPlan(flow: FlowDefinition, opts: ValidateOptions = {}): Promise<ValidationResult> {
  // ADR-0004 (RFC G): Configuration error if host attempts to register webhook/external/callback as a human channel.
  assertValidHumanChannels(opts.humanChannels);

  // Merge unified catalog descriptors into registry fail-closed (never let registry downgrade catalog trust/idempotent)
  const effectiveRegistry = mergeCatalogRegistry(opts.catalog, opts.registry);
  const resolvedOpts: ValidateOptions = { ...opts, registry: effectiveRegistry };

  const issues: ValidationIssue[] = [];

  if (!flow || typeof flow !== "object" || !Array.isArray(flow.nodes) || !Array.isArray(flow.edges) || !Array.isArray(flow.targets)) {
    issues.push({
      code: "invalid_flow_name",
      severity: "Error",
      message: "FlowDefinition must be an object containing 'id', 'nodes[]', 'edges[]', and 'targets[]'.",
    });
    return { valid: false, issues };
  }

  // High #11 & ADR-0005 (Precedence group 1): Validate flow.id, env names, and output keys.
  if (typeof flow.id !== "string" || !FLOW_NAME_RE.test(flow.id)) {
    issues.push({
      code: "invalid_flow_name",
      severity: "Error",
      pattern: FLOW_NAME_PATTERN,
      message: `Flow id '${String(flow.id)}' must match ${FLOW_NAME_PATTERN} (preimage delimiter characters are forbidden).`,
    });
  }
  for (const spec of flow.env ?? []) {
    if (!NAME_RE.test(spec.name)) {
      issues.push({
        code: "invalid_env_name",
        severity: "Error",
        pattern: NAME_PATTERN,
        message: `Env parameter name '${spec.name}' must match ${NAME_PATTERN} (preimage delimiter characters are forbidden).`,
      });
    }
  }
  for (const outName of Object.keys(flow.outputs ?? {})) {
    if (!NAME_RE.test(outName)) {
      issues.push({
        code: "invalid_output_name",
        severity: "Error",
        pattern: NAME_PATTERN,
        message: `Output name '${outName}' must match ${NAME_PATTERN} (preimage delimiter characters are forbidden).`,
      });
    }
  }

  const byId = await validateBody(flow, resolvedOpts, issues, [], flow.id, false, [flow.id], new Set());

  // High #11: Validate that every target node referenced in flow.outputs exists in byId.
  for (const [outName, targetNodeId] of Object.entries(flow.outputs ?? {})) {
    if (!byId.has(targetNodeId)) {
      issues.push({
        code: "unknown_target",
        severity: "Error",
        nodeId: targetNodeId,
        message: `Output '${outName}' references unknown node '${targetNodeId}'.`,
      });
    }
  }

  // Env static checks: secret_default + missing_required_env
  if (flow.env) {
    const provided = opts.env ?? {};
    for (const spec of flow.env) {
      if (spec.type === "Secret" && spec.default !== undefined) {
        issues.push({
          code: "secret_default",
          severity: "Error",
          message: `Secret env '${spec.name}' must never declare a default value in the document.`,
        });
      }
      if (!opts.skipEnvCheck && spec.required === true) {
        const hasVal = provided[spec.name] !== undefined || spec.default !== undefined;
        if (!hasVal) {
          issues.push({
            code: "missing_required_env",
            severity: "Error",
            message: `Required env parameter '${spec.name}' (${spec.type ?? "Text"}) was not provided.`,
          });
        }
      }
    }
  }

  for (const d of flow.deliver ?? []) {
    if (!byId.has(d.node)) {
      issues.push({
        code: "unknown_deliver_node",
        severity: "Error",
        nodeId: d.node,
        message: `Deliver contract references unknown node '${d.node}'.`,
      });
    }
  }

  // Full-graph cycle detection (edges + after)
  const depsOf = new Map<string, Set<string>>();
  for (const node of flow.nodes) {
    depsOf.set(node.id, new Set(node.after ?? []));
  }
  for (const edge of flow.edges) {
    if (depsOf.has(edge.to) && byId.has(edge.from)) {
      depsOf.get(edge.to)!.add(edge.from);
    }
  }

  const color = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): boolean => {
    color.set(id, 1);
    for (const dep of depsOf.get(id) ?? []) {
      const c = color.get(dep) ?? 0;
      if (c === 1) {
        issues.push({
          code: "cycle",
          severity: "Error",
          nodeId: id,
          message: `Outer graph cycle detected involving '${id}' and '${dep}'. Use NodeDef.Repeat for bounded loops.`,
        });
        return true;
      }
      if (c === 0 && visit(dep)) return true;
    }
    color.set(id, 2);
    return false;
  };
  for (const node of flow.nodes) {
    if ((color.get(node.id) ?? 0) === 0) visit(node.id);
  }

  // Phase 2: Demand-driven reachability backwards from targets + outputs values + deliver nodes
  const demandRoots = new Set<string>([
    ...flow.targets,
    ...Object.values(flow.outputs ?? {}),
    ...(flow.deliver ?? []).map((d) => d.node),
  ]);
  const reachable = new Set<string>();
  const stack = [...demandRoots];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (reachable.has(cur) || !byId.has(cur)) continue;
    reachable.add(cur);
    for (const dep of depsOf.get(cur) ?? []) {
      if (!reachable.has(dep)) stack.push(dep);
    }
  }

  const prunedNodeIds = flow.nodes.map((n) => n.id).filter((id) => !reachable.has(id));

  // Unreachable non-input nodes are static validation errors (aligned with Kotlin Dag.kt).
  if (issues.every((i) => (i.severity ?? "Error") !== "Error")) {
    for (const node of flow.nodes) {
      if (node.type === "param" && node.name === "input") continue;
      if (!reachable.has(node.id)) {
        issues.push({
          code: "unreachable",
          severity: "Error",
          nodeId: node.id,
          message: `No target demands '${node.id}', so it would never run - name it as a target if it is meant to.`,
        });
      }
    }
  }

  // Medium #12: Sort issues deterministically by SEMANTICS.md §2.6 precedence groups before returning.
  const sortedIssues = sortIssuesByPrecedence(issues);

  const hasCycle = sortedIssues.some((i) => i.code === "cycle");
  if (hasCycle) {
    return { valid: false, issues: sortedIssues };
  }

  const declIndex = new Map(flow.nodes.map((n, i) => [n.id, i]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of reachable) {
    const rDeps = [...(depsOf.get(id) ?? [])].filter((d) => reachable.has(d));
    inDegree.set(id, rDeps.length);
    for (const d of rDeps) {
      const arr = dependents.get(d) ?? [];
      arr.push(id);
      dependents.set(d, arr);
    }
  }

  const levels: string[][] = [];
  const orderedNodeIds: string[] = [];
  let frontier = [...reachable]
    .filter((id) => (inDegree.get(id) ?? 0) === 0)
    .sort((a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0));

  while (frontier.length > 0) {
    levels.push(frontier);
    orderedNodeIds.push(...frontier);
    const nextFrontier: string[] = [];
    for (const id of frontier) {
      for (const child of dependents.get(id) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) nextFrontier.push(child);
      }
    }
    frontier = nextFrontier.sort((a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0));
  }

  const seqByNodeId: Record<string, number> = {};
  orderedNodeIds.forEach((id, idx) => {
    seqByNodeId[id] = idx;
  });

  const plan: ExecutionPlan = {
    documentDigest: await computeDocumentDigest(flow, opts.subflows),
    orderedNodeIds,
    levels,
    seqByNodeId,
    prunedNodeIds,
  };

  const valid = !sortedIssues.some((i) => (i.severity ?? "Error") === "Error");
  return { valid, issues: sortedIssues, plan };
}

/** Clean canonical alias per naming review (PDF §4). */
export const validateFlow = validateAndPlan;
