// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import {
  checkContractDrift,
  computeDocumentDigest,
  createCatalog,
  defineFlow,
  flowable,
  formatFlowJson,
  protocol,
  replayFlow,
  resumeFlow,
  runFlow,
  verifyTrace,
} from "../src/index.ts";

// Reusable typed data contracts shared across flowables and flows.
const Url = protocol("Text@1").type<string>();
const Note = protocol("Text@1").type<string>().optional();
const Check = protocol("Check@1", {
  description: "Result of probing a target URL.",
  validate: (raw) => {
    if (!raw || typeof raw !== "object" || typeof (raw as { ok?: unknown }).ok !== "boolean") {
      throw new Error("Check@1 requires boolean ok");
    }
    return raw as { ok: boolean; url: string };
  },
});
const Approval = protocol("Approval@1", { ownerAnswer: true }).type<{ approved: boolean }>();
const Sent = protocol("Sent@1").type<{ sent: boolean; report: { ok: boolean; url: string }; note?: string }>();
const Tags = protocol("Text@1").type<string>().many();

const siteCheck = flowable("site.check", {
  trust: "T0",
  version: "1.0.0",
  inputs: { url: Url },
  output: Check,
  async run({ url }) {
    return { ok: false, url };
  },
});

const mailSend = flowable("mail.send", {
  trust: "T2",
  version: "1.0.0",
  inputs: { report: Check, approval: Approval, note: Note },
  output: Sent,
  async run({ report, approval, note }) {
    return {
      sent: Boolean(approval.approved),
      report,
      ...(note !== undefined ? { note } : {}),
    };
  },
});

const listTags = flowable("tags.list", {
  trust: "T0",
  output: Tags,
  async run() {
    return ["edge", "eu"];
  },
});

describe("Reusable protocol() + flowable() + createCatalog([...]) DX", () => {
  const catalog = createCatalog([siteCheck, mailSend, listTags]);

  test("compiles protocol() and flowable() to exact spec ExecutorDescriptor and runs end-to-end", async () => {
    expect(siteCheck.descriptor).toEqual({
      kind: "site.check",
      trust: "T0",
      version: "1.0.0",
      inputs: [{ name: "url", schemaId: "Text@1" }],
      output: { name: "out", schemaId: "Check@1" },
    });
    expect(mailSend.descriptor).toEqual({
      kind: "mail.send",
      trust: "T2",
      version: "1.0.0",
      inputs: [
        { name: "report", schemaId: "Check@1" },
        { name: "approval", schemaId: "Approval@1", ownerAnswer: true },
        { name: "note", schemaId: "Text@1", optional: true },
      ],
      output: { name: "out", schemaId: "Sent@1" },
    });
    expect(listTags.descriptor.output).toEqual({
      name: "out",
      schemaId: "Text@1",
      cardinality: "Many",
    });

    const contract = defineFlow("site-alert", { catalog })
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", Url)
      .host("check", "site.check", { trust: "T0", inputs: { url: "url" } })
      .await("ask_human", { protocol: Approval, awaiting: "approval", context: { report: "check" } })
      .host("notify", "mail.send", { trust: "T2", inputs: { report: "check", approval: "ask_human" } })
      .target("notify");

    const check = await contract.validate({ skipEnvCheck: true });
    expect(check.valid).toBe(true);

    const used = new Set<string>();
    const consumeSuspension = ({ suspensionId }: { suspensionId: string }) =>
      used.has(suspensionId) ? false : (used.add(suspensionId), true);
    const secret = "protocol-test-hmac-secret-32-bytes";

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

    const committed = formatFlowJson(check.flow);
    expect((await checkContractDrift(check.flow, committed)).inSync).toBe(true);
    expect(await computeDocumentDigest(check.flow)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("rejects duplicate flowable kinds in createCatalog([...])", () => {
    expect(() => createCatalog([siteCheck, siteCheck])).toThrow(/Duplicate flowable kind "site.check"/);
  });

  test("enforces protocol.validate runtime data contracts at step boundaries", async () => {
    const brokenCheck = flowable("site.broken", {
      trust: "T0",
      inputs: { url: Url },
      output: Check,
      async run() {
        return { bad: true } as unknown as { ok: boolean; url: string };
      },
    });
    const brokenCatalog = createCatalog([brokenCheck]);
    const flow = defineFlow("broken-contract", { catalog: brokenCatalog })
      .env("targetUrl", "Text", { required: true })
      .param("url", "targetUrl", Url)
      .host("check", "site.broken", { inputs: { url: "url" } })
      .target("check")
      .build();

    const res = await runFlow(flow, { catalog: brokenCatalog, env: { targetUrl: "https://example.org" } });
    expect(res.status).toBe("Failed");
  });

  test("enforces compile-time schema matching, ownerAnswer provenance, port names, and run() types", () => {
    const _compileChecks = () => {
      defineFlow("bad-schema", { catalog })
        .param("url", "targetUrl", Url)
        .await("ask_human", { protocol: Approval })
        // @ts-expect-error schema mismatch: "url" outputs Text@1, but report expects Check@1
        .host("notify", "mail.send", { inputs: { report: "url", approval: "ask_human" } });

      defineFlow("forged-approval-compile-time", { catalog })
        .param("url", "targetUrl", Url)
        .host("check", "site.check", { inputs: { url: "url" } })
        .expr("fake_yes", { obj: { approved: true } }, { protocol: Approval, inputs: { report: "check" } })
        // @ts-expect-error forged ownerAnswer: "fake_yes" is an expr node, not an await node
        .host("notify", "mail.send", { inputs: { report: "check", approval: "fake_yes" } });

      defineFlow("bad-port-name", { catalog })
        .param("url", "targetUrl", Url)
        // @ts-expect-error misspelled toPort "urll"
        .host("check", "site.check", { inputs: { urll: "url" } });

      defineFlow("bad-zero-input", { catalog })
        .param("url", "targetUrl", Url)
        // @ts-expect-error zero-input flowable "tags.list" rejects undeclared inputs
        .host("tags", "tags.list", { inputs: { extra: "url" } });

      flowable("bad.return", {
        trust: "T0",
        inputs: { url: Url },
        output: Check,
        // @ts-expect-error run() return type must match Check ({ ok: boolean; url: string })
        async run({ url }) {
          return { ok: "yes", url };
        },
      });
    };
    expect(typeof _compileChecks).toBe("function");
  });
});
