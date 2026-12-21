// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import flowSchema from "../spec/v1/flow.schema.json" with { type: "json" };
import suite from "../spec/v1/conformance/suite.json" with { type: "json" };
import golden from "./golden/document-digests.json" with { type: "json" };
import {
  canonicalJson,
  computeDocumentDigest,
  computeDocumentPreimage,
  computeNodeShapes,
  type ExecutorDescriptor,
  type FlowDefinition,
  IRI_PATTERN,
  runFlow,
  semanticsShapeError,
  sha256Digest,
  validateAndPlan,
} from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REGISTRY = suite.fixtureRegistry.executors as unknown as Record<string, ExecutorDescriptor>;
const GOLDEN = golden.digests as Record<string, string>;

type AnyCase = Record<string, unknown> & { id: string };
const CASES = suite.cases as unknown as AnyCase[];

/** Every flow document the repository shipped before ADR-0017, keyed as in test/golden/document-digests.json. */
function shippedFlows(): Array<{ key: string; flow: FlowDefinition; subflows?: Record<string, FlowDefinition> }> {
  const out: Array<{ key: string; flow: FlowDefinition; subflows?: Record<string, FlowDefinition> }> = [];
  for (const file of readdirSync(join(REPO_ROOT, "examples")).filter((f) => f.endsWith(".runrail.json")).sort()) {
    out.push({ key: `examples/${file}`, flow: JSON.parse(readFileSync(join(REPO_ROOT, "examples", file), "utf8")) });
  }
  for (const c of CASES) {
    const subflows = c['subflows'] as Record<string, FlowDefinition> | undefined;
    for (const k of ["flow", "flowA", "flowB", "mutatedFlow"]) {
      if (c[k]) out.push({ key: `${c.id}#${k}`, flow: c[k] as FlowDefinition, subflows });
    }
    for (const [name, sf] of Object.entries(subflows ?? {})) out.push({ key: `${c.id}#subflows.${name}`, flow: sf, subflows });
  }
  const ex = suite.documentDigestExclusionVector;
  out.push({ key: "documentDigestExclusionVector#flowA", flow: ex.flowA as unknown as FlowDefinition });
  out.push({ key: "documentDigestExclusionVector#flowB", flow: ex.flowB as unknown as FlowDefinition });
  return out;
}

describe("ADR-0017: semantic annotations on nodes", () => {
  test("documentDigest of every flow shipped before ADR-0017 is byte-identical to the recorded value", async () => {
    const flows = shippedFlows();
    const annotatedSince = new Set(["examples/06-publication-consent.runrail.json"]);
    const before = flows.filter((f) => !annotatedSince.has(f.key));
    // Nothing recorded may be missing, and nothing shipped before may be unrecorded.
    expect(before.map((f) => f.key).sort()).toEqual(Object.keys(GOLDEN).sort());
    for (const f of before) {
      expect(JSON.stringify(f.flow)).not.toContain('"semantics"');
      expect(`${f.key} ${await computeDocumentDigest(f.flow, f.subflows)}`).toBe(`${f.key} ${GOLDEN[f.key]}`);
    }
    expect(before.length).toBeGreaterThan(150);
  });

  test("flow.schema.json allows the closed semantics shape on all seven node types and nowhere else", () => {
    const defs = flowSchema.$defs as unknown as Record<string, { properties?: Record<string, { $ref?: string }> }>;
    for (const name of ["HostNode", "ParamNode", "ExprNode", "AwaitNode", "ForEachNode", "RepeatNode", "CallNode"]) {
      expect(defs[name]!.properties!['semantics']).toEqual({ $ref: "#/$defs/Semantics" });
    }
    expect(Object.keys(flowSchema.$defs.Semantics.properties).sort()).toEqual(["context", "fulfils", "issues", "role"]);
    expect(flowSchema.$defs.Semantics.additionalProperties).toBe(false);
    expect("semantics" in flowSchema.properties).toBe(false);
    expect(IRI_PATTERN).toBe(flowSchema.$defs.Iri.pattern);
  });

  test("semanticsShapeError mirrors the schema", () => {
    const ok = "http://www.w3.org/ns/odrl/2/inform";
    for (const good of [{ fulfils: [ok] }, { issues: [ok, "urn:example:b"] }, { role: ok }, { context: "https://example.org/p#1" }]) {
      expect(semanticsShapeError(good)).toBeUndefined();
    }
    for (const bad of [
      null,
      [],
      "inform",
      {},
      { fulfils: [] },
      { fulfils: ok },
      { fulfils: [ok, ok] },
      { issues: ["Agreement"] },
      { issues: [42] },
      { role: "odrl:consenting party" },
      { role: [ok] },
      { context: "" },
      { purpose: ok },
    ]) {
      expect(typeof semanticsShapeError(bad)).toBe("string");
    }
  });

  for (const v of suite.semanticVectors.annotations as unknown as AnyCase[]) {
    test(`${v.id} - ${String(v['description'])}`, async () => {
      const expectation = v['expect'] as Record<string, unknown>;
      if (v['kind'] === "digestVector") {
        const flow = v['flow'] as FlowDefinition;
        expect(await computeDocumentDigest(flow)).toBe(String(expectation['documentDigest']));
        expect((await validateAndPlan(flow, { registry: REGISTRY })).valid).toBe(expectation['valid'] === true);
        if (expectation['ownInput'] !== undefined) {
          const node = flow.nodes.find((n) => n.semantics !== undefined)!;
          expect(canonicalJson(node)).toBe(String(expectation['ownInput']));
          expect(await sha256Digest(String(expectation['nodePreimage']))).toBe(String(expectation['nodeShape']));
          expect((await computeNodeShapes(flow))[node.id]).toBe(String(expectation['nodeShape']));
          expect(String(expectation['nodePreimage']).startsWith(`${String(expectation['ownInput'])}|`)).toBe(true);
          expect(await computeDocumentPreimage(flow)).toBe(String(expectation['documentPreimage']));
          expect(await sha256Digest(String(expectation['documentPreimage']))).toBe(String(expectation['documentDigest']));
        }
        return;
      }
      if (v['kind'] === "digestPair") {
        const a = v['flowA'] as FlowDefinition;
        const b = v['flowB'] as FlowDefinition;
        expect((await computeDocumentDigest(a)) === (await computeDocumentDigest(b))).toBe(expectation['digestsEqual'] === true);
        if (expectation['outputsEqual'] === true) {
          // Engine-inert: same outputs, same outcomes, same value digests.
          const ra = await runFlow(a, { registry: REGISTRY });
          const rb = await runFlow(b, { registry: REGISTRY });
          expect(ra.status).toBe("Ok");
          expect(rb.status).toBe("Ok");
          if (ra.status !== "Ok" || rb.status !== "Ok") return;
          expect(rb.outputs).toEqual(ra.outputs);
          expect(rb.trace.outputsDigest).toBe(ra.trace.outputsDigest);
          expect(rb.trace.events.map((e) => e.outcome)).toEqual(ra.trace.events.map((e) => e.outcome));
        }
        return;
      }
      expect(v['kind']).toBe("validity");
      const res = await validateAndPlan(v['flow'] as FlowDefinition, { registry: REGISTRY });
      expect(res.valid).toBe(expectation['valid'] === true);
      expect(res.issues[0]?.code).toBe(String(expectation['errorCode']) as never);
      expect(res.issues[0]?.pattern).toBe(IRI_PATTERN);
      if (expectation['path']) expect(res.issues[0]?.path).toEqual(expectation['path'] as string[]);
    });
  }
});
