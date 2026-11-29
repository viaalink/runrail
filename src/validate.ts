import { computeDocumentDigest } from "./digest.ts";
import type {
  BodyFlow,
  EdgeDef,
  ExecutionPlan,
  ExecutorDescriptor,
  FlowDefinition,
  JsonValue,
  NodeDef,
  ValidationIssue,
  ValidationResult,
} from "./types.ts";

export interface ValidateOptions {
  registry?: Record<string, ExecutorDescriptor>;
  subflows?: Record<string, FlowDefinition>;
  env?: Record<string, JsonValue>;
  standingGrants?: string[];
  skipEnvCheck?: boolean;
}

const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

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

function hasAwaitNode(body: BodyFlow, subflows?: Record<string, FlowDefinition>, seen = new Set<string>()): string | undefined {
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

function validateBody(
  body: BodyFlow,
  opts: ValidateOptions,
  issues: ValidationIssue[],
  prefix = "",
): Map<string, NodeDef> {
  const byId = new Map<string, NodeDef>();
  for (const node of body.nodes) {
    if (!NODE_ID_RE.test(node.id)) {
      issues.push({
        code: "invalid_node_id",
        severity: "Error",
        nodeId: `${prefix}${node.id}`,
        message: `Node id '${node.id}' must match ${NODE_ID_RE.source}.`,
      });
    }
    if (byId.has(node.id)) {
      issues.push({
        code: "duplicate_node_id",
        severity: "Error",
        nodeId: `${prefix}${node.id}`,
        message: `Duplicate node id '${node.id}'.`,
      });
    } else {
      byId.set(node.id, node);
    }

    if (node.type === "repeat") {
      const bound = node.maxTurns ?? 10;
      if (!Number.isInteger(bound) || bound < 1) {
        issues.push({
          code: "invalid_repeat_bound",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          message: `Repeat node '${node.id}' must declare integer maxTurns >= 1.`,
        });
      }
      validateBody(node.body, opts, issues, `${prefix}${node.id}.`);
    } else if (node.type === "forEach") {
      validateBody(node.body, opts, issues, `${prefix}${node.id}.`);
    } else if (node.type === "call") {
      if (opts.subflows) {
        const callee = opts.subflows[node.flow];
        if (!callee) {
          issues.push({
            code: "call_unresolved",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            message: `Call node '${node.id}' references unresolved flow '${node.flow}'.`,
          });
        } else {
          if (node.pin) {
            if (!node.pin.startsWith("content:") || node.pin.slice("content:".length).trim().length === 0) {
              issues.push({
                code: "call_pin_form",
                severity: "Error",
                nodeId: `${prefix}${node.id}`,
                message: `Call node '${node.id}' pins '${node.pin}'; a pin must have the form 'content:<digest>'.`,
              });
            } else {
              const actual = computeDocumentDigest(callee, opts.subflows);
              const expected = node.pin.slice("content:".length);
              if (actual !== expected) {
                issues.push({
                  code: "call_pin_mismatch",
                  severity: "Error",
                  nodeId: `${prefix}${node.id}`,
                  message: `Call node '${node.id}' pinned '${expected}' but '${node.flow}' digest is '${actual}'.`,
                });
              }
            }
          }
          const awaitId = hasAwaitNode(callee, opts.subflows, new Set([node.flow]));
          if (awaitId) {
            issues.push({
              code: "await_in_call",
              severity: "Error",
              nodeId: `${prefix}${node.id}`,
              message: `Call node '${node.id}' invokes '${node.flow}' which contains await '${awaitId}'; called flows cannot suspend.`,
            });
          }
        }
      }
    } else if (node.type === "host" && opts.registry && !opts.registry[node.kind]) {
      issues.push({
        code: "unknown_kind",
        severity: "Error",
        nodeId: `${prefix}${node.id}`,
        message: `Host node '${node.id}' references unregistered kind '${node.kind}'.`,
      });
    }
  }

  for (const target of body.targets) {
    if (!byId.has(target)) {
      issues.push({
        code: "unknown_target",
        severity: "Error",
        nodeId: `${prefix}${target}`,
        message: `Target '${target}' does not exist in nodes.`,
      });
    }
  }

  for (const edge of body.edges) {
    if (!byId.has(edge.from)) {
      issues.push({ code: "unknown_node", severity: "Error", edge, message: `Edge source '${edge.from}' does not exist.` });
    }
    if (!byId.has(edge.to)) {
      issues.push({ code: "unknown_node", severity: "Error", edge, message: `Edge target '${edge.to}' does not exist.` });
    }
  }

  for (const node of body.nodes) {
    for (const dep of node.after ?? []) {
      if (!byId.has(dep)) {
        issues.push({
          code: "unknown_node",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          message: `Node '${node.id}' declares after='${dep}', which does not exist.`,
        });
      }
    }
  }

  // Normative OwnerAnswer & Static Validation Precedence (SEMANTICS.md §2)
  const grants = new Set(opts.standingGrants ?? []);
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
    const effectiveTrust = node.trust ?? desc?.trust ?? "T0";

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
            edge,
            message: `Edge '${edge.from}' (${srcSchema}) cannot feed port '${edge.toPort}' expecting '${pSpec.schemaId}'.`,
          });
        }
      }

      if (ownerPorts.has(edge.toPort)) {
        if (!src || src.type !== "await") {
          issues.push({
            code: "decision_not_an_answer",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            edge,
            message: `Port '${edge.toPort}' on '${node.id}' requires ownerAnswer=true (must originate from NodeDef.Await; found '${src?.type ?? "missing"}').`,
          });
        } else {
          hasValidOwnerAnswer = true;
        }
      }
    }

    // Non-ownerAnswer required input ports must be wired (aligned with Kotlin Dag.kt unbound_required_port).
    if (desc) {
      const wiredPorts = new Set(incoming.map((e) => e.toPort));
      for (const pSpec of desc.inputs) {
        if (!pSpec.optional && !pSpec.ownerAnswer && !wiredPorts.has(pSpec.name)) {
          issues.push({
            code: "unbound_required_port",
            severity: "Error",
            nodeId: `${prefix}${node.id}`,
            message: `Port '${pSpec.name}' on '${node.id}' is required and nothing feeds it.`,
          });
        }
      }
    }

    if (
      (effectiveTrust === "T2" || effectiveTrust === "T3") &&
      !hasValidOwnerAnswer &&
      !grants.has(node.id) &&
      !grants.has(node.kind)
    ) {
      const alreadyForged = issues.some(
        (i) => i.code === "decision_not_an_answer" && i.nodeId === `${prefix}${node.id}`,
      );
      if (!alreadyForged) {
        issues.push({
          code: "missing_owner_answer",
          severity: "Error",
          nodeId: `${prefix}${node.id}`,
          message: `Host node '${node.id}' (${effectiveTrust}) requires an await ownerAnswer edge or an explicit standing grant.`,
        });
      }
    }
  }

  return byId;
}

export function validateAndPlan(flow: FlowDefinition, opts: ValidateOptions = {}): ValidationResult {
  const issues: ValidationIssue[] = [];
  const byId = validateBody(flow, opts, issues);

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
          message: `No target demands '${node.id}', so it would never run — name it as a target if it is meant to.`,
        });
      }
    }
  }

  const hasCycle = issues.some((i) => i.code === "cycle");
  if (hasCycle) {
    return { valid: false, issues };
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
    documentDigest: computeDocumentDigest(flow, opts.subflows),
    orderedNodeIds,
    levels,
    seqByNodeId,
    prunedNodeIds,
  };

  const valid = !issues.some((i) => (i.severity ?? "Error") === "Error");
  return { valid, issues, plan };
}
