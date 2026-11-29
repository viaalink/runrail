import { describe, expect, test } from "bun:test";
import type { FlowDefinition } from "../../reflow-ts/src/types.ts";
import { createViaTaskExecutor, matchesCron, TriggerRouter } from "../src/index.ts";

describe("@viaalink/reflow-triggers", () => {
  test("routes SPATIA service.down events to matching flows", () => {
    const router = new TriggerRouter();
    const dkzFlow: FlowDefinition = {
      id: "spatia.dkz-studio-self-heal",
      version: 1,
      trigger: { on: "service.down", match: { id: "dkz-studio", status: "502" } },
      nodes: [{ type: "expr", id: "ok", expr: true }],
      edges: [],
      targets: ["ok"],
    };
    router.register(dkzFlow);

    expect(
      router.match({ on: "service.down", payload: { id: "dkz-studio", status: 502 } }).map((f) => f.id),
    ).toEqual(["spatia.dkz-studio-self-heal"]);
    expect(
      router.match({ on: "service.down", payload: { id: "nas-mount", status: 502 } }),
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
      allowedTasks: ["digitale-kraamzorg-door"],
      runner: async (task) => ({ exitCode: 0, stdout: `restarted ${task}` }),
    });

    const ok = await exec({
      node: { type: "host", id: "reapply", op: "via.task" },
      inputs: {},
      config: { task: "digitale-kraamzorg-door" },
      env: {},
      target: "office:9003",
    });
    expect((ok as { ok: boolean }).ok).toBe(true);

    await expect(
      exec({
        node: { type: "host", id: "bad", op: "via.task" },
        inputs: {},
        config: { task: "rm-rf-everything" },
        env: {},
      }),
    ).rejects.toThrow("not in the allowlist");
  });
});
