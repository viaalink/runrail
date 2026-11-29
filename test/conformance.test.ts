import { describe, expect, test } from "bun:test";
import suite from "../spec/v1/conformance/suite.json";
import {
  canonicalJson,
  computeDocumentDigest,
  type FlowDefinition,
  type HostExecutor,
  type JsonValue,
  type OpSpec,
  replayFlow,
  runFlow,
  sha256Digest,
  validateAndPlan,
  verifyAccounting,
} from "../src/index.ts";

// Loaded directly from suite.json so every fixture is 100% self-contained
const FIXTURE_REGISTRY = suite.fixtureRegistry.ops as unknown as Record<string, OpSpec>;

const MOCK_EXECUTORS: Record<string, HostExecutor> = {
  "mock.const": ({ config }) => (config.value ?? null) as JsonValue,
  "mock.fail": ({ config }) => {
    throw new Error(String(config.message ?? "forced failure"));
  },
  "mock.t2_action": ({ inputs }) => ({
    executed: true,
    approvedBy: (inputs.approval as Record<string, JsonValue>)?.actor ?? "owner",
  }),
  "mock.ping_host": ({ inputs }) => {
    if (inputs.host === "bad-host") throw new Error("unreachable");
    return { host: inputs.host ?? "unknown", ok: true };
  },
  "mock.typed_int": ({ inputs }) => Number(inputs.count ?? 0),
  "mock.slow_gpu": async ({ config }) => {
    await new Promise((r) => setTimeout(r, Number(config.ms ?? 30)));
    return { ok: true };
  },
  "mock.echo_target": ({ target }) => ({ target: target ?? "self" }),
  // Note: mock.unimplemented_exec intentionally omitted to test missing_executor (Case 24)
};

describe("RFC 8785 (JCS) Cross-Language Digest & Layout-Exclusion Vectors", () => {
  for (const vec of suite.jcsVectors) {
    test(`jcs:${vec.name}`, () => {
      expect(canonicalJson(vec.input)).toBe(vec.canonical);
      expect(sha256Digest(vec.input)).toBe(vec.digest);
    });
  }

  test(`jcs:${suite.documentDigestExclusionVector.name}`, () => {
    const v = suite.documentDigestExclusionVector;
    const dA = computeDocumentDigest(v.flowA as unknown as FlowDefinition);
    const dB = computeDocumentDigest(v.flowB as unknown as FlowDefinition);
    expect(dA).toBe(v.expectedDigest);
    expect(dB).toBe(v.expectedDigest);
    expect(dA).toBe(dB);
  });
});

describe(`Reflow v1 Self-Contained Conformance Suite (${suite.cases.length} cases)`, () => {
  for (const tc of suite.cases) {
    test(`${tc.id} — ${tc.description}`, async () => {
      const flow = tc.flow as unknown as FlowDefinition;
      const env = ("env" in tc ? tc.env : {}) as Record<string, JsonValue>;
      const subflows = ("subflows" in tc ? tc.subflows : undefined) as
        | Record<string, FlowDefinition>
        | undefined;
      const validation = validateAndPlan(flow, { registry: FIXTURE_REGISTRY, subflows, env });

      if (!tc.expect.valid) {
        expect(validation.valid).toBe(false);
        expect(validation.issues.some((i) => i.code === tc.expect.errorCode)).toBe(true);
        if ("firstErrorCode" in tc.expect && tc.expect.firstErrorCode) {
          expect(String(validation.issues[0]?.code)).toBe(String(tc.expect.firstErrorCode));
        }
        return;
      }

      expect(validation.valid).toBe(true);

      if (tc.id === "10-resume-rejects-mutated-document-digest") {
        const first = await runFlow(flow, { registry: FIXTURE_REGISTRY, executors: MOCK_EXECUTORS, env });
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;

        const mutated: FlowDefinition = {
          ...flow,
          nodes: [...flow.nodes, { type: "expr", id: "injected", expr: { sneaky: true } }],
        };
        const resumed = await runFlow(mutated, {
          registry: FIXTURE_REGISTRY,
          executors: MOCK_EXECUTORS,
          env,
          resume: { suspension: first.suspension, answer: { ok: true } },
        });
        expect(resumed.status).toBe("Failed");
        if (resumed.status === "Failed") {
          expect(resumed.code).toBe("document_digest_mismatch");
        }
        return;
      }

      const res = await runFlow(flow, {
        registry: FIXTURE_REGISTRY,
        executors: MOCK_EXECUTORS,
        subflows,
        env,
      });

      if ("testTamperedAccounting" in tc.expect && tc.expect.testTamperedAccounting) {
        expect(res.status).toBe("Ok");
        if (res.status !== "Ok") return;
        expect(verifyAccounting(res.trace).ok).toBe(true);
        const tampered = structuredClone(res.trace);
        tampered.accounting.entered = 5;
        expect(verifyAccounting(tampered).ok).toBe(false);
        return;
      }

      if ("initialStatus" in tc.expect && tc.expect.initialStatus === "Suspended") {
        expect(res.status).toBe("Suspended");
        if (res.status !== "Suspended") return;
        expect(typeof res.suspension.suspendedAt).toBe("string");

        if ("suspensionRedactedSecret" in tc.expect && tc.expect.suspensionRedactedSecret) {
          const serialized = JSON.stringify(res.suspension);
          expect(serialized).not.toContain(String(tc.expect.suspensionRedactedSecret));
          expect(serialized).toContain("[REDACTED:Secret]");
          return;
        }

        if ("initialAwaitOutcome" in tc.expect) {
          const ev = res.trace.events.find((e) => e.nodeId === res.suspension.resumeAt);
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
        const resumed = await runFlow(flow, {
          registry: FIXTURE_REGISTRY,
          executors: MOCK_EXECUTORS,
          env,
          resume: {
            suspension: res.suspension,
            answer: ("resumeAnswer" in tc ? tc.resumeAnswer : { ok: true }) as JsonValue,
          },
        });
        expect(String(resumed.status)).toBe(String(tc.expect.resumedStatus));
        if (resumed.status === "Ok") {
          expect(verifyAccounting(resumed.trace).ok).toBe(true);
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
      if (res.status === "Failed") {
        if ("failCode" in tc.expect) {
          expect(res.code).toBe(String(tc.expect.failCode));
        }
        if ("accountingReasons" in tc.expect && tc.expect.accountingReasons && res.trace) {
          expect(res.trace.accounting.reasons).toEqual(
            tc.expect.accountingReasons as unknown as Record<string, number>,
          );
        }
        return;
      }
      if (res.status !== "Ok" && res.status !== "Partial") return;

      expect(verifyAccounting(res.trace).ok).toBe(true);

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
        expect(res.trace.accounting.reasons).toEqual(
          tc.expect.accountingReasons as unknown as Record<string, number>,
        );
      }
      if ("executedNodeIds" in tc.expect && tc.expect.executedNodeIds) {
        expect(res.trace.events.map((e) => e.nodeId)).toEqual(tc.expect.executedNodeIds);
      }
      if ("nodeOutcomes" in tc.expect && tc.expect.nodeOutcomes) {
        for (const [nodeId, expected] of Object.entries(tc.expect.nodeOutcomes)) {
          const ev = res.trace.events.find((e) => e.nodeId === nodeId);
          expect(ev).toBeDefined();
          const actual =
            ev!.outcome.kind === "Skipped" ? `Skipped:${ev!.outcome.reason}` : ev!.outcome.kind;
          expect(actual).toBe(expected);
        }
      }
      if ("keyedStatuses" in tc.expect && tc.expect.keyedStatuses) {
        const sweep = res.outputs.sweep as Record<string, { status: string }>;
        for (const [k, st] of Object.entries(tc.expect.keyedStatuses)) {
          expect(sweep[k]?.status).toBe(st);
        }
      }
      if ("shortfalls" in tc.expect && tc.expect.shortfalls && res.status === "Partial") {
        expect(res.shortfalls).toEqual(tc.expect.shortfalls);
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
});
