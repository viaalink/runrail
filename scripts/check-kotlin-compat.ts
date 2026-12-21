#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Validates real production Kotlin FlowDefinition JSON fixtures in `ext/viaalink`
 * against `runrail-spec/v1` and emits explicit update warnings for `runrail-kt`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FlowDefinition } from "../src/types.ts";
import { validateAndPlan } from "../src/validate.ts";

const VIAALINK_ROOT = process.env["VIAALINK_REPO"] ?? join(import.meta.dir, "../../viaalink");

const FIXTURE_CANDIDATES = [
  "tests/e2e/fixtures/Audio-reflow-transcribe.json",
  "local/reflow-lab/flows/Audio-reflow-transcribe.json",
];

console.log("=== Runrail v1 <-> Kotlin (ext/viaalink) Compatibility Check ===");

if (!existsSync(VIAALINK_ROOT)) {
  console.log(`WARN: ext/viaalink not found at ${VIAALINK_ROOT}; skipping live Kotlin fixture scan.`);
  process.exit(0);
}

let checked = 0;
let errors = 0;
for (const rel of FIXTURE_CANDIDATES) {
  const full = join(VIAALINK_ROOT, rel);
  if (!existsSync(full)) continue;
  const flow = JSON.parse(readFileSync(full, "utf8")) as FlowDefinition;
  const res = await validateAndPlan(flow, { skipEnvCheck: true, allowUnregisteredHosts: true });
  checked++;
  if (!res.valid) {
    console.error(`FAIL ${rel}: ${res.issues.map((i) => `[${i.code}] ${i.message}`).join("; ")}`);
    errors++;
  } else {
    console.log(
      `PASS ${rel} (id=${flow.id}, v${flow.version}, nodes=${res.plan!.orderedNodeIds.length}, levels=${res.plan!.levels.length}, digest=${res.plan!.documentDigest.slice(0, 22)}...)`,
    );
  }
}

// Check Kotlin engine files for known v1 parity gaps and print actionable warnings
const warnings: string[] = [];
const traceKt = join(VIAALINK_ROOT, "app/src/main/kotlin/host/asd/vialink/reflow/model/Trace.kt");
const flowKt = join(VIAALINK_ROOT, "app/src/main/kotlin/host/asd/vialink/reflow/model/Flow.kt");
const suspKt = join(VIAALINK_ROOT, "app/src/main/kotlin/host/asd/vialink/reflow/state/Suspension.kt");

if (existsSync(traceKt)) {
  const src = readFileSync(traceKt, "utf8");
  if (src.includes("fnv1a64:")) {
    warnings.push("[digest] Trace.kt Digest uses fnv1a64 - adopt RFC 8785 JCS + SHA-256 from com.viaalink.runrail for cross-runtime digest parity.");
  }
  if (!src.includes("placement")) {
    warnings.push("[trace] Trace.kt TraceEvent has no `placement` (ADR 0018) / `outputsDigest` / `locks` fields yet.");
  }
}
if (existsSync(flowKt)) {
  const src = readFileSync(flowKt, "utf8");
  if (!src.includes("val trust:")) {
    warnings.push("[trust] Flow.kt NodeDef.Host has no optional `trust: TrustTier? = null` field yet (additive, non-breaking).");
  }
}
if (existsSync(suspKt)) {
  const src = readFileSync(suspKt, "utf8");
  if (!src.includes("suspendedAt")) {
    warnings.push("[suspension] Suspension.kt has no `suspendedAt` / `priorEvents` secret-redaction fields yet.");
  }
  if (!src.includes("reason")) {
    warnings.push("[adr-0011] Suspension.kt has no ADR 0011 `reason` (`await` | `failure`) field yet.");
  }
}

console.log(`\nChecked ${checked} live Kotlin production fixture(s): ${errors} error(s), ${warnings.length} Kotlin upgrade warning(s).`);
for (const w of warnings) console.log(`  WARN ${w}`);

if (errors > 0) process.exit(1);
