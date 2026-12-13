// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  computeDocumentDigest,
  computeNodeShapes,
  computeSuspensionDigest,
  createCatalog,
  replayFlow,
  resumeFlow,
  runFlow,
  sha256Digest,
  sha256ValueDigest,
  signSuspensionHmac,
  verifySuspensionHmac,
  verifyTrace,
  type FlowDefinition,
} from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

/**
 * Golden digests recorded from pre-WebCrypto node:crypto baseline (main) for the
 * fraglink static-viewer flow (decrypt -> validate -> approval -> hand-off).
 * Every digest MUST remain byte-identical under WebCrypto and the node adapter.
 */
const FRAGLINK_FLOW: FlowDefinition = {
  id: "fraglink-viewer",
  version: 1,
  env: [{ name: "passphrase", type: "Secret", required: true }],
  nodes: [
    { id: "pass", type: "param", name: "passphrase", schemaId: "Text@1" },
    { id: "decrypt", type: "host", kind: "frag.decrypt", trust: "T0" },
    { id: "approve", type: "await", schemaId: "Approval@1", awaiting: "approval", context: ["decrypted"] },
    { id: "handoff", type: "host", kind: "frag.handoff", trust: "T2" },
  ],
  edges: [
    { from: "pass", to: "decrypt", toPort: "key" },
    { from: "decrypt", to: "approve", toPort: "decrypted" },
    { from: "decrypt", to: "handoff", toPort: "payload" },
    { from: "approve", to: "handoff", toPort: "approval" },
  ],
  targets: ["handoff"],
};

const GOLDEN_DIGESTS = {
  docDigest: "sha256:a4a66088ad70067f7466b4302321702973b4dd66f97dfe7f97440e51dcf87390",
  shapes: {
    pass: "sha256:a22dc12391a0d79b5eb0001d0fd54b332874f718bf3d75b5ba98ecd759d83eeb",
    decrypt: "sha256:cdfafbceb5d58c770d01e5d9f3a751ea58e132571f8f28e7bef1ef01bf49cdf0",
    approve: "sha256:99948534a575fa8d18ff0974140a0b7a4627506f229190d1799c07a621d62dd0",
    handoff: "sha256:385cdae0b6a66dcf93beb729299bfed32cc1ce543db891193cc3bf7b3bcc595b",
  },
  valDigest: "sha256:5f0d5b562d5a76b0e52b56937bb57f797740786e966c765a556b5af8da8ae92a",
  strDigest: "sha256:673cfce80604543f4e77c58b95e7957ae249bc4ebaa5562c306954a6f7198d13",
  fixedSuspDigest: "sha256:059e9afb4e630f9973c2d7b053b764e2361666438debad0936b047cd744dd63e",
  fixedHmac: "hmac-sha256:499d813c8475eb4a9c3327e9da090a7ee08b097b206913c916eda0dde62e791a",
  emptyKeyHmac: "hmac-sha256:e64e1dec5152b65cc8f58796ed0480a2d64543dcbd301d5da72341dcba403f76",
  outputsDigest: "sha256:113eb9801366b1c1bb1eaf60819313fbe44773f27f6d17a990b8497a98d7fa38",
  traceDigest: "sha256:87794372db8d05e5e265cfb1ec2a8b06286bcc101a8809363815bee9d43b96c9",
  eventDigests: [
    { nodeId: "pass", eventDigest: "sha256:eddc048df63bb54d55e3288bf5e85284282a5160adc02eeca3418cc8043462ee" },
    { nodeId: "decrypt", eventDigest: "sha256:4344421c61cd466d7663a1816171800015500045378387ccb6305c1fcae9f425" },
    { nodeId: "approve", eventDigest: "sha256:e8dd61845b49e7dcc6efe3607a34d5139d3fa4c75a25826120259ea82f7de09e" },
    { nodeId: "handoff", eventDigest: "sha256:65349cfcd252d9df4fba3c25c35e057d28e1e62750d108bfa6bd9cccf4e1f4cf" },
  ],
};

function buildFraglinkCatalog() {
  return createCatalog({
    "frag.decrypt": {
      descriptor: {
        kind: "frag.decrypt",
        trust: "T0",
        inputs: [{ name: "key", schemaId: "Text@1" }],
        output: { name: "out", schemaId: "Payload@1" },
      },
      execute: async () => ({ doc: "hello-fraglink", ok: true }),
    },
    "frag.handoff": {
      descriptor: {
        kind: "frag.handoff",
        trust: "T2",
        inputs: [
          { name: "payload", schemaId: "Payload@1" },
          { name: "approval", schemaId: "Approval@1", ownerAnswer: true },
        ],
        output: { name: "out", schemaId: "Handoff@1" },
      },
      execute: async ({ inputs }) => ({ delivered: true, payload: inputs["payload"] ?? null }),
    },
  });
}

describe("Browser-safe Runrail core (WebCrypto seam, zero node: imports, zero Buffer)", () => {
  test("bun build --target=browser bundles src/index.ts cleanly with zero node: imports and zero Buffer", async () => {
    const proc = Bun.spawn(
      ["bun", "build", "--target=browser", join(REPO_ROOT, "src/index.ts")],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode, `bun build --target=browser failed:\n${stderr}`).toBe(0);
    expect(stdout.length).toBeGreaterThan(1000);
    // Guard against any node:* specifier slipping back into the browser bundle
    expect(stdout).not.toMatch(/["']node:[a-z0-9_/-]+["']/i);
    expect(stdout).not.toMatch(/\bnode:crypto\b|\bnode:fs\b|\bnode:buffer\b/);
    // Guard against Node Buffer global usage slipping into the core bundle
    expect(stdout).not.toMatch(/\bBuffer\.(from|byteLength|alloc|concat|isBuffer)\b/);
  });

  test("shared core source files contain zero node: imports and zero Buffer references", () => {
    const coreFiles = [
      "src/index.ts",
      "src/crypto.ts",
      "src/digest.ts",
      "src/trace.ts",
      "src/validate.ts",
      "src/engine.ts",
      "src/jsonlogic.ts",
      "src/mermaid.ts",
      "src/types.ts",
      "src/semantics.ts",
      "src/lint.ts",
      "src/authz/index.ts",
      "src/mcp/index.ts",
      "src/triggers/index.ts",
    ];
    for (const rel of coreFiles) {
      const content = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(content, `${rel} must not import node:*`).not.toMatch(/from\s+["']node:/);
      expect(content, `${rel} must not use Buffer`).not.toMatch(/\bBuffer\b/);
    }
  });

  test("crypto seam exports pure-TS timingSafeEqualBytes, utf8ByteLength, webCryptoAdapter, and separate node adapter", async () => {
    const cryptoMod = await import("../src/crypto.ts");
    const nodeMod = await import("../src/crypto-node.ts");

    const enc = new TextEncoder();
    expect(cryptoMod.timingSafeEqualBytes(enc.encode("abc"), enc.encode("abc"))).toBe(true);
    expect(cryptoMod.timingSafeEqualBytes(enc.encode("abc"), enc.encode("abd"))).toBe(false);
    expect(cryptoMod.timingSafeEqualBytes(enc.encode("abc"), enc.encode("abcd"))).toBe(false);
    expect(cryptoMod.timingSafeEqualBytes(new Uint8Array(0), new Uint8Array(0))).toBe(true);
    expect(cryptoMod.timingSafeEqualBytes(new Uint8Array(0), enc.encode("a"))).toBe(false);

    expect(cryptoMod.utf8ByteLength("hello")).toBe(5);
    expect(cryptoMod.utf8ByteLength("héllo")).toBe(6);
    expect(cryptoMod.utf8ByteLength("€100")).toBe(6);

    const id = cryptoMod.randomUuid();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    // WebCrypto and node:crypto adapters produce identical SHA-256 and HMAC-SHA-256 hex
    const payload = enc.encode("runrail-browser-safe-test");
    const key = enc.encode("fraglink-test-hmac-secret-32byte");
    expect(await cryptoMod.webCryptoAdapter.sha256Hex(payload)).toBe(
      await nodeMod.nodeCryptoAdapter.sha256Hex(payload),
    );
    expect(await cryptoMod.webCryptoAdapter.hmacSha256Hex(key, payload)).toBe(
      await nodeMod.nodeCryptoAdapter.hmacSha256Hex(key, payload),
    );
    expect(await cryptoMod.webCryptoAdapter.hmacSha256Hex(new Uint8Array(0), payload)).toBe(
      await nodeMod.nodeCryptoAdapter.hmacSha256Hex(new Uint8Array(0), payload),
    );
  });

  test("WebCrypto default core produces byte-identical digests to pre-refactor node:crypto baseline", async () => {
    const secret = "fraglink-test-hmac-secret-32byte";
    const catalog = buildFraglinkCatalog();
    const registry = Object.fromEntries(Object.entries(catalog).map(([k, v]) => [k, v.descriptor]));

    expect(await computeDocumentDigest(FRAGLINK_FLOW)).toBe(GOLDEN_DIGESTS.docDigest);
    expect(await computeNodeShapes(FRAGLINK_FLOW)).toEqual(GOLDEN_DIGESTS.shapes);
    expect(await sha256ValueDigest({ doc: "hello-fraglink", count: 42, zero: -0 })).toBe(GOLDEN_DIGESTS.valDigest);
    expect(await sha256Digest("runrail-browser-safe-test")).toBe(GOLDEN_DIGESTS.strDigest);

    const consumed = new Set<string>();
    const consumeSuspension = (r: { suspensionId: string }) => {
      if (consumed.has(r.suspensionId)) return false;
      consumed.add(r.suspensionId);
      return true;
    };

    const first = await runFlow(FRAGLINK_FLOW, {
      catalog,
      params: { passphrase: "top-secret-fraglink-key" },
      env: { passphrase: "top-secret-fraglink-key" },
      suspensionSecret: secret,
      consumeSuspension,
      newSuspensionId: () => "susp-fraglink-fixed-01",
    });
    expect(first.status).toBe("Suspended");
    if (first.status !== "Suspended") return;

    const fixedSusp = { ...first.suspension, suspendedAt: "2026-12-10T19:00:00.000Z" };
    const fixedSuspDigest = await computeSuspensionDigest(fixedSusp);
    expect(fixedSuspDigest).toBe(GOLDEN_DIGESTS.fixedSuspDigest);

    const fixedHmac = await signSuspensionHmac(fixedSuspDigest, secret);
    expect(fixedHmac).toBe(GOLDEN_DIGESTS.fixedHmac);
    expect(await verifySuspensionHmac(fixedSuspDigest, fixedHmac, secret)).toBe(true);
    expect(await verifySuspensionHmac(fixedSuspDigest, fixedHmac.slice(0, -1) + "0", secret)).toBe(false);
    expect(await signSuspensionHmac(fixedSuspDigest, "")).toBe(GOLDEN_DIGESTS.emptyKeyHmac);

    const resumed = await resumeFlow(FRAGLINK_FLOW, first.suspension, { approved: true }, {
      catalog,
      params: { passphrase: "top-secret-fraglink-key" },
      env: { passphrase: "top-secret-fraglink-key" },
      suspensionSecret: secret,
      consumeSuspension,
      subject: { type: "operator", id: "viewer@fraglink" },
      authorizeResume: async () => ({ decision: true, channel: "approval" }),
    });
    expect(resumed.status).toBe("Ok");
    if (resumed.status !== "Ok") return;

    expect(resumed.trace.documentDigest).toBe(GOLDEN_DIGESTS.docDigest);
    expect(resumed.trace.outputsDigest).toBe(GOLDEN_DIGESTS.outputsDigest);
    expect(resumed.trace.traceDigest).toBe(GOLDEN_DIGESTS.traceDigest);
    expect(
      resumed.trace.events.map((e) => ({ nodeId: e.nodeId, eventDigest: e.eventDigest })),
    ).toEqual(GOLDEN_DIGESTS.eventDigests);

    expect((await verifyTrace(resumed.trace)).ok).toBe(true);
    const replayed = await replayFlow(FRAGLINK_FLOW, resumed.trace, {
      registry,
      params: { passphrase: "top-secret-fraglink-key" },
      env: { passphrase: "top-secret-fraglink-key" },
    });
    expect(replayed.digestMatch).toBe(true);
    expect(replayed.noMismatch).toBe(true);
  });

  test("nodeCryptoAdapter produces identical digests when injected via setCryptoAdapter", async () => {
    const cryptoMod = await import("../src/crypto.ts");
    const nodeMod = await import("../src/crypto-node.ts");
    try {
      nodeMod.useNodeCrypto();
      expect(await computeDocumentDigest(FRAGLINK_FLOW)).toBe(GOLDEN_DIGESTS.docDigest);
      expect(await sha256Digest("runrail-browser-safe-test")).toBe(GOLDEN_DIGESTS.strDigest);
      expect(await signSuspensionHmac(GOLDEN_DIGESTS.fixedSuspDigest, "fraglink-test-hmac-secret-32byte")).toBe(
        GOLDEN_DIGESTS.fixedHmac,
      );
    } finally {
      cryptoMod.resetCryptoAdapter();
    }
  });
});
