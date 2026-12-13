#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeDocumentDigest } from "./digest.ts";
import { lintFlow, lintTrace } from "./lint.ts";
import { flowToMermaid } from "./mermaid.ts";
import { traceToProv } from "./semantics.ts";
import type { FlowDefinition, TraceRecord, ValidationIssue } from "./types.ts";
import { validateAndPlan } from "./validate.ts";

function loadFlow(filePath: string): FlowDefinition {
  return JSON.parse(readFileSync(filePath, "utf8")) as FlowDefinition;
}

function printHints(hints: ValidationIssue[]): void {
  for (const h of hints) {
    console.log(`  hint [${h.code}] ${h.nodeId ?? "-"}: ${h.message}`);
  }
}

/** Reads `--name value` from the argument list; returns undefined when absent. */
function optionValue(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at !== -1 ? args[at + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const wantHints = args.includes("--hints");
  const valueOptions = new Set(["--flow", "--base"]);
  const positional = args.filter((a, i) => !a.startsWith("--") && !valueOptions.has(args[i - 1] ?? ""));
  const cmd = args[0] === "--help" || args[0] === "-h" ? args[0] : positional[0];
  const target = positional[1];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(`runrail CLI (runrail-spec/v1)
Usage:
  runrail validate <name.runrail.json> [--hints]
  runrail validate-dir <dir>
  runrail lint <name.runrail.json | trace.json>
  runrail trace-prov <trace.json> [--flow <name.runrail.json>] [--base <iri>]
  runrail mermaid <name.runrail.json>`);
    process.exit(0);
  }

  if (cmd === "validate") {
    if (!target) {
      console.error("Missing flow file path");
      process.exit(1);
    }
    const flow = loadFlow(target);
    const res = await validateAndPlan(flow, { skipEnvCheck: true, allowUnregisteredHosts: true });
    if (!res.valid) {
      console.error(`INVALID ${flow.id}:`);
      for (const issue of res.issues) {
        console.error(`  - [${issue.code}] ${issue.message}`);
      }
      process.exit(2);
    }
    console.log(
      `VALID ${flow.id} v${flow.version} | digest=${res.plan!.documentDigest.slice(0, 22)}... | levels=${res.plan!.levels.length} | planned=${res.plan!.orderedNodeIds.length} | pruned=${res.plan!.prunedNodeIds.length}`,
    );
    if (wantHints) printHints(lintFlow(flow));
    return;
  }

  if (cmd === "lint") {
    if (!target) {
      console.error("Missing flow or trace file path");
      process.exit(1);
    }
    const doc = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
    const isTrace = Array.isArray(doc['events']) && typeof doc['traceDigest'] === "string";
    const hints = isTrace
      ? lintTrace(doc as unknown as TraceRecord)
      : lintFlow(doc as unknown as FlowDefinition);
    const name = String(isTrace ? doc['flowId'] : doc['id']);
    console.log(`${hints.length} hint(s) for ${isTrace ? "trace of " : ""}${name}`);
    printHints(hints);
    return;
  }

  if (cmd === "trace-prov") {
    if (!target) {
      console.error("Missing trace file path");
      process.exit(1);
    }
    const trace = JSON.parse(readFileSync(target, "utf8")) as TraceRecord;
    const flowPath = optionValue(args, "--flow");
    const base = optionValue(args, "--base");
    let flow: FlowDefinition | undefined;
    if (flowPath) {
      flow = loadFlow(flowPath);
      const digest = await computeDocumentDigest(flow);
      if (digest !== trace.documentDigest) {
        console.error(
          `Flow ${flowPath} has documentDigest ${digest}, but the trace ran ${trace.documentDigest}. Refusing to project annotations from another document.`,
        );
        process.exit(2);
      }
    }
    console.log(JSON.stringify(traceToProv(trace, { ...(base ? { base } : {}), ...(flow ? { flow } : {}) }), null, 2));
    return;
  }

  if (cmd === "validate-dir") {
    const dir = target ?? "examples";
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".runrail.json") || f.endsWith(".flow.json"))
      .sort();
    let failed = 0;
    for (const file of files) {
      const full = join(dir, file);
      const flow = loadFlow(full);
      const expectInvalid = file.includes("blocked") || file.includes("invalid");
      const res = await validateAndPlan(flow, { skipEnvCheck: true, allowUnregisteredHosts: true });
      if (expectInvalid) {
        if (res.valid) {
          console.error(`FAIL ${file}: expected static rejection, but passed!`);
          failed++;
        } else {
          console.log(`PASS (blocked as expected) ${file}: ${res.issues[0]?.code}`);
        }
      } else if (!res.valid) {
        console.error(`FAIL ${file}: ${res.issues.map((i) => i.code).join(", ")}`);
        failed++;
      } else {
        console.log(
          `PASS ${file}: ${res.plan!.orderedNodeIds.length} nodes, ${res.plan!.levels.length} levels, digest=${res.plan!.documentDigest.slice(0, 19)}...`,
        );
      }
    }
    if (failed > 0) process.exit(1);
    return;
  }

  if (cmd === "mermaid") {
    if (!target) {
      console.error("Missing flow file path");
      process.exit(1);
    }
    console.log(flowToMermaid(loadFlow(target)));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

await main();
