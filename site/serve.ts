#!/usr/bin/env bun

// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const SITE_DIR = import.meta.dir;
const REPO_ROOT = join(SITE_DIR, "..");
const PORT = Number(process.env.PORT ?? 7390);
const HOST = process.env.HOST ?? "127.0.0.1";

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

const BASIC_AUTH = process.env.RUNRAIL_BASIC_AUTH; // optional "user:pass" gate for NDA/remote previews

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  fetch(req) {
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
      filePath = join(REPO_ROOT, "dist", "runrail-spec-review-bundle.md");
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

console.log(`Runrail Private Spec Portal running at http://${HOST}:${server.port}/`);
