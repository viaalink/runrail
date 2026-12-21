// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createCatalog,
  defineFlow,
  flowable,
  protocol,
  replayFlow,
  resumeFlow,
  runFlow,
  Secret,
  verifyTrace,
  type FlowDefinition,
} from "../src/index.ts";

interface SecretVector {
  id: string;
  description: string;
  secretToken?: string;
  secretEmail?: string;
  secretEmails?: string[];
  flow: FlowDefinition;
  callee?: FlowDefinition;
}

const suite = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "spec", "v1", "conformance", "suite.json"), "utf8"),
) as { secretRedactionVectors: SecretVector[] };

function vec(prefix: string): SecretVector {
  const found = suite.secretRedactionVectors.find((v) => v.id.startsWith(prefix));
  if (!found) throw new Error(`Missing secretRedactionVector ${prefix}`);
  return found;
}

const Text = protocol("Text@1").type<string>();
const Approval = protocol("Approval@1", { ownerAnswer: true }).type<{ approved: boolean }>();
const VaultToken = protocol("VaultToken@1")
  .type<{ accessToken: string; expiresIn: number }>()
  .redact("accessToken");
const PeoplePayload = protocol("People@1", {
  redact: ["person.email", "contacts.email"],
}).type<{ person: { name: string; email: string }; contacts: Array<{ name: string; email: string }> }>();
const Person = protocol("Person@1").type<{ name: string; email: string }>().redact("email");
const Ok = protocol("Ok@1").type<{ ok: boolean }>();

describe("ADR-0018: Mid-flow & field-level secret redaction via data contracts", () => {
  test("67a: host outputting Secret@1 redacts producer, derived strings, and Suspension pins/context", async () => {
    const v = vec("67a");
    const secret = v.secretToken!;
    const catalog = createCatalog([
      flowable("vault.mint_secret", {
        trust: "T0",
        output: Secret,
        async run() {
          return secret;
        },
      }),
      flowable("api.call_with_header", {
        trust: "T2",
        inputs: { hdr: Text, approval: Approval },
        output: Ok,
        async run() {
          return { ok: true };
        },
      }),
    ]);

    const used = new Set<string>();
    const res = await runFlow(v.flow, {
      catalog,
      suspensionSecret: "adr0018-hmac-secret-at-least-32-bytes!",
      consumeSuspension: ({ suspensionId }) => (used.has(suspensionId) ? false : (used.add(suspensionId), true)),
    });
    expect(res.status).toBe("Suspended");
    if (res.status !== "Suspended") return;

    const suspJson = JSON.stringify(res.suspension);
    const traceJson = JSON.stringify(res.trace);
    expect(suspJson).not.toContain(secret);
    expect(traceJson).not.toContain(secret);
    expect(res.suspension.context["hdr"]).toBe("Bearer [REDACTED:Secret]");
    const mintEvent = res.trace.events.find((e) => e.nodeId === "mint");
    expect(mintEvent?.tainted).toBe(true);
    expect(mintEvent?.outcome.kind === "Produced" && mintEvent.outcome.value).toBe("[REDACTED:Secret]");
    const hdrEvent = res.trace.events.find((e) => e.nodeId === "header");
    expect(hdrEvent?.tainted).toBe(true);
    expect(hdrEvent?.outcome.kind === "Produced" && hdrEvent.outcome.value).toBe("Bearer [REDACTED:Secret]");
  });

  test("67b: PortSpec.redact scrubs accessToken and error messages while preserving expiresIn", async () => {
    const v = vec("67b");
    const secret = v.secretToken!;
    const catalog = createCatalog([
      flowable("oauth.token", {
        trust: "T0",
        output: VaultToken,
        async run() {
          return { accessToken: secret, expiresIn: 3600 };
        },
      }),
      flowable("api.fail_quoting_token", {
        trust: "T0",
        inputs: { tok: VaultToken },
        output: Ok,
        async run({ tok }) {
          throw new Error(`Upstream rejected Bearer ${tok.accessToken}`);
        },
      }),
    ]);

    expect(catalog["oauth.token"].descriptor.output.redact).toEqual(["accessToken"]);

    const res = await runFlow(v.flow, { catalog });
    expect(res.status).toBe("Failed");
    if (res.status !== "Failed") return;

    expect(res.message).not.toContain(secret);
    expect(res.message).toContain("[REDACTED:Secret]");
    const traceJson = JSON.stringify(res.trace);
    expect(traceJson).not.toContain(secret);
    const tokEv = res.trace?.events.find((e) => e.nodeId === "token");
    expect(tokEv?.tainted).toBe(true);
    expect(tokEv?.outcome.kind === "Produced" && tokEv.outcome.value).toEqual({
      accessToken: "[REDACTED:Secret]",
      expiresIn: 3600,
    });
  });

  test("67c: nested dot-paths and array traversal redact PII while preserving sibling names", async () => {
    const v = vec("67c");
    const [adaEmail, graceEmail, alanEmail] = v.secretEmails!;
    const catalog = createCatalog([
      flowable("people.load", {
        trust: "T0",
        output: PeoplePayload,
        async run() {
          return {
            person: { name: "Ada", email: adaEmail! },
            contacts: [
              { name: "Grace", email: graceEmail! },
              { name: "Alan", email: alanEmail! },
            ],
          };
        },
      }),
    ]);

    const res = await runFlow(v.flow, { catalog });
    expect(res.status).toBe("Ok");
    if (res.status !== "Ok") return;

    const traceJson = JSON.stringify(res.trace);
    expect(traceJson).not.toContain(adaEmail!);
    expect(traceJson).not.toContain(graceEmail!);
    expect(traceJson).not.toContain(alanEmail!);
    expect(traceJson).toContain("Ada");
    expect(traceJson).toContain("Grace");
    expect(traceJson).toContain("Alan");
    const summaryEv = res.trace.events.find((e) => e.nodeId === "summary");
    expect(summaryEv?.tainted).toBe(true);
    expect(summaryEv?.outcome.kind === "Produced" && summaryEv.outcome.value).toBe("Owner Ada <[REDACTED:Secret]>");
  });

  test("67d: mid-flow secret produced inside a called subflow propagates upward to redact caller trace", async () => {
    const v = vec("67d");
    const secret = v.secretToken!;
    const catalog = createCatalog([
      flowable("vault.mint_secret", {
        trust: "T0",
        output: Secret,
        async run() {
          return secret;
        },
      }),
    ]);

    const res = await runFlow(v.flow, {
      catalog,
      subflows: { [v.callee!.id]: v.callee! },
    });
    expect(res.status).toBe("Ok");
    if (res.status !== "Ok") return;

    const traceJson = JSON.stringify(res.trace);
    expect(traceJson).not.toContain(secret);
    const wrapEv = res.trace.events.find((e) => e.nodeId === "wrap");
    expect(wrapEv?.tainted).toBe(true);
    expect(wrapEv?.outcome.kind === "Produced" && wrapEv.outcome.value).toBe("Token=[REDACTED:Secret]");
  });

  test("67e: input-port PortSpec.redact scrubs sensitive fields arriving from a param node", async () => {
    const v = vec("67e");
    const secretEmail = v.secretEmail!;
    const catalog = createCatalog([
      flowable("consent.log_person", {
        trust: "T0",
        inputs: { person: Person },
        output: Text,
        async run({ person }) {
          return `Notified ${person.name} (${person.email})`;
        },
      }),
    ]);

    const res = await runFlow(v.flow, {
      catalog,
      env: { person: { name: "Sander", email: secretEmail } },
    });
    expect(res.status).toBe("Ok");
    if (res.status !== "Ok") return;

    const traceJson = JSON.stringify(res.trace);
    expect(traceJson).not.toContain(secretEmail);
    expect(traceJson).toContain("Sander");
    const paramEv = res.trace.events.find((e) => e.nodeId === "p");
    expect(paramEv?.tainted).toBe(true);
    const notifyEv = res.trace.events.find((e) => e.nodeId === "notify");
    expect(notifyEv?.tainted).toBe(true);
    expect(notifyEv?.outcome.kind === "Produced" && notifyEv.outcome.value).toBe(
      "Notified Sander ([REDACTED:Secret])",
    );
  });

  test("67f: offline replayFlow() verifies hash chain cleanly on tainted mid-flow secret traces", async () => {
    const v = vec("67f");
    const secret = v.secretToken!;
    const catalog = createCatalog([
      flowable("oauth.token", {
        trust: "T0",
        output: VaultToken,
        async run() {
          return { accessToken: secret, expiresIn: 900 };
        },
      }),
    ]);

    const res = await runFlow(v.flow, { catalog });
    expect(res.status).toBe("Ok");
    if (res.status !== "Ok") return;

    expect((await verifyTrace(res.trace)).ok).toBe(true);
    const replay = await replayFlow(v.flow, res.trace, { catalog });
    expect(replay.digestMatch).toBe(true);
    expect(replay.mismatched).toBe(0);
    expect(JSON.stringify(res.trace)).not.toContain(secret);
  });

  test("resumed await with Secret@1 redacts human-entered secret answer", async () => {
    const catalog = createCatalog([
      flowable("auth.use_otp", {
        trust: "T0",
        inputs: { otp: Secret },
        output: Text,
        async run({ otp }) {
          return `Verified ${otp}`;
        },
      }),
    ]);
    const flow = defineFlow("otp-demo", { catalog })
      .await("ask_otp", { protocol: Secret, awaiting: "approval" })
      .host("use", "auth.use_otp", { inputs: { otp: "ask_otp" } })
      .target("use")
      .build();

    const paused = await runFlow(flow, { catalog });
    expect(paused.status).toBe("Suspended");
    if (paused.status !== "Suspended") return;

    const otpVal = "otp-secret-9876543210abcdef";
    const done = await resumeFlow(flow, paused.suspension, otpVal, { catalog });
    expect(done.status).toBe("Ok");
    if (done.status !== "Ok") return;
    expect(JSON.stringify(done.trace)).not.toContain(otpVal);
    expect((await verifyTrace(done.trace)).ok).toBe(true);
  });

  test("built-in Secret protocol works in defineFlow().env() and enforces compile-time secret safety", async () => {
    const catalog = createCatalog([
      flowable("api.call", {
        trust: "T0",
        inputs: { token: Secret },
        output: Ok,
        async run({ token }) {
          return { ok: token.length > 0 };
        },
      }),
      flowable("log.write", {
        trust: "T0",
        inputs: { msg: Text },
        output: Ok,
        async run() {
          return { ok: true };
        },
      }),
    ]);

    const contract = defineFlow("secret-env-dx", { catalog })
      .env("apiKey", Secret, { required: true })
      .param("key", "apiKey", Secret)
      .host("call", "api.call", { inputs: { token: "key" } })
      .target("call");

    const flow = contract.build();
    expect(flow.env).toEqual([{ name: "apiKey", type: "Secret", required: true }]);
    const check = await contract.validate({ skipEnvCheck: true });
    expect(check.valid).toBe(true);

    // Compile-time safety checks verified by `tsc --noEmit`:
    const _compileChecks = () => {
      defineFlow("no-default-on-secret-proto", { catalog })
        // @ts-expect-error Secret env forbids default values at compile time
        .env("apiKey", Secret, { default: "hardcoded" });

      defineFlow("no-default-on-secret-str", { catalog })
        // @ts-expect-error "Secret" env forbids default values at compile time
        .env("apiKey", "Secret", { default: "hardcoded" });

      defineFlow("no-secret-into-text-logger", { catalog })
        .env("apiKey", Secret, { required: true })
        .param("key", "apiKey", Secret)
        // @ts-expect-error cannot wire Secret@1 node into plain Text@1 port
        .host("log", "log.write", { inputs: { msg: "key" } });
    };
    expect(typeof _compileChecks).toBe("function");
  });
});
