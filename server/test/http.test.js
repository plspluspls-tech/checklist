// HTTP 통합 테스트 — local.mjs 실제 서버를 띄워 fetch로 확인한다.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const PORT = 4300 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
let child;

async function waitForServer(timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/room?health=1`);
      if (res.ok) return;
    } catch {
      /* 아직 안 떴음 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("로컬 서버가 뜨지 않았습니다");
}

before(async () => {
  child = spawn(process.execPath, ["local.mjs"], {
    cwd: SERVER_DIR,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", ROOM_ALLOW_DEMO: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  await waitForServer();
});

after(() => {
  child?.kill("SIGTERM");
});

const asBoss = { authorization: "Bearer demo-boss-0001", "content-type": "application/json" };
const asPickle = { authorization: "Bearer demo-pickle-0001", "content-type": "application/json" };

test("실제 HTTP: health 200 · JSON · no-store", async () => {
  const res = await fetch(`${BASE}/api/room?health=1`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.equal(body.service, "ai-command-room");
});

test("실제 HTTP: 토큰 없이 401 JSON", async () => {
  const res = await fetch(`${BASE}/api/room`);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error.code, "token_required");
});

test("실제 HTTP: POST → GET 멘션 필터 → PATCH 상태 변경", async () => {
  const created = await fetch(`${BASE}/api/room`, {
    method: "POST",
    headers: asBoss,
    body: JSON.stringify({ text: "@피클 HTTP 테스트 지시", evidence: ["https://example.com/a"] }),
  });
  assert.equal(created.status, 201);
  const item = (await created.json()).item;
  assert.equal(item.status, "todo");

  const list = await fetch(`${BASE}/api/room?mention=${encodeURIComponent("@피클")}&since=0&limit=20`, {
    headers: asPickle,
  });
  assert.equal(list.status, 200);
  const listed = await list.json();
  assert.equal(listed.items.some((m) => m.id === item.id), true);

  const patched = await fetch(`${BASE}/api/room`, {
    method: "PATCH",
    headers: asPickle,
    body: JSON.stringify({ id: item.id, status: "doing" }),
  });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).item.status, "doing");
});

test("실제 HTTP: 민감정보는 400으로 막고 원문을 싣지 않는다", async () => {
  const rrn = "880202-2345678";
  const res = await fetch(`${BASE}/api/room`, {
    method: "POST",
    headers: asBoss,
    body: JSON.stringify({ text: `고객 ${rrn} 상담` }),
  });
  assert.equal(res.status, 400);
  const text = await res.text();
  assert.equal(text.includes(rrn), false);
  assert.equal(JSON.parse(text).error.code, "sensitive_data_blocked");
});

test("실제 HTTP: 깨진 JSON 본문은 400", async () => {
  const res = await fetch(`${BASE}/api/room`, {
    method: "POST",
    headers: asBoss,
    body: "{not json",
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "invalid_json");
});

test("실제 HTTP: 정적 UI — index.html 200 · CSP · traversal 차단", async () => {
  const page = await fetch(`${BASE}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  const html = await page.text();
  assert.match(html, /AI 통합 지휘실/);

  const css = await fetch(`${BASE}/styles.css`);
  assert.equal(css.status, 200);
  const js = await fetch(`${BASE}/app.js`);
  assert.equal(js.status, 200);

  const bad = await fetch(`${BASE}/..%2F..%2Fpackage.json`);
  assert.equal([403, 404].includes(bad.status), true);
});
