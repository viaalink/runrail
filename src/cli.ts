#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { flowToMermaid } from "./mermaid.ts";
import type { FlowDefinition } from "./types.ts";
import { validateAndPlan } from "./validate.ts";

function loadFlow(filePath: string): FlowDefinition {
  return JSON.parse(readFileSync(filePath, "utf8")) as FlowDefinition;
}

async function main(): Promise<void> {
  const [cmd, target] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(`runrail CLI (runrail-spec/v1)
Usage:
  runrail validate <name.runrail.json>
  runrail validate-dir <dir>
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
