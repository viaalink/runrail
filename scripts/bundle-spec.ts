#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };

let gitSha = "uncommitted";
try {
  const proc = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT });
  if (proc.exitCode === 0) gitSha = new TextDecoder().decode(proc.stdout).trim();
} catch {
  // ignore
}

const dateIso = new Date().toISOString().slice(0, 10);

const sections: Array<{ title: string; path: string; lang?: string }> = [
  { title: "1. Canonicalization & Recursive Shapes.document (RFC 8785 / JCS)", path: "spec/v1/CANONICALIZATION.md" },
  { title: "2. Execution & Validation Semantics (Flow.kt / Dag.kt / Accounting.kt / Deliveries.kt / ADR 0018)", path: "spec/v1/SEMANTICS.md" },
  { title: "3. Kotlin (runrail-kt) Compatibility, SHA-256 Migration & Wire Changes", path: "spec/v1/KOTLIN-COMPATIBILITY.md" },
  { title: "4. Conformance Program, Naming Rules & Per-Runtime Status (CONFORMANCE.md)", path: "CONFORMANCE.md" },
  { title: "5. Spec Governance & Versioning (GOVERNANCE.md)", path: "GOVERNANCE.md" },
  { title: "6. Compliance Technical Evidence Mapping (NEN 7510 / GDPR / EU AI Act)", path: "docs/COMPLIANCE-EVIDENCE.md" },
  { title: "7. Philosophy, Lineage & Overhead Boundary", path: "docs/PHILOSOPHY.md" },
  { title: "8. Fair Comparison & Staged Release Gate", path: "docs/COMPARISON-AND-ROADMAP.md" },
  { title: "9. JSON Schema — flow.schema.json", path: "spec/v1/flow.schema.json", lang: "json" },
  { title: "10. JSON Schema — protocols.schema.json", path: "spec/v1/protocols.schema.json", lang: "json" },
  { title: "11. JSON Schema — trace.schema.json", path: "spec/v1/trace.schema.json", lang: "json" },
  { title: "12. JSON Schema — suspension.schema.json", path: "spec/v1/suspension.schema.json", lang: "json" },
  { title: "13. Self-Contained Conformance Suite & RFC 8785 JCS Vectors (suite.json)", path: "spec/v1/conformance/suite.json", lang: "json" },
];

const parts: string[] = [
  `# Runrail v1 Complete Specification Review Bundle`,
  ``,
  `- **Package:** \`@viaalink/runrail\` \`v${pkg.version}\``,
  `- **Spec Version:** \`runrail-spec/v1\``,
  `- **Generated:** ${dateIso}`,
  `- **Git Commit:** \`${gitSha}\``,
  `- **Purpose:** Single-file bundle for parallel AI / human architectural & security review (schemas + semantics + RFC 8785 JCS canonicalization + compliance evidence + self-contained conformance suite).`,
  ``,
  `---`,
  ``,
];

for (const sec of sections) {
  const raw = readFileSync(join(ROOT, sec.path), "utf8").trim();
  parts.push(`## ${sec.title}`);
  parts.push(`*Source: \`${sec.path}\`*`);
  parts.push("");
  if (sec.lang) {
    parts.push(`\`\`\`${sec.lang}`);
    parts.push(raw);
    parts.push("```");
  } else {
    parts.push(raw);
  }
  parts.push("", "---", "");
}

const outDir = join(ROOT, "dist");
mkdirSync(outDir, { recursive: true });
const payload = parts.join("\n");
const outFile = join(outDir, "runrail-spec-review-bundle.md");
const stampedFile = join(outDir, `runrail-spec-review-bundle-${gitSha}.md`);
writeFileSync(outFile, payload, "utf8");
writeFileSync(stampedFile, payload, "utf8");
const kb = (Buffer.byteLength(payload) / 1024).toFixed(1);
console.log(`Bundled ${sections.length} files -> ${outFile} & ${stampedFile} (${kb} KB)`);
