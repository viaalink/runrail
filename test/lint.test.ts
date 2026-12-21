// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import suite from "../spec/v1/conformance/suite.json" with { type: "json" };
import {
  type ExecutorDescriptor,
  type FlowDefinition,
  lintFlow,
  lintTrace,
  type TraceRecord,
  validateAndPlan,
  type ValidationIssue,
  verifyTrace,
} from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REGISTRY = suite.fixtureRegistry.executors as unknown as Record<string, ExecutorDescriptor>;

interface LintVector {
  id: string;
  description: string;
  flow?: FlowDefinition;
  trace?: TraceRecord;
  humanChannels?: string[];
  expect: { hints: Array<{ code: string; nodeId: string; path?: string[]; hint: Record<string, unknown> }> };
}
const VECTORS = suite.semanticVectors.lint as unknown as LintVector[];
const HINT_CODES = [
  "hint_await_without_role",
  "hint_gate_without_issues",
  "hint_side_effect_without_fulfils",
  "hint_untyped_output",
  "hint_decision_without_policy_version",
];

const shape = (issues: ValidationIssue[]) =>
  issues.map((i) => ({ code: i.code, nodeId: i.nodeId, ...(i.path ? { path: i.path } : {}), hint: i.hint }));

function cli(...args: string[]): { code: number; stdout: string; stderr: string } {
  const p = Bun.spawnSync(["bun", "run", join(REPO_ROOT, "src/cli.ts"), ...args], { cwd: REPO_ROOT });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

describe("ADR-0017: lint hints", () => {
  for (const v of VECTORS) {
    test(`${v.id} - ${v.description}`, async () => {
      if (v.trace) {
        expect(await verifyTrace(v.trace)).toEqual({ ok: true });
        const hints = lintTrace(v.trace);
        expect(shape(hints)).toEqual(v.expect.hints as never);
        for (const h of hints) expect(h.severity).toBe("Hint");
        return;
      }
      const flow = v.flow!;
      const hints = lintFlow(flow, { registry: REGISTRY, humanChannels: v.humanChannels });
      expect(shape(hints)).toEqual(v.expect.hints as never);
      for (const h of hints) {
        expect(h.severity).toBe("Hint");
        expect(typeof h.hint?.action).toBe("string");
      }
      // A hint never reaches validation and never changes its verdict.
      const res = await validateAndPlan(flow, { registry: REGISTRY, humanChannels: v.humanChannels });
      expect(res.issues.some((i) => i.severity === "Hint" || HINT_CODES.includes(i.code))).toBe(false);
    });
  }

  test("every rule has a vector that triggers it and one that does not", () => {
    const fired = new Set(VECTORS.flatMap((v) => v.expect.hints.map((h) => h.code)));
    expect([...fired].sort()).toEqual([...HINT_CODES].sort());
    expect(VECTORS.filter((v) => v.expect.hints.length === 0).length).toBeGreaterThanOrEqual(HINT_CODES.length);
  });

  test("validateAndPlan emits no hint for any flow in the existing suite", async () => {
    let checked = 0;
    for (const c of suite.cases as unknown as Array<Record<string, unknown>>) {
      if (!c['flow']) continue;
      let res;
      try {
        res = await validateAndPlan(c['flow'] as FlowDefinition, {
          registry: REGISTRY,
          subflows: c['subflows'] as Record<string, FlowDefinition> | undefined,
          humanChannels: c['humanChannels'] as string[] | undefined,
          skipEnvCheck: true,
        });
      } catch {
        continue; // cases that test a configuration error thrown by validateAndPlan itself
      }
      checked++;
      expect(res.issues.some((i) => i.severity === "Hint" || HINT_CODES.includes(i.code))).toBe(false);
    }
    expect(checked).toBeGreaterThan(130);
  });

  test("lintFlow tolerates malformed documents and uses effective trust from catalog or registry", () => {
    expect(lintFlow(null as unknown as FlowDefinition)).toEqual([]);
    expect(lintFlow({ id: "x", version: 1 } as unknown as FlowDefinition)).toEqual([]);
    const flow: FlowDefinition = {
      id: "lint-registry",
      version: 1,
      nodes: [{ type: "host", id: "act", kind: "service.restart" }],
      edges: [],
      targets: ["act"],
    };
    // Without a registry the tier is unknown (T0): no claim that this is a side effect.
    expect(lintFlow(flow)).toEqual([]);
    expect(lintFlow(flow, { registry: REGISTRY }).map((h) => h.code)).toEqual(["hint_side_effect_without_fulfils"]);
  });

  test("CLI: validate is unchanged without --hints; --hints and lint print hints; trace-prov prints the projection", () => {
    const flowPath = "examples/01-multi-node-service-recovery.runrail.json";
    const plain = cli("validate", flowPath);
    expect(plain.code).toBe(0);
    expect(plain.stdout.trim().split("\n").length).toBe(1);
    expect(plain.stdout).toStartWith("VALID ops.multi-node-service-recovery v1 | digest=sha256:daca3539e9c6");
    expect(plain.stdout).not.toContain("hint");

    const hinted = cli("validate", flowPath, "--hints");
    expect(hinted.code).toBe(0);
    expect(hinted.stdout.split("\n")[0]).toBe(plain.stdout.trim());
    expect(hinted.stdout).toContain("hint [hint_await_without_role] ask_owner:");

    const lint = cli("lint", flowPath);
    expect(lint.code).toBe(0);
    expect(lint.stdout).toStartWith("3 hint(s) for ops.multi-node-service-recovery");

    const clean = cli("lint", "examples/06-publication-consent.runrail.json");
    expect(clean.stdout.trim()).toBe("0 hint(s) for consent.publication");
    const traceLint = cli("lint", "examples/06-publication-consent.trace.json");
    expect(traceLint.stdout.trim()).toBe("0 hint(s) for trace of consent.publication");

    const prov = cli(
      "trace-prov",
      "examples/06-publication-consent.trace.json",
      "--flow",
      "examples/06-publication-consent.runrail.json",
    );
    expect(prov.code).toBe(0);
    expect(prov.stdout).toBe(readFileSync(join(REPO_ROOT, "examples/06-publication-consent.prov.jsonld"), "utf8"));
    expect(JSON.parse(prov.stdout)["@type"]).toBe("Bundle");

    const wrongFlow = cli("trace-prov", "examples/06-publication-consent.trace.json", "--flow", flowPath);
    expect(wrongFlow.code).toBe(2);
    expect(wrongFlow.stderr).toContain("Refusing to project annotations from another document");
  });
});
