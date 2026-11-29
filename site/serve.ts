#!/usr/bin/env bun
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

const BASIC_AUTH = process.env.REFLOW_BASIC_AUTH; // optional "user:pass" gate for NDA/remote previews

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
            "www-authenticate": 'Basic realm="Viaalink Reflow Private Spec"',
            "x-robots-tag": "noindex, nofollow",
          },
        });
      }
    }
    const url = new URL(req.url);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/") pathname = "/index.html";

    const ROOT_PUBLIC_FILES = new Set([
      "/TRADEMARK.md",
      "/GOVERNANCE.md",
      "/CONFORMANCE.md",
      "/LICENSE",
      "/LICENSE-SPEC",
      "/NOTICE",
    ]);

    // Allow read-only inspection of canonical schemas, governance docs & examples
    let filePath: string;
    if (pathname === "/bundle.md") {
      filePath = join(REPO_ROOT, "dist", "reflow-spec-review-bundle.md");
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

console.log(`Reflow Private Spec Portal running at http://${HOST}:${server.port}/`);
