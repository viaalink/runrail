// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import {
  checkContractDrift,
  computeDocumentDigest,
  createCatalog,
  defineFlow,
  flowToMermaid,
  formatFlowJson,
  replayFlow,
  resumeFlow,
  runFlow,
  verifyTrace,
  type FlowDefinition,
} from "../src/index.ts";

describe("Fluent FlowBuilder (defineFlow -> *.runrail.json contract & in-memory validation)", () => {
  const catalog = createCatalog({
    "site.check": {
      descriptor: {
        kind: "site.check",
        trust: "T0",
        version: "1.0.0",
        inputs: [{ name: "url", schemaId: "Text@1" }],
        output: { name: "out", schemaId: "Check@1" },
      },
      execute: async ({ inputs }) => ({ ok: false, url: inputs["url"] ?? null }),
    },
    "mail.send": {
      descriptor: {
        kind: "mail.send",
        trust: "T2",
        version: "1.0.0",
        inputs: [
          { name: "report", schemaId: "Check@1" },
          { name: "approval", schemaId: "Approval@1", ownerAnswer: true },
        ],
        output: { name: "out", schemaId: "Sent@1" },
      },
      execute: async ({ inputs }) => ({ sent: true, report: inputs["report"] ?? null }),
    },
    "items.list": {
      descriptor: {
        kind: "items.list",
        trust: "T0",
        inputs: [],
        output: { name: "out", schemaId: "Text@1", cardinality: "Many" },
      },
      execute: async () => ["alpha", "beta"],
    },
    "items.tag": {
      descriptor: {
        kind: "items.tag",
        trust: "T0",
        inputs: [
          { name: "item", schemaId: "Text@1" },
          { name: "prefix", schemaId: "Text@1" },
        ],
        output: { name: "out", schemaId: "Text@1" },
      },
      execute: async ({ inputs }) => `${String(inputs["prefix"])}:${String(inputs["item"])}`,
    },
    "counter.inc": {
      descriptor: {
        kind: "counter.inc",
        trust: "T0",
        inputs: [{ name: "n", schemaId: "Int@1" }],
        output: { name: "out", schemaId: "Int@1" },
      },
      execute: async ({ inputs }) => Number(inputs["n"]) + 1,
    },
  });

  test("emits byte-identical FlowDefinition and documentDigest to hand-written JSON", async () => {
    const handWritten: FlowDefinition = {
      id: "site-alert",
      version: 1,
      env: [{ name: "targetUrl", type: "Text", required: true }],
      nodes: [
        { id: "url", type: "param", name: "targetUrl", schemaId: "Text@1" },
        { id: "check", type: "host", kind: "site.check", trust: "T0" },
        { id: "ask_human", type: "await", schemaId: "Approval@1", awaiting: "approval", context: ["report"] },
        { id: "notify", type: "host", kind: "mail.send", trust: "T2" },
      ],
      edges: [
        { from: "url", to: "check", toPort: "url" },
        { from: "check", to: "ask_human", toPort: "report" },
        { from: "ask_human", to: "notify", toPort: "approval" },
        { from: "check", to: "notify", toPort: "report" },
      ],
      targets: ["notify"],
    };

    const built = defineFlow("site-alert", { catalog })
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", "Text@1")
      .host("check", "site.check", { trust: "T0", inputs: { url: "url" } })
      .await("ask_human", { schemaId: "Approval@1", awaiting: "approval", context: { report: "check" } })
      .host("notify", "mail.send", { trust: "T2", inputs: { report: "check", approval: "ask_human" } })
      .target("notify")
      .build();

    expect(built).toEqual(handWritten);
    expect(await computeDocumentDigest(built)).toBe(await computeDocumentDigest(handWritten));
    expect(flowToMermaid(built)).toContain("ask_human");
  });

  test("validates in memory, executes end-to-end with suspend/resume, and replays offline", async () => {
    const builder = defineFlow("site-alert", { catalog })
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", "Text@1")
      .host("check", "site.check", { trust: "T0", inputs: { url: "url" } })
      .await("ask_human", { schemaId: "Approval@1", awaiting: "approval", context: { report: "check" } })
      .host("notify", "mail.send", { trust: "T2", inputs: { report: "check", approval: "ask_human" } })
      .target("notify")
      .deliver("notify", { expect: { "==": [{ var: "sent" }, true] }, because: "Alert must be delivered." });

    const check = await builder.validate({ skipEnvCheck: true });
    expect(check.valid).toBe(true);

    const used = new Set<string>();
    const consumeSuspension = ({ suspensionId }: { suspensionId: string }) =>
      used.has(suspensionId) ? false : (used.add(suspensionId), true);
    const secret = "builder-test-hmac-secret-32-bytes!";

    const paused = await runFlow(check.flow, {
      catalog,
      env: { targetUrl: "https://example.org" },
      suspensionSecret: secret,
      consumeSuspension,
    });
    expect(paused.status).toBe("Suspended");
    if (paused.status !== "Suspended") return;

    const done = await resumeFlow(check.flow, paused.suspension, { approved: true }, {
      catalog,
      env: { targetUrl: "https://example.org" },
      suspensionSecret: secret,
      consumeSuspension,
      subject: { type: "operator", id: "oncall@example.org" },
      authorizeResume: async () => ({ decision: true, channel: "approval" }),
    });
    expect(done.status).toBe("Ok");
    if (done.status !== "Ok") return;
    expect(done.outputs["notify"]).toEqual({
      sent: true,
      report: { ok: false, url: "https://example.org" },
    });
    expect((await verifyTrace(done.trace)).ok).toBe(true);
    const replay = await replayFlow(check.flow, done.trace, { catalog });
    expect(replay.digestMatch).toBe(true);
    expect(replay.mismatched).toBe(0);
  });

  test("catches forged approval in memory via .validate() before step 1", async () => {
    const forged = defineFlow("forged-alert", { catalog })
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", "Text@1")
      .host("check", "site.check", { inputs: { url: "url" } })
      .expr("fake_yes", { obj: { approved: true } }, { schemaId: "Approval@1", inputs: { report: "check" } })
      .host("notify", "mail.send", { inputs: { report: "check" } })
      .edge("fake_yes", "notify", "approval")
      .target("notify");

    const res = await forged.validate({ skipEnvCheck: true });
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.code === "decision_not_an_answer")).toBe(true);
  });

  test("supports nested fluent forEach and repeat bodies with live execution", async () => {
    const loopFlow = defineFlow("loop-demo", { catalog })
      .env("prefix", "Text", { required: true })
      .param("p", "prefix", "Text@1")
      .host("list", "items.list")
      .forEach("tag_all", {
        over: "list",
        scope: { prefix: "p" },
        collect: "Keyed",
        limit: 10,
        keyBy: { var: "item" },
        body: (b) =>
          b
            .param("it", "item", "Text@1")
            .param("pr", "prefix", "Text@1")
            .host("tagged", "items.tag", { inputs: { item: "it", prefix: "pr" } })
            .target("tagged"),
      })
      .expr("zero", 0, { schemaId: "Int@1" })
      .repeat("count_to_3", {
        seed: "zero",
        maxTurns: 5,
        whileTrue: { "<": [{ var: "state" }, 3] },
        body: (b) =>
          b
            .param("st", "state", "Int@1")
            .host("next", "counter.inc", { inputs: { n: "st" } })
            .target("next"),
      })
      .target("tag_all", "count_to_3")
      .output("tags", "tag_all")
      .output("count", "count_to_3")
      .build();

    const run = await runFlow(loopFlow, { catalog, env: { prefix: "ok" } });
    expect(run.status).toBe("Ok");
    if (run.status !== "Ok") return;
    expect(run.outputs["count"]).toBe(3);
    const rows = run.outputs["tags"] as Array<{ key: string; value: string }>;
    expect(rows.map((r) => r.value)).toEqual(["ok:alpha", "ok:beta"]);
  });

  test("checkContractDrift verifies committed *.runrail.json and flags semantic vs metadata drift", async () => {
    const base = defineFlow("drift-demo", { catalog })
      .description("v1 contract")
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", "Text@1")
      .host("check", "site.check", { inputs: { url: "url" } })
      .target("check")
      .build();

    const committedJson = formatFlowJson(base);

    // 1. Exact match
    const ok = await checkContractDrift(base, committedJson);
    expect(ok.inSync).toBe(true);
    expect(ok.digestMatch).toBe(true);
    expect(ok.canonicalMatch).toBe(true);

    // 2. Non-semantic metadata edit (description only)
    const metaChanged = defineFlow("drift-demo", { catalog })
      .description("v1 contract updated wording")
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", "Text@1")
      .host("check", "site.check", { inputs: { url: "url" } })
      .target("check")
      .build();

    const metaStrict = await checkContractDrift(metaChanged, committedJson);
    expect(metaStrict.inSync).toBe(false);
    expect(metaStrict.digestMatch).toBe(true);
    expect(metaStrict.canonicalMatch).toBe(false);

    const metaSemantic = await checkContractDrift(metaChanged, committedJson, { semanticOnly: true });
    expect(metaSemantic.inSync).toBe(true);

    // 3. Semantic change (extra node/wiring)
    const semanticChanged = defineFlow("drift-demo", { catalog })
      .description("v1 contract")
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", "Text@1")
      .host("check", "site.check", { inputs: { url: "url" } })
      .expr("flag", { "==": [{ var: "c.ok" }, true] }, { inputs: { c: "check" } })
      .target("flag")
      .build();

    const drifted = await checkContractDrift(semanticChanged, committedJson);
    expect(drifted.inSync).toBe(false);
    expect(drifted.digestMatch).toBe(false);
    expect(drifted.reason).toContain("Semantic contract drift");
  });

  test("emits deterministic .toJson() regardless of env, input key, config key, edge, or output order while preserving node order", () => {
    const first = defineFlow("deterministic-demo", { catalog })
      .env("zeta", "Text", { required: false })
      .env("alpha", "Text", { required: true })
      .param("u", "alpha", "Text@1")
      .host("check", "site.check", {
        trust: "T0",
        needs: ["edge.b", "edge.a"],
        config: { z: 2, a: 1 },
        inputs: { url: "u" },
      })
      .await("ask_first", {
        schemaId: "Approval@1",
        awaiting: "approval",
        context: { report: "check", rawUrl: "u" },
      })
      .await("ask_second", {
        schemaId: "Approval@1",
        awaiting: "approval",
        context: { rawUrl: "u", report: "check" },
      })
      .host("notify", "mail.send", {
        trust: "T2",
        after: ["ask_second", "ask_first"],
        inputs: { report: "check", approval: "ask_first" },
      })
      .target("notify", "check")
      .output("zOut", "notify")
      .output("aOut", "check")
      .deliver("notify", { because: "second" })
      .deliver("check", { because: "first" });

    const refactored = defineFlow("deterministic-demo", { catalog })
      .env("alpha", "Text", { required: true })
      .env("zeta", "Text", { required: false })
      .param("u", "alpha", "Text@1")
      .host("check", "site.check", {
        trust: "T0",
        needs: ["edge.a", "edge.b"],
        config: { a: 1, z: 2 },
      })
      .await("ask_first", {
        schemaId: "Approval@1",
        awaiting: "approval",
        context: { rawUrl: "u", report: "check" },
      })
      .await("ask_second", {
        schemaId: "Approval@1",
        awaiting: "approval",
        context: { report: "check", rawUrl: "u" },
      })
      .host("notify", "mail.send", {
        trust: "T2",
        after: ["ask_first", "ask_second"],
        inputs: { approval: "ask_first", report: "check" },
      })
      .edge("u", "check", "url")
      .target("check", "notify")
      .output("aOut", "check")
      .output("zOut", "notify")
      .deliver("check", { because: "first" })
      .deliver("notify", { because: "second" });

    expect(first.toJson()).toBe(refactored.toJson());
    // Same-level await declaration order MUST stay intact (SEMANTICS.md section 1.1d).
    expect(first.build().nodes.map((n) => n.id)).toEqual(["u", "check", "ask_first", "ask_second", "notify"]);
  });

  test("enforces compile-time typed port names and source node IDs from createCatalog", () => {
    const valid = defineFlow("typed-ports", { catalog })
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", "Text@1")
      .host("check", "site.check", { inputs: { url: "url" } })
      .await("ask_human", { schemaId: "Approval@1", context: { report: "check" } })
      .host("notify", "mail.send", { inputs: { report: "check", approval: "ask_human" } })
      .target("notify");

    expect(valid.build().edges).toHaveLength(4);

    // Compile-time negative checks verified by `tsc --noEmit`:
    const _typeChecks = () => {
      defineFlow("bad-port", { catalog })
        .param("url", "targetUrl", "Text@1")
        .host("check", "site.check", { inputs: { url: "url" } })
        .await("ask_human", { schemaId: "Approval@1", context: { report: "check" } })
        // @ts-expect-error misspelled toPort "reprot" must fail at compile time
        .host("notify", "mail.send", { inputs: { reprot: "check", approval: "ask_human" } });

      defineFlow("bad-zero-input", { catalog })
        .param("url", "targetUrl", "Text@1")
        // @ts-expect-error zero-input host "items.list" rejects undeclared inputs
        .host("list", "items.list", { inputs: { extra: "url" } });

      defineFlow("bad-source", { catalog })
        .param("url", "targetUrl", "Text@1")
        // @ts-expect-error unknown source node ID "missing" must fail at compile time
        .host("check", "site.check", { inputs: { url: "missing" } });

      defineFlow("bad-kind", { catalog })
        // @ts-expect-error unknown executor kind must fail at compile time
        .host("check", "site.chcek");
    };
    expect(typeof _typeChecks).toBe("function");
  });
});
