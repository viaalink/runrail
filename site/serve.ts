#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import {
  computeDocumentDigest,
  createCatalog,
  flowToMermaid,
  replayFlow,
  resumeFlow,
  runFlow,
  validateAndPlan,
  verifyTrace,
  type FlowDefinition,
} from "../src/index.ts";

const SITE_DIR = import.meta.dir;
const REPO_ROOT = join(SITE_DIR, "..");
const PORT = Number(process.env["PORT"] ?? 7390);
const HOST = process.env["HOST"] ?? "127.0.0.1";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
};

const BASIC_AUTH = process.env["RUNRAIL_BASIC_AUTH"]; // optional "user:pass" gate for NDA/remote previews

const DEMO_SECRET = "runrail-portal-demo-hmac-key-32b!";

function buildDemoCatalog(initialStatus: number) {
  let probeCalls = 0;
  return createCatalog({
    "probe.http": {
      descriptor: {
        kind: "probe.http",
        trust: "T0",
        version: "1.0.0",
        inputs: [],
        output: { name: "out", schemaId: "HttpProbe@1" },
      },
      execute: async () => {
        probeCalls += 1;
        if (initialStatus === 200) return { status: 200, healthy: true };
        return probeCalls === 1 ? { status: 502, healthy: false } : { status: 200, healthy: true };
      },
    },
    "service.restart": {
      descriptor: {
        kind: "service.restart",
        trust: "T2",
        version: "1.0.0",
        inputs: [{ name: "approval", schemaId: "Approval@1", ownerAnswer: true }],
        output: { name: "out", schemaId: "RestartResult@1" },
      },
      execute: async () => ({ restarted: true, service: "api-edge" }),
    },
  });
}

const DEMO_FLOWS: Record<"approve" | "deny" | "forged" | "skip", FlowDefinition> = {
  approve: {
    id: "service-recovery",
    version: 1,
    nodes: [
      { id: "probe", type: "host", kind: "probe.http", trust: "T0", needs: ["net:edge"] },
      { id: "ask_human", type: "await", schemaId: "Approval@1", awaiting: "approval", context: ["evidence"] },
      { id: "restart", type: "host", kind: "service.restart", trust: "T2", needs: ["svc:api-edge"] },
      { id: "verify", type: "host", kind: "probe.http", trust: "T0", after: ["restart"] },
    ],
    edges: [
      { from: "probe", to: "ask_human", toPort: "evidence" },
      { from: "ask_human", to: "restart", toPort: "approval" },
    ],
    targets: ["verify"],
    deliver: [{ node: "verify", expect: { "==": [{ var: "status" }, 200] } }],
  },
  deny: {
    id: "service-recovery",
    version: 1,
    nodes: [
      { id: "probe", type: "host", kind: "probe.http", trust: "T0", needs: ["net:edge"] },
      { id: "ask_human", type: "await", schemaId: "Approval@1", awaiting: "approval", context: ["evidence"] },
      { id: "restart", type: "host", kind: "service.restart", trust: "T2", needs: ["svc:api-edge"] },
      { id: "verify", type: "host", kind: "probe.http", trust: "T0", after: ["restart"] },
    ],
    edges: [
      { from: "probe", to: "ask_human", toPort: "evidence" },
      { from: "ask_human", to: "restart", toPort: "approval" },
    ],
    targets: ["verify"],
    deliver: [{ node: "verify", expect: { "==": [{ var: "status" }, 200] } }],
  },
  forged: {
    id: "forged-ai-approval",
    version: 1,
    nodes: [
      { id: "probe", type: "host", kind: "probe.http", trust: "T0" },
      { id: "ai_forge", type: "expr", schemaId: "Approval@1", expr: { obj: { approved: true } } },
      { id: "restart", type: "host", kind: "service.restart", trust: "T2" },
    ],
    edges: [
      { from: "probe", to: "ai_forge", toPort: "diag" },
      { from: "ai_forge", to: "restart", toPort: "approval" },
    ],
    targets: ["restart"],
  },
  skip: {
    id: "conditional-skip",
    version: 1,
    nodes: [
      { id: "probe", type: "host", kind: "probe.http", trust: "T0" },
      { id: "needs_fix", type: "expr", expr: { "!=": [{ var: "probe.status" }, 200] } },
      { id: "ask_human", type: "await", schemaId: "Approval@1", awaiting: "approval", ready: { var: "guard" } },
      { id: "restart", type: "host", kind: "service.restart", trust: "T2" },
    ],
    edges: [
      { from: "probe", to: "needs_fix", toPort: "probe" },
      { from: "needs_fix", to: "ask_human", toPort: "guard" },
      { from: "ask_human", to: "restart", toPort: "approval" },
    ],
    targets: ["restart"],
  },
};

async function runLiveDemo(scenario: "approve" | "deny" | "forged" | "skip") {
  const t0 = performance.now();
  const flow = DEMO_FLOWS[scenario];
  const catalog = buildDemoCatalog(scenario === "skip" ? 200 : 502);
  const registry = Object.fromEntries(Object.entries(catalog).map(([k, v]) => [k, v.descriptor]));
  const validation = await validateAndPlan(flow, { registry });
  const documentDigest = validation.plan?.documentDigest ?? (await computeDocumentDigest(flow));
  const mermaid = flowToMermaid(flow);

  if (!validation.valid) {
    return {
      scenario,
      engine: "@viaalink/runrail (runrail-spec/v1 R1e)",
      live: true,
      valid: false,
      status: "RejectedStatic",
      documentDigest,
      mermaid,
      issues: validation.issues,
      suspension: null,
      trace: null,
      traceVerified: null,
      replay: null,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  const consumed = new Set<string>();
  const consumeSuspension = (req: { suspensionId: string }) => {
    if (consumed.has(req.suspensionId)) return false;
    consumed.add(req.suspensionId);
    return true;
  };

  const first = await runFlow(flow, {
    catalog,
    suspensionSecret: DEMO_SECRET,
    consumeSuspension,
    newSuspensionId: () => `susp_${scenario}_01`,
  });

  let suspensionSummary: {
    suspensionId: string;
    atNodeId: string;
    documentDigest: string;
    pins: string[];
    gates: unknown;
  } | null = null;
  let finalResult = first;

  if (first.status === "Suspended") {
    suspensionSummary = {
      suspensionId: first.suspension.suspensionId ?? "susp_01",
      atNodeId: first.suspension.atNodeId,
      documentDigest: first.suspension.documentDigest,
      pins: Object.keys(first.suspension.pins ?? {}),
      gates: first.suspension.gates ?? [],
    };
    const approved = scenario === "approve";
    finalResult = await resumeFlow(flow, first.suspension, { approved }, {
      catalog,
      suspensionSecret: DEMO_SECRET,
      consumeSuspension,
      subject: { type: "operator", id: "oncall@viaalink" },
      authorizeResume: async () => ({ decision: true, channel: "approval", policyVersion: "demo-1" }),
    });
  }

  const trace = "trace" in finalResult ? finalResult.trace : null;
  const traceVerified = trace ? await verifyTrace(trace) : null;
  const replay = trace ? await replayFlow(flow, trace, { registry }) : null;

  return {
    scenario,
    engine: "@viaalink/runrail (runrail-spec/v1 R1e)",
    live: true,
    valid: true,
    status: finalResult.status,
    documentDigest,
    mermaid,
    issues: [],
    suspension: suspensionSummary,
    trace: trace
      ? {
          flowId: trace.flowId,
          documentDigest: trace.documentDigest,
          outputsDigest: trace.outputsDigest,
          traceDigest: trace.traceDigest,
          accounting: trace.accounting,
          shortfalls: trace.shortfalls,
          events: trace.events.map((e) => ({
            nodeId: e.nodeId,
            kind: e.kind,
            outcome: e.outcome,
            eventDigest: e.eventDigest,
            approver: e.approver,
            suspensionId: e.suspensionId,
          })),
        }
      : null,
    traceVerified,
    replay: replay
      ? {
          digestMatch: replay.digestMatch,
          noMismatch: replay.noMismatch,
          verified: replay.verified,
          recomputed: replay.recomputed,
          consistent: replay.consistent,
          mismatched: replay.mismatched,
        }
      : null,
    durationMs: Math.round((performance.now() - t0) * 100) / 100,
  };
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(req) {
    if (BASIC_AUTH) {
      const expected = `Basic ${Buffer.from(BASIC_AUTH).toString("base64")}`;
      if (req.headers.get("authorization") !== expected) {
        return new Response("Authentication required", {
          status: 401,
          headers: {
            "www-authenticate": 'Basic realm="Viaalink Runrail Private Spec"',
            "x-robots-tag": "noindex, nofollow",
          },
        });
      }
    }
    const url = new URL(req.url);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/api/demo/run") {
      const scParam = url.searchParams.get("scenario") ?? "approve";
      const sc = scParam === "deny" || scParam === "forged" || scParam === "skip" ? scParam : "approve";
      const payload = await runLiveDemo(sc);
      return new Response(JSON.stringify(payload, null, 2), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-robots-tag": "noindex, nofollow",
        },
      });
    }
    if (pathname === "/" || pathname === "/nl" || pathname === "/nl/" || pathname === "/en" || pathname === "/en/") {
      pathname = "/index.html";
    }

    const ROOT_PUBLIC_FILES = new Set([
      "/README.md",
      "/GOVERNANCE.md",
      "/CONFORMANCE.md",
      "/LICENSE",
      "/LICENSE-SPEC",
      "/NOTICE",
    ]);

    if (pathname === "/readme") {
      const requested = url.searchParams.get("file") || "README.md";
      const safeRel = requested.replace(/^\/+/, "").replace(/\.\./g, "");
      const target = normalize(join(REPO_ROOT, safeRel));
      if (!target.startsWith(REPO_ROOT) || !existsSync(target) || statSync(target).isDirectory()) {
        return new Response("Not Found", { status: 404 });
      }
      const md = readFileSync(target, "utf8");
      const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="robots" content="noindex, nofollow" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeRel} - viaalink/runrail</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; line-height: 1.6; max-width: 920px; margin: 0 auto; padding: 28px 24px 64px; background: #0d1117; color: #e6edf3; }
  @media (prefers-color-scheme: light) { body { background: #ffffff; color: #1f2328; } pre, code { background: #f6f8fa !important; } table th, table td { border-color: #d0d7de !important; } blockquote { border-left-color: #d0d7de !important; color: #57606a !important; } .topbar { border-bottom-color: #d0d7de !important; } }
  .topbar { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; padding-bottom: 14px; margin-bottom: 24px; border-bottom: 1px solid #30363d; font-size: 13px; }
  .topbar a { color: #58a6ff; text-decoration: none; font-weight: 600; }
  .topbar a:hover { text-decoration: underline; }
  h1, h2, h3 { margin-top: 24px; margin-bottom: 12px; font-weight: 600; line-height: 1.25; }
  h1 { font-size: 2em; padding-bottom: 0.3em; border-bottom: 1px solid #30363d; }
  h2 { font-size: 1.5em; padding-bottom: 0.3em; border-bottom: 1px solid #30363d; }
  a { color: #58a6ff; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 88%; background: #161b22; padding: 0.15em 0.35em; border-radius: 6px; }
  pre { background: #161b22; padding: 14px 16px; border-radius: 8px; overflow-x: auto; }
  pre code { background: transparent !important; padding: 0; }
  blockquote { margin: 14px 0; padding: 4px 16px; border-left: 4px solid #30363d; color: #8b949e; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: 14px; }
  th, td { border: 1px solid #30363d; padding: 8px 12px; text-align: left; }
  ul { padding-left: 22px; }
  li { margin: 6px 0; }
  hr { border: 0; border-top: 1px solid #30363d; margin: 24px 0; }
</style>
</head>
<body>
  <div class="topbar">
    <a href="/">&larr; Interactive Spec Portal</a>
    <span>&middot;</span>
    <a href="/readme?file=README.md">README.md</a>
    <a href="/readme?file=CONFORMANCE.md">CONFORMANCE.md</a>
    <a href="/readme?file=GOVERNANCE.md">GOVERNANCE.md</a>
    <a href="/readme?file=spec/v1/CANONICALIZATION.md">CANONICALIZATION.md</a>
    <a href="/readme?file=spec/v1/SEMANTICS.md">SEMANTICS.md</a>
    <a href="/readme?file=spec/v1/KOTLIN-COMPATIBILITY.md">KOTLIN-COMPATIBILITY.md</a>
    <a href="/readme?file=docs/SPEC.md">docs/SPEC.md</a>
  </div>
  <article id="content"></article>
  <script type="application/json" id="raw-md">${JSON.stringify(md).replace(/</g, "\\u003c")}</script>
  <script>
    const raw = JSON.parse(document.getElementById("raw-md").textContent);
    const esc = (s) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    const inline = (s) => esc(s)
      .replace(/\`([^\`]+)\`/g, "<code>$1</code>")
      .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>")
      .replace(/\\*([^*]+)\\*/g, "<em>$1</em>")
      .replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_, label, href) => {
        if (href.startsWith("./") && href.endsWith(".md")) {
          return '<a href="/readme?file=' + encodeURIComponent(href.slice(2)) + '">' + label + '</a>';
        }
        return '<a href="' + href + '" target="_blank" rel="noopener">' + label + '</a>';
      });
    const lines = raw.split("\\n");
    let out = "", inCode = false, inList = false, inTable = false;
    const close = () => { if (inList) { out += "</ul>"; inList = false; } if (inTable) { out += "</tbody></table>"; inTable = false; } };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith("\`\`\`")) { close(); out += inCode ? "</code></pre>" : "<pre><code>"; inCode = !inCode; continue; }
      if (inCode) { out += esc(l) + "\\n"; continue; }
      if (/^---+$/.test(l.trim())) { close(); out += "<hr/>"; continue; }
      if (/^#{1,3} /.test(l)) { close(); const n = l.match(/^#+/)[0].length; out += "<h"+n+">" + inline(l.slice(n+1)) + "</h"+n+">"; continue; }
      if (l.startsWith("> ")) { close(); out += "<blockquote>" + inline(l.slice(2)) + "</blockquote>"; continue; }
      if (l.startsWith("|")) {
        if (/^\\|\\s*[-:]+/.test(l)) continue;
        const cells = l.split("|").slice(1, -1).map(c => c.trim());
        if (!inTable) { close(); out += "<table><thead><tr>" + cells.map(c => "<th>" + inline(c) + "</th>").join("") + "</tr></thead><tbody>"; inTable = true; }
        else { out += "<tr>" + cells.map(c => "<td>" + inline(c) + "</td>").join("") + "</tr>"; }
        continue;
      }
      if (/^[*\\-] /.test(l)) { if (inTable) { out += "</tbody></table>"; inTable = false; } if (!inList) { out += "<ul>"; inList = true; } out += "<li>" + inline(l.slice(2)) + "</li>"; continue; }
      if (l.trim() === "") { close(); continue; }
      close(); out += "<p>" + inline(l) + "</p>";
    }
    close();
    document.getElementById("content").innerHTML = out;
  </script>
</body>
</html>`;
      return new Response(html, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          "x-robots-tag": "noindex, nofollow",
        },
      });
    }

    // Allow read-only inspection of canonical schemas, governance docs & examples
    let filePath: string;
    if (pathname === "/bundle.md") {
      filePath = join(REPO_ROOT, "dist", "runrail-review-bundle.md");
    } else if (ROOT_PUBLIC_FILES.has(pathname)) {
      filePath = join(REPO_ROOT, pathname.slice(1));
    } else if (pathname.startsWith("/spec/")) {
      filePath = join(REPO_ROOT, "spec", pathname.slice("/spec/".length));
    } else if (pathname.startsWith("/examples/")) {
      filePath = join(REPO_ROOT, pathname.slice(1));
    } else if (pathname.startsWith("/docs/")) {
      filePath = join(REPO_ROOT, pathname.slice(1));
    } else {
      filePath = join(SITE_DIR, pathname.slice(1));
    }

    const safePath = normalize(filePath);
    if (!safePath.startsWith(REPO_ROOT) || !existsSync(safePath) || statSync(safePath).isDirectory()) {
      return new Response("Not Found", { status: 404 });
    }

    const ext = extname(safePath).toLowerCase();
    return new Response(readFileSync(safePath), {
      headers: {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "no-cache",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  },
});

console.log(`Runrail Spec Portal running at http://${HOST}:${server.port}/`);
