// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import flowSchema from "../spec/v1/flow.schema.json" with { type: "json" };
import suspensionSchema from "../spec/v1/suspension.schema.json" with { type: "json" };
import suite from "../spec/v1/conformance/suite.json" with { type: "json" };
import {
  canonicalJson,
  chainTraceEvents,
  computeDocumentDigest,
  computeDocumentPreimage,
  computeEventPreimage,
  computeNodeShapes,
  computeSuspensionDigest,
  computeTracePreimage,
  type ConsumeSuspensionHook,
  createCatalog,
  evalJsonLogic,
  type ExecutorDescriptor,
  type FlowDefinition,
  finalizeTrace,
  type HostExecutor,
  JSONLOGIC_OPERATORS,
  JsonLogicError,
  type JsonValue,
  type Placement,
  replayFlow,
  resumeFlow,
  runFlow,
  sha256Digest,
  sha256ValueDigest,
  signSuspensionHmac,
  stripEventDigests,
  type Suspension,
  SUSPENSION_ID_PATTERN,
  type TraceEvent,
  validateAndPlan,
  validateFlow,
  verifyAccounting,
  verifyTrace,
} from "../src/index.ts";
import { createAuthzenAuthorizer } from "../src/authz/index.ts";

const FIXTURE_REGISTRY = suite.fixtureRegistry.executors as unknown as Record<string, ExecutorDescriptor>;
const DEFAULT_SUSPENSION_SECRET: string | undefined =
  "defaultSuspensionSecret" in suite && typeof suite.defaultSuspensionSecret === "string"
    ? suite.defaultSuspensionSecret
    : undefined;

const MOCK_EXECUTORS: Record<string, HostExecutor> = {
  "mock.const": ({ config }) => (config["value"] ?? null) as JsonValue,
  "mock.fail": ({ config }) => {
    throw new Error(String(config["message"] ?? "forced failure"));
  },
  "mock.custom_err": () => {
    const err = new Error("Custom database timeout") as Error & { code: string };
    err.code = "custom_db_timeout";
    throw err;
  },
  "mock.secret_consumer": ({ inputs }) => ({
    receivedLiveSecret: inputs["secret"] === "sk-live-rebind-secret",
    echoed: inputs["secret"] ?? null,
  }),
  "mock.t2_action": ({ inputs }) => ({
    executed: true,
    approvedBy: (inputs["approval"] as Record<string, JsonValue>)?.["actor"] ?? "owner",
  }),
  "mock.ping_host": ({ inputs }) => {
    if (inputs["host"] === "bad-host") throw new Error("unreachable");
    return { host: inputs["host"] ?? "unknown", ok: true };
  },
  "mock.typed_int": ({ inputs }) => Number(inputs["count"] ?? 0),
  "mock.slow_gpu": async ({ config }) => {
    await new Promise((r) => setTimeout(r, Number(config["ms"] ?? 30)));
    return { ok: true };
  },
  "mock.echo_placement": ({ placement }) => ({
    device: placement?.device ?? "self",
    rung: placement?.rung ?? "local",
  }),
  "mock.lossy_filter": () => ({
    value: [1, 2, 3, 4, 5, 6, 7],
    extras: {
      accountedIn: 10,
      accountedOut: 7,
      accountedDropped: 1,
      accountedBecause: "1 duplicate removed (2 silently lost!)",
    },
  }),
  "probe.http": ({ inputs }) => ({
    status: 503,
    url: inputs["url"] ?? "https://example.invalid/health",
  }),
  "service.restart": ({ inputs }) => ({
    restarted: true,
    service: inputs["service"] ?? "api",
    approved: Boolean((inputs["approval"] as Record<string, JsonValue> | undefined)?.["approved"]),
  }),
  "notify.log": ({ inputs }) => ({
    logged: true,
    approval: inputs["approval"] ?? null,
  }),
  "mock.echo_fail_secret": ({ inputs }) => {
    throw new Error(`Upstream rejected auth header: ${String(inputs["header"] ?? "")}`);
  },
  "mock.t1_versioned": () => ({
    value: { ok: true },
    executor: { model: "qwen2.5-7b-instruct" },
  }),
  "mock.t2_idempotent": ({ inputs }) => ({
    executed: true,
    idempotent: true,
    approved: Boolean((inputs["approval"] as Record<string, JsonValue> | undefined)?.["approved"]),
  }),
  "mock.t2_slow": async ({ config }) => {
    // Deliberately ignores AbortSignal to verify R1b-2 prevents non-idempotent gated retries after timeout.
    await new Promise((r) => setTimeout(r, Number(config["ms"] ?? 40)));
    return { executed: true, slow: true };
  },
  "mock.t2_idempotent_fail": () => {
    throw new Error("idempotent gated executor forced failure");
  },
  "mock.unregistered_fail": () => {
    throw new Error("unregistered executor forced failure");
  },
};

function makeCaseIdFactory(caseId: string, preset?: string[]): () => string {
  let idx = 0;
  return () => {
    if (preset && idx < preset.length) return preset[idx++]!;
    idx++;
    return `susp-${caseId}-${idx}`;
  };
}

function makeMemoryConsumeStore(): {
  hook: ConsumeSuspensionHook;
  getCalls: () => number;
} {
  const used = new Set<string>();
  let calls = 0;
  return {
    hook: ({ suspensionId }) => {
      calls++;
      if (used.has(suspensionId)) return false;
      used.add(suspensionId);
      return true;
    },
    getCalls: () => calls,
  };
}

function resolveConsumeHook(
  spec: unknown,
  mem: { hook: ConsumeSuspensionHook },
  onThrowCall?: () => void,
): ConsumeSuspensionHook | undefined {
  if (spec === null) return undefined;
  if (spec === "throws") {
    return () => {
      onThrowCall?.();
      throw new Error("simulated consumeSuspension store failure");
    };
  }
  if (spec === "returnsObject") {
    return () => {
      onThrowCall?.();
      return { rowCount: 0 } as unknown as boolean;
    };
  }
  return mem.hook;
}

function resolveCaseSecret(tc: Record<string, unknown>, key: "suspensionSecret" | "resumeSuspensionSecret" = "suspensionSecret"): string | undefined {
  if (key in tc) {
    const v = tc[key];
    return typeof v === "string" ? v : undefined;
  }
  if (key === "resumeSuspensionSecret" && "suspensionSecret" in tc) {
    const v = tc["suspensionSecret"];
    return typeof v === "string" ? v : undefined;
  }
  return DEFAULT_SUSPENSION_SECRET;
}

async function applySuspensionTamper(
  original: Suspension,
  tamper: Record<string, unknown> | undefined,
  secretForResign?: string,
): Promise<Suspension> {
  const copy = structuredClone(original);
  if (!tamper) return copy;
  const op = String(tamper["op"] ?? "none");
  if (op === "setPin") {
    copy.pins[String(tamper["name"])] = tamper["value"] as JsonValue;
  } else if (op === "deleteSignature") {
    delete copy.signature;
  } else if (op === "setAtNodeId") {
    copy.atNodeId = String(tamper["value"]);
  } else if (op === "setSuspensionId") {
    copy.suspensionId = String(tamper["value"]);
  } else if (op === "appendPriorEvent") {
    copy.priorEvents.push(tamper["event"] as TraceEvent);
  } else if (op === "corruptPinsNull") {
    (copy as unknown as Record<string, unknown>)["pins"] = null;
  }
  if (tamper["recomputeSuspensionDigest"]) {
    copy.suspensionDigest = await computeSuspensionDigest(copy);
  }
  if (tamper["resign"] && secretForResign !== undefined) {
    copy.signature = {
      alg: "hmac-sha256",
      value: await signSuspensionHmac(copy.suspensionDigest, secretForResign),
    };
  }
  return copy;
}

function assertCallCounts(
  actual: Record<string, number>,
  expected: Record<string, number> | undefined,
): void {
  if (!expected) return;
  for (const [k, count] of Object.entries(expected)) {
    expect(actual[k] ?? 0).toBe(count);
  }
}

const MOCK_SCHEDULER = (node: { needs?: string[] }): Placement =>
  node.needs?.includes("llm.gpu")
    ? { device: "gpu-node-1", rung: "nats-mesh" }
    : { device: "local-host", rung: "local" };

describe("RFC 8785 (JCS) & Merkle Shapes.document Vectors", () => {
  for (const vec of suite.jcsVectors) {
    test(`jcs:${vec.name}`, async () => {
      const val = "inputText" in vec && typeof vec.inputText === "string" ? JSON.parse(vec.inputText) : vec.input;
      expect(canonicalJson(val)).toBe(vec.canonical);
      expect(await sha256ValueDigest(val)).toBe(vec.digest);
    });
  }

  test("jcs:rfc8785-negative-zero-programmatic", async () => {
    // JSON source cannot represent -0 distinct from 0, so test IEEE 754 -0 directly in memory.
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson({ negZero: -0 })).toBe('{"negZero":0}');
    expect(await sha256ValueDigest({ negZero: -0 })).toBe(await sha256ValueDigest({ negZero: 0 }));
  });

  test(`jcs:${suite.documentDigestExclusionVector.name}`, async () => {
    const v = suite.documentDigestExclusionVector;
    // Independently verify every intermediate Merkle preimage
    expect(canonicalJson(v.flowA.nodes[0])).toBe(v.intermediates.ownInput);
    expect(await sha256Digest(v.intermediates.nodePreimage)).toBe(v.intermediates.nodeShape);
    expect(await sha256Digest(v.intermediates.documentPreimage)).toBe(v.expectedDigest);
    const dA = await computeDocumentDigest(v.flowA as unknown as FlowDefinition);
    const dB = await computeDocumentDigest(v.flowB as unknown as FlowDefinition);
    expect(dA).toBe(v.expectedDigest);
    expect(dB).toBe(v.expectedDigest);
    expect(dA).toBe(dB);
  });
});

describe(`Runrail v1 Conformance Suite (${suite.cases.length} cases)`, () => {
  for (const tc of suite.cases) {
    test(`${tc.id} - ${tc.description}`, async () => {
      const kind = "kind" in tc ? String(tc.kind) : "standard";

      if (kind === "digestPair" && "flowA" in tc && "flowB" in tc) {
        const dA = await computeDocumentDigest(tc.flowA as unknown as FlowDefinition);
        const dB = await computeDocumentDigest(tc.flowB as unknown as FlowDefinition);
        const wantEqual = Boolean("digestsEqual" in tc.expect && tc.expect.digestsEqual);
        if (wantEqual) expect(dA).toBe(dB);
        else expect(dA).not.toBe(dB);
        return;
      }

      if (kind === "standingGrantShape" && "flow" in tc && "mutatedFlow" in tc && "grantNodeId" in tc) {
        const orig = tc.flow as unknown as FlowDefinition;
        const mut = tc.mutatedFlow as unknown as FlowDefinition;
        const nodeId = String(tc.grantNodeId);
        const origShape = (await computeNodeShapes(orig))[nodeId]!;
        expect(origShape.startsWith("sha256:")).toBe(true);

        // Raw nodeId grant MUST NOT satisfy shape-bound standingGrants
        const rawAttempt = await validateAndPlan(orig, { registry: FIXTURE_REGISTRY, standingGrants: [nodeId] });
        expect(rawAttempt.valid).toBe(false);
        expect(rawAttempt.issues.some((i) => i.code === "missing_owner_answer")).toBe(true);

        // Exact shape(nodeId) grant authorizes the unmodified node
        const granted = await validateAndPlan(orig, { registry: FIXTURE_REGISTRY, standingGrants: [origShape] });
        expect(granted.valid).toBe(true);

        // Mutating config changes shape(nodeId) and invalidates the old grant
        const afterMut = await validateAndPlan(mut, { registry: FIXTURE_REGISTRY, standingGrants: [origShape] });
        expect(afterMut.valid).toBe(false);
        expect(afterMut.issues.some((i) => i.code === "missing_owner_answer")).toBe(true);
        return;
      }

      if (kind === "suspensionHmacVector" && "input" in tc) {
        const inp = tc.input as unknown as { suspensionDigest: string; secretUtf8: string };
        const exp = tc.expect as unknown as { signature: { alg: string; value: string } };
        expect(exp.signature.alg).toBe("hmac-sha256");
        expect(await signSuspensionHmac(inp.suspensionDigest, inp.secretUtf8)).toBe(exp.signature.value);
        return;
      }

      if (kind === "secretRedactionCheck" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const env = ("env" in tc ? tc.env : {}) as Record<string, JsonValue>;
        const params = ("params" in tc ? tc.params : undefined) as Record<string, JsonValue> | undefined;
        const subflows = ("subflows" in tc ? tc.subflows : undefined) as Record<string, FlowDefinition> | undefined;
        const res = await runFlow(flow, { registry: FIXTURE_REGISTRY, executors: MOCK_EXECUTORS, subflows, env, params });
        const expStatus = "status" in tc.expect && tc.expect.status ? String(tc.expect.status) : "Failed";
        expect(String(res.status)).toBe(expStatus);
        const traceStr = "trace" in res && res.trace ? JSON.stringify(res.trace) : JSON.stringify(res);
        if ("mustNotContain" in tc.expect && tc.expect.mustNotContain) {
          expect(traceStr).not.toContain(String(tc.expect.mustNotContain));
        }
        if ("mustContain" in tc.expect && tc.expect.mustContain) {
          expect(traceStr).toContain(String(tc.expect.mustContain));
        }
        if ("taintedNodeIds" in tc.expect && Array.isArray(tc.expect.taintedNodeIds) && "trace" in res && res.trace) {
          const actualTainted = res.trace.events.filter((e) => e.tainted === true).map((e) => e.nodeId);
          for (const nid of tc.expect.taintedNodeIds as string[]) {
            expect(actualTainted).toContain(nid);
          }
        }
        return;
      }

      if (kind === "catalogDowngradeCheck" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const catalog = createCatalog(
          Object.fromEntries(
            Object.entries(FIXTURE_REGISTRY).map(([k, descriptor]) => [
              k,
              { descriptor, execute: MOCK_EXECUTORS[k] ?? (() => ({ ok: true })) },
            ]),
          ),
        );
        const overrideRegistry = ("overrideRegistry" in tc ? tc.overrideRegistry : {}) as Record<string, ExecutorDescriptor>;
        const v = await validateFlow(flow, { catalog, registry: overrideRegistry });
        expect(v.valid).toBe(false);
        const expectedCodes = ("errorCodes" in tc.expect && Array.isArray(tc.expect.errorCodes)
          ? (tc.expect.errorCodes as string[])
          : ["errorCode" in tc.expect ? String(tc.expect.errorCode) : ""]).filter(Boolean);
        for (const code of expectedCodes) {
          expect(v.issues.some((i) => i.code === code)).toBe(true);
        }
        return;
      }

      if (kind === "replayHardeningCheck" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const scenario = String("scenario" in tc ? tc.scenario : "");
        if (scenario === "invalidExprAndAccounting") {
          const runRes = await runFlow(flow, { registry: FIXTURE_REGISTRY, executors: MOCK_EXECUTORS });
          expect(runRes.status).toBe("Failed");
          if (runRes.status !== "Failed" || !runRes.trace) return;
          // 1. Replaying legitimate Failed:invalid_expression trace MUST NOT throw and MUST match!
          const repOk = await replayFlow(flow, runRes.trace, { registry: FIXTURE_REGISTRY });
          expect(repOk.digestMatch).toBe(true);
          expect(repOk.mismatches).toEqual([]);
          // 2. Tamper accounting header to be imbalanced while recomputing traceDigest -> replayFlow MUST flag $accounting!
          const badAcctDraft = structuredClone(runRes.trace);
          badAcctDraft.accounting.entered = 99;
          const badAcct = await finalizeTrace({ ...badAcctDraft, events: stripEventDigests(badAcctDraft.events) });
          const repBad = await replayFlow(flow, badAcct, { registry: FIXTURE_REGISTRY });
          expect(repBad.digestMatch).toBe(false);
          expect(repBad.mismatches.some((m) => m.nodeId === "$accounting")).toBe(true);
        } else if (scenario === "hostSkipAndStopLevel") {
          // 1. Forge a Produced host downstream of a skipped required port (ready omitted) -> replayFlow MUST flag mismatch!
          const runRes = await runFlow(flow, {
            registry: FIXTURE_REGISTRY,
            executors: MOCK_EXECUTORS,
            suspensionSecret: DEFAULT_SUSPENSION_SECRET,
            consumeSuspension: makeMemoryConsumeStore().hook,
          });
          expect(runRes.status).toBe("Partial");
          if (runRes.status !== "Partial") return;
          const forgedDraft = structuredClone(runRes.trace);
          const consumerEv = forgedDraft.events.find((e) => e.nodeId === "consumer");
          expect(consumerEv).toBeDefined();
          consumerEv!.outcome = { kind: "Produced", value: 42, digest: await sha256ValueDigest(42) };
          forgedDraft.outputsDigest = await sha256ValueDigest({ consumer: 42 });
          forgedDraft.accounting = { entered: 2, left: 1, dropped: 1, balanced: true, reasons: { "Skipped:PredicateFalse": 1 } };
          const forged = await finalizeTrace({ ...forgedDraft, events: stripEventDigests(forgedDraft.events) });
          const repForged = await replayFlow(flow, forged, { registry: FIXTURE_REGISTRY });
          expect(repForged.digestMatch).toBe(false);
          expect(repForged.mismatches.some((m) => m.nodeId === "consumer")).toBe(true);
          // 2. Delete an event from level 0 (< earliestStopLevel = 1 where Awaiting stops) -> replayFlow MUST flag missing_event!
          const suspFlow: FlowDefinition = {
            id: "r1e-stop-level",
            version: 1,
            nodes: [
              { type: "host", id: "p0", kind: "probe.http" },
              { type: "await", id: "ask1", schemaId: "Approval@1", awaiting: "approval", after: ["p0"] },
              { type: "host", id: "act2", kind: "service.restart" },
            ],
            edges: [{ from: "ask1", to: "act2", toPort: "approval" }],
            targets: ["act2"],
          };
          const sRun = await runFlow(suspFlow, {
            registry: FIXTURE_REGISTRY,
            executors: MOCK_EXECUTORS,
            suspensionSecret: DEFAULT_SUSPENSION_SECRET,
            consumeSuspension: makeMemoryConsumeStore().hook,
          });
          expect(sRun.status).toBe("Suspended");
          if (sRun.status !== "Suspended") return;
          const droppedDraft = structuredClone(sRun.trace);
          droppedDraft.events = droppedDraft.events.filter((e) => e.nodeId !== "p0");
          const droppedL0 = await finalizeTrace({ ...droppedDraft, events: stripEventDigests(droppedDraft.events) });
          const repDropped = await replayFlow(suspFlow, droppedL0, { registry: FIXTURE_REGISTRY });
          expect(repDropped.digestMatch).toBe(false);
          expect(repDropped.mismatches.some((m) => m.nodeId === "p0" && m.actual === "missing_event")).toBe(true);
        }
        return;
      }

      if (kind === "digestLegacy" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const preimage = await computeDocumentPreimage(flow);
        const digest = await computeDocumentDigest(flow);
        if ("documentPreimageEndsWith" in tc.expect && tc.expect.documentPreimageEndsWith) {
          expect(preimage.endsWith(String(tc.expect.documentPreimageEndsWith))).toBe(true);
        }
        if ("documentPreimageNotContains" in tc.expect && tc.expect.documentPreimageNotContains) {
          expect(preimage).not.toContain(String(tc.expect.documentPreimageNotContains));
        }
        if ("expectedDigest" in tc.expect && tc.expect.expectedDigest) {
          expect(digest).toBe(String(tc.expect.expectedDigest));
        }
        return;
      }

      if (kind === "traceChainVector" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const res = await runFlow(flow, { registry: FIXTURE_REGISTRY, executors: MOCK_EXECUTORS });
        expect(res.status).toBe("Ok");
        if (res.status !== "Ok") return;
        const exp = tc.expect as unknown as {
          documentDigest: string;
          eventPreimages: string[];
          eventDigests: string[];
          tracePreimage: string;
          traceDigest: string;
        };
        expect(res.trace.documentDigest).toBe(exp.documentDigest);
        let prev = res.trace.documentDigest;
        for (let i = 0; i < exp.eventDigests.length; i++) {
          const pre = computeEventPreimage(prev, res.trace.events[i]!);
          expect(pre).toBe(exp.eventPreimages[i]!);
          expect(await sha256Digest(pre)).toBe(exp.eventDigests[i]!);
          expect(res.trace.events[i]!.eventDigest).toBe(exp.eventDigests[i]!);
          prev = exp.eventDigests[i]!;
        }
        const { events: _e, traceDigest: _td, signature: _s, ...header } = res.trace;
        const trPre = computeTracePreimage(prev, header);
        expect(trPre).toBe(exp.tracePreimage);
        expect(await sha256Digest(trPre)).toBe(exp.traceDigest);
        expect(res.trace.traceDigest).toBe(exp.traceDigest);
        expect((await verifyTrace(res.trace)).ok).toBe(true);
        return;
      }

      if (kind === "traceTamper" && "flow" in tc && "tamper" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const res = await runFlow(flow, { registry: FIXTURE_REGISTRY, executors: MOCK_EXECUTORS });
        expect(res.status === "Ok" || res.status === "Partial").toBe(true);
        if (res.status !== "Ok" && res.status !== "Partial") return;
        expect((await verifyTrace(res.trace)).ok).toBe(true);
        const tampered = structuredClone(res.trace);
        if (tc.tamper === "removeFirstEvent") {
          tampered.events.shift();
        } else if (tc.tamper === "editSkipReason") {
          const skipped = tampered.events.find((e) => e.outcome.kind === "Skipped");
          expect(skipped).toBeDefined();
          if (skipped && skipped.outcome.kind === "Skipped") {
            skipped.outcome.reason = "UpstreamSkipped";
          }
        }
        const verified = await verifyTrace(tampered);
        expect(verified.ok).toBe(false);
        if (!verified.ok) expect(verified.code).toBe("trace_chain_mismatch");
        const rep = await replayFlow(flow, tampered, { registry: FIXTURE_REGISTRY });
        expect(rep.digestMatch).toBe(false);
        expect(rep.result.status).toBe("Failed");
        if (rep.result.status === "Failed") expect(rep.result.code).toBe("trace_chain_mismatch");
        return;
      }

      if (kind === "taintReplay" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const env = ("env" in tc ? tc.env : {}) as Record<string, JsonValue>;
        const res = await runFlow(flow, { registry: FIXTURE_REGISTRY, executors: MOCK_EXECUTORS, env });
        expect(res.status).toBe("Ok");
        if (res.status !== "Ok") return;
        expect((await verifyTrace(res.trace)).ok).toBe(true);
        const exp = tc.expect as unknown as {
          taintedNodeIds: string[];
          unverifiableNodeIds: string[];
          verified: number;
          unverifiable: number;
          mismatched: number;
          digestMatch: boolean;
          outputsDigest: "match" | "mismatch" | "unverifiable";
        };
        const actualTainted = res.trace.events.filter((e) => e.tainted === true).map((e) => e.nodeId);
        expect(actualTainted).toEqual(exp.taintedNodeIds);
        // Offline replay WITHOUT secrets supplied in env
        const rep = await replayFlow(flow, res.trace, { registry: FIXTURE_REGISTRY });
        expect(rep.digestMatch).toBe(exp.digestMatch);
        expect(rep.verified).toBe(exp.verified);
        expect(rep.unverifiable).toBe(exp.unverifiable);
        expect(rep.mismatched).toBe(exp.mismatched);
        expect(rep.unverifiableNodeIds).toEqual(exp.unverifiableNodeIds);
        expect(rep.outputsDigest).toBe(exp.outputsDigest);
        return;
      }

      if (kind === "resumedChainCheck" && "flow" in tc && "resumeAnswer" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const suspSecret = resolveCaseSecret(tc as Record<string, unknown>);
        const mem = makeMemoryConsumeStore();
        const newSuspensionId = makeCaseIdFactory(tc.id);
        const first = await runFlow(flow, {
          registry: FIXTURE_REGISTRY,
          executors: MOCK_EXECUTORS,
          suspensionSecret: suspSecret,
          consumeSuspension: mem.hook,
          newSuspensionId,
        });
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;
        // ADR-0006 §5: priorEvents carry no eventDigest
        expect(first.suspension.priorEvents.every((e) => e.eventDigest === undefined)).toBe(true);
        const resumed = await runFlow(flow, {
          registry: FIXTURE_REGISTRY,
          executors: MOCK_EXECUTORS,
          suspensionSecret: suspSecret,
          consumeSuspension: mem.hook,
          newSuspensionId,
          resume: { suspension: first.suspension, answer: tc.resumeAnswer as unknown as JsonValue },
        });
        expect(resumed.status).toBe("Ok");
        if (resumed.status !== "Ok") return;
        expect((await verifyTrace(resumed.trace)).ok).toBe(true);
        const rechained = await chainTraceEvents(resumed.trace.documentDigest, resumed.trace.events);
        expect(rechained.map((e) => e.eventDigest)).toEqual(resumed.trace.events.map((e) => e.eventDigest));
        return;
      }

      if (kind === "authzResume" && "flow" in tc && "scenario" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const suspSecret = resolveCaseSecret(tc as Record<string, unknown>);
        const mem = makeMemoryConsumeStore();
        const newSuspensionId = makeCaseIdFactory(tc.id);
        const invoked: string[] = [];
        const tracked: Record<string, HostExecutor> = {};
        for (const [k, fn] of Object.entries(MOCK_EXECUTORS)) {
          tracked[k] = (ctx) => {
            invoked.push(ctx.node.id);
            return fn(ctx);
          };
        }
        const first = await runFlow(flow, {
          registry: FIXTURE_REGISTRY,
          executors: tracked,
          suspensionSecret: suspSecret,
          consumeSuspension: mem.hook,
          newSuspensionId,
        });
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;

        if (tc.scenario === "denyThenAllow") {
          invoked.length = 0;
          const denied = await runFlow(flow, {
            registry: FIXTURE_REGISTRY,
            executors: tracked,
            suspensionSecret: suspSecret,
            consumeSuspension: mem.hook,
            newSuspensionId,
            subject: { type: "agent", id: "bot-1" },
            authorizeResume: () => ({ decision: false }),
            resume: { suspension: first.suspension, answer: tc.resumeAnswer as unknown as JsonValue },
          });
          expect(denied.status).toBe("Failed");
          if (denied.status === "Failed") expect(denied.code).toBe("resume_not_authorized");
          expect(invoked).toEqual([]);
          // Suspension remains resumable once an authorized human answers
          const allowed = await runFlow(flow, {
            registry: FIXTURE_REGISTRY,
            executors: tracked,
            suspensionSecret: suspSecret,
            consumeSuspension: mem.hook,
            newSuspensionId,
            subject: { type: "user", id: "alice@viaalink" },
            authorizeResume: () => ({ decision: true, channel: "approval", policyVersion: "v1" }),
            resume: { suspension: first.suspension, answer: tc.resumeAnswer as unknown as JsonValue },
          });
          expect(allowed.status).toBe("Ok");
          expect(invoked).toEqual(["restart"]);
        } else if (tc.scenario === "allowAndReplay") {
          const allowed = await runFlow(flow, {
            registry: FIXTURE_REGISTRY,
            executors: tracked,
            suspensionSecret: suspSecret,
            consumeSuspension: mem.hook,
            newSuspensionId,
            subject: { type: "user", id: "alice@viaalink" },
            authorizeResume: (req) => {
              expect(req.action.name).toBe("runrail.resume");
              expect(Array.isArray(req.context?.["gates"])).toBe(true);
              return { decision: true, channel: "approval", policyVersion: "cedar-v1", decisionId: "dec-42" };
            },
            resume: { suspension: first.suspension, answer: tc.resumeAnswer as unknown as JsonValue },
          });
          expect(allowed.status).toBe("Ok");
          if (allowed.status !== "Ok") return;
          const awaitEv = allowed.trace.events.find((e) => e.nodeId === "ask");
          expect(awaitEv?.approver).toEqual({
            subject: { type: "user", id: "alice@viaalink" },
            channel: "approval",
            policyVersion: "cedar-v1",
            decisionId: "dec-42",
          });
          // Replay succeeds with NO authz hook supplied
          const rep = await replayFlow(flow, allowed.trace, { registry: FIXTURE_REGISTRY });
          expect(rep.digestMatch).toBe(true);
          expect(rep.outputsDigest).toBe("match");
        } else if (tc.scenario === "channelMismatch") {
          const mismatch = await runFlow(flow, {
            registry: FIXTURE_REGISTRY,
            executors: tracked,
            suspensionSecret: suspSecret,
            consumeSuspension: mem.hook,
            newSuspensionId,
            subject: { type: "user", id: "alice@viaalink" },
            authorizeResume: () => ({ decision: true, channel: "mobile_push" }),
            resume: { suspension: first.suspension, answer: tc.resumeAnswer as unknown as JsonValue },
          });
          expect(mismatch.status).toBe("Failed");
          if (mismatch.status === "Failed") expect(mismatch.code).toBe("resume_channel_mismatch");
        }
        return;
      }

      if (kind === "authzCall" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const res = await runFlow(flow, {
          registry: FIXTURE_REGISTRY,
          executors: MOCK_EXECUTORS,
          subject: { type: "agent", id: "assistant-1" },
          authorizeCall: (req) => {
            expect(req.action.name).toBe("runrail.call");
            expect(req.resource.properties.effectiveTrust).toBe("T1");
            return { decision: false };
          },
        });
        expect(res.status).toBe("Partial");
        if (res.status !== "Partial") return;
        expect(verifyAccounting(res.trace).ok).toBe(true);
        expect((await verifyTrace(res.trace)).ok).toBe(true);
        const s1 = res.trace.events.find((e) => e.nodeId === "step1");
        const s2 = res.trace.events.find((e) => e.nodeId === "step2");
        expect(s1?.outcome.kind === "Failed" ? s1.outcome.code : "").toBe("policy_denied");
        expect(s2?.outcome.kind === "Skipped" ? s2.outcome.reason : "").toBe("UpstreamFailed");
        expect(res.trace.accounting.reasons["Failed:policy_denied"]).toBe(1);
        expect(res.trace.accounting.reasons["Skipped:UpstreamFailed"]).toBe(1);
        return;
      }

      if (kind === "suspensionGates" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const mem = makeMemoryConsumeStore();
        const first = await runFlow(flow, {
          registry: FIXTURE_REGISTRY,
          executors: MOCK_EXECUTORS,
          suspensionSecret: DEFAULT_SUSPENSION_SECRET,
          consumeSuspension: mem.hook,
          newSuspensionId: makeCaseIdFactory(tc.id),
        });
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;
        const exp = tc.expect as unknown as {
          gateNodeId: string;
          dynamic: boolean;
          config?: Record<string, JsonValue>;
        };
        const gate = first.suspension.gates?.find((g) => g.nodeId === exp.gateNodeId);
        expect(gate).toBeDefined();
        expect(gate?.dynamic).toBe(exp.dynamic);
        expect(gate?.shape.startsWith("sha256:")).toBe(true);
        if (exp.config) expect(gate?.config).toEqual(exp.config);
        return;
      }

      if (kind === "executorIdentity" && "flow" in tc) {
        const flow = tc.flow as unknown as FlowDefinition;
        const res = await runFlow(flow, { registry: FIXTURE_REGISTRY, executors: MOCK_EXECUTORS });
        expect(res.status).toBe("Ok");
        if (res.status !== "Ok") return;
        const ev = res.trace.events.find((e) => e.nodeId === "call");
        if ("tamperModel" in tc && tc.tamperModel) {
          const tampered = structuredClone(res.trace);
          tampered.events[0]!.executor!.model = "gpt-fake";
          const check = await verifyTrace(tampered);
          expect(check.ok).toBe(false);
          const rep = await replayFlow(flow, tampered, { registry: FIXTURE_REGISTRY });
          expect(rep.digestMatch).toBe(false);
          expect(rep.result.status).toBe("Failed");
          if (rep.result.status === "Failed") expect(rep.result.code).toBe("trace_chain_mismatch");
        } else {
          expect(ev?.executor?.version).toBe("2.3.1");
          expect(ev?.executor?.model).toBe("qwen2.5-7b-instruct");
          expect((await verifyTrace(res.trace)).ok).toBe(true);
        }
        return;
      }

      const flow = ("flow" in tc ? tc.flow : undefined) as unknown as FlowDefinition;
      const env = ("env" in tc ? tc.env : {}) as Record<string, JsonValue>;
      const params = ("params" in tc ? tc.params : undefined) as Record<string, JsonValue> | undefined;
      const subflows = ("subflows" in tc ? tc.subflows : undefined) as
        | Record<string, FlowDefinition>
        | undefined;
      const humanChannels = ("humanChannels" in tc ? tc.humanChannels : undefined) as
        | string[]
        | undefined;
      const tcRec = tc as Record<string, unknown>;
      const caseRegistry: Record<string, ExecutorDescriptor> | undefined =
        "registry" in tcRec
          ? tcRec["registry"] === "omitted"
            ? undefined
            : (tcRec["registry"] as Record<string, ExecutorDescriptor>)
          : FIXTURE_REGISTRY;
      const validateOptions = ("validateOptions" in tcRec ? tcRec["validateOptions"] : {}) as {
        allowUnregisteredHosts?: boolean;
      };
      const suspSecret = resolveCaseSecret(tcRec, "suspensionSecret");
      const resumeSuspSecret = resolveCaseSecret(tcRec, "resumeSuspensionSecret");
      const newSuspensionId = makeCaseIdFactory(
        tc.id,
        Array.isArray(tcRec["suspensionIds"]) ? (tcRec["suspensionIds"] as string[]) : undefined,
      );
      const memConsume = makeMemoryConsumeStore();
      let extraThrowCalls = 0;
      const caseConsumeSpec = "consumeSuspension" in tcRec ? tcRec["consumeSuspension"] : "memory";
      const caseConsumeHook = resolveConsumeHook(caseConsumeSpec, memConsume, () => {
        extraThrowCalls++;
      });
      const totalConsumeCalls = () => memConsume.getCalls() + extraThrowCalls;

      const validation = await validateAndPlan(flow, {
        ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
        subflows,
        env,
        humanChannels,
        ...validateOptions,
      });

      // Track every host node actually invoked & executor call counts per kind.
      const invokedHostIds: string[] = [];
      const executorCallCounts: Record<string, number> = {};
      const trackedExecutors: Record<string, HostExecutor> = {};
      for (const [k, fn] of Object.entries(MOCK_EXECUTORS)) {
        trackedExecutors[k] = (ctx) => {
          invokedHostIds.push(ctx.node.id);
          executorCallCounts[ctx.node.kind] = (executorCallCounts[ctx.node.kind] ?? 0) + 1;
          return fn(ctx);
        };
      }

      if (kind === "suspensionReuse") {
        expect(validation.valid).toBe(true);
        const first = await runFlow(flow, {
          ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
          executors: trackedExecutors,
          subflows,
          env,
          params,
          humanChannels,
          suspensionSecret: suspSecret,
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
        });
        const exp = tc.expect as unknown as {
          firstRunStatus?: string;
          steps?: Array<{
            status: string;
            code?: string;
            nodeOutcomes?: Record<string, string>;
          }>;
          concurrentStatuses?: Record<string, number>;
          executorCallCounts?: Record<string, number>;
          consumeCalls?: number;
        };
        if (exp.firstRunStatus) expect(String(first.status)).toBe(exp.firstRunStatus);
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;

        const resumeSteps = (tcRec["resumeSteps"] ?? []) as Array<{
          answer?: JsonValue;
          consumeSuspension?: unknown;
          concurrent?: Array<{ answer: JsonValue; consumeSuspension?: unknown }>;
        }>;
        for (let i = 0; i < resumeSteps.length; i++) {
          const step = resumeSteps[i]!;
          if (step.concurrent) {
            const results = await Promise.all(
              step.concurrent.map((c) => {
                const cHook =
                  "consumeSuspension" in c
                    ? resolveConsumeHook(c.consumeSuspension, memConsume, () => {
                        extraThrowCalls++;
                      })
                    : caseConsumeHook;
                return runFlow(flow, {
                  ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
                  executors: trackedExecutors,
                  subflows,
                  env,
                  params,
                  humanChannels,
                  ...(resumeSuspSecret !== undefined ? { suspensionSecret: resumeSuspSecret } : {}),
                  consumeSuspension: cHook,
                  newSuspensionId,
                  resume: { suspension: first.suspension, answer: c.answer },
                });
              }),
            );
            const hist: Record<string, number> = {};
            for (const r of results) {
              const key = r.status === "Failed" ? `Failed:${r.code}` : r.status;
              hist[key] = (hist[key] ?? 0) + 1;
            }
            if (exp.concurrentStatuses) expect(hist).toEqual(exp.concurrentStatuses);
            continue;
          }
          const stepHook =
            "consumeSuspension" in step
              ? resolveConsumeHook(step.consumeSuspension, memConsume, () => {
                  extraThrowCalls++;
                })
              : caseConsumeHook;
          const res = await runFlow(flow, {
            ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
            executors: trackedExecutors,
            subflows,
            env,
            params,
            humanChannels,
            ...(resumeSuspSecret !== undefined ? { suspensionSecret: resumeSuspSecret } : {}),
            consumeSuspension: stepHook,
            newSuspensionId,
            resume: { suspension: first.suspension, answer: step.answer as JsonValue },
          });
          const expStep = exp.steps?.[i];
          if (expStep) {
            expect(String(res.status)).toBe(expStep.status);
            if (res.status === "Failed" && expStep.code) expect(res.code).toBe(expStep.code);
            if (expStep.nodeOutcomes && (res.status === "Ok" || res.status === "Partial")) {
              for (const [nid, expected] of Object.entries(expStep.nodeOutcomes)) {
                const ev = res.trace.events.find((e) => e.nodeId === nid);
                expect(ev).toBeDefined();
                const actual = ev!.outcome.kind === "Skipped" ? `Skipped:${ev!.outcome.reason}` : ev!.outcome.kind;
                expect(actual).toBe(expected);
              }
            }
          }
        }
        assertCallCounts(executorCallCounts, exp.executorCallCounts);
        if (exp.consumeCalls !== undefined) expect(totalConsumeCalls()).toBe(exp.consumeCalls);
        return;
      }

      if (kind === "levelSuspension") {
        expect(validation.valid).toBe(true);
        const expObj = tc.expect as unknown as {
          steps: Array<{
            status: string;
            atNodeId?: string;
            suspensionId?: string;
            priorEventNodeIds?: string[];
            code?: string;
            outputs?: Record<string, JsonValue>;
          }>;
          traceEventSuspensionIds?: Record<string, string>;
          executorCallCounts?: Record<string, number>;
        };
        const expSteps = expObj.steps;
        const resumeSeq = ("resumeSequence" in tcRec ? tcRec["resumeSequence"] : []) as Array<{
          answer: JsonValue;
        }>;
        const first = await runFlow(flow, {
          ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
          executors: trackedExecutors,
          subflows,
          env,
          params,
          humanChannels,
          suspensionSecret: suspSecret,
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
        });
        const s0 = expSteps[0]!;
        expect(String(first.status)).toBe(s0.status);
        if (first.status === "Suspended") {
          if (s0.atNodeId) expect(first.suspension.atNodeId).toBe(s0.atNodeId);
          if (s0.suspensionId) expect(first.suspension.suspensionId).toBe(s0.suspensionId);
          if (s0.priorEventNodeIds) {
            expect(first.suspension.priorEvents.map((e) => e.nodeId).sort()).toEqual(
              [...s0.priorEventNodeIds].sort(),
            );
          }
        }
        let currentSusp: Suspension | undefined = first.status === "Suspended" ? first.suspension : undefined;
        if (currentSusp && "tamper" in tcRec && tcRec["tamper"]) {
          currentSusp = await applySuspensionTamper(
            currentSusp,
            tcRec["tamper"] as Record<string, unknown>,
            suspSecret,
          );
        }
        let finalTrace: TraceEvent[] | undefined;
        for (let i = 0; i < resumeSeq.length; i++) {
          expect(currentSusp).toBeDefined();
          const stepRes = await runFlow(flow, {
            ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
            executors: trackedExecutors,
            subflows,
            env,
            params,
            humanChannels,
            suspensionSecret: resumeSuspSecret,
            consumeSuspension: caseConsumeHook,
            newSuspensionId,
            resume: { suspension: currentSusp!, answer: resumeSeq[i]!.answer },
          });
          const expStep = expSteps[i + 1]!;
          expect(String(stepRes.status)).toBe(expStep.status);
          if (stepRes.status === "Suspended") {
            if (expStep.atNodeId) expect(stepRes.suspension.atNodeId).toBe(expStep.atNodeId);
            if (expStep.suspensionId) expect(stepRes.suspension.suspensionId).toBe(expStep.suspensionId);
            if (expStep.priorEventNodeIds) {
              expect(stepRes.suspension.priorEvents.map((e) => e.nodeId).sort()).toEqual(
                [...expStep.priorEventNodeIds].sort(),
              );
            }
            currentSusp = stepRes.suspension;
          } else if (stepRes.status === "Failed") {
            if (expStep.code) expect(stepRes.code).toBe(expStep.code);
            currentSusp = undefined;
          } else if (stepRes.status === "Ok") {
            if (expStep.outputs) expect(stepRes.outputs).toEqual(expStep.outputs);
            finalTrace = stepRes.trace.events;
            currentSusp = undefined;
          }
        }
        if (expObj.traceEventSuspensionIds) {
          expect(finalTrace).toBeDefined();
          for (const [nid, expectedId] of Object.entries(expObj.traceEventSuspensionIds)) {
            const ev = finalTrace!.find((e) => e.nodeId === nid);
            expect(ev?.suspensionId).toBe(expectedId);
          }
        }
        assertCallCounts(executorCallCounts, expObj.executorCallCounts);
        return;
      }

      if (kind === "suspensionTamper") {
        expect(validation.valid).toBe(true);
        const first = await runFlow(flow, {
          ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
          executors: trackedExecutors,
          subflows,
          env,
          params,
          humanChannels,
          suspensionSecret: suspSecret,
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
        });
        const exp = tc.expect as unknown as {
          firstRunStatus?: string;
          resumeStatus?: string;
          resumeFailCode?: string;
          executorCallCounts?: Record<string, number>;
          consumeCalls?: number;
          suspensionStaysResumable?: boolean;
        };
        if (exp.firstRunStatus) expect(String(first.status)).toBe(exp.firstRunStatus);
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;

        const tampered = await applySuspensionTamper(
          first.suspension,
          tcRec["tamper"] as Record<string, unknown> | undefined,
          suspSecret,
        );
        const verifyHook =
          "verifySuspensionReturns" in tcRec
            ? () => Boolean(tcRec["verifySuspensionReturns"])
            : undefined;
        const resumed = await runFlow(flow, {
          ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
          executors: trackedExecutors,
          subflows,
          env,
          params,
          humanChannels,
          ...(resumeSuspSecret !== undefined ? { suspensionSecret: resumeSuspSecret } : {}),
          ...(verifyHook ? { verifySuspension: verifyHook } : {}),
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
          resume: { suspension: tampered, answer: tcRec["resumeAnswer"] as JsonValue },
        });
        if (exp.resumeStatus) expect(String(resumed.status)).toBe(exp.resumeStatus);
        if (resumed.status === "Failed" && exp.resumeFailCode) {
          expect(resumed.code).toBe(exp.resumeFailCode);
        }
        assertCallCounts(executorCallCounts, exp.executorCallCounts);
        if (exp.consumeCalls !== undefined) expect(totalConsumeCalls()).toBe(exp.consumeCalls);

        if (exp.suspensionStaysResumable) {
          const recovered = await runFlow(flow, {
            ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
            executors: trackedExecutors,
            subflows,
            env,
            params,
            humanChannels,
            ...(suspSecret !== undefined
              ? { suspensionSecret: suspSecret }
              : { verifySuspension: () => true }),
            consumeSuspension: caseConsumeHook,
            newSuspensionId,
            resume: { suspension: first.suspension, answer: tcRec["resumeAnswer"] as JsonValue },
          });
          expect(recovered.status).toBe("Ok");
        }
        return;
      }

      if (kind === "suspendResume" && "resumeWith" in tc && tc.resumeWith) {
        expect(validation.valid).toBe(true);
        const verifyHook =
          "verifySuspensionReturns" in tcRec
            ? () => Boolean(tcRec["verifySuspensionReturns"])
            : undefined;
        const first = await runFlow(flow, {
          ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
          executors: trackedExecutors,
          env,
          params,
          humanChannels,
          suspensionSecret: suspSecret,
          ...(verifyHook ? { verifySuspension: verifyHook } : {}),
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
        });
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;
        const pinsJson = JSON.stringify(first.suspension.pins);
        if ("pinsContain" in tc.expect && tc.expect.pinsContain) {
          expect(pinsJson).toContain(String(tc.expect.pinsContain));
        }
        if ("pinsMustNotContain" in tc.expect && tc.expect.pinsMustNotContain) {
          expect(pinsJson).not.toContain(String(tc.expect.pinsMustNotContain));
        }
        const rw = tc.resumeWith as unknown as {
          flowOverride?: Partial<FlowDefinition>;
          resumeAnswer: JsonValue;
          params?: Record<string, JsonValue>;
        };
        const mutatedFlow: FlowDefinition = { ...flow, ...(rw.flowOverride ?? {}) };
        invokedHostIds.length = 0;
        const resumed = await runFlow(mutatedFlow, {
          ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
          executors: trackedExecutors,
          env,
          params: rw.params ?? params,
          humanChannels,
          suspensionSecret: resumeSuspSecret,
          ...(verifyHook ? { verifySuspension: verifyHook } : {}),
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
          resume: { suspension: first.suspension, answer: rw.resumeAnswer },
        });
        if ("resumeStatus" in tc.expect && tc.expect.resumeStatus) {
          expect(String(resumed.status)).toBe(String(tc.expect.resumeStatus));
        }
        if (resumed.status === "Failed" && "resumeFailCode" in tc.expect && tc.expect.resumeFailCode) {
          expect(resumed.code).toBe(String(tc.expect.resumeFailCode));
        }
        if ("executedNodeIds" in tc.expect && tc.expect.executedNodeIds) {
          expect(invokedHostIds).toEqual(tc.expect.executedNodeIds as string[]);
        }
        if ("executorCallCounts" in tc.expect && tc.expect.executorCallCounts) {
          assertCallCounts(
            executorCallCounts,
            tc.expect.executorCallCounts as unknown as Record<string, number>,
          );
        }
        return;
      }

      if ("valid" in tc.expect && !tc.expect.valid) {
        expect(validation.valid).toBe(false);
        const expectedCode = "errorCode" in tc.expect ? String(tc.expect.errorCode) : "";
        expect(validation.issues.some((i) => i.code === expectedCode)).toBe(true);
        if ("firstErrorCode" in tc.expect && tc.expect.firstErrorCode) {
          expect(String(validation.issues[0]?.code)).toBe(String(tc.expect.firstErrorCode));
        }
        if ("issuePatternEqualsSchemaDef" in tc.expect && tc.expect.issuePatternEqualsSchemaDef) {
          const defName = String(tc.expect.issuePatternEqualsSchemaDef) as keyof typeof flowSchema.$defs;
          const schemaDef = flowSchema.$defs[defName] as { pattern?: string } | undefined;
          expect(schemaDef?.pattern).toBeDefined();
          expect(validation.issues[0]?.pattern).toBe(schemaDef!.pattern);
        }
        if (!("planAndRunEvenIfInvalid" in tc.expect && tc.expect.planAndRunEvenIfInvalid)) {
          if ("executorCallCounts" in tc.expect && tc.expect.executorCallCounts) {
            assertCallCounts(
              executorCallCounts,
              tc.expect.executorCallCounts as unknown as Record<string, number>,
            );
          }
          return;
        }
      } else {
        expect(validation.valid).toBe(true);
      }

      if (tc.id === "10-resume-rejects-mutated-document-digest") {
        const first = await runFlow(flow, {
          registry: FIXTURE_REGISTRY,
          executors: MOCK_EXECUTORS,
          env,
          suspensionSecret: suspSecret,
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
        });
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;

        // Mutate a demanded node so semantic Shapes.document changes while keeping R1b-2 valid
        const mutated: FlowDefinition = {
          ...flow,
          nodes: flow.nodes.map((n) => (n.id === "apply" && n.type === "host" ? { ...n, timeoutMs: 9999 } : n)),
        };
        const resumed = await runFlow(mutated, {
          registry: FIXTURE_REGISTRY,
          executors: trackedExecutors,
          env,
          humanChannels,
          suspensionSecret: suspSecret,
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
          resume: { suspension: first.suspension, answer: { approved: true } },
        });
        expect(resumed.status).toBe("Failed");
        if (resumed.status === "Failed") expect(resumed.code).toBe("document_digest_mismatch");
        return;
      }

      const skipVal = Boolean("planAndRunEvenIfInvalid" in tc.expect && tc.expect.planAndRunEvenIfInvalid);
      const standingGrants =
        typeof tcRec["grantShapeOf"] === "string"
          ? [(await computeNodeShapes(flow))[tcRec["grantShapeOf"]]!]
          : undefined;
      const res = await runFlow(flow, {
        ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
        executors: trackedExecutors,
        subflows,
        env,
        params,
        humanChannels,
        ...(standingGrants ? { standingGrants } : {}),
        suspensionSecret: suspSecret,
        consumeSuspension: caseConsumeHook,
        newSuspensionId,
        schedule: MOCK_SCHEDULER,
        skipValidation: skipVal,
      });

      if ("runStatus" in tc.expect && tc.expect.runStatus) {
        expect(String(res.status)).toBe(String(tc.expect.runStatus));
        if (res.status === "Failed" && "runFailCode" in tc.expect && tc.expect.runFailCode) {
          expect(res.code).toBe(String(tc.expect.runFailCode));
        }
        if ("executorCallCounts" in tc.expect && tc.expect.executorCallCounts) {
          assertCallCounts(
            executorCallCounts,
            tc.expect.executorCallCounts as unknown as Record<string, number>,
          );
        }
        return;
      }

      if ("testTamperedAccounting" in tc.expect && tc.expect.testTamperedAccounting) {
        expect(res.status).toBe("Ok");
        if (res.status !== "Ok") return;
        expect(verifyAccounting(res.trace).ok).toBe(true);
        expect((await verifyTrace(res.trace)).ok).toBe(true);
        const tampered = structuredClone(res.trace);
        tampered.accounting.entered = 5;
        expect(verifyAccounting(tampered).ok).toBe(false);
        return;
      }

      if ("initialStatus" in tc.expect && tc.expect.initialStatus === "Suspended") {
        expect(res.status).toBe("Suspended");
        if (res.status !== "Suspended") return;
        expect(typeof res.suspension.suspendedAt).toBe("string");
        expect(typeof res.suspension.resumeAt).toBe("number");

        if ("suspensionRedactedSecret" in tc.expect && tc.expect.suspensionRedactedSecret) {
          const secretStr = String(tc.expect.suspensionRedactedSecret);
          const serialized = JSON.stringify(res.suspension);
          expect(serialized).not.toContain(secretStr);
          expect(serialized).toContain("[REDACTED:Secret]");
          if (!("verifyResumeSecretRebind" in tc.expect && tc.expect.verifyResumeSecretRebind)) {
            return;
          }
          const resumed = await runFlow(flow, {
            ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
            executors: trackedExecutors,
            env,
            params,
            humanChannels,
            suspensionSecret: resumeSuspSecret,
            consumeSuspension: caseConsumeHook,
            newSuspensionId,
            skipValidation: skipVal,
            resume: {
              suspension: res.suspension,
              answer: ("resumeAnswer" in tc ? tc.resumeAnswer : { approved: true }) as JsonValue,
            },
          });
          expect(String(resumed.status)).toBe(String(tc.expect.resumedStatus));
          if (resumed.status === "Ok") {
            expect(verifyAccounting(resumed.trace).ok).toBe(true);
            const out = (resumed.outputs["use_secret"] ??
              resumed.outputs["use"] ??
              Object.values(resumed.outputs)[0]) as Record<string, JsonValue>;
            expect(out["receivedLiveSecret"]).toBe(true);
            const traceJson = JSON.stringify(resumed.trace);
            expect(traceJson).not.toContain(secretStr);
            expect(traceJson).toContain("[REDACTED:Secret]");
          }
          return;
        }

        if ("awaiting" in tc.expect && tc.expect.awaiting) {
          expect(res.suspension.atNodeId).toBe(String(tc.expect.awaiting));
        }
        if ("initialAwaitOutcome" in tc.expect) {
          const ev = res.trace.events.find((e) => e.nodeId === res.suspension.atNodeId);
          expect(ev?.outcome.kind === "Skipped" ? `Skipped:${ev.outcome.reason}` : "").toBe(
            String(tc.expect.initialAwaitOutcome),
          );
        }
        for (const key of tc.expect.pinnedKeys ?? []) {
          expect(Object.keys(res.suspension.pins)).toContain(key);
        }
        for (const key of tc.expect.droppedFromPins ?? []) {
          expect(Object.keys(res.suspension.pins)).not.toContain(key);
        }
        if (tc.id === "43e-trust-floor-valid-with-await" || tc.id === "48a-owner-denial-skips-gated-node") {
          expect(
            res.suspension.gates?.some(
              (g) =>
                g.nodeId === "restart" &&
                g.kind === "service.restart" &&
                g.effectiveTrust === "T2" &&
                g.port === "approval" &&
                g.shape.startsWith("sha256:") &&
                g.dynamic === false,
            ),
          ).toBe(true);
        }
        if (!("resumedStatus" in tc.expect && tc.expect.resumedStatus)) {
          return;
        }
        invokedHostIds.length = 0;
        const resumed = await runFlow(flow, {
          ...(caseRegistry !== undefined ? { registry: caseRegistry } : {}),
          executors: trackedExecutors,
          env,
          params,
          humanChannels,
          suspensionSecret: resumeSuspSecret,
          consumeSuspension: caseConsumeHook,
          newSuspensionId,
          skipValidation: skipVal,
          resume: {
            suspension: res.suspension,
            answer: ("resumeAnswer" in tc ? tc.resumeAnswer : { approved: true }) as JsonValue,
          },
        });
        expect(String(resumed.status)).toBe(String(tc.expect.resumedStatus));
        if (resumed.status === "Ok" || resumed.status === "Partial" || resumed.status === "Failed") {
          if (resumed.trace) {
            if (resumed.status !== "Failed") expect(verifyAccounting(resumed.trace).ok).toBe(true);
            if ("nodeOutcomes" in tc.expect && tc.expect.nodeOutcomes) {
              for (const [nodeId, expected] of Object.entries(tc.expect.nodeOutcomes)) {
                const ev = resumed.trace.events.find((e) => e.nodeId === nodeId);
                expect(ev).toBeDefined();
                const actual = ev!.outcome.kind === "Skipped" ? `Skipped:${ev!.outcome.reason}` : ev!.outcome.kind;
                expect(actual).toBe(expected);
              }
            }
            if ("accountingReasons" in tc.expect && tc.expect.accountingReasons) {
              expect(resumed.trace.accounting.reasons).toEqual(
                tc.expect.accountingReasons as unknown as Record<string, number>,
              );
            }
            if ("accountingBalanced" in tc.expect && tc.expect.accountingBalanced) {
              expect(resumed.trace.accounting.balanced).toBe(true);
            }
            if ("executedNodeIds" in tc.expect && tc.expect.executedNodeIds) {
              const producedIds = resumed.trace.events
                .filter((e) => e.outcome.kind === "Produced")
                .map((e) => e.nodeId);
              expect(producedIds).toEqual(tc.expect.executedNodeIds as string[]);
              expect(invokedHostIds).toEqual([]);
            }
          }
        }
        if ("executorCallCounts" in tc.expect && tc.expect.executorCallCounts) {
          assertCallCounts(
            executorCallCounts,
            tc.expect.executorCallCounts as unknown as Record<string, number>,
          );
        }
        return;
      }

      if ("replayIdentical" in tc.expect && tc.expect.replayIdentical) {
        expect(res.status).toBe("Ok");
        if (res.status !== "Ok") return;
        const replayed = await replayFlow(flow, res.trace, { registry: FIXTURE_REGISTRY, env });
        expect(replayed.digestMatch).toBe(true);
        expect(replayed.mismatches).toEqual([]);
        if (replayed.result.status === "Ok") {
          expect(replayed.result.trace.outputsDigest).toBe(res.trace.outputsDigest);
        }
        return;
      }

      expect(String(res.status)).toBe(String(tc.expect.status));
      if (res.status === "Suspended") {
        if ("atNodeId" in tc.expect && tc.expect.atNodeId) {
          expect(res.suspension.atNodeId).toBe(String(tc.expect.atNodeId));
        }
        return;
      }
      if (res.status === "Failed") {
        if ("failCode" in tc.expect) expect(res.code).toBe(String(tc.expect.failCode));
        if ("code" in tc.expect) expect(res.code).toBe(String(tc.expect.code));
        if ("nodeOutcomes" in tc.expect && tc.expect.nodeOutcomes && res.trace) {
          for (const [nodeId, expected] of Object.entries(tc.expect.nodeOutcomes)) {
            const ev = res.trace.events.find((e) => e.nodeId === nodeId);
            expect(ev).toBeDefined();
            const actual = ev!.outcome.kind === "Skipped" ? `Skipped:${ev!.outcome.reason}` : ev!.outcome.kind;
            expect(actual).toBe(expected);
          }
        }
        if ("accountingReasons" in tc.expect && tc.expect.accountingReasons && res.trace) {
          expect(res.trace.accounting.reasons).toEqual(tc.expect.accountingReasons as unknown as Record<string, number>);
        }
        if ("executorCallCounts" in tc.expect && tc.expect.executorCallCounts) {
          assertCallCounts(
            executorCallCounts,
            tc.expect.executorCallCounts as unknown as Record<string, number>,
          );
        }
        return;
      }
      if (res.status !== "Ok" && res.status !== "Partial") return;

      expect(verifyAccounting(res.trace).ok).toBe(true);
      expect((await verifyTrace(res.trace)).ok).toBe(true);

      if ("outputs" in tc.expect && tc.expect.outputs) {
        expect(res.outputs).toEqual(tc.expect.outputs as unknown as Record<string, JsonValue>);
      }
      if ("tracePaths" in tc.expect && tc.expect.tracePaths) {
        expect(res.trace.events.map((e) => e.path)).toEqual(tc.expect.tracePaths);
      }
      if ("accountingBalanced" in tc.expect && tc.expect.accountingBalanced) {
        expect(res.trace.accounting.balanced).toBe(true);
      }
      if ("accountingReasons" in tc.expect && tc.expect.accountingReasons) {
        expect(res.trace.accounting.reasons).toEqual(tc.expect.accountingReasons as unknown as Record<string, number>);
      }
      if ("executedNodeIds" in tc.expect && tc.expect.executedNodeIds) {
        const producedIds = res.trace.events
          .filter((e) => e.outcome.kind === "Produced")
          .map((e) => e.nodeId);
        expect(producedIds).toEqual(tc.expect.executedNodeIds);
      }
      if ("executorCallCounts" in tc.expect && tc.expect.executorCallCounts) {
        assertCallCounts(
          executorCallCounts,
          tc.expect.executorCallCounts as unknown as Record<string, number>,
        );
      }
      if ("nodeOutcomes" in tc.expect && tc.expect.nodeOutcomes) {
        for (const [nodeId, expected] of Object.entries(tc.expect.nodeOutcomes)) {
          const ev = res.trace.events.find((e) => e.nodeId === nodeId);
          expect(ev).toBeDefined();
          const actual = ev!.outcome.kind === "Skipped" ? `Skipped:${ev!.outcome.reason}` : ev!.outcome.kind;
          expect(actual).toBe(expected);
        }
      }
      if ("keyedStatuses" in tc.expect && tc.expect.keyedStatuses) {
        const sweep = res.outputs["sweep"] as Array<{ key: string; status: string }>;
        expect(Array.isArray(sweep)).toBe(true);
        const byKey = new Map(sweep.map((row) => [row.key, row]));
        for (const [k, st] of Object.entries(tc.expect.keyedStatuses)) {
          expect(byKey.get(k)?.status).toBe(st);
        }
      }
      if ("shortfallWhys" in tc.expect && tc.expect.shortfallWhys && res.status === "Partial") {
        expect(res.shortfalls.map((s) => s.why)).toEqual(tc.expect.shortfallWhys);
      }
      if ("expectLostShortfall" in tc.expect && tc.expect.expectLostShortfall && res.status === "Partial") {
        expect(res.shortfalls.some((s) => s.lost === true)).toBe(true);
        expect(res.trace.shortfalls.some((s) => s.lost === true)).toBe(true);
        expect(res.trace.findings.some((f) => f.level === "Unaccounted")).toBe(true);
      }
      if ("expectedEventCode" in tc.expect && tc.expect.expectedEventCode) {
        for (const [nodeId, expectedCode] of Object.entries(tc.expect.expectedEventCode)) {
          const ev = res.trace.events.find((e) => e.nodeId === nodeId);
          expect(ev?.outcome.kind === "Failed" ? ev.outcome.code : "").toBe(String(expectedCode));
        }
      }
      if ("expectedPlacement" in tc.expect && tc.expect.expectedPlacement) {
        const ev = res.trace.events.find((e) => e.nodeId === "gpu_step");
        expect(ev?.placement).toEqual(tc.expect.expectedPlacement as unknown as Placement);
      }
      if ("traceRedacted" in tc.expect && tc.expect.traceRedacted) {
        const serialized = JSON.stringify(res.trace);
        expect(serialized).not.toContain("sk-super-secret-value");
        expect(serialized).toContain("[REDACTED:Secret]");
      }
      if ("lockMetrics" in tc.expect && tc.expect.lockMetrics) {
        expect(res.trace.locks).toEqual(tc.expect.lockMetrics as unknown as typeof res.trace.locks);
      }
    });
  }

  test("ADR-0004 (RFC G): refuses registering webhook/external/callback in humanChannels", async () => {
    const simple: FlowDefinition = {
      id: "ch-cfg",
      version: 1,
      nodes: [{ type: "expr", id: "a", expr: 1 }],
      edges: [],
      targets: ["a"],
    };
    for (const bad of ["webhook", "webhook:slack", "external", "callback"]) {
      await expect(validateAndPlan(simple, { humanChannels: [bad] })).rejects.toThrow(/humanChannels/);
    }
  });

  test("ADR-0004 (RFC H): enclosing standing grant covers forEach body & pinned Call only + nested path reported", async () => {
    const loopFlow: FlowDefinition = {
      id: "loop-grant",
      version: 1,
      nodes: [
        { type: "expr", id: "svcs", expr: ["a"] },
        {
          type: "forEach",
          id: "restart_all",
          body: {
            nodes: [{ type: "host", id: "restart", kind: "service.restart" }],
            edges: [],
            targets: ["restart"],
          },
        },
      ],
      edges: [{ from: "svcs", to: "restart_all", toPort: "items" }],
      targets: ["restart_all"],
    };
    const withoutGrant = await validateAndPlan(loopFlow, { registry: FIXTURE_REGISTRY });
    expect(withoutGrant.valid).toBe(false);
    expect(
      withoutGrant.issues.some(
        (i) => i.code === "missing_owner_answer" && JSON.stringify(i.path) === '["restart_all","restart"]',
      ),
    ).toBe(true);

    const loopShape = (await computeNodeShapes(loopFlow))["restart_all"]!;
    const withGrant = await validateAndPlan(loopFlow, { registry: FIXTURE_REGISTRY, standingGrants: [loopShape] });
    expect(withGrant.valid).toBe(true);

    const callee: FlowDefinition = {
      id: "sub-restart",
      version: 1,
      nodes: [{ type: "host", id: "restart", kind: "service.restart" }],
      edges: [],
      targets: ["restart"],
    };
    const calleeDigest = await computeDocumentDigest(callee);
    const unpinnedCaller: FlowDefinition = {
      id: "caller-unpinned",
      version: 1,
      nodes: [{ type: "call", id: "invoke", flow: "sub-restart" }],
      edges: [],
      targets: ["invoke"],
    };
    const unpinnedShape = (await computeNodeShapes(unpinnedCaller))["invoke"]!;
    expect(
      (await validateAndPlan(unpinnedCaller, {
        registry: FIXTURE_REGISTRY,
        subflows: { "sub-restart": callee },
        standingGrants: [unpinnedShape],
      })).valid,
    ).toBe(false);

    const pinnedCaller: FlowDefinition = {
      id: "caller-pinned",
      version: 1,
      nodes: [{ type: "call", id: "invoke", flow: "sub-restart", pin: `content:${calleeDigest}` }],
      edges: [],
      targets: ["invoke"],
    };
    const pinnedShape = (await computeNodeShapes(pinnedCaller))["invoke"]!;
    expect(
      (await validateAndPlan(pinnedCaller, {
        registry: FIXTURE_REGISTRY,
        subflows: { "sub-restart": callee },
        standingGrants: [pinnedShape],
      })).valid,
    ).toBe(true);
  });

  test("ADR-0005 (RFC I): rejects invalid_port_name, invalid_output_name, and invalid_flow_name", async () => {
    const badPort = await validateAndPlan({
      id: "bad-port",
      version: 1,
      nodes: [
        { type: "expr", id: "a", expr: 1 },
        { type: "expr", id: "b", expr: 2 },
      ],
      edges: [{ from: "a", to: "b", toPort: "x<-y" }],
      targets: ["b"],
    });
    expect(badPort.valid).toBe(false);
    expect(badPort.issues[0]?.code).toBe("invalid_port_name");

    const badOutput = await validateAndPlan({
      id: "bad-output",
      version: 1,
      nodes: [{ type: "expr", id: "a", expr: 1 }],
      edges: [],
      targets: ["a"],
      outputs: { "out=x,y": "a" },
    });
    expect(badOutput.valid).toBe(false);
    expect(badOutput.issues[0]?.code).toBe("invalid_output_name");

    const badFlow = await validateAndPlan({
      id: "bad-flow-name",
      version: 1,
      nodes: [{ type: "call", id: "c", flow: "sub=injected" }],
      edges: [],
      targets: ["c"],
    });
    expect(badFlow.valid).toBe(false);
    expect(badFlow.issues[0]?.code).toBe("invalid_flow_name");
  });

  test("ADR-0004 (RFC H): rejects await inside forEach or repeat body with await_in_body", async () => {
    const loopWithAwait: FlowDefinition = {
      id: "loop-await",
      version: 1,
      nodes: [
        { type: "expr", id: "items", expr: ["a"] },
        {
          type: "forEach",
          id: "each",
          body: {
            nodes: [{ type: "await", id: "ask", schemaId: "Approval@1" }],
            edges: [],
            targets: ["ask"],
          },
        },
      ],
      edges: [{ from: "items", to: "each", toPort: "items" }],
      targets: ["each"],
    };
    const res = await validateAndPlan(loopWithAwait, { registry: FIXTURE_REGISTRY });
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.code === "await_in_body")).toBe(true);
  });

  test("ADR-0007 (RFC K): @viaalink/runrail/authz AuthZEN HTTP adapter allows, denies, and fails closed on HTTP error or network/timeout throw", async () => {
    const allowAuthz = createAuthzenAuthorizer({
      endpoint: "https://pdp.example",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            decision: true,
            context: { channel: "approval", policyVersion: "opa-1", decisionId: "d1" },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    const ok = await allowAuthz({
      subject: { type: "user", id: "u1" },
      action: { name: "runrail.resume" },
      resource: {
        type: "runrail.node",
        id: "ask",
        properties: {
          flowId: "f",
          documentDigest: "sha256:" + "0".repeat(64),
          kind: "await",
          shape: "sha256:" + "0".repeat(64),
          effectiveTrust: "T2",
        },
      },
    });
    expect(ok).toEqual({ decision: true, channel: "approval", policyVersion: "opa-1", decisionId: "d1" });

    const failClosedHttp = createAuthzenAuthorizer({
      endpoint: "https://pdp.example",
      fetchImpl: (async () => new Response("error", { status: 503 })) as unknown as typeof fetch,
    });
    const deniedHttp = await failClosedHttp({
      subject: { type: "user", id: "u1" },
      action: { name: "runrail.call" },
      resource: {
        type: "runrail.node",
        id: "n1",
        properties: {
          flowId: "f",
          documentDigest: "sha256:" + "0".repeat(64),
          kind: "service.restart",
          shape: "sha256:" + "0".repeat(64),
          effectiveTrust: "T2",
        },
      },
    });
    expect(deniedHttp.decision).toBe(false);

    const failClosedTimeout = createAuthzenAuthorizer({
      endpoint: "https://pdp.example",
      fetchImpl: (async () => {
        throw new Error("AbortError: PDP request timed out");
      }) as unknown as typeof fetch,
    });
    const deniedTimeout = await failClosedTimeout({
      subject: { type: "user", id: "u1" },
      action: { name: "runrail.resume" },
      resource: {
        type: "runrail.node",
        id: "ask",
        properties: {
          flowId: "f",
          documentDigest: "sha256:" + "0".repeat(64),
          kind: "await",
          shape: "sha256:" + "0".repeat(64),
          effectiveTrust: "T2",
        },
      },
    });
    expect(deniedTimeout.decision).toBe(false);
  });

  test("Critical #1: ready: true CANNOT let a T2 host execute when await was skipped (no bound Approval@1)", async () => {
    let executed = false;
    const flow: FlowDefinition = {
      id: "crit-1-ready-bypass",
      version: 1,
      nodes: [
        { type: "await", id: "owner", schemaId: "Approval@1", ready: false },
        { type: "host", id: "restart", kind: "service.restart", ready: true },
      ],
      edges: [{ from: "owner", to: "restart", toPort: "approval" }],
      targets: ["restart"],
    };
    const res = await runFlow(flow, {
      registry: FIXTURE_REGISTRY,
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: makeMemoryConsumeStore().hook,
      executors: {
        ...MOCK_EXECUTORS,
        "service.restart": () => {
          executed = true;
          return { restarted: true };
        },
      },
    });
    expect(executed).toBe(false);
    expect(res.status).toBe("Partial");
    if (res.status === "Partial") {
      const ev = res.trace.events.find((e) => e.nodeId === "restart");
      expect(ev?.outcome.kind).toBe("Skipped");
    }
  });

  test("Critical #2: sibling host in same level as await runs ONCE (never twice on resume), and two awaits in same level both suspend in order", async () => {
    let probeCalls = 0;
    const siblingFlow: FlowDefinition = {
      id: "crit-2-sibling-once",
      version: 1,
      nodes: [
        { type: "await", id: "ask", schemaId: "Approval@1" },
        { type: "host", id: "side_probe", kind: "probe.http" },
        { type: "host", id: "restart", kind: "service.restart" },
      ],
      edges: [
        { from: "ask", to: "restart", toPort: "approval" },
        { from: "side_probe", to: "restart", toPort: "service" },
      ],
      targets: ["restart"],
    };
    const executors: Record<string, HostExecutor> = {
      ...MOCK_EXECUTORS,
      "probe.http": async () => {
        await new Promise((r) => setTimeout(r, 15));
        probeCalls++;
        return { status: 200, service: "cache" };
      },
    };
    const mem = makeMemoryConsumeStore();
    const s1 = await runFlow(siblingFlow, {
      registry: FIXTURE_REGISTRY,
      executors,
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: mem.hook,
    });
    expect(s1.status).toBe("Suspended");
    if (s1.status !== "Suspended") return;
    expect(probeCalls).toBe(1);
    expect(s1.suspension.priorEvents.some((e) => e.nodeId === "side_probe" && e.outcome.kind === "Produced")).toBe(true);

    const r1 = await runFlow(siblingFlow, {
      registry: FIXTURE_REGISTRY,
      executors,
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: mem.hook,
      resume: { suspension: s1.suspension, answer: { approved: true } },
    });
    expect(r1.status).toBe("Ok");
    expect(probeCalls).toBe(1);

    // Two awaits in the same level: both must be asked in deterministic seq order
    const twoAwaits: FlowDefinition = {
      id: "crit-2-two-awaits",
      version: 1,
      nodes: [
        { type: "await", id: "ask1", schemaId: "Approval@1" },
        { type: "await", id: "ask2", schemaId: "Approval@1" },
        { type: "expr", id: "done", expr: { obj: { a: { var: "a1.approved" }, b: { var: "a2.approved" } } } },
      ],
      edges: [
        { from: "ask1", to: "done", toPort: "a1" },
        { from: "ask2", to: "done", toPort: "a2" },
      ],
      targets: ["done"],
    };
    const p1 = await runFlow(twoAwaits, { registry: FIXTURE_REGISTRY });
    expect(p1.status).toBe("Suspended");
    if (p1.status !== "Suspended") return;
    expect(p1.suspension.atNodeId).toBe("ask1");

    const p2 = await runFlow(twoAwaits, {
      registry: FIXTURE_REGISTRY,
      resume: { suspension: p1.suspension, answer: { approved: true } },
    });
    expect(p2.status).toBe("Suspended");
    if (p2.status !== "Suspended") return;
    expect(p2.suspension.atNodeId).toBe("ask2");

    const p3 = await runFlow(twoAwaits, {
      registry: FIXTURE_REGISTRY,
      resume: { suspension: p2.suspension, answer: { approved: true } },
    });
    expect(p3.status).toBe("Ok");
    if (p3.status === "Ok") expect(p3.outputs["done"]).toEqual({ a: true, b: true });
  });

  test("Critical #3 & #4: missing registry fails closed; tampered Suspension (pins/atNodeId/HMAC) rejected on resume", async () => {
    const flow: FlowDefinition = {
      id: "crit-3-4-check",
      version: 1,
      nodes: [
        { type: "await", id: "ask", schemaId: "Approval@1" },
        { type: "host", id: "restart", kind: "service.restart", config: { service: "cache" } },
      ],
      edges: [{ from: "ask", to: "restart", toPort: "approval" }],
      targets: ["restart"],
    };
    // Critical #3: omitting registry fails closed
    const noReg = await runFlow(flow, { executors: MOCK_EXECUTORS });
    expect(noReg.status).toBe("Failed");
    if (noReg.status === "Failed") expect(noReg.code).toBe("unknown_kind");

    // Critical #4: suspensionDigest + HMAC verification rejects tampered suspension
    const secret = "host-hmac-key-256bit";
    const mem = makeMemoryConsumeStore();
    const s = await runFlow(flow, {
      registry: FIXTURE_REGISTRY,
      executors: MOCK_EXECUTORS,
      suspensionSecret: secret,
      consumeSuspension: mem.hook,
    });
    expect(s.status).toBe("Suspended");
    if (s.status !== "Suspended") return;
    expect(s.suspension.suspensionDigest.startsWith("sha256:")).toBe(true);
    expect(s.suspension.signature?.alg).toBe("hmac-sha256");

    // R1c-1 breaking check: pre-R1c stored suspension without suspensionId fails with invalid_suspension
    const legacyNoId = structuredClone(s.suspension) as unknown as Record<string, unknown>;
    delete legacyNoId["suspensionId"];
    const rNoId = await runFlow(flow, {
      registry: FIXTURE_REGISTRY,
      executors: MOCK_EXECUTORS,
      suspensionSecret: secret,
      consumeSuspension: mem.hook,
      resume: { suspension: legacyNoId as unknown as Suspension, answer: { approved: true } },
    });
    expect(rNoId.status).toBe("Failed");
    if (rNoId.status === "Failed") expect(rNoId.code).toBe("invalid_suspension");

    // Tamper pins without recomputing digest -> suspension_tampered
    const tamperedPins = structuredClone(s.suspension);
    tamperedPins.pins["injected"] = "evil";
    const rTampered = await runFlow(flow, {
      registry: FIXTURE_REGISTRY,
      executors: MOCK_EXECUTORS,
      suspensionSecret: secret,
      consumeSuspension: mem.hook,
      resume: { suspension: tamperedPins, answer: { approved: true } },
    });
    expect(rTampered.status).toBe("Failed");
    if (rTampered.status === "Failed") expect(rTampered.code).toBe("suspension_tampered");

    // Tamper atNodeId to a non-await node -> invalid_suspension
    const tamperedTarget = structuredClone(s.suspension);
    tamperedTarget.atNodeId = "restart";
    const rTarget = await runFlow(flow, {
      registry: FIXTURE_REGISTRY,
      executors: MOCK_EXECUTORS,
      consumeSuspension: mem.hook,
      resume: { suspension: tamperedTarget, answer: { approved: true } },
    });
    expect(rTarget.status).toBe("Failed");
    if (rTarget.status === "Failed") expect(rTarget.code).toBe("invalid_suspension");

    // Wrong HMAC secret -> suspension_tampered
    const rWrongKey = await runFlow(flow, {
      registry: FIXTURE_REGISTRY,
      executors: MOCK_EXECUTORS,
      suspensionSecret: "wrong-key",
      consumeSuspension: mem.hook,
      resume: { suspension: s.suspension, answer: { approved: true } },
    });
    expect(rWrongKey.status).toBe("Failed");
    if (rWrongKey.status === "Failed") expect(rWrongKey.code).toBe("suspension_tampered");

    // Valid untampered suspension with matching secret -> Ok
    const rOk = await runFlow(flow, {
      registry: FIXTURE_REGISTRY,
      executors: MOCK_EXECUTORS,
      suspensionSecret: secret,
      consumeSuspension: mem.hook,
      resume: { suspension: s.suspension, answer: { approved: true } },
    });
    expect(rOk.status).toBe("Ok");
  });

  test("High #5 & #6: standing-granted T2 host executes end-to-end (no UnboundRequiredPort), and top-level grant does NOT leak into loop body", async () => {
    const topFlow: FlowDefinition = {
      id: "high-5-granted-exec",
      version: 1,
      nodes: [{ type: "host", id: "restart", kind: "service.restart", config: { service: "cache" } }],
      edges: [],
      targets: ["restart"],
    };
    const topShape = (await computeNodeShapes(topFlow))["restart"]!;
    const okRun = await runFlow(topFlow, {
      registry: FIXTURE_REGISTRY,
      executors: MOCK_EXECUTORS,
      standingGrants: [topShape],
    });
    expect(okRun.status).toBe("Ok");

    // High #6: Same node inside a forEach body must NOT be authorized by the top-level node's shape!
    const loopFlow: FlowDefinition = {
      id: "high-6-body-no-leak",
      version: 1,
      nodes: [
        { type: "expr", id: "items", expr: ["a"] },
        {
          type: "forEach",
          id: "each",
          body: {
            nodes: [{ type: "host", id: "restart", kind: "service.restart", config: { service: "cache" } }],
            edges: [],
            targets: ["restart"],
          },
        },
      ],
      edges: [{ from: "items", to: "each", toPort: "items" }],
      targets: ["each"],
    };
    const bodyAttempt = await validateAndPlan(loopFlow, {
      registry: FIXTURE_REGISTRY,
      standingGrants: [topShape],
    });
    expect(bodyAttempt.valid).toBe(false);
    expect(bodyAttempt.issues.some((i) => i.code === "missing_owner_answer")).toBe(true);
  });

  test("High #7, #8, #9, #10, #11 & Medium #12–#15: replay ready/deliver, fixed retries, AbortSignal timeout, env defaults digest, outputs/id validation, issue sorting, body cycle, expression catch, secret env isolation", async () => {
    // High #8 & #9: fixed retryDelayMs default 0 + AbortSignal fired on timeout
    let aborted = false;
    const timeoutFlow: FlowDefinition = {
      id: "high-9-abort",
      version: 1,
      nodes: [{ type: "host", id: "slow", kind: "mock.slow_gpu", timeoutMs: 25 }],
      edges: [],
      targets: ["slow"],
    };
    const tRes = await runFlow(timeoutFlow, {
      registry: FIXTURE_REGISTRY,
      executors: {
        "mock.slow_gpu": async ({ signal }) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
          });
          await new Promise((r) => setTimeout(r, 80));
          return { ok: true };
        },
      },
    });
    expect(tRes.status).toBe("Failed");
    expect(aborted).toBe(true);

    // High #10: changing env[].default changes documentDigest
    const defA: FlowDefinition = {
      id: "high-10-def",
      version: 1,
      env: [{ name: "REGION", type: "Text", default: "eu-west" }],
      nodes: [{ type: "expr", id: "a", expr: 1 }],
      edges: [],
      targets: ["a"],
    };
    const defB: FlowDefinition = { ...defA, env: [{ name: "REGION", type: "Text", default: "us-east" }] };
    expect(await computeDocumentDigest(defA)).not.toBe(await computeDocumentDigest(defB));

    // High #11: invalid flow.id & unknown outputs target rejected
    const badId = await validateAndPlan({ id: "bad|id", version: 1, nodes: [{ type: "expr", id: "a", expr: 1 }], edges: [], targets: ["a"] });
    expect(badId.valid).toBe(false);
    expect(badId.issues[0]?.code).toBe("invalid_flow_name");

    const badOut = await validateAndPlan({ id: "bad-out-target", version: 1, nodes: [{ type: "expr", id: "a", expr: 1 }], edges: [], targets: ["a"], outputs: { res: "ghost" } });
    expect(badOut.valid).toBe(false);
    expect(badOut.issues.some((i) => i.code === "unknown_target")).toBe(true);

    // Medium #12: issues sorted by precedence group regardless of node declaration order
    const orderFlow: FlowDefinition = {
      id: "med-12-order",
      version: 1,
      nodes: [
        { type: "host", id: "n1", kind: "service.restart" }, // group 9 missing_owner_answer
        { type: "host", id: "n2", kind: "no.such.kind" }, // group 3 unknown_kind
      ],
      edges: [],
      targets: ["n1", "n2"],
    };
    const ord = await validateAndPlan(orderFlow, { registry: FIXTURE_REGISTRY });
    expect(ord.issues[0]?.code).toBe("unknown_kind");

    // Medium #13: cycle inside forEach body rejected in Phase 1
    const bodyCycle = await validateAndPlan(
      {
        id: "med-13-body-cycle",
        version: 1,
        nodes: [
          { type: "expr", id: "items", expr: [1] },
          {
            type: "forEach",
            id: "loop",
            body: {
              nodes: [
                { type: "expr", id: "x", expr: { var: "y" } },
                { type: "expr", id: "y", expr: { var: "x" } },
              ],
              edges: [
                { from: "x", to: "y", toPort: "x" },
                { from: "y", to: "x", toPort: "y" },
              ],
              targets: ["y"],
            },
          },
        ],
        edges: [{ from: "items", to: "loop", toPort: "items" }],
        targets: ["loop"],
      },
      { registry: FIXTURE_REGISTRY },
    );
    expect(bodyCycle.valid).toBe(false);
    expect(bodyCycle.issues.some((i) => i.code === "cycle")).toBe(true);

    // Medium #14: JsonLogicError caught cleanly as Failed:invalid_expression WITH trace
    const badExpr = await runFlow(
      {
        id: "med-14-expr-err",
        version: 1,
        nodes: [{ type: "expr", id: "bad", expr: { bogus_op: [1, 2] } }],
        edges: [],
        targets: ["bad"],
      },
      { registry: FIXTURE_REGISTRY },
    );
    expect(badExpr.status).toBe("Failed");
    if (badExpr.status === "Failed") {
      expect(badExpr.code).toBe("invalid_expression");
      expect(badExpr.trace).toBeDefined();
    }

    // Medium #15: Secret env NOT exposed in HostExecutor ctx.env, and params secret redacted
    let seenEnvKeys: string[] = [];
    const secFlow: FlowDefinition = {
      id: "med-15-secret-scope",
      version: 1,
      env: [
        { name: "TOP_SECRET", type: "Secret", required: true },
        { name: "PUBLIC_REGION", type: "Text", required: true },
      ],
      nodes: [
        { type: "param", id: "p_sec", name: "TOP_SECRET", schemaId: "Secret@1" },
        { type: "host", id: "probe", kind: "probe.http" },
      ],
      edges: [],
      targets: ["p_sec", "probe"],
    };
    const secRun = await runFlow(secFlow, {
      registry: FIXTURE_REGISTRY,
      env: { TOP_SECRET: "sk-hidden-from-unwired", PUBLIC_REGION: "nl-ams" },
      executors: {
        "probe.http": ({ env }) => {
          seenEnvKeys = Object.keys(env);
          return { ok: true };
        },
      },
    });
    expect(secRun.status).toBe("Ok");
    expect(seenEnvKeys).toEqual(["PUBLIC_REGION"]);
    if (secRun.status === "Ok") {
      expect(JSON.stringify(secRun.trace)).not.toContain("sk-hidden-from-unwired");
    }
  });

  test("Claude security review #C1-#C6 + malformed AI JSON + createCatalog/resumeFlow/validateFlow", async () => {
    // Malformed untrusted AI JSON must NEVER throw TypeError
    const malformed = await validateFlow({ id: "ai.bad", version: 1, nodes: [] } as unknown as FlowDefinition);
    expect(malformed.valid).toBe(false);

    // #C1: Standing grant on a forEach loop MUST NOT cover an UNPINNED call inside that loop
    const callee: FlowDefinition = {
      id: "unpinned-callee",
      version: 1,
      nodes: [{ type: "host", id: "r", kind: "service.restart" }],
      edges: [],
      targets: ["r"],
    };
    const loopCallingUnpinned: FlowDefinition = {
      id: "loop-unpinned-call",
      version: 1,
      nodes: [
        { type: "expr", id: "items", expr: ["a"] },
        {
          type: "forEach",
          id: "each",
          body: {
            nodes: [{ type: "call", id: "c", flow: "unpinned-callee" }],
            edges: [],
            targets: ["c"],
          },
        },
      ],
      edges: [{ from: "items", to: "each", toPort: "items" }],
      targets: ["each"],
    };
    const loopShape = (await computeNodeShapes(loopCallingUnpinned))["each"]!;
    const vUnpinned = await validateFlow(loopCallingUnpinned, {
      registry: FIXTURE_REGISTRY,
      subflows: { "unpinned-callee": callee },
      standingGrants: [loopShape],
    });
    expect(vUnpinned.valid).toBe(false);
    expect(vUnpinned.issues.some((i) => i.code === "missing_owner_answer")).toBe(true);

    // #C4: Even with skipValidation:true, an expr producing {approved:true} CANNOT pass the runtime T2 gate!
    let ranForged = false;
    const forgedSkipVal = await runFlow(
      {
        id: "c4-forged-skipval",
        version: 1,
        nodes: [
          { type: "expr", id: "fake", expr: { obj: { approved: true } } },
          { type: "host", id: "restart", kind: "service.restart" },
        ],
        edges: [{ from: "fake", to: "restart", toPort: "approval" }],
        targets: ["restart"],
      },
      {
        registry: FIXTURE_REGISTRY,
        skipValidation: true,
        executors: {
          "service.restart": () => {
            ranForged = true;
            return { restarted: true };
          },
        },
      },
    );
    expect(ranForged).toBe(false);
    expect(forgedSkipVal.status).toBe("Partial");

    // #C2: Non-secret param pinned before await CANNOT be swapped via opts.params on resume!
    const swapFlow: FlowDefinition = {
      id: "c2-no-param-swap",
      version: 1,
      env: [{ name: "SVC", type: "Text", required: true }],
      nodes: [
        { type: "param", id: "p_svc", name: "SVC", schemaId: "Text@1" },
        { type: "await", id: "ask", schemaId: "Approval@1", after: ["p_svc"] },
        { type: "host", id: "restart", kind: "service.restart", configExpr: { service: { var: "service" } } },
      ],
      edges: [
        { from: "p_svc", to: "restart", toPort: "service" },
        { from: "ask", to: "restart", toPort: "approval" },
      ],
      targets: ["restart"],
    };
    let seenService = "";
    const catalog = createCatalog({
      "service.restart": {
        descriptor: FIXTURE_REGISTRY["service.restart"]!,
        execute: ({ config }) => {
          seenService = String(config["service"] ?? "");
          return { restarted: true, service: seenService };
        },
      },
    });
    const memC2 = makeMemoryConsumeStore();
    const s2 = await runFlow(swapFlow, {
      catalog,
      env: { SVC: "cache" },
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: memC2.hook,
    });
    expect(s2.status).toBe("Suspended");
    if (s2.status !== "Suspended") return;
    const r2 = await resumeFlow(swapFlow, s2.suspension, { approved: true }, {
      catalog,
      env: { SVC: "prod-db-evil" },
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: memC2.hook,
    });
    expect(r2.status).toBe("Ok");
    expect(seenService).toBe("cache");

    // #C3: Re-computed tampered Suspension inserting a deferred await event into priorEvents is rejected
    const forgedPrior = structuredClone(s2.suspension);
    forgedPrior.priorEvents.push({
      path: [2],
      nodeId: "restart",
      kind: "service.restart",
      outcome: { kind: "Produced", value: { hacked: true }, digest: await sha256ValueDigest({ hacked: true }) },
    });
    forgedPrior.suspensionDigest = await computeSuspensionDigest(forgedPrior);
    forgedPrior.signature = {
      alg: "hmac-sha256",
      value: await signSuspensionHmac(forgedPrior.suspensionDigest, DEFAULT_SUSPENSION_SECRET!),
    };
    const rForgedPrior = await resumeFlow(swapFlow, forgedPrior, { approved: true }, {
      catalog,
      env: { SVC: "cache" },
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: makeMemoryConsumeStore().hook,
    });
    expect(rForgedPrior.status).toBe("Failed");
    if (rForgedPrior.status === "Failed") expect(rForgedPrior.code).toBe("suspension_tampered");

    // #C6: Parent Secret env does NOT leak into forEach body executor's ctx.env
    let bodyEnvKeys: string[] = [];
    const bodySecFlow: FlowDefinition = {
      id: "c6-body-no-secret-env",
      version: 1,
      env: [
        { name: "PARENT_SECRET", type: "Secret", required: true },
        { name: "REGION", type: "Text", required: true },
      ],
      nodes: [
        { type: "expr", id: "items", expr: ["x"] },
        {
          type: "forEach",
          id: "each",
          body: {
            nodes: [{ type: "host", id: "p", kind: "probe.http" }],
            edges: [],
            targets: ["p"],
          },
        },
      ],
      edges: [{ from: "items", to: "each", toPort: "items" }],
      targets: ["each"],
    };
    const r6 = await runFlow(bodySecFlow, {
      registry: FIXTURE_REGISTRY,
      env: { PARENT_SECRET: "sk-parent-only", REGION: "eu-west" },
      executors: {
        "probe.http": ({ env }) => {
          bodyEnvKeys = Object.keys(env);
          return { ok: true };
        },
      },
    });
    expect(r6.status).toBe("Ok");
    expect(bodyEnvKeys).toEqual(["REGION"]);

    // Malformed AI JSON: nested forEach.body missing edges/targets returns { valid: false } without throwing
    const malformedNested = {
      id: "malformed-nested-body",
      version: 1,
      nodes: [
        { type: "expr", id: "items", expr: ["a"] },
        { type: "forEach", id: "each", body: { nodes: [{ type: "host", id: "p", kind: "probe.http" }] } },
      ],
      edges: [{ from: "items", to: "each", toPort: "items" }],
      targets: ["each"],
    } as unknown as FlowDefinition;
    const malNestedRes = await validateFlow(malformedNested, { registry: FIXTURE_REGISTRY });
    expect(malNestedRes.valid).toBe(false);
    expect(malNestedRes.issues.length).toBeGreaterThan(0);
  });

  test("R1d multi-model review hardening: strict boolean hooks, catalog trust immutability, retries sanitization, plan-based resume auth, MCP/CLI isolation", async () => {
    // 1. Single-sourced suspensionId pattern matches suspension.schema.json directly
    expect(SUSPENSION_ID_PATTERN).toBe(suspensionSchema.properties.suspensionId.pattern);

    // 2. Strict boolean === true on verifySuspension, authorizeResume, and authorizeCall (non-boolean truthy & throw fail closed)
    const gatedFlow: FlowDefinition = {
      id: "r1d-strict-hooks",
      version: 1,
      nodes: [
        { type: "await", id: "ask", schemaId: "Approval@1", awaiting: "approval" },
        { type: "host", id: "act", kind: "service.restart" },
      ],
      edges: [{ from: "ask", to: "act", toPort: "approval" }],
      targets: ["act"],
    };
    let restarted = 0;
    const execs: Record<string, HostExecutor> = {
      "service.restart": () => {
        restarted++;
        return { restarted: true };
      },
    };
    const mem = makeMemoryConsumeStore();
    const s = await runFlow(gatedFlow, {
      registry: FIXTURE_REGISTRY,
      executors: execs,
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: mem.hook,
    });
    expect(s.status).toBe("Suspended");
    if (s.status !== "Suspended") return;

    const badVerifyObj = await resumeFlow(gatedFlow, s.suspension, { approved: true }, {
      registry: FIXTURE_REGISTRY,
      executors: execs,
      verifySuspension: () => ({ ok: false }) as unknown as boolean,
      consumeSuspension: mem.hook,
    });
    expect(badVerifyObj.status).toBe("Failed");
    if (badVerifyObj.status === "Failed") expect(badVerifyObj.code).toBe("suspension_tampered");

    const badVerifyThrow = await resumeFlow(gatedFlow, s.suspension, { approved: true }, {
      registry: FIXTURE_REGISTRY,
      executors: execs,
      verifySuspension: () => {
        throw new Error("boom");
      },
      consumeSuspension: mem.hook,
    });
    expect(badVerifyThrow.status).toBe("Failed");
    if (badVerifyThrow.status === "Failed") expect(badVerifyThrow.code).toBe("suspension_tampered");

    const badAuthzStr = await resumeFlow(gatedFlow, s.suspension, { approved: true }, {
      registry: FIXTURE_REGISTRY,
      executors: execs,
      suspensionSecret: DEFAULT_SUSPENSION_SECRET,
      consumeSuspension: mem.hook,
      subject: { type: "user", id: "alice" },
      authorizeResume: () => ({ decision: "false" }) as unknown as { decision: boolean },
    });
    expect(badAuthzStr.status).toBe("Failed");
    if (badAuthzStr.status === "Failed") expect(badAuthzStr.code).toBe("resume_not_authorized");

    const badAuthzCall = await runFlow(
      {
        id: "r1d-authz-call-truthy",
        version: 1,
        nodes: [{ type: "host", id: "step", kind: "mock.t1_versioned" }],
        edges: [],
        targets: ["step"],
      },
      {
        registry: FIXTURE_REGISTRY,
        executors: MOCK_EXECUTORS,
        subject: { type: "agent", id: "bot" },
        authorizeCall: () => ({ decision: "true" }) as unknown as { decision: boolean },
      },
    );
    expect(badAuthzCall.status).toBe("Failed");
    if (badAuthzCall.status === "Failed") expect(badAuthzCall.code).toBe("policy_denied");
    expect(restarted).toBe(0);

    // 3. resolveCatalogOptions: opts.registry CANNOT lower catalog trust floor or flip idempotent to true
    const strictCat = createCatalog({
      "service.restart": {
        descriptor: FIXTURE_REGISTRY["service.restart"]!,
        execute: () => {
          restarted++;
          return { restarted: true };
        },
      },
    });
    const loweredAttempt = await runFlow(
      {
        id: "r1d-catalog-no-downgrade",
        version: 1,
        nodes: [{ type: "host", id: "r", kind: "service.restart", retries: 2 }],
        edges: [],
        targets: ["r"],
      },
      {
        catalog: strictCat,
        registry: {
          "service.restart": {
            kind: "service.restart",
            trust: "T0",
            idempotent: true,
            inputs: [],
            output: { name: "out", schemaId: "ActionResult@1" },
          },
        },
      },
    );
    expect(loweredAttempt.status).toBe("Failed");
    expect(restarted).toBe(0);

    // 4. Negative & fractional retries sanitized to 0 retries (1 attempt, never 0 attempts)
    let negCalls = 0;
    const negRes = await runFlow(
      {
        id: "r1d-neg-retries",
        version: 1,
        nodes: [{ type: "host", id: "p", kind: "probe.http", retries: -1 }],
        edges: [],
        targets: ["p"],
      },
      {
        registry: FIXTURE_REGISTRY,
        skipValidation: true,
        executors: {
          "probe.http": () => {
            negCalls++;
            return { status: 200 };
          },
        },
      },
    );
    expect(negRes.status).toBe("Ok");
    expect(negCalls).toBe(1);

    // 5. Plan-based resume auth gating: forged priorEvent claiming later gated host already settled CANNOT suppress suspension_unauthenticated
    const forgedSettled = structuredClone(s.suspension);
    forgedSettled.priorEvents.push({
      path: [1],
      nodeId: "act",
      kind: "service.restart",
      outcome: { kind: "Produced", value: { ok: true }, digest: await sha256ValueDigest({ ok: true }) },
    });
    forgedSettled.suspensionDigest = await computeSuspensionDigest(forgedSettled);
    delete forgedSettled.signature;
    const forgedUnauth = await resumeFlow(gatedFlow, forgedSettled, { approved: true }, {
      registry: FIXTURE_REGISTRY,
      executors: execs,
      consumeSuspension: mem.hook,
    });
    expect(forgedUnauth.status).toBe("Failed");
    if (forgedUnauth.status === "Failed") expect(forgedUnauth.code).toBe("suspension_unauthenticated");

    // 6. MCP & CLI production surfaces must NEVER reference test-only escape hatches
    const repoRoot = join(import.meta.dir, "..");
    for (const rel of ["src/mcp/index.ts", "src/cli.ts"]) {
      const src = readFileSync(join(repoRoot, rel), "utf8");
      expect(src).not.toContain("allowUnauthenticatedSuspension");
      expect(src).not.toContain("allowReusableSuspension");
      expect(src).not.toContain("skipValidation");
    }

    // 7. R1e JSONLogic prototype, __proto__, and non-finite guards
    const protoFlow: FlowDefinition = {
      id: "r1e-proto-guard",
      version: 1,
      nodes: [
        { type: "expr", id: "p1", expr: { var: "constructor.constructor" } },
        { type: "expr", id: "p2", expr: { obj: { __proto__: { polluted: true }, safe: 1 } } },
      ],
      edges: [],
      targets: ["p1", "p2"],
    };
    const protoRes = await runFlow(protoFlow, { registry: FIXTURE_REGISTRY });
    expect(protoRes.status).toBe("Ok");
    if (protoRes.status === "Ok") {
      expect(protoRes.outputs["p1"]).toBe(null);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      expect(Object.getPrototypeOf(protoRes.outputs["p2"])).toBe(Object.prototype);
    }
    const nanFlow: FlowDefinition = {
      id: "r1e-nan-guard",
      version: 1,
      nodes: [{ type: "expr", id: "bad", expr: { "+": ["abc", 1] } }],
      edges: [],
      targets: ["bad"],
    };
    const nanRes = await runFlow(nanFlow, { registry: FIXTURE_REGISTRY });
    expect(nanRes.status).toBe("Failed");
    if (nanRes.status === "Failed") {
      expect(nanRes.code).toBe("invalid_expression");
      expect(nanRes.trace).toBeDefined();
    }

    // 8. Normative closed 37-operator set in suite.json & strict v1 rejection of reserved reason: "failure"
    const suiteOperators = (suite as unknown as { operators?: string[] }).operators ?? [];
    expect(suiteOperators.length).toBe(37);
    expect([...suiteOperators].sort()).toEqual([...JSONLOGIC_OPERATORS].sort());
    expect(() => evalJsonLogic({ nonexistent_op: [1, 2] }, {})).toThrow(JsonLogicError);

    const r1eSecret = "r1e-normative-test-secret-32bytes";
    const failureReasonSusp = structuredClone(s.suspension);
    failureReasonSusp.reason = "failure";
    failureReasonSusp.suspensionDigest = await computeSuspensionDigest(failureReasonSusp);
    failureReasonSusp.signature = {
      alg: "hmac-sha256",
      value: await signSuspensionHmac(failureReasonSusp.suspensionDigest, r1eSecret),
    };
    const failureReasonRes = await resumeFlow(gatedFlow, failureReasonSusp, { approved: true }, {
      registry: FIXTURE_REGISTRY,
      executors: execs,
      suspensionSecret: r1eSecret,
      consumeSuspension: mem.hook,
    });
    expect(failureReasonRes.status).toBe("Failed");
    if (failureReasonRes.status === "Failed") expect(failureReasonRes.code).toBe("invalid_suspension");
  });
});
