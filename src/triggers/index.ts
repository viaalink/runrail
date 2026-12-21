// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import type { FlowDefinition, HostExecutor, JsonValue, TriggerSpec } from "../types.ts";

export interface IncomingEvent {
  on: string;
  payload: Record<string, JsonValue>;
  timestamp?: string;
}

/**
 * Matches an incoming event (security alert, NATS subject, webhook, Viaalink Mobile event)
 * against a flow's declarative `trigger: { on, match }` spec.
 */
export function matchesTrigger(trigger: TriggerSpec | undefined, event: IncomingEvent): boolean {
  if (!trigger) return false;
  if (trigger.on !== event.on) return false;
  if (!trigger.match) return true;
  for (const [k, expected] of Object.entries(trigger.match)) {
    const actual = event.payload[k];
    if (expected === "*") {
      if (actual === undefined || actual === null) return false;
      continue;
    }
    if (String(actual) !== expected) return false;
  }
  return true;
}

export class TriggerRouter {
  private flows: FlowDefinition[] = [];

  register(flow: FlowDefinition): void {
    this.flows.push(flow);
  }

  match(event: IncomingEvent): FlowDefinition[] {
    return this.flows.filter((f) => matchesTrigger(f.trigger, event));
  }
}

/**
 * Minimal 5-field cron matcher (`min hour dom month dow`) supporting `*`, exact ints, and `*\/N`.
 */
export function matchesCron(expr: string, date: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const values = [
    date.getUTCMinutes(),
    date.getUTCHours(),
    date.getUTCDate(),
    date.getUTCMonth() + 1,
    date.getUTCDay(),
  ];
  return parts.every((field, i) => {
    const val = values[i]!;
    if (field === "*") return true;
    if (field.startsWith("*/")) {
      const step = Number(field.slice(2));
      return Number.isInteger(step) && step > 0 && val % step === 0;
    }
    return field.split(",").some((part) => Number(part) === val);
  });
}

/**
 * Safe leaf executor for `via.task`: runs allowlisted `via.yaml` tasks without shell injection
 * (`Bun.spawn` with explicit argv, never `sh -c`).
 */
export function createViaTaskExecutor(opts: {
  allowedTasks: string[];
  runner?: (task: string, device?: string) => Promise<{ exitCode: number; stdout: string }>;
}): HostExecutor {
  const allowed = new Set(opts.allowedTasks);
  return async ({ config, placement }) => {
    const task = String(config["task"] ?? "");
    if (!task || !allowed.has(task)) {
      throw new Error(`via.task '${task}' is not in the allowlist.`);
    }
    const device = placement?.device ?? "self";
    if (opts.runner) {
      const res = await opts.runner(task, device);
      if (res.exitCode !== 0) throw new Error(`via.task '${task}' failed with exit ${res.exitCode}`);
      return { ok: true, task, device, stdout: res.stdout };
    }
    const proc = Bun.spawn(["via", "run", task], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`via run ${task} exited ${exitCode}: ${stderr.trim()}`);
    }
    return { ok: true, task, device, stdout: stdout.trim() };
  };
}
