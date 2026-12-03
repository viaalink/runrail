#!/usr/bin/env bun
/**
 * Authoritative Runrail v1 suite & test count calculator (§2.2).
 * Reads spec/v1/conformance/suite.json and test/*.test.ts directly so no count
 * is ever hand-typed or drifts across docs, portal, skill, or website copy.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..");
export const WEBSITE_ROOT = resolve(REPO_ROOT, "..", "viaalink-website");

export interface SuiteCounts {
  specRevision: string;
  flowCases: number;
  jsonVectors: number;
  jcsMerkleTests: number;
  securityAdrTests: number;
  mcpTests: number;
  triggerTests: number;
  totalTests: number;
  kotlinBaselineCases: number;
}

function countTestCalls(filePath: string): number {
  const src = readFileSync(filePath, "utf8");
  return (src.match(/^\s*test\(/gm) ?? []).length;
}

export function computeSuiteCounts(root = REPO_ROOT): SuiteCounts {
  const suite = JSON.parse(
    readFileSync(join(root, "spec/v1/conformance/suite.json"), "utf8"),
  ) as {
    specVersion: string;
    cases: Array<{ id: string }>;
    jcsVectors: unknown[];
    documentDigestExclusionVector?: unknown;
  };

  const flowCases = suite.cases.length;
  const jsonVectors = suite.jcsVectors.length + (suite.documentDigestExclusionVector ? 1 : 0);
  const jcsMerkleTests = jsonVectors + 1; // +1 programmatic IEEE 754 -0 test

  // test/conformance.test.ts has: 1 looped jcsVector test, 1 programmatic -0 test,
  // 1 documentDigestExclusionVector test, 1 looped suite.cases test, plus standalone security/ADR tests.
  const conformanceRawTests = countTestCalls(join(root, "test/conformance.test.ts"));
  const securityAdrTests = conformanceRawTests - 4;
  const mcpTests = countTestCalls(join(root, "test/mcp.test.ts"));
  const triggerTests = countTestCalls(join(root, "test/triggers.test.ts"));
  const totalTests = flowCases + jcsMerkleTests + securityAdrTests + mcpTests + triggerTests;

  return {
    specRevision: suite.specVersion,
    flowCases,
    jsonVectors,
    jcsMerkleTests,
    securityAdrTests,
    mcpTests,
    triggerTests,
    totalTests,
    kotlinBaselineCases: 42,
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
    { label: "docs/SPEC.md", fullPath: join(root, "docs/SPEC.md"), requireFlowCount: false },
    { label: "spec/v1/KOTLIN-COMPATIBILITY.md", fullPath: join(root, "spec/v1/KOTLIN-COMPATIBILITY.md"), requireFlowCount: true },
    { label: "site/index.html", fullPath: join(root, "site/index.html"), requireFlowCount: true },
    { label: "skills/runrail-validate/SKILL.md", fullPath: join(root, "skills/runrail-validate/SKILL.md"), requireFlowCount: true },
    { label: "../viaalink-website/src/lib/copy/runrail.ts", fullPath: join(websiteRoot, "src/lib/copy/runrail.ts"), requireFlowCount: true },
    { label: "../viaalink-website/src/lib/runrail-terms.ts", fullPath: join(websiteRoot, "src/lib/runrail-terms.ts"), requireFlowCount: false },
  ];

  const stalePatterns: Array<{ label: string; re: RegExp }> = [
    { label: "stale 50-fixture", re: /\b50-fixture\b/i },
    { label: "stale 5 MCP", re: /\b5 MCP\b/ },
    { label: "stale 714/716/833 assertions", re: /\b(?:714|716|833) assertions\b/ },
    { label: "stale 76/91/117/119/136/146/163 flow or test counts", re: /\b(?:76|91|117|119|136|146|163)(?:\/(?:76|91|119|136))? (?:flow[- ]cases|conformance cases|cases|testen|tests|Runrail[- ]tests|core cases)\b/i },
    { label: "stale ratio", re: /\b(?:76\/76|91\/91|119\/119|136\/136|42\/76|42\/91|42\/119|42\/136)\b/ },
    { label: "stale total tests", re: /\b(?:117|146|163) (?:total )?(?:testen|tests)\b/i },
    { label: "stale 7 RFC 8785 JSON vectors", re: /\b7 RFC 8785(?:[^.\n]{0,25})?vectors\b/i },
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
  if (process.argv.includes("--check")) {
    const res = auditCountConsistency();
    console.log(JSON.stringify(res.counts, null, 2));
    if (!res.pass) {
      console.error("Count audit FAILED:\n  - " + res.violations.join("\n  - "));
      process.exit(1);
    }
    console.log(`Count audit PASS across ${res.checkedFiles.length} files.`);
  } else {
    console.log(JSON.stringify(counts, null, 2));
  }
}
