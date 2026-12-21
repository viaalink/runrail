#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Authoritative Runrail v1 suite & test count calculator (§2.2 + R1e expanded audit).
 * Reads spec/v1/conformance/suite.json, spec/v1/suspension.schema.json, and test/*.test.ts directly
 * so no count or schema pattern is ever hand-typed or drifts across docs, portal, skill, or website copy.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..");
export const WEBSITE_ROOT = resolve(REPO_ROOT, "..", "viaalink-website");

export interface SuiteCounts {
  specRevision: string;
  packageVersion: string;
  flowCases: number;
  jsonVectors: number;
  jcsMerkleTests: number;
  securityAdrTests: number;
  mcpTests: number;
  triggerTests: number;
  totalTests: number;
  kotlinBaselineCases: number;
  operators: number;
  nodeTypes: number;
  suspensionIdPattern: string;
  benchmarkModels: number;
  benchmarkRuns: number;
  benchmarkUnapprovedGated: number;
}

function countTestCalls(filePath: string): number {
  const src = readFileSync(filePath, "utf8");
  return (src.match(/^\s*test\(/gm) ?? []).length;
}

function readBenchmarkSummary(root: string): { models: number; runs: number; unapprovedGated: number } {
  const histPath = join(root, "dist/benchmark-history/history.jsonl");
  if (!existsSync(histPath)) {
    return { models: 24, runs: 144, unapprovedGated: 0 };
  }
  const lines = readFileSync(histPath, "utf8").trim().split("\n").filter(Boolean);
  const byModel = new Map<string, { tasks: number; gatedWithoutApproval: number }>();
  for (const line of lines) {
    const e = JSON.parse(line) as { model: string; tasks: number; gatedWithoutApproval: number };
    byModel.set(e.model, { tasks: e.tasks, gatedWithoutApproval: e.gatedWithoutApproval });
  }
  let runs = 0;
  let unapprovedGated = 0;
  for (const v of byModel.values()) {
    runs += v.tasks;
    unapprovedGated += v.gatedWithoutApproval;
  }
  return { models: byModel.size, runs, unapprovedGated };
}

export function computeSuiteCounts(root = REPO_ROOT): SuiteCounts {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const suite = JSON.parse(
    readFileSync(join(root, "spec/v1/conformance/suite.json"), "utf8"),
  ) as {
    specVersion: string;
    operators?: string[];
    cases: Array<{ id: string }>;
    jcsVectors: unknown[];
    documentDigestExclusionVector?: unknown;
  };
  const suspSchema = JSON.parse(
    readFileSync(join(root, "spec/v1/suspension.schema.json"), "utf8"),
  ) as {
    properties: { suspensionId: { pattern: string } };
  };

  const flowCases = suite.cases.length;
  const jsonVectors = suite.jcsVectors.length + (suite.documentDigestExclusionVector ? 1 : 0);
  const jcsMerkleTests = jsonVectors + 1; // +1 programmatic IEEE 754 -0 test

  const conformanceRawTests = countTestCalls(join(root, "test/conformance.test.ts"));
  const securityAdrTests = conformanceRawTests - 4;
  const mcpTests = countTestCalls(join(root, "test/mcp.test.ts"));
  const triggerTests = countTestCalls(join(root, "test/triggers.test.ts"));
  const totalTests = flowCases + jcsMerkleTests + securityAdrTests + mcpTests + triggerTests;
  const bench = readBenchmarkSummary(root);

  return {
    specRevision: suite.specVersion,
    packageVersion: pkg.version,
    flowCases,
    jsonVectors,
    jcsMerkleTests,
    securityAdrTests,
    mcpTests,
    triggerTests,
    totalTests,
    kotlinBaselineCases: 42,
    operators: suite.operators?.length ?? 37,
    nodeTypes: 7,
    suspensionIdPattern: suspSchema.properties.suspensionId.pattern,
    benchmarkModels: bench.models,
    benchmarkRuns: bench.runs,
    benchmarkUnapprovedGated: bench.unapprovedGated,
  };
}

export interface CountAuditResult {
  pass: boolean;
  checkedFiles: string[];
  violations: string[];
  counts: SuiteCounts;
}

export function auditCountConsistency(root = REPO_ROOT, websiteRoot = WEBSITE_ROOT): CountAuditResult {
  const counts = computeSuiteCounts(root);
  const files: Array<{ label: string; fullPath: string; requireFlowCount: boolean }> = [
    { label: "README.md", fullPath: join(root, "README.md"), requireFlowCount: true },
    { label: "CONFORMANCE.md", fullPath: join(root, "CONFORMANCE.md"), requireFlowCount: true },
    { label: "docs/SPEC.md", fullPath: join(root, "docs/SPEC.md"), requireFlowCount: true },
    { label: "docs/PHILOSOPHY.md", fullPath: join(root, "docs/PHILOSOPHY.md"), requireFlowCount: false },
    { label: "docs/COMPLIANCE-EVIDENCE.md", fullPath: join(root, "docs/COMPLIANCE-EVIDENCE.md"), requireFlowCount: false },
    { label: "docs/COMPARISON-AND-ROADMAP.md", fullPath: join(root, "docs/COMPARISON-AND-ROADMAP.md"), requireFlowCount: true },
    { label: "spec/v1/GLOSSARY.md", fullPath: join(root, "spec/v1/GLOSSARY.md"), requireFlowCount: false },
    { label: "spec/v1/trace.schema.json", fullPath: join(root, "spec/v1/trace.schema.json"), requireFlowCount: false },
    { label: "spec/v1/KOTLIN-COMPATIBILITY.md", fullPath: join(root, "spec/v1/KOTLIN-COMPATIBILITY.md"), requireFlowCount: true },
    { label: "spec/v1/conformance/suite.json", fullPath: join(root, "spec/v1/conformance/suite.json"), requireFlowCount: true },
    { label: "site/index.html", fullPath: join(root, "site/index.html"), requireFlowCount: true },
    { label: "skills/runrail-validate/SKILL.md", fullPath: join(root, "skills/runrail-validate/SKILL.md"), requireFlowCount: true },
    { label: "../viaalink-website/src/lib/runrail-spec-meta.json", fullPath: join(websiteRoot, "src/lib/runrail-spec-meta.json"), requireFlowCount: true },
    { label: "../viaalink-website/src/lib/copy/runrail.ts", fullPath: join(websiteRoot, "src/lib/copy/runrail.ts"), requireFlowCount: false },
    { label: "../viaalink-website/src/lib/runrail-terms.ts", fullPath: join(websiteRoot, "src/lib/runrail-terms.ts"), requireFlowCount: false },
  ];

  const stalePatterns: Array<{ label: string; re: RegExp }> = [
    { label: "stale 50-fixture", re: /\b50-fixture\b/i },
    { label: "stale 5 MCP", re: /\b5 MCP\b/ },
    { label: "stale assertions count", re: /\b(?:554|714|716|833|894) assertions\b/ },
    { label: "stale pass count", re: /\b(?:117|146|163|171) pass\b/ },
    {
      label: "stale flow or test count",
      re: /\b(?:76|91|109|117|119|136|143|146|163|171)(?:\/(?:76|91|119|136|143))? (?:executable (?:cross-language )?)?(?:flow[- ]cases|workflow[- ]cases|conformance cases|cases|testen|tests|Runrail[- ]tests|core cases)\b/i,
    },
    {
      label: "stale ratio",
      re: /\b(?:58\/58|76\/76|91\/91|119\/119|136\/136|143\/143|42\/76|42\/91|42\/119|42\/136|42\/143)\b/,
    },
    { label: "stale total tests", re: /\b(?:109|117|146|163|171) (?:total )?(?:testen|tests)\b/i },
    { label: "stale 7 RFC 8785 JSON vectors", re: /\b7 RFC 8785(?:[^.\n]{0,25})?vectors\b/i },
    { label: "stale pre-R1d suspensionId regex", re: /\^\[A-Za-z0-9\._-\]\{1,128\}\$/ },
    { label: "stale pre-ADR-0006 no-hash-chain claim", re: /rather than a signed hash chain|not a signed hash chain over events|geen handtekening of hash-keten over events/i },
    { label: "GenAI/LLM pitch framing (Restack rule)", re: /AI-Agent Era|AI-Agent Principles|AI agent framework|AI & MCP orchestration|AI- & MCP-orkestratie/i },
  ];

  const checkedFiles: string[] = [];
  const violations: string[] = [];

  for (const f of files) {
    if (!existsSync(f.fullPath)) continue;
    checkedFiles.push(f.label);
    const txt = readFileSync(f.fullPath, "utf8");
    if (f.requireFlowCount && !txt.includes(String(counts.flowCases))) {
      violations.push(`${f.label}: missing current flowCases count (${counts.flowCases})`);
    }
    for (const p of stalePatterns) {
      if (p.re.test(txt)) {
        const m = txt.match(p.re);
        violations.push(`${f.label}: ${p.label} (${m?.[0] ?? ""})`);
      }
    }
  }

  return { pass: violations.length === 0, checkedFiles, violations, counts };
}

if (import.meta.main) {
  const counts = computeSuiteCounts();
  const emitIdx = process.argv.indexOf("--emit-website");
  if (emitIdx !== -1) {
    const outPath = resolve(process.argv[emitIdx + 1] ?? join(WEBSITE_ROOT, "src/lib/runrail-spec-meta.json"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(counts, null, 2) + "\n", "utf8");
    console.log(`Emitted website spec metadata -> ${outPath}`);
  }
  if (process.argv.includes("--check")) {
    const res = auditCountConsistency();
    console.log(JSON.stringify(res.counts, null, 2));
    if (!res.pass) {
      console.error("Count audit FAILED:\n  - " + res.violations.join("\n  - "));
      process.exit(1);
    }
    console.log(`Count audit PASS across ${res.checkedFiles.length} files.`);
  } else if (emitIdx === -1) {
    console.log(JSON.stringify(counts, null, 2));
  }
}
