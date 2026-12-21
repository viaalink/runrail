// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "bun:test";
import type { FlowDefinition } from "../src/types.ts";
import { createViaTaskExecutor, matchesCron, TriggerRouter } from "../src/triggers/index.ts";

describe("@viaalink/runrail-triggers", () => {
  test("routes service.down events to matching flows", () => {
    const router = new TriggerRouter();
    const recoveryFlow: FlowDefinition = {
      id: "ops.multi-node-service-recovery",
      version: 1,
      trigger: { on: "service.down", match: { id: "web-app", status: "502" } },
      nodes: [{ type: "expr", id: "ok", expr: true }],
      edges: [],
      targets: ["ok"],
    };
    router.register(recoveryFlow);

    expect(
      router.match({ on: "service.down", payload: { id: "web-app", status: 502 } }).map((f) => f.id),
    ).toEqual(["ops.multi-node-service-recovery"]);
    expect(
      router.match({ on: "service.down", payload: { id: "storage-mount", status: 502 } }),
    ).toEqual([]);
  });

  test("evaluates 5-field cron expressions", () => {
    const d = new Date("2026-11-29T04:15:00Z");
    expect(matchesCron("*/5 * * * *", d)).toBe(true);
    expect(matchesCron("15 4 * * *", d)).toBe(true);
    expect(matchesCron("0 4 * * *", d)).toBe(false);
  });

  test("via.task executor enforces strict allowlist", async () => {
    const exec = createViaTaskExecutor({
      allowedTasks: ["reapply-app-route"],
      runner: async (task) => ({ exitCode: 0, stdout: `restarted ${task}` }),
    });

    const ok = await exec({
      node: { type: "host", id: "reapply", kind: "via.task", needs: ["mesh.edge-primary"] },
      inputs: {},
      config: { task: "reapply-app-route" },
      env: {},
      placement: { device: "edge-primary", rung: "nats-mesh" },
    });
    expect((ok as { ok: boolean }).ok).toBe(true);

    await expect(
      exec({
        node: { type: "host", id: "bad", kind: "via.task" },
        inputs: {},
        config: { task: "rm-rf-everything" },
        env: {},
      }),
    ).rejects.toThrow("not in the allowlist");
  });
});
