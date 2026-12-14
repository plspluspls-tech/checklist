// 로컬 실행용 서버 — Vercel 없이 바로 확인할 때: `npm run dev`
// public/ 정적 파일과 /api/room 을 같은 주소에서 제공한다.

import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRoomHandler } from "./lib/room-core.js";

const PUBLIC_DIR = fileURLToPath(new URL("./public/", import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const handler = createRoomHandler();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);

  if (url.pathname === "/api/room" || url.pathname === "/api/room/") {
    let body = null;
    if (req.method === "POST" || req.method === "PATCH") {
      try {
        body = await readBody(req);
      } catch {
        res.statusCode = 413;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: { code: "body_too_large", message: "요청이 너무 큽니다." } }));
        return;
      }
    }
    const query = Object.fromEntries(url.searchParams.entries());
    const result = await handler({ method: req.method, query, headers: req.headers, body });
    for (const [key, value] of Object.entries(result.headers || {})) res.setHeader(key, value);
    res.statusCode = result.status;
    if (result.status === 204 || !result.body) {
      res.end();
      return;
    }
    res.end(JSON.stringify(result.body));
    return;
  }

  if (url.pathname === "/favicon.ico") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const relative = normalize(decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)).replace(/^([/\\])+/, "");
  const filePath = join(PUBLIC_DIR, relative);
  if (!filePath.startsWith(PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : PUBLIC_DIR + sep)) {
    res.statusCode = 403;
    res.end("Forbidden");
    return;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("not a file");
    const content = await readFile(filePath);
    res.setHeader("Content-Type", MIME[extname(filePath)] || "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    res.statusCode = 200;
    res.end(req.method === "HEAD" ? undefined : content);
  } catch {
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("404 Not Found");
  }
});

server.listen(PORT, HOST, () => {
  const display = HOST === "0.0.0.0" ? "localhost" : HOST;
  console.log(`AI 통합 지휘실 (로컬) → http://${display}:${PORT}`);
  console.log("데모 토큰: 종혁 demo-boss-0001 · 피클 demo-pickle-0001 · 클로드 demo-claude-0001");
});
