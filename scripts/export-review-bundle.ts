#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Repeatable single-file proof & review exporter (`just review-bundle`).
 *
 * Runs all live Runrail verification commands + automated cross-file consistency
 * checks (license, RFC A trust floor, RFC B secret digest, answer-channel boundary,
 * precedence order, Android/Kotlin parity, and landing-page accuracy) and writes
 * ONE self-contained Markdown file for human or AI review:
 *   - dist/runrail-review-bundle.md (latest)
 *   - dist/runrail-review-bundle-<gitSha>.md (stamped)
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  computeDocumentDigest,
  computeDocumentPreimage,
  effectiveHostTrust,
  type FlowDefinition,
  redactString,
} from "../src/index.ts";
import { classifyMcpToolTrust } from "../src/mcp/index.ts";
import { auditCountConsistency, computeSuiteCounts } from "./counts.ts";

const ROOT = resolve(import.meta.dir, "..");
const WEBSITE_ROOT = resolve(ROOT, "..", "viaalink-website");
const COUNTS = computeSuiteCounts(ROOT);
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  name: string;
  version: string;
  license: string;
};

function runCmd(cmd: string[], cwd = ROOT): { exitCode: number; output: string } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const stdout = new TextDecoder().decode(proc.stdout);
  const stderr = new TextDecoder().decode(proc.stderr);
  return {
    exitCode: proc.exitCode,
    output: [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n"),
  };
}

function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

let gitSha = "uncommitted";
let gitDirty = "";
const rev = runCmd(["git", "rev-parse", "--short", "HEAD"]);
if (rev.exitCode === 0 && rev.output) gitSha = rev.output.trim();
const st = runCmd(["git", "status", "--short"]);
if (st.exitCode === 0 && st.output.trim()) gitDirty = " (dirty working tree)";

const generatedAt = new Date().toISOString();

// 1. Run live verification commands
const liveChecks: Array<{ name: string; cmd: string[]; result: { exitCode: number; output: string } }> = [
  { name: "TypeScript Strict Typecheck", cmd: ["bun", "run", "typecheck"], result: { exitCode: 0, output: "" } },
  { name: "Full Test & Conformance Suite", cmd: ["bun", "test"], result: { exitCode: 0, output: "" } },
  { name: "Example Flows Static Validation", cmd: ["bun", "run", "validate:examples"], result: { exitCode: 0, output: "" } },
  { name: "Kotlin / Android Fixture Compatibility", cmd: ["bun", "run", "scripts/check-kotlin-compat.ts"], result: { exitCode: 0, output: "" } },
];

for (const item of liveChecks) {
  item.result = runCmd(item.cmd);
}

// 2. Automated Cross-Artifact Consistency Audit
interface AuditCheck {
  id: string;
  title: string;
  pass: boolean;
  evidence: string;
}

const readRel = (rel: string, base = ROOT) => {
  const full = join(base, rel);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
};

const licenseTxt = readRel("LICENSE");
const readmeTxt = readRel("README.md");
const confTxt = readRel("CONFORMANCE.md");
const govTxt = readRel("GOVERNANCE.md");
const semTxt = readRel("spec/v1/SEMANTICS.md");
const canTxt = readRel("spec/v1/CANONICALIZATION.md");
const siteHtml = readRel("site/index.html");
const suiteJson = JSON.parse(readRel("spec/v1/conformance/suite.json")) as {
  cases: Array<{ id: string }>;
  jcsVectors: unknown[];
};
const websiteCopyPath = "src/lib/copy/runrail.ts";
const websiteTermsPath = "src/lib/runrail-terms.ts";
const hasWebsite = existsSync(join(WEBSITE_ROOT, websiteCopyPath));
const websiteCopyTxt = hasWebsite ? readRel(websiteCopyPath, WEBSITE_ROOT) : "";
const websiteTermsTxt = hasWebsite ? readRel(websiteTermsPath, WEBSITE_ROOT) : "";

const auditChecks: AuditCheck[] = [];

// Check 1: License consistency (MIT everywhere, zero Apache-2.0 drift)
const licenseSources = [
  { name: "LICENSE", text: licenseTxt, mustHave: "MIT License" },
  { name: "package.json", text: pkg.license, mustHave: "MIT" },
  { name: "README.md", text: readmeTxt, mustHave: "MIT" },
  { name: "CONFORMANCE.md", text: confTxt, mustHave: "MIT" },
  { name: "GOVERNANCE.md", text: govTxt, mustHave: "MIT" },
  { name: "site/index.html", text: siteHtml, mustHave: "MIT" },
  ...(hasWebsite ? [{ name: "viaalink-website/runrail.ts", text: websiteCopyTxt, mustHave: "MIT" }] : []),
];
const apacheHits = licenseSources.filter((s) => /Apache-2\.0/i.test(s.text)).map((s) => s.name);
const missingMit = licenseSources.filter((s) => !s.text.includes(s.mustHave)).map((s) => s.name);
auditChecks.push({
  id: "A1-license",
  title: "License consistency across repo, spec, and landing pages (MIT + CC-BY-4.0)",
  pass: apacheHits.length === 0 && missingMit.length === 0,
  evidence:
    apacheHits.length === 0 && missingMit.length === 0
      ? `All ${licenseSources.length} sources declare MIT (0 Apache-2.0 hits).`
      : `apacheHits=[${apacheHits.join(",")}] missingMit=[${missingMit.join(",")}]`,
});

// Check 2: RFC A Trust Floor proof
const trustCheck =
  effectiveHostTrust("T2", undefined) === "T2" &&
  effectiveHostTrust("T2", "T0") === "T2" &&
  effectiveHostTrust("T0", "T2") === "T2" &&
  effectiveHostTrust("T3", "T1") === "T3";
const rfcACases = ["43a-trust-floor-omitted-node-trust", "43b-trust-floor-explicit-downgrade", "43c-trust-floor-forged-answer-without-node-trust", "43d-trust-floor-raise-allowed", "43e-trust-floor-valid-with-await"];
const missingRfcA = rfcACases.filter((id) => !suiteJson.cases.some((c) => c.id === id));
auditChecks.push({
  id: "A2-rfc-a-trust-floor",
  title: "RFC A: Effective trust floor = max(descriptor.trust, node.trust) + cases 43a–43e",
  pass: trustCheck && missingRfcA.length === 0,
  evidence: `effectiveHostTrust monotonic=${trustCheck}; suite cases present=${rfcACases.length - missingRfcA.length}/5`,
});

// Check 3: RFC B Secret Env Digest proof
const secretFlowA: FlowDefinition = {
  id: "audit.secret",
  version: 1,
  env: [{ name: "TOK", type: "Secret", required: true }],
  nodes: [{ type: "expr", id: "n", expr: 1 }],
  edges: [],
  targets: ["n"],
};
const secretFlowB: FlowDefinition = {
  ...secretFlowA,
  env: [{ name: "TOK", type: "Text", required: true }],
};
const legacyFlow: FlowDefinition = {
  id: "no-secrets",
  version: 1,
  env: [{ name: "REGION", type: "Text", required: true }],
  nodes: [{ type: "expr", id: "noop", expr: 1 }],
  edges: [],
  targets: ["noop"],
};
const dSecretA = await computeDocumentDigest(secretFlowA);
const dSecretB = await computeDocumentDigest(secretFlowB);
const legacyPre = await computeDocumentPreimage(legacyFlow);
const legacyDig = await computeDocumentDigest(legacyFlow);
const rfcBCases = ["44a-secret-env-type-changes-digest", "44b-secret-optional-env-changes-digest", "44c-secret-cosmetic-env-fields-invariant", "44d-secret-legacy-digest-stable", "44e-secret-downgrade-blocks-resume"];
const missingRfcB = rfcBCases.filter((id) => !suiteJson.cases.some((c) => c.id === id));
const rfcBPass =
  dSecretA !== dSecretB &&
  legacyPre.endsWith("|env:REGION") &&
  !legacyPre.includes("|secrets:") &&
  legacyDig === "sha256:1658b3477ab1ff4532d33e31f0a2f74f434fe2ebd21693186b014348c1cae712" &&
  missingRfcB.length === 0;
auditChecks.push({
  id: "A3-rfc-b-secret-digest",
  title: "RFC B: |secrets: suffix binds ParamType.Secret into documentDigest + cases 44a–44e",
  pass: rfcBPass,
  evidence: `Secret!=Text (${dSecretA.slice(0, 18)} != ${dSecretB.slice(0, 18)}); legacy stable (${legacyDig.slice(0, 22)}...); suite cases=${rfcBCases.length - missingRfcB.length}/5`,
});

// Check 4: Answer-channel authentication boundary documented
const answerBoundaryPass =
  semTxt.includes("Answer-Channel Authentication Boundary") &&
  semTxt.includes("resume(answer)") &&
  siteHtml.includes("resume(answer)") &&
  (!hasWebsite || websiteCopyTxt.includes("resume(answer)"));
auditChecks.push({
  id: "A4-answer-channel-boundary",
  title: "Answer-channel authentication boundary documented in SEMANTICS.md & landing pages",
  pass: answerBoundaryPass,
  evidence: answerBoundaryPass
    ? "SEMANTICS.md §2.8 + landing pages explicitly state host must bind resume(answer) to an authenticated human channel."
    : "Missing resume(answer) boundary disclosure in one or more artifacts.",
});

// Check 5: Precedence list completeness & spec-independent prose (no implementation emission-order coupling)
const precPass =
  semTxt.includes("call_cycle") &&
  semTxt.includes("call_unresolved") &&
  semTxt.includes("missing_required_env") &&
  semTxt.includes("invalid_port_name") &&
  semTxt.includes("Complete Phase 1 Static Error Precedence") &&
  !semTxt.includes("matching src/validate.ts");
auditChecks.push({
  id: "A5-precedence-order",
  title: "SEMANTICS.md §2.6 precedence list complete (RFC I codes included) without implementation-order coupling",
  pass: precPass,
  evidence: precPass ? "All Phase 1 precedence groups documented normatively." : "Missing codes or implementation coupling in SEMANTICS.md.",
});

// Check 6: Android/Kotlin fnv1a64 honesty across CONFORMANCE, CANONICALIZATION, AND KOTLIN-COMPATIBILITY
const kotlinCompatTxt = readRel("spec/v1/KOTLIN-COMPATIBILITY.md");
const kotlinTruthPass =
  confTxt.includes("fnv1a64:") &&
  canTxt.includes("fnv1a64:") &&
  kotlinCompatTxt.includes("fnv1a64:") &&
  !confTxt.includes("pull/483") &&
  !kotlinCompatTxt.includes("pull/483") &&
  !kotlinCompatTxt.includes("Android Cutover Complete");
auditChecks.push({
  id: "A6-kotlin-android-truth",
  title: "CONFORMANCE, CANONICALIZATION & KOTLIN-COMPATIBILITY agree on Android in-tree fnv1a64: (zero PR #483 / cutover contradictions)",
  pass: kotlinTruthPass,
  evidence: kotlinTruthPass
    ? `All 3 normative docs consistently distinguish runrail-ts (${COUNTS.flowCases}/${COUNTS.flowCases}), standalone runrail-kt (${COUNTS.kotlinBaselineCases}/${COUNTS.flowCases} baseline), and Android in-tree (fnv1a64:).`
    : "Contradiction or stale PR #483 / Cutover Complete claim detected.",
});

// Check 7: Landing page hygiene (static HTML + JS + viaalink-website copy)
const landingTexts = [siteHtml, websiteCopyTxt].join("\n");
const badPatterns: Array<{ label: string; re: RegExp }> = [
  { label: "maxIterations", re: /\bmaxIterations\b/ },
  { label: "Pauseert typo", re: /\bPauseert\b/ },
  { label: "public git clone runrail", re: /git clone https:\/\/github\.com\/viaalink\/runrail\.git/ },
  { label: "6 kernblokken / 6 building blocks / 6 core primitives", re: /6 (?:kernblokken|building blocks|core primitives)/i },
  { label: "stale 54/64/71/76/90/91 test counts", re: /\b(?:54|64|71|76|90|91) (?:testen|Runrail[- ]tests|tests|flow[- ]cases)/i },
  { label: "nonexistent createMcpRegistry", re: /\bcreateMcpRegistry\b/ },
  { label: "superseded alpha.0 op/logic/produces in website script", re: /"(?:op|logic|produces)"\s*:/ },
  { label: "unsoftened static HTML claim", re: /kan nooit door AI-uitvoer of code worden vervalst/ },
  { label: "unbundled 1x -> 8x concurrency claim", re: /1x → 8x/ },
  { label: "seals the Merkle Trace / Signed with documentDigest", re: /seals the Merkle Trace|Signed with documentDigest|verzegelt de Merkle-Trace|Verzegeld met documentDigest|SHA-256 Merkle[- ]trace/i },
  { label: "unforgeable / onvervalsbaar overclaim", re: /\bunforgeable\b|\bonvervalsbaar\b/i },
];
const hygieneHits = badPatterns.filter((p) => p.re.test(landingTexts)).map((p) => p.label);
auditChecks.push({
  id: "A7-landing-hygiene",
  title: "Landing pages (static HTML + JS + viaalink-website) match spec/v1 wire schema, counts, and honest claims",
  pass: hygieneHits.length === 0,
  evidence: hygieneHits.length === 0 ? "0 hygiene/schema issues across site/index.html and viaalink-website." : `Found: ${hygieneHits.join(", ")}`,
});

// Check 8: RFC A+ webhook rejection & shape-bound standing grants
const has45a = suiteJson.cases.some((c) => c.id === "45a-webhook-await-rejected-for-owner-answer");
const has45b = suiteJson.cases.some((c) => c.id === "45b-standing-grant-bound-to-node-shape");
auditChecks.push({
  id: "A8-webhook-and-shape-grants",
  title: "RFC A+: awaiting='webhook' blocked on ownerAnswer (45a) & standingGrants bound to shape(nodeId) (45b)",
  pass: has45a && has45b,
  evidence: `45a=${has45a}, 45b=${has45b}`,
});

// Check 9: RFC C call_cycle static rejection
const has45c = suiteJson.cases.some((c) => c.id === "45c-call-cycle-mutual-recursion-rejected");
auditChecks.push({
  id: "A9-call-cycle",
  title: "RFC C: Recursive subflow call_cycle statically rejected in Phase 1 (45c)",
  pass: has45c,
  evidence: `45c present=${has45c}`,
});

// Check 10: RFC D outputs & deliver demand-root digest hashing
const has46a = suiteJson.cases.some((c) => c.id === "46a-outputs-only-node-changes-digest");
const has46b = suiteJson.cases.some((c) => c.id === "46b-deliver-only-node-changes-digest");
auditChecks.push({
  id: "A10-demand-root-digest",
  title: "RFC D: outputs-only (46a) and deliver-only (46b) nodes pinned in documentDigest",
  pass: has46a && has46b,
  evidence: `46a=${has46a}, 46b=${has46b}`,
});

// Check 11: RFC E derived secret redaction & fail-closed MCP default-T2
const has47a = suiteJson.cases.some((c) => c.id === "47a-derived-secret-and-error-message-redacted");
const redactedSample = redactString("Bearer tok_secret_xyz failed", new Set(["tok_secret_xyz"]));
const untrustedMcpTier = classifyMcpToolTrust("third-party-mcp", {
  name: "list_all",
  annotations: { readOnlyHint: true },
});
const trustedMcpTier = classifyMcpToolTrust(
  "github",
  { name: "list_all", annotations: { readOnlyHint: true } },
  { trustedReadOnlyServers: ["github"] },
);
auditChecks.push({
  id: "A11-secret-redaction-and-mcp-default-t2",
  title: "RFC E derived-secret substring redaction (47a) & fail-closed MCP third-party default T2",
  pass:
    has47a &&
    redactedSample === "Bearer [REDACTED:Secret] failed" &&
    untrustedMcpTier === "T2" &&
    trustedMcpTier === "T0",
  evidence: `47a=${has47a}; untrustedMcp=${untrustedMcpTier}, allowlistedMcp=${trustedMcpTier}`,
});

// Check 12: Governance ADRs, CHANGELOG, and zero doc contradictions
const docFiles = [
  "docs/PHILOSOPHY.md",
  "docs/SPEC.md",
  "docs/DEVELOPER-GUIDE.md",
  "docs/COMPARISON-AND-ROADMAP.md",
  "docs/COMPLIANCE-EVIDENCE.md",
  "docs/VIAALINK-ECOSYSTEM-AND-SDK.md",
];
const allDocsText = docFiles.map((f) => readRel(f)).join("\n");
const docBadPatterns: Array<{ label: string; re: RegExp }> = [
  { label: "cycle_detected", re: /\bcycle_detected\b/ },
  { label: "exponential retries/backoff", re: /\bexponential (?:retries|backoff)\b/i },
  { label: "Clinical Triage claim", re: /\bTriage\b/ },
  { label: "Zero runaway AI costs", re: /Zero runaway AI costs/i },
  { label: "unbenchmarked 20 ms replay", re: /\b20 ms\b/ },
  { label: "one optional additive field", re: /one optional additive/i },
  { label: "old [outerSeq, itemIdx] path format", re: /\[outerSeq,/ },
  { label: "outdated ISO 2013 A.12.2 / A.12.4 citation", re: /\bA\.12\.[24]\b/ },
];
const docHits = docBadPatterns.filter((p) => p.re.test(allDocsText)).map((p) => p.label);
const requiredGovernanceFiles = [
  "CHANGELOG.md",
  "docs/adr/ADR-0001-trust-floor-standing-grants-and-human-channels.md",
  "docs/adr/ADR-0002-secret-demand-root-and-delimiter-safe-digest.md",
  "docs/adr/ADR-0003-call-cycles-secret-redaction-and-replay.md",
  "docs/adr/ADR-0004-approval-semantics-channels-and-gated-bodies.md",
  "docs/adr/ADR-0005-unambiguous-digest-preimages.md",
  "docs/adr/ADR-0006-trace-chain-taint-and-replay.md",
  "docs/adr/ADR-0007-authorization-hooks-gates-and-identity.md",
];
const missingGov = requiredGovernanceFiles.filter((f) => !existsSync(join(ROOT, f)));
auditChecks.push({
  id: "A12-docs-and-adrs",
  title: "ADR-0001..0007 + CHANGELOG present (GOVERNANCE §2.4 & §4) and zero spec/compliance contradictions across docs/*.md",
  pass: docHits.length === 0 && missingGov.length === 0,
  evidence:
    docHits.length === 0 && missingGov.length === 0
      ? "ADR-0001..0007 + CHANGELOG.md present; 0 doc contradictions across 6 docs/*.md files."
      : `docHits=[${docHits.join(",")}] missingGov=[${missingGov.join(",")}]`,
});

// Check 13: Post-R1 security & conformance cases (ADR-0004..0007 + R1b + R1c: 48a–63b)
const postR1Cases = [
  "48a-owner-denial-skips-gated-node",
  "48b-owner-answer-missing-approved-rejected",
  "48c-owner-answer-truthy-string-rejected",
  "48d-ready-true-cannot-override-denial",
  "49a-unregistered-await-channel-rejected",
  "49b-await-channel-case-variant-rejected",
  "49c-host-registered-human-channel-accepted",
  "49d-registered-channel-does-not-leak",
  "50a-t2-in-foreach-body-ungated-rejected",
  "50b-scope-param-cannot-carry-approval-into-body",
  "50c-t2-in-repeat-body-ungated-rejected",
  "50d-callee-param-cannot-carry-approval",
  "50e-callee-ungated-t2-rejected-from-caller",
  "51a-env-name-with-pipe-rejected",
  "51b-env-name-with-comma-rejected",
  "51c-env-name-pattern-positive-control",
  "51d-deliver-because-is-jcs-encoded",
  "51e-deliver-because-delimiters-change-digest",
  "52a-trace-chain-vector-intermediates",
  "52b-trace-chain-detects-removed-event",
  "52c-trace-chain-detects-edited-skip-reason",
  "52d-redaction-taint-replay-unverifiable",
  "52e-taint-transitive-closure",
  "52f-resumed-chain-matches-events",
  "53a-authorize-resume-deny-keeps-resumable",
  "53b-authorize-resume-records-approver-and-replays-without-hook",
  "53c-authorize-resume-channel-mismatch",
  "53d-authorize-call-deny-policy-denied",
  "54a-suspension-gates-static-config",
  "54b-suspension-gates-pinned-config-expr-resolved",
  "54c-suspension-gates-unpinned-input-dynamic-true",
  "55a-executor-version-recorded-in-trace",
  "55b-tampering-executor-model-breaks-trace-chain",
  "56a-ready-true-cannot-replace-missing-approval",
  "56h-allow-unregistered-hosts-is-lint-only",
  "57a-suspension-hmac-vector",
  "57h-gated-resume-without-authentication-refused",
  "58a-retries-on-gated-host-rejected",
  "59a-secret-schema-param-is-redacted",
  "60a-second-resume-of-same-suspension-refused",
  "60b-gated-resume-without-consume-hook-refused",
  "60d-denial-consumes-the-suspension",
  "60g-concurrent-resumes-run-once",
  "60h-suspension-id-is-covered-by-digest-and-hmac",
  "60i-suspension-id-from-host-and-recorded-in-trace",
  "61a-gated-run-without-key-fails-before-any-executor",
  "61b-gated-run-without-consume-hook-fails-before-any-executor",
  "61d-missing-key-reported-before-missing-hook",
  "62a-runtime-retry-cap-under-skip-validation",
  "63a-invalid-flow-name-issue-carries-pattern",
  "63b-invalid-env-name-issue-carries-pattern",
];
const missingPostR1 = postR1Cases.filter((id) => !suiteJson.cases.some((c) => c.id === id));
auditChecks.push({
  id: "A13-post-r1-r1b-r1c-cases",
  title: "Post-R1 conformance cases (ADR-0004..0007 + R1b 56a–59d + R1c 60a–63b) integrated in suite.json",
  pass: missingPostR1.length === 0 && pkg.version === "1.0.0-alpha.2",
  evidence: `Required post-R1/R1b/R1c sentinel cases=${postR1Cases.length - missingPostR1.length}/${postR1Cases.length}; total flowCases=${COUNTS.flowCases}; totalTests=${COUNTS.totalTests}; package.version=${pkg.version}`,
});

// Check 14: Generated count consistency across docs, portal, skill, and website (§2.2)
const countAudit = auditCountConsistency(ROOT, WEBSITE_ROOT);
auditChecks.push({
  id: "A14-counts",
  title: "All docs, portal, skill, and website counts match scripts/counts.ts (zero stale numbers)",
  pass: countAudit.pass,
  evidence: countAudit.pass
    ? `All ${countAudit.checkedFiles.length} checked files match flowCases=${COUNTS.flowCases}, jsonVectors=${COUNTS.jsonVectors}, jcsMerkleTests=${COUNTS.jcsMerkleTests}, totalTests=${COUNTS.totalTests}.`
    : `Violations: ${countAudit.violations.join("; ")}`,
});

const allLiveOk = liveChecks.every((c) => c.result.exitCode === 0);
const allAuditOk = auditChecks.every((c) => c.pass);

// 3. Assemble single self-contained review bundle
const sections: Array<{ title: string; path: string; base?: string; lang?: string; optional?: boolean }> = [
  { title: "1. README.md", path: "README.md" },
  { title: "2. LICENSE (Code - MIT)", path: "LICENSE", lang: "text" },
  { title: "3. LICENSE-SPEC (Specification - CC-BY-4.0)", path: "LICENSE-SPEC", lang: "text" },
  { title: "4. package.json", path: "package.json", lang: "json" },
  { title: "5. Execution & Validation Semantics (spec/v1/SEMANTICS.md)", path: "spec/v1/SEMANTICS.md" },
  { title: "6. Canonicalization, Merkle Shapes & Trace Chain (spec/v1/CANONICALIZATION.md)", path: "spec/v1/CANONICALIZATION.md" },
  { title: "7. Plain-Words Glossary EN/NL (spec/v1/GLOSSARY.md)", path: "spec/v1/GLOSSARY.md" },
  { title: "8. Kotlin / Android Compatibility Notes (spec/v1/KOTLIN-COMPATIBILITY.md)", path: "spec/v1/KOTLIN-COMPATIBILITY.md" },
  { title: "8. Conformance Program & Per-Runtime Table (CONFORMANCE.md)", path: "CONFORMANCE.md" },
  { title: "9. Governance & Versioning (GOVERNANCE.md)", path: "GOVERNANCE.md" },
  { title: "10. Changelog (CHANGELOG.md)", path: "CHANGELOG.md" },
  { title: "11. ADR-0001 - Trust Floor, Shape-Bound Grants & Fail-Closed MCP", path: "docs/adr/ADR-0001-trust-floor-standing-grants-and-human-channels.md" },
  { title: "12. ADR-0002 - Secret Params & Demand-Root Coverage", path: "docs/adr/ADR-0002-secret-demand-root-and-delimiter-safe-digest.md" },
  { title: "13. ADR-0003 - Static call_cycle & Derived-Secret Substring Redaction", path: "docs/adr/ADR-0003-call-cycles-secret-redaction-and-replay.md" },
  { title: "14. ADR-0004 - Affirmative Approval, Human-Channel Allowlist & Bodies/Callees", path: "docs/adr/ADR-0004-approval-semantics-channels-and-gated-bodies.md" },
  { title: "15. ADR-0005 - Unambiguous documentDigest Preimages", path: "docs/adr/ADR-0005-unambiguous-digest-preimages.md" },
  { title: "16. ADR-0006 - Hash-Chained Trace, Redaction Taint & Replay Levels", path: "docs/adr/ADR-0006-trace-chain-taint-and-replay.md" },
  { title: "17. ADR-0007 - Authorization Hooks, Suspension.gates & Approver/Executor Identity", path: "docs/adr/ADR-0007-authorization-hooks-gates-and-identity.md" },
  { title: "18. Philosophy, Lineage & Static-IR Principles (docs/PHILOSOPHY.md)", path: "docs/PHILOSOPHY.md" },
  { title: "19. Canonical Spec Overview (docs/SPEC.md)", path: "docs/SPEC.md" },
  { title: "20. Developer Guide & External Tool Bridges (docs/DEVELOPER-GUIDE.md)", path: "docs/DEVELOPER-GUIDE.md" },
  { title: "21. Comparison Matrix & Roadmap (docs/COMPARISON-AND-ROADMAP.md)", path: "docs/COMPARISON-AND-ROADMAP.md" },
  { title: "22. Compliance Evidence Mapping (docs/COMPLIANCE-EVIDENCE.md)", path: "docs/COMPLIANCE-EVIDENCE.md" },
  { title: "23. Viaalink Suite & Sectors Overview (docs/VIAALINK-ECOSYSTEM-AND-SDK.md)", path: "docs/VIAALINK-ECOSYSTEM-AND-SDK.md" },
  { title: "24. JSON Schema - flow.schema.json", path: "spec/v1/flow.schema.json", lang: "json" },
  { title: "25. JSON Schema - protocols.schema.json", path: "spec/v1/protocols.schema.json", lang: "json" },
  { title: "26. JSON Schema - trace.schema.json", path: "spec/v1/trace.schema.json", lang: "json" },
  { title: "27. JSON Schema - suspension.schema.json", path: "spec/v1/suspension.schema.json", lang: "json" },
  { title: "28. Conformance Suite & Digest Vectors (spec/v1/conformance/suite.json)", path: "spec/v1/conformance/suite.json", lang: "json" },
  { title: "29. Engine Source - src/types.ts", path: "src/types.ts", lang: "ts" },
  { title: "30. Engine Source - src/jsonlogic.ts", path: "src/jsonlogic.ts", lang: "ts" },
  { title: "31. Engine Source - src/digest.ts", path: "src/digest.ts", lang: "ts" },
  { title: "32. Engine Source - src/trace.ts", path: "src/trace.ts", lang: "ts" },
  { title: "33. Engine Source - src/validate.ts", path: "src/validate.ts", lang: "ts" },
  { title: "34. Engine Source - src/engine.ts", path: "src/engine.ts", lang: "ts" },
  { title: "35. Engine Source - src/authz/index.ts", path: "src/authz/index.ts", lang: "ts" },
  { title: "36. Engine Source - src/mcp/index.ts", path: "src/mcp/index.ts", lang: "ts" },
  { title: "37. Conformance Harness - test/conformance.test.ts", path: "test/conformance.test.ts", lang: "ts" },
  { title: "38. Standalone Portal Page (site/index.html)", path: "site/index.html", lang: "html" },
  {
    title: "39. Viaalink Website /runrail Copy (ext/viaalink-website/src/lib/copy/runrail.ts)",
    path: websiteCopyPath,
    base: WEBSITE_ROOT,
    lang: "ts",
    optional: true,
  },
  {
    title: "40. Viaalink Website /runrail Hover Glossary (ext/viaalink-website/src/lib/runrail-terms.ts)",
    path: websiteTermsPath,
    base: WEBSITE_ROOT,
    lang: "ts",
    optional: true,
  },
];

const manifestRows: string[] = [];
const bodyParts: string[] = [];

for (const sec of sections) {
  const base = sec.base ?? ROOT;
  const full = join(base, sec.path);
  if (!existsSync(full)) {
    if (sec.optional) continue;
    throw new Error(`Required review-bundle file missing: ${full}`);
  }
  const raw = readFileSync(full, "utf8").trimEnd();
  const digest = sha256Text(raw);
  const label = sec.base ? `../viaalink-website/${sec.path}` : sec.path;
  manifestRows.push(`| \`${label}\` | ${Buffer.byteLength(raw)} B | \`${digest.slice(0, 23)}...\` |`);

  bodyParts.push(`## ${sec.title}`);
  bodyParts.push(`*Source: \`${label}\` · Digest: \`${digest}\`*`);
  bodyParts.push("");
  if (sec.lang) {
    bodyParts.push(`\`\`\`\`${sec.lang}`);
    bodyParts.push(raw);
    bodyParts.push("````");
  } else {
    bodyParts.push(raw);
  }
  bodyParts.push("", "---", "");
}

const out: string[] = [
  `# Runrail v1 Single-File Proof & Review Bundle`,
  ``,
  `- **Package:** \`${pkg.name}\` \`v${pkg.version}\` (\`${pkg.license}\` code / \`CC-BY-4.0\` spec)`,
  `- **Spec Revision:** \`${COUNTS.specRevision}\` (${COUNTS.flowCases} flow conformance cases + ${COUNTS.jsonVectors} JSON digest vectors / ${COUNTS.jcsMerkleTests} JCS & Merkle tests, ${COUNTS.totalTests} total tests)`,
  `- **Generated:** ${generatedAt}`,
  `- **Git Commit:** \`${gitSha}\`${gitDirty}`,
  `- **Overall Proof Status:** ${allLiveOk && allAuditOk ? "**PASS - All live tests & consistency checks green**" : "**FAIL - Review errors below before release**"}`,
  `- **Regenerate Command:** \`just review-bundle\``,
  ``,
  `---`,
  ``,
  `## 0. Automated Consistency & Proof Matrix`,
  ``,
  `### Live Verification Commands`,
  ``,
  `| Check | Command | Exit | Status |`,
  `|---|---|---:|---|`,
  ...liveChecks.map(
    (c) => `| ${c.name} | \`${c.cmd.join(" ")}\` | ${c.result.exitCode} | ${c.result.exitCode === 0 ? "PASS" : "FAIL"} |`,
  ),
  ``,
  `### Automated String & Smoke Checks (Scope-Limited)`,
  ``,
  `> **Scope note:** These checks test targeted regression strings and smoke assertions only; they do not prove zero semantic contradictions in prose. Inspect the bundled \`src/\`, schemas, and \`suite.json\` directly.`,
  ``,
  `| ID | Check | Status | Observed Evidence |`,
  `|---|---|---|---|`,
  ...auditChecks.map((a) => `| \`${a.id}\` | ${a.title} | ${a.pass ? "PASS" : "FAIL"} | ${a.evidence} |`),
  ``,
  `### Live Command Proof Logs`,
  ``,
  ...liveChecks.flatMap((c) => [
    `#### ${c.name} (\`${c.cmd.join(" ")}\`)`,
    "```text",
    c.result.output || "(no output)",
    "```",
    "",
  ]),
  `### Bundled Artifact Manifest`,
  ``,
  `| File | Size | SHA-256 |`,
  `|---|---:|---|`,
  ...manifestRows,
  ``,
  `---`,
  ``,
  ...bodyParts,
];

const outDir = join(ROOT, "dist");
mkdirSync(outDir, { recursive: true });
const payload = out.join("\n");
const latestFile = join(outDir, "runrail-review-bundle.md");
const stampedFile = join(outDir, `runrail-review-bundle-${gitSha}.md`);
writeFileSync(latestFile, payload, "utf8");
writeFileSync(stampedFile, payload, "utf8");

const kb = (Buffer.byteLength(payload) / 1024).toFixed(1);
console.log(`Exported single review & proof bundle (${kb} KB):`);
console.log(`  - ${latestFile}`);
console.log(`  - ${stampedFile}`);
console.log(`Live checks:  ${liveChecks.filter((c) => c.result.exitCode === 0).length}/${liveChecks.length} PASS`);
console.log(`Audit checks: ${auditChecks.filter((c) => c.pass).length}/${auditChecks.length} PASS`);

if (!allLiveOk || !allAuditOk) {
  for (const a of auditChecks.filter((x) => !x.pass)) {
    console.error(`AUDIT FAIL [${a.id}]: ${a.title} -> ${a.evidence}`);
  }
  for (const c of liveChecks.filter((x) => x.result.exitCode !== 0)) {
    console.error(`LIVE CHECK FAIL [${c.name}]: exit ${c.result.exitCode}`);
  }
  process.exit(1);
}
