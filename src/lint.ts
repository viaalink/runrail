// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import type {
  BodyFlow,
  Catalog,
  ExecutorDescriptor,
  FlowDefinition,
  NodeDef,
  TraceRecord,
  ValidationIssue,
} from "./types.ts";
import { effectiveHostTrust, mergeCatalogRegistry } from "./validate.ts";

/**
 * ADR-0017: Lint hints. Pure and synchronous. Every issue has severity `Hint`; a
 * hint never makes a flow invalid and never changes what the engine does. Rule
 * definitions are normative in spec/v1/LINT.md.
 */
export interface LintOptions {
  catalog?: Catalog;
  registry?: Record<string, ExecutorDescriptor>;
  /** Same allowlist as ValidateOptions.humanChannels (ADR-0004 RFC G). */
  humanChannels?: string[];
}

const ANY_SCHEMA = "Any@1";

function isHumanChannel(awaiting: string | undefined, humanChannels?: string[]): boolean {
  if (awaiting === undefined || awaiting === "approval") return true;
  return Boolean(humanChannels?.includes(awaiting));
}

function lintBody(
  body: BodyFlow,
  registry: Record<string, ExecutorDescriptor> | undefined,
  humanChannels: string[] | undefined,
  nodePath: string[],
  out: ValidationIssue[],
): void {
  if (!body || !Array.isArray(body.nodes)) return;
  const edges = Array.isArray(body.edges) ? body.edges : [];
  const feedsLaterStep = new Set(edges.map((e) => e.from));
  const prefix = nodePath.length > 0 ? `${nodePath.join(".")}.` : "";

  for (const node of body.nodes as NodeDef[]) {
    if (!node || typeof node !== "object" || typeof node.id !== "string") continue;
    const where = {
      nodeId: `${prefix}${node.id}`,
      ...(nodePath.length > 0 ? { path: [...nodePath, node.id] } : {}),
    };
    const semantics = node.semantics;

    if (node.type === "await" && isHumanChannel(node.awaiting, humanChannels) && semantics?.role === undefined) {
      out.push({
        code: "hint_await_without_role",
        severity: "Hint",
        ...where,
        message: `Await '${node.id}' is answered by a person; semantics.role can say in which capacity.`,
        hint: { action: "add_semantics", member: "role" },
      });
    }

    if (node.type === "host") {
      const trust = effectiveHostTrust(registry?.[node.kind]?.trust, node.trust);
      if (trust === "T2" || trust === "T3") {
        if (feedsLaterStep.has(node.id) && semantics?.issues === undefined) {
          out.push({
            code: "hint_gate_without_issues",
            severity: "Hint",
            ...where,
            message: `Gated step '${node.id}' (${trust}) hands its output to a later step; semantics.issues can say what kind of document that is.`,
            hint: { action: "add_semantics", member: "issues" },
          });
        }
        if (semantics?.fulfils === undefined) {
          out.push({
            code: "hint_side_effect_without_fulfils",
            severity: "Hint",
            ...where,
            message: `Gated step '${node.id}' (${trust}) acts on the outside world; semantics.fulfils can say which duty it discharges.`,
            hint: { action: "add_semantics", member: "fulfils" },
          });
        }
      }
    }

    if (
      (node.type === "expr" && (node.schemaId === undefined || node.schemaId === ANY_SCHEMA)) ||
      ((node.type === "param" || node.type === "await") && node.schemaId === ANY_SCHEMA)
    ) {
      out.push({
        code: "hint_untyped_output",
        severity: "Hint",
        ...where,
        message: `Node '${node.id}' produces ${ANY_SCHEMA}; a named schemaId lets edges be checked and readers know what flows here.`,
        hint: { action: "use_schema", member: "schemaId" },
      });
    }

    if (node.type === "forEach" || node.type === "repeat") {
      lintBody(node.body, registry, humanChannels, [...nodePath, node.id], out);
    }
  }
}

/**
 * Hints for a flow document, in declaration order of the nodes and, per node, in
 * the fixed rule order of spec/v1/LINT.md. Bodies of `forEach` / `repeat` are
 * linted in place; a called flow is a document of its own and is linted on its own.
 */
export function lintFlow(flow: FlowDefinition, opts: LintOptions = {}): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  if (!flow || typeof flow !== "object") return out;
  lintBody(flow, mergeCatalogRegistry(opts.catalog, opts.registry), opts.humanChannels, [], out);
  return out;
}

/**
 * Hints for a finished trace. `hint_decision_without_policy_version` lives here and
 * not in `lintFlow()`, because a policy version exists only at run time: it is what
 * `authorizeResume` / `authorizeCall` returned (ADR-0007).
 */
export function lintTrace(trace: TraceRecord): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  if (!trace || typeof trace !== "object" || !Array.isArray(trace.events)) return out;
  for (const event of trace.events) {
    const authz = event.extras?.['authz'];
    const callDecision = authz !== null && typeof authz === "object" && !Array.isArray(authz) ? authz : undefined;
    const resumedAwait = event.kind === "await" && (event.approver !== undefined || event.suspensionId !== undefined);
    const missing =
      (resumedAwait && typeof event.approver?.policyVersion !== "string") ||
      (callDecision !== undefined && typeof callDecision['policyVersion'] !== "string");
    if (!missing) continue;
    out.push({
      code: "hint_decision_without_policy_version",
      severity: "Hint",
      nodeId: event.nodeId,
      message: `The decision recorded at '${event.nodeId}' names no policy version; a reader cannot tell which rule allowed it.`,
      hint: { action: "record_policy_version" },
    });
  }
  return out;
}
