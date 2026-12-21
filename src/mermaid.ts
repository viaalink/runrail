// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import type { FlowDefinition } from "./types.ts";

function sanitizeLabel(text: string): string {
  // Never emit raw semicolons or double-quotes inside Mermaid labels
  return text.replace(/;/g, " - ").replace(/"/g, "'");
}

export function flowToMermaid(flow: FlowDefinition): string {
  const lines: string[] = ["flowchart LR"];
  for (const n of flow.nodes) {
    const label =
      n.type === "host"
        ? `${n.id} (${n.kind}${n.needs?.length ? ` needs:${n.needs.join(",")}` : ""}${n.trust ? ` ${n.trust}` : ""})`
        : n.type === "await"
          ? `${n.id} [await:${n.awaiting ?? "approval"}]`
          : `${n.id} (${n.type})`;
    lines.push(`  ${n.id}["${sanitizeLabel(label)}"]`);
  }
  for (const e of flow.edges) {
    lines.push(`  ${e.from} -->|${sanitizeLabel(e.toPort)}| ${e.to}`);
  }
  for (const n of flow.nodes) {
    for (const dep of n.after ?? []) {
      lines.push(`  ${dep} -.->|after| ${n.id}`);
    }
  }
  return lines.join("\n");
}
