import { describe, expect, test } from "bun:test";
import suite from "../../reflow-spec/v1/conformance/suite.json";
import {
  type FlowDefinition,
  type HostExecutor,
  type JsonValue,
  type OpSpec,
  replayFlow,
  runFlow,
  validateAndPlan,
} from "../src/index.ts";

let currentGpu = 0;
let peakGpu = 0;

const MOCK_REGISTRY: Record<string, OpSpec> = {
  "mock.const": { op: "mock.const", trust: "T0", ports: [], outputSchemaId: "Any@1" },
  "mock.fail": { op: "mock.fail", trust: "T0", ports: [], outputSchemaId: "Any@1" },
  "mock.t2_action": {
    op: "mock.t2_action",
    trust: "T2",
    ports: [
      { name: "approval", schemaId: "Approval@1", required: true, ownerAnswer: true },
      { name: "summary", schemaId: "Any@1", required: false },
    ],
    outputSchemaId: "ActionResult@1",
  },
  "mock.ping_host": {
    op: "mock.ping_host",
    trust: "T0",
    ports: [{ name: "host", schemaId: "Text@1", required: true }],
    outputSchemaId: "Ping@1",
  },
  "mock.slow_gpu": { op: "mock.slow_gpu", trust: "T0", ports: [], outputSchemaId: "Gpu@1" },
};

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
  "mock.slow_gpu": async ({ config }) => {
    currentGpu++;
    if (currentGpu > peakGpu) peakGpu = currentGpu;
    await new Promise((r) => setTimeout(r, Number(config.ms ?? 30)));
    currentGpu--;
    return { ok: true };
  },
};

describe("Reflow v1 Cross-Language Conformance Suite (16 fixtures)", () => {
  for (const tc of suite.cases) {
    test(tc.id + " — " + tc.description, async () => {
      const flow = tc.flow as unknown as FlowDefinition;
      const env = ("env" in tc ? tc.env : {}) as Record<string, JsonValue>;
      const validation = validateAndPlan(flow, { registry: MOCK_REGISTRY, env });

      if (!tc.expect.valid) {
        expect(validation.valid).toBe(false);
        expect(validation.issues.some((i) => i.code === tc.expect.errorCode)).toBe(true);
        return;
      }

      expect(validation.valid).toBe(true);

      if (tc.id === "10-resume-rejects-mutated-document-digest") {
        const first = await runFlow(flow, { registry: MOCK_REGISTRY, executors: MOCK_EXECUTORS, env });
        expect(first.status).toBe("Suspended");
        if (first.status !== "Suspended") return;

        // Mutate the flow definition after suspension
        const mutated: FlowDefinition = {
          ...flow,
          nodes: [
            ...flow.nodes,
            { type: "expr", id: "injected", expr: { sneaky: true } },
          ],
        };
        const resumed = await runFlow(mutated, {
          registry: MOCK_REGISTRY,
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

      if (tc.id === "15-resource-lock-serializes-and-call-only-timeout") {
        currentGpu = 0;
        peakGpu = 0;
      }

      const res = await runFlow(flow, { registry: MOCK_REGISTRY, executors: MOCK_EXECUTORS, env });

      if ("initialStatus" in tc.expect && tc.expect.initialStatus === "Suspended") {
        expect(res.status).toBe("Suspended");
        if (res.status !== "Suspended") return;
        for (const key of tc.expect.pinnedKeys ?? []) {
          expect(Object.keys(res.suspension.pins)).toContain(key);
        }
        for (const key of tc.expect.droppedFromPins ?? []) {
          expect(Object.keys(res.suspension.pins)).not.toContain(key);
        }
        const resumed = await runFlow(flow, {
          registry: MOCK_REGISTRY,
          executors: MOCK_EXECUTORS,
          env,
          resume: {
            suspension: res.suspension,
            answer: ("resumeAnswer" in tc ? tc.resumeAnswer : { ok: true }) as JsonValue,
          },
        });
        expect(String(resumed.status)).toBe(String(tc.expect.resumedStatus));
        if (resumed.status === "Ok") {
          expect(resumed.trace.accounting.balanced).toBe(true);
        }
        return;
      }

      if ("replayIdentical" in tc.expect && tc.expect.replayIdentical) {
        expect(res.status).toBe("Ok");
        if (res.status !== "Ok") return;
        const replayed = await replayFlow(flow, res.trace, { registry: MOCK_REGISTRY, env });
        expect(replayed.digestMatch).toBe(true);
        expect(replayed.mismatches).toEqual([]);
        return;
      }

      expect(String(res.status)).toBe(String(tc.expect.status));
      if (res.status !== "Ok" && res.status !== "Partial") return;

      if ("outputs" in tc.expect && tc.expect.outputs) {
        expect(res.outputs).toEqual(tc.expect.outputs as unknown as Record<string, JsonValue>);
      }
      if ("tracePaths" in tc.expect && tc.expect.tracePaths) {
        expect(res.trace.events.map((e) => e.path)).toEqual(tc.expect.tracePaths);
      }
      if ("accountingBalanced" in tc.expect && tc.expect.accountingBalanced) {
        expect(res.trace.accounting.balanced).toBe(true);
      }
      if ("executedNodeIds" in tc.expect && tc.expect.executedNodeIds) {
        expect(res.trace.events.map((e) => e.nodeId)).toEqual(tc.expect.executedNodeIds);
      }
      if ("nodeOutcomes" in tc.expect && tc.expect.nodeOutcomes) {
        for (const [nodeId, expected] of Object.entries(tc.expect.nodeOutcomes)) {
          const ev = res.trace.events.find((e) => e.nodeId === nodeId);
          expect(ev).toBeDefined();
          const actual =
            ev!.outcome.kind === "Skipped"
              ? `Skipped:${ev!.outcome.reason}`
              : ev!.outcome.kind;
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
      if ("maxConcurrentOnGpu" in tc.expect) {
        expect(peakGpu).toBeLessThanOrEqual(tc.expect.maxConcurrentOnGpu!);
      }
    });
  }
});
