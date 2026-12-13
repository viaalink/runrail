// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import type { FlowDefinition, JsonValue, NodeDef, NodeSemantics, TraceEvent, TraceRecord } from "./types.ts";

/**
 * ADR-0016: Semantic projection of a TraceRecord onto W3C PROV-O (JSON-LD 1.1).
 *
 * Normative rules live in spec/v1/SEMANTIC-PROJECTION.md. The projection is a pure,
 * synchronous function of the trace (plus, optionally, the flow document it ran): it
 * reads no clock, no network and no key material, and it never copies a payload
 * (`outcome.value`, `outcome.message`, `outcome.detail`, free-form `extras`).
 */

export const PROV_NS = "http://www.w3.org/ns/prov#";
export const RUNRAIL_NS = "https://runrail.dev/ns#";

const iriTerm = (id: string): JsonValue => ({ "@id": id, "@type": "@id" });

/** Byte-for-byte mirror of the `@context` member of spec/v1/trace.context.jsonld (checked by test/semantics.test.ts). */
export const TRACE_CONTEXT: { [key: string]: JsonValue } = {
  "@version": 1.1,
  prov: PROV_NS,
  runrail: RUNRAIL_NS,
  Bundle: "prov:Bundle",
  Plan: "prov:Plan",
  Activity: "prov:Activity",
  Entity: "prov:Entity",
  Agent: "prov:Agent",
  Association: "prov:Association",
  wasInformedBy: iriTerm("prov:wasInformedBy"),
  wasAssociatedWith: iriTerm("prov:wasAssociatedWith"),
  qualifiedAssociation: iriTerm("prov:qualifiedAssociation"),
  agent: iriTerm("prov:agent"),
  hadPlan: iriTerm("prov:hadPlan"),
  hadRole: iriTerm("prov:hadRole"),
  wasGeneratedBy: iriTerm("prov:wasGeneratedBy"),
  specializationOf: iriTerm("prov:specializationOf"),
  flow: iriTerm("runrail:flow"),
  fulfils: { "@id": "runrail:fulfils", "@type": "@id", "@container": "@set" },
  semanticsContext: iriTerm("runrail:semanticsContext"),
  flowId: "runrail:flowId",
  flowVersion: "runrail:flowVersion",
  documentDigest: "runrail:documentDigest",
  outputsDigest: "runrail:outputsDigest",
  traceDigest: "runrail:traceDigest",
  eventDigest: "runrail:eventDigest",
  signatureAlg: "runrail:signatureAlg",
  signatureKeyId: "runrail:signatureKeyId",
  signatureValue: "runrail:signatureValue",
  nodeId: "runrail:nodeId",
  kind: "runrail:kind",
  path: { "@id": "runrail:path", "@container": "@list" },
  outcome: "runrail:outcome",
  skipReason: "runrail:skipReason",
  failureCode: "runrail:failureCode",
  tainted: "runrail:tainted",
  suspensionId: "runrail:suspensionId",
  placementDevice: "runrail:placementDevice",
  placementRung: "runrail:placementRung",
  executorVersion: "runrail:executorVersion",
  executorDigest: "runrail:executorDigest",
  executorModel: "runrail:executorModel",
  channel: "runrail:channel",
  policyVersion: "runrail:policyVersion",
  decisionId: "runrail:decisionId",
  subjectType: "runrail:subjectType",
  subjectId: "runrail:subjectId",
  digest: "runrail:digest",
};

export interface TraceToProvOptions {
  /**
   * IRI prefix for the bundle and everything minted inside it. Default:
   * `urn:runrail:trace:<hex of traceDigest>`. Supply one when two runs can produce
   * byte-identical traces and must stay distinct.
   */
  base?: string;
  /**
   * The flow document the trace ran (ADR-0017). When supplied, node `semantics` are
   * projected. The caller MUST have checked that its `documentDigest` equals
   * `trace.documentDigest`; this function does not hash.
   */
  flow?: FlowDefinition;
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `sha256:<hex>` becomes `urn:sha256:<hex>`. Throws on any other digest form. */
export function digestIri(digest: string): string {
  if (typeof digest !== "string" || !DIGEST_RE.test(digest)) {
    throw new Error(`Semantic projection needs sha256:<64 hex> digests, got '${String(digest)}'.`);
  }
  return `urn:${digest}`;
}

const UNRESERVED = /[A-Za-z0-9._~-]/;

/** Percent-encodes every UTF-8 byte outside RFC 3986 `unreserved`, with uppercase hex. */
export function percentEncode(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    const ch = String.fromCharCode(byte);
    out += byte < 0x80 && UNRESERVED.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** Trace-independent IRI of an authenticated subject, so the same subject links across traces. */
export function subjectIri(subject: { type: string; id: string }): string {
  return `urn:runrail:subject:${percentEncode(subject.type)}:${percentEncode(subject.id)}`;
}

function samePath(a: number[], b: number[], length: number): boolean {
  if (a.length !== length || b.length < length) return false;
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Finds the node definition behind an event. Top-level events (`path.length === 1`)
 * resolve against `flow.nodes`; events inside a `forEach` / `repeat` body resolve
 * through the enclosing node's own event. Events inside a called flow resolve to
 * nothing, because the callee document is not part of the input.
 */
function nodeOfEvent(flow: FlowDefinition, events: TraceEvent[], event: TraceEvent): NodeDef | undefined {
  let scope: NodeDef[] = Array.isArray(flow.nodes) ? flow.nodes : [];
  let depth = 1;
  for (;;) {
    if (event.path.length === depth) return scope.find((n) => n.id === event.nodeId);
    const parentEvent = events.find((e) => samePath(e.path, event.path, depth));
    const parent = parentEvent ? scope.find((n) => n.id === parentEvent.nodeId) : undefined;
    if (!parent || (parent.type !== "forEach" && parent.type !== "repeat")) return undefined;
    scope = Array.isArray(parent.body?.nodes) ? parent.body.nodes : [];
    depth += 2;
    if (event.path.length < depth) return undefined;
  }
}

function sortedUnique(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((v): v is string => typeof v === "string"))].sort(cmp);
}

/**
 * ADR-0016: Projects a finalized TraceRecord onto a `prov:Bundle` in JSON-LD 1.1.
 * Two conformant runtimes produce the same value; compare under RFC 8785 (JCS).
 */
export function traceToProv(trace: TraceRecord, options: TraceToProvOptions = {}): JsonValue {
  const base = options.base ?? `urn:runrail:trace:${digestIri(trace.traceDigest).slice("urn:sha256:".length)}`;
  const planId = digestIri(trace.documentDigest);

  const plan: { [key: string]: JsonValue } = {
    "@id": planId,
    "@type": "Plan",
    flowId: trace.flowId,
    flowVersion: trace.version,
    documentDigest: trace.documentDigest,
  };

  const agents = new Map<string, JsonValue>();
  const steps: JsonValue[] = [];

  trace.events.forEach((event, index) => {
    const activityId = `${base}/event/${index}`;
    const semantics: NodeSemantics | undefined = options.flow
      ? nodeOfEvent(options.flow, trace.events, event)?.semantics
      : undefined;

    const association: { [key: string]: JsonValue } = {
      "@id": `${activityId}/association`,
      "@type": "Association",
      hadPlan: planId,
    };
    const activity: { [key: string]: JsonValue } = {
      "@id": activityId,
      "@type": "Activity",
      nodeId: event.nodeId,
      kind: event.kind,
      path: [...event.path],
      outcome: event.outcome.kind,
    };
    if (index > 0) activity['wasInformedBy'] = `${base}/event/${index - 1}`;
    if (event.eventDigest !== undefined) activity['eventDigest'] = event.eventDigest;
    if (event.outcome.kind === "Skipped") activity['skipReason'] = event.outcome.reason;
    if (event.outcome.kind === "Failed") activity['failureCode'] = event.outcome.code;
    if (event.tainted === true) activity['tainted'] = true;
    if (event.suspensionId !== undefined) activity['suspensionId'] = event.suspensionId;
    if (event.placement) {
      activity['placementDevice'] = event.placement.device;
      activity['placementRung'] = event.placement.rung;
    }
    if (event.executor?.version !== undefined) activity['executorVersion'] = event.executor.version;
    if (event.executor?.digest !== undefined) activity['executorDigest'] = event.executor.digest;
    if (event.executor?.model !== undefined) activity['executorModel'] = event.executor.model;

    if (event.approver) {
      const agentId = subjectIri(event.approver.subject);
      if (!agents.has(agentId)) {
        agents.set(agentId, {
          "@id": agentId,
          "@type": "Agent",
          subjectType: event.approver.subject.type,
          subjectId: event.approver.subject.id,
        });
      }
      activity['wasAssociatedWith'] = agentId;
      association['agent'] = agentId;
      association['channel'] = event.approver.channel;
      if (event.approver.policyVersion !== undefined) association['policyVersion'] = event.approver.policyVersion;
      if (event.approver.decisionId !== undefined) association['decisionId'] = event.approver.decisionId;
    } else {
      const authz = event.extras?.['authz'];
      if (authz !== null && typeof authz === "object" && !Array.isArray(authz)) {
        if (typeof authz['policyVersion'] === "string") association['policyVersion'] = authz['policyVersion'];
        if (typeof authz['decisionId'] === "string") association['decisionId'] = authz['decisionId'];
      }
    }

    if (typeof semantics?.role === "string") association['hadRole'] = semantics.role;
    const fulfils = sortedUnique(semantics?.fulfils);
    if (fulfils.length > 0) activity['fulfils'] = fulfils;
    if (typeof semantics?.context === "string") activity['semanticsContext'] = semantics.context;

    activity['qualifiedAssociation'] = association;
    steps.push(activity);

    if (event.outcome.kind === "Produced") {
      steps.push({
        "@id": `${activityId}/output`,
        "@type": ["Entity", ...sortedUnique(semantics?.issues)],
        wasGeneratedBy: activityId,
        digest: event.outcome.digest,
        specializationOf: digestIri(event.outcome.digest),
      });
    }
  });

  const agentNodes = [...agents.keys()].sort(cmp).map((id) => agents.get(id)!);

  return {
    "@context": TRACE_CONTEXT,
    "@id": base,
    "@type": "Bundle",
    flow: planId,
    traceDigest: trace.traceDigest,
    outputsDigest: trace.outputsDigest,
    ...(trace.signature
      ? {
          signatureAlg: trace.signature.alg,
          signatureKeyId: trace.signature.keyId,
          signatureValue: trace.signature.value,
        }
      : {}),
    "@graph": [plan, ...agentNodes, ...steps],
  };
}
