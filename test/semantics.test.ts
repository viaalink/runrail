// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import suite from "../spec/v1/conformance/suite.json" with { type: "json" };
import {
  canonicalJson,
  computeDocumentDigest,
  digestIri,
  type FlowDefinition,
  type JsonValue,
  lintFlow,
  lintTrace,
  percentEncode,
  sha256ValueDigest,
  subjectIri,
  TRACE_CONTEXT,
  type TraceRecord,
  traceToProv,
  verifyTrace,
} from "../src/index.ts";
import { runConsentExample } from "./support/consent-example.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const readJson = (rel: string): unknown => JSON.parse(readFileSync(join(REPO_ROOT, rel), "utf8"));

type Node = Record<string, JsonValue>;
interface ProjectionVector {
  id: string;
  description: string;
  trace: TraceRecord;
  flow?: FlowDefinition;
  base?: string;
  expect: { prov: Node; jcsDigest: string; mustNotContain?: string[] };
}
const VECTORS = suite.semanticVectors.projection as unknown as ProjectionVector[];

function project(v: ProjectionVector): Node {
  return traceToProv(v.trace, { ...(v.base ? { base: v.base } : {}), ...(v.flow ? { flow: v.flow } : {}) }) as Node;
}

describe("ADR-0016: semantic projection of the trace (PROV-O, JSON-LD 1.1)", () => {
  test("spec/v1/trace.context.jsonld is the context the projection embeds", () => {
    expect(readJson("spec/v1/trace.context.jsonld")).toEqual({ "@context": TRACE_CONTEXT });
  });

  for (const v of VECTORS) {
    test(`${v.id} - ${v.description}`, async () => {
      expect(await verifyTrace(v.trace)).toEqual({ ok: true });
      const before = canonicalJson(v.trace);
      const out = project(v);

      // Exact value, and byte-identical under JCS.
      expect(out).toEqual({ "@context": TRACE_CONTEXT, ...v.expect.prov });
      expect(await sha256ValueDigest(out)).toBe(v.expect.jcsDigest);

      // Pure: the input is untouched and a second call gives the same bytes.
      expect(canonicalJson(v.trace)).toBe(before);
      expect(canonicalJson(project(v))).toBe(canonicalJson(out));

      // No payload crosses over.
      const { "@context": _context, ...body } = out;
      const text = JSON.stringify(body);
      for (const forbidden of v.expect.mustNotContain ?? []) expect(text).not.toContain(forbidden);

      // Structure every projection must have.
      const graph = out["@graph"] as Node[];
      const activities = graph.filter((n) => n["@type"] === "Activity");
      const entities = graph.filter((n) => Array.isArray(n["@type"]));
      expect(graph[0]!["@type"]).toBe("Plan");
      expect(graph[0]!["@id"]).toBe(`urn:${v.trace.documentDigest}`);
      expect(activities.length).toBe(v.trace.events.length);
      expect(entities.length).toBe(v.trace.events.filter((e) => e.outcome.kind === "Produced").length);
      activities.forEach((a, i) => {
        expect(a['eventDigest']).toBe(v.trace.events[i]!.eventDigest!);
        expect(a['wasInformedBy']).toBe(i === 0 ? undefined : activities[i - 1]!["@id"]);
        expect((a['qualifiedAssociation'] as Node)['hadPlan']).toBe(graph[0]!["@id"]!);
      });
      for (const e of entities) expect(String(e['specializationOf'])).toBe(`urn:${String(e['digest'])}`);
      expect(text).not.toContain("_:");
    });
  }

  test("the projection is not covered by traceDigest: a signed trace projects the same graph plus the signature terms", () => {
    const v = VECTORS[0]!;
    const signed = { ...v.trace, signature: { alg: "ed25519", keyId: "k1", value: "abc" } };
    const a = project(v);
    const b = traceToProv(signed) as Node;
    expect(b["@graph"]).toEqual(a["@graph"]!);
    expect(b['signatureAlg']).toBe("ed25519");
    expect(a['signatureAlg']).toBeUndefined();
  });

  test("IRI minting: digests, subjects, default base and base override", () => {
    const d = "sha256:" + "ab".repeat(32);
    expect(digestIri(d)).toBe("urn:" + d);
    expect(() => digestIri("fnv1a64:0123456789abcdef")).toThrow();
    expect(percentEncode("A-z0.9_~")).toBe("A-z0.9_~");
    expect(percentEncode("a b/c:d@e!*'()")).toBe("a%20b%2Fc%3Ad%40e%21%2A%27%28%29");
    expect(percentEncode("é€")).toBe("%C3%A9%E2%82%AC");
    expect(subjectIri({ type: "user", id: "alice@viaalink" })).toBe("urn:runrail:subject:user:alice%40viaalink");

    const v = VECTORS[0]!;
    const hex = v.trace.traceDigest.slice("sha256:".length);
    expect((traceToProv(v.trace) as Node)["@id"]).toBe(`urn:runrail:trace:${hex}`);
    const based = traceToProv(v.trace, { base: "https://audit.example.org/t/1" }) as Node;
    expect(based["@id"]).toBe("https://audit.example.org/t/1");
    expect((based["@graph"] as Node[])[1]!["@id"]).toBe("https://audit.example.org/t/1/event/0");
  });

  test("annotations are read from the flow only: without the flow the same trace projects no role, type or duty", () => {
    const v = VECTORS.find((x) => x.id.startsWith("64e"))!;
    const withFlow = JSON.stringify(project(v)["@graph"]);
    const withoutFlow = JSON.stringify((traceToProv(v.trace, { base: v.base! }) as Node)["@graph"]);
    expect(withFlow).toContain("http://www.w3.org/ns/odrl/2/consentingParty");
    for (const term of ["hadRole", "fulfils", "semanticsContext", "http://www.w3.org/ns/odrl/2/"]) {
      expect(withoutFlow).not.toContain(term);
    }
  });
});

describe("examples/06-publication-consent: a consent flow read as PROV", () => {
  const flow = readJson("examples/06-publication-consent.runrail.json") as FlowDefinition;

  test("running the example reproduces the shipped trace and its shipped projection", async () => {
    const res = await runConsentExample(flow);
    expect(res.status).toBe("Ok");
    if (res.status !== "Ok") return;
    expect(await verifyTrace(res.trace)).toEqual({ ok: true });
    expect(await computeDocumentDigest(flow)).toBe(res.trace.documentDigest);
    expect(JSON.parse(JSON.stringify(res.trace))).toEqual(readJson("examples/06-publication-consent.trace.json"));

    const prov = traceToProv(res.trace, { flow }) as Node;
    expect(prov).toEqual(readJson("examples/06-publication-consent.prov.jsonld") as Node);

    // Who did what, in which role, producing which document, fulfilling which duty.
    const graph = prov["@graph"] as Node[];
    const byNode = (id: string): Node => graph.find((n) => n['nodeId'] === id)!;
    const outputOf = (id: string): Node => graph.find((n) => n['wasGeneratedBy'] === byNode(id)["@id"])!;
    const consent = byNode("consent");
    expect(consent['wasAssociatedWith']).toBe("urn:runrail:subject:user:https%3A%2F%2Fexample.org%2Fpeople%2Fpictured-person");
    expect((consent['qualifiedAssociation'] as Node)['hadRole']).toBe("http://www.w3.org/ns/odrl/2/consentingParty");
    expect((consent['qualifiedAssociation'] as Node)['policyVersion']).toBe("consent-policy-2026-12");
    expect(outputOf("decide")["@type"]).toEqual(["Entity", "http://www.w3.org/ns/odrl/2/Agreement"]);
    expect(byNode("decide")['fulfils']).toEqual(["http://www.w3.org/ns/odrl/2/obtainConsent"]);
    expect(byNode("notify")['fulfils']).toEqual(["http://www.w3.org/ns/odrl/2/inform"]);
    // The agreement itself stays in the trace; the projection names it by digest only.
    expect(JSON.stringify(graph)).not.toContain("team-day-014");
  });

  test("the example needs no hints", async () => {
    expect(lintFlow(flow)).toEqual([]);
    expect(lintTrace(readJson("examples/06-publication-consent.trace.json") as TraceRecord)).toEqual([]);
  });
});
