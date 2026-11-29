import { computeDocumentDigest } from "./digest.ts";
import type {
  Edge,
  ExecutionPlan,
  FlowBody,
  FlowDefinition,
  JsonValue,
  NodeDef,
  OpSpec,
  ValidationIssue,
  ValidationResult,
} from "./types.ts";

export interface ValidateOptions {
  registry?: Record<string, OpSpec>;
  subflows?: Record<string, FlowDefinition>;
  env?: Record<string, JsonValue>;
  standingGrants?: string[];
  /** Skip checking runtime env presence (e.g. static schema-only linting). */
  skipEnvCheck?: boolean;
}

const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function producerSchemaOf(node: NodeDef, registry?: Record<string, OpSpec>): string | undefined {
  if (node.type === "host") return registry?.[node.op]?.outputSchemaId;
  if (node.type === "param") return node.schemaId;
  if (node.type === "expr") return node.schemaId ?? "Any@1";
  if (node.type === "await") return node.schemaId;
  return undefined;
}

function validateBody(
  body: FlowBody,
  opts: ValidateOptions,
  issues: ValidationIssue[],
  prefix = "",
): Map<string, NodeDef> {
  const byId = new Map<string, NodeDef>();
  for (const node of body.nodes) {
    if (!NODE_ID_RE.test(node.id)) {
      issues.push({
        code: "invalid_node_id",
        nodeId: `${prefix}${node.id}`,
        message: `Node id '${node.id}' must match ${NODE_ID_RE.source}.`,
      });
    }
    if (byId.has(node.id)) {
      issues.push({
        code: "duplicate_node_id",
        nodeId: `${prefix}${node.id}`,
        message: `Duplicate node id '${node.id}'`,
      });
    } else {
      byId.set(node.id, node);
    }

    if (node.type === "repeat") {
      if (!Number.isInteger(node.maxTurns) || node.maxTurns < 1) {
        issues.push({
          code: "invalid_repeat_bound",
          nodeId: `${prefix}${node.id}`,
          message: `Repeat node '${node.id}' must declare integer maxTurns >= 1.`,
        });
      }
      validateBody(node.body, opts, issues, `${prefix}${node.id}.`);
    } else if (node.type === "forEach") {
      validateBody(node.body, opts, issues, `${prefix}${node.id}.`);
    } else if (node.type === "call" && opts.subflows && !opts.subflows[node.flowId]) {
      issues.push({
        code: "unknown_subflow",
        nodeId: `${prefix}${node.id}`,
        message: `Call node '${node.id}' references unknown subflow '${node.flowId}'.`,
      });
    } else if (node.type === "host" && opts.registry && !opts.registry[node.op]) {
      issues.push({
        code: "unknown_op",
        nodeId: `${prefix}${node.id}`,
        message: `Host node '${node.id}' references unregistered op '${node.op}'.`,
      });
    }
  }

  for (const target of body.targets) {
    if (!byId.has(target)) {
      issues.push({
        code: "unknown_target",
        nodeId: `${prefix}${target}`,
        message: `Target '${target}' does not exist in nodes.`,
      });
    }
  }

  // Validate edges & after references
  for (const edge of body.edges) {
    if (!byId.has(edge.from)) {
      issues.push({
        code: "unknown_node",
        edge,
        message: `Edge source '${edge.from}' does not exist.`,
      });
    }
    if (!byId.has(edge.to)) {
      issues.push({
        code: "unknown_node",
        edge,
        message: `Edge target '${edge.to}' does not exist.`,
      });
    }
  }

  for (const node of body.nodes) {
    for (const dep of node.after ?? []) {
      if (!byId.has(dep)) {
        issues.push({
          code: "unknown_node",
          nodeId: `${prefix}${node.id}`,
          message: `Node '${node.id}' declares after='${dep}', which does not exist.`,
        });
      }
    }
  }

  // Structural invariant: ownerAnswer & T2/T3 static trust enforcement
  const grants = new Set(opts.standingGrants ?? []);
  const incomingByTarget = new Map<string, Edge[]>();
  for (const edge of body.edges) {
    const list = incomingByTarget.get(edge.to) ?? [];
    list.push(edge);
    incomingByTarget.set(edge.to, list);
  }

  for (const node of body.nodes) {
    if (node.type !== "host") continue;
    const spec = opts.registry?.[node.op];
    const incoming = incomingByTarget.get(node.id) ?? [];
    const effectiveTrust = node.trust ?? spec?.trust ?? "T0";

    // Check explicit ownerAnswer ports from OpSpec
    const ownerPorts = new Set<string>(
      (spec?.ports ?? []).filter((p) => p.ownerAnswer).map((p) => p.name),
    );
    // Convention: port named 'approval' on T2/T3 is always treated as ownerAnswer
    if (effectiveTrust === "T2" || effectiveTrust === "T3") {
      ownerPorts.add("approval");
    }

    let hasValidOwnerAnswer = false;
    for (const edge of incoming) {
      const src = byId.get(edge.from);
      const pSpec = spec?.ports.find((p) => p.name === edge.toPort);
      if (spec && spec.ports.length > 0 && !pSpec) {
        issues.push({
          code: "unknown_port",
          nodeId: `${prefix}${node.id}`,
          edge,
          message: `Port '${edge.toPort}' is not declared on op '${node.op}'.`,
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
            code: "port_schema_mismatch",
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
            nodeId: `${prefix}${node.id}`,
            edge,
            message: `Port '${edge.toPort}' on '${node.id}' requires ownerAnswer=true (must originate from NodeDef.Await; found '${src?.type ?? "missing"}').`,
          });
        } else {
          hasValidOwnerAnswer = true;
        }
      }
    }

    if (
      (effectiveTrust === "T2" || effectiveTrust === "T3") &&
      !hasValidOwnerAnswer &&
      !grants.has(node.id) &&
      !grants.has(node.op)
    ) {
      // Only emit missing_owner_answer if we didn't already emit decision_not_an_answer for this node
      const alreadyForged = issues.some(
        (i) => i.code === "decision_not_an_answer" && i.nodeId === `${prefix}${node.id}`,
      );
      if (!alreadyForged) {
        issues.push({
          code: "missing_owner_answer",
          nodeId: `${prefix}${node.id}`,
          message: `Host node '${node.id}' (${effectiveTrust}) requires an await ownerAnswer edge or an explicit standing grant.`,
        });
      }
    }
  }

  return byId;
}

/**
 * Phase 1 (Static Validate) + Phase 2 (Demand-Driven Plan & Level Assignment).
 */
export function validateAndPlan(flow: FlowDefinition, opts: ValidateOptions = {}): ValidationResult {
  const issues: ValidationIssue[] = [];
  const byId = validateBody(flow, opts, issues);

  // Check env requirements
  if (!opts.skipEnvCheck && flow.env) {
    const provided = opts.env ?? {};
    for (const spec of flow.env) {
      const req = spec.required !== false;
      const hasVal = provided[spec.name] !== undefined || spec.default !== undefined;
      if (req && !hasVal) {
        issues.push({
          code: "missing_required_env",
          message: `Required env parameter '${spec.name}' (${spec.type}) was not provided.`,
        });
      }
    }
  }

  // Check deliver contract targets exist
  for (const d of flow.deliver ?? []) {
    if (!byId.has(d.node)) {
      issues.push({
        code: "unknown_deliver_node",
        nodeId: d.node,
        message: `Deliver contract references unknown node '${d.node}'.`,
      });
    }
  }

  // Build dependency adjacency across ALL nodes to detect any cycle statically
  const depsOf = new Map<string, Set<string>>();
  for (const node of flow.nodes) {
    depsOf.set(node.id, new Set(node.after ?? []));
  }
  for (const edge of flow.edges) {
    if (depsOf.has(edge.to) && byId.has(edge.from)) {
      depsOf.get(edge.to)!.add(edge.from);
    }
  }

  // Cycle detection via 3-color DFS across full graph
  const color = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): boolean => {
    color.set(id, 1);
    for (const dep of depsOf.get(id) ?? []) {
      const c = color.get(dep) ?? 0;
      if (c === 1) {
        issues.push({
          code: "cycle_detected",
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
    if ((color.get(node.id) ?? 0) === 0) {
      visit(node.id);
    }
  }

  if (issues.length > 0) {
    return { valid: false, issues };
  }

  // Phase 2: Demand-driven reachability backwards from targets + outputs + deliver nodes
  const demandRoots = new Set<string>([
    ...flow.targets,
    ...(flow.outputs ?? []),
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

  // Level-based topological ordering (Kahn's algorithm, deterministic tie-break by declaration order)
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
    documentDigest: computeDocumentDigest(flow),
    orderedNodeIds,
    levels,
    seqByNodeId,
    prunedNodeIds,
  };

  return { valid: true, issues: [], plan };
}
