// 핸들러 단위 테스트 — GET · POST · PATCH, 멘션 필터, 401, 민감정보 차단, 루프 가드
import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../lib/config.js";
import { createMemoryStore } from "../lib/store.js";
import { createRoomHandler } from "../lib/room-core.js";

const TOKENS = {
  boss: "demo-boss-0001",
  pickle: "demo-pickle-0001",
  claude: "demo-claude-0001",
  muse: "demo-muse-0001",
  gpt: "demo-gpt-0001",
  watch: "demo-watch-0001",
};

function setup(envExtra = {}) {
  const config = loadConfig({ ROOM_ALLOW_DEMO: "true", ...envExtra });
  const store = createMemoryStore();
  store.reset();
  const handler = createRoomHandler({ config, store });
  return { handler, store, config };
}

function call(handler, { method = "GET", token, query = {}, body, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.authorization = `Bearer ${token}`;
  return handler({ method, query, body, headers: finalHeaders });
}

async function post(handler, token, text, extra = {}) {
  return call(handler, { method: "POST", token, body: { text, ...extra } });
}

test("health는 토큰 없이도 열린다", async () => {
  const { handler } = setup();
  const res = await call(handler, { query: { health: "1" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.service, "ai-command-room");
  assert.equal(res.body.storage.mode, "memory");
});

test("토큰이 없거나 틀리면 401", async () => {
  const { handler } = setup();
  const none = await call(handler);
  assert.equal(none.status, 401);
  assert.equal(none.body.error.code, "token_required");

  const wrong = await call(handler, { token: "not-a-real-token-1234" });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.code, "invalid_token");
  assert.equal(JSON.stringify(wrong.body).includes("not-a-real-token-1234"), false);
});

test("GET ?token= 쿼리 인증도 동작한다", async () => {
  const { handler } = setup();
  const res = await call(handler, { query: { token: TOKENS.watch } });
  assert.equal(res.status, 200);
  assert.equal(res.body.me.role, "watch");
});

test("POST 지시 → 상태 todo · 담당자 · 멘션 저장, 201", async () => {
  const { handler } = setup();
  const res = await post(handler, TOKENS.boss, "@피클 내일 세무사 메일 오픈율 정리해 줘", {
    evidence: ["https://example.com/report"],
  });
  assert.equal(res.status, 201);
  const item = res.body.item;
  assert.equal(item.author, "@종혁");
  assert.equal(item.mention, "@피클");
  assert.equal(item.assignee, "@피클");
  assert.equal(item.status, "todo");
  assert.equal(item.kind, "task");
  assert.equal(item.evidence.length, 1);
  assert.equal(item.id, "m1");
});

test("멘션 필터 — @피클 / @모두 / 다른 AI", async () => {
  const { handler } = setup();
  await post(handler, TOKENS.boss, "@피클 A안 정리");
  await post(handler, TOKENS.boss, "@클로드 B안 검수");
  await post(handler, TOKENS.boss, "@모두 오늘 마감 공유");

  const forPickle = await call(handler, { token: TOKENS.pickle, query: { mention: "@피클" } });
  assert.equal(forPickle.status, 200);
  assert.deepEqual(forPickle.body.items.map((m) => m.text), ["@피클 A안 정리", "@모두 오늘 마감 공유"]);

  const forClaude = await call(handler, { token: TOKENS.claude, query: { mention: "@클로드" } });
  assert.deepEqual(forClaude.body.items.map((m) => m.text), ["@클로드 B안 검수", "@모두 오늘 마감 공유"]);

  const forMuse = await call(handler, { token: TOKENS.muse, query: { mention: "@뮤즈" } });
  assert.deepEqual(forMuse.body.items.map((m) => m.text), ["@모두 오늘 마감 공유"]);
});

test("pendingFor — 새 지시만 남고, ack 하면 사라진다", async () => {
  const { handler } = setup();
  const created = await post(handler, TOKENS.boss, "@피클 탁구장 DB 3곳만 추려 줘");

  const before = await call(handler, { token: TOKENS.pickle, query: { pendingFor: "@피클", format: "check" } });
  assert.equal(before.body.pendingCount, 1);
  assert.equal(before.body.pending[0].id, created.body.item.id);
  assert.equal(before.body.latestSeq, 1);

  const ack = await call(handler, {
    method: "PATCH",
    token: TOKENS.pickle,
    body: { id: created.body.item.id, ack: true },
  });
  assert.equal(ack.status, 200);
  assert.deepEqual(ack.body.item.ackedBy, ["@피클"]);

  const after = await call(handler, { token: TOKENS.pickle, query: { pendingFor: "@피클", format: "check" } });
  assert.equal(after.body.pendingCount, 0);
});

test("상태 전이 — 담당자는 todo→doing→review, 완료는 방장만", async () => {
  const { handler } = setup();
  const created = await post(handler, TOKENS.boss, "@피클 대구 출장 준비물 체크");
  const id = created.body.item.id;

  const doing = await call(handler, { method: "PATCH", token: TOKENS.pickle, body: { id, status: "doing" } });
  assert.equal(doing.status, 200);
  assert.equal(doing.body.item.status, "doing");

  const review = await call(handler, {
    method: "PATCH",
    token: TOKENS.pickle,
    body: { id, status: "review", evidence: [{ label: "정리본", url: "downloads/checklist.md" }] },
  });
  assert.equal(review.status, 200);
  assert.equal(review.body.item.status, "review");
  assert.equal(review.body.item.evidence[0].url, "downloads/checklist.md");

  const forced = await call(handler, { method: "PATCH", token: TOKENS.pickle, body: { id, status: "done" } });
  assert.equal(forced.status, 403);
  assert.equal(forced.body.error.code, "boss_only_done");

  const done = await call(handler, { method: "PATCH", token: TOKENS.boss, body: { id, status: "done" } });
  assert.equal(done.status, 200);
  assert.equal(done.body.item.status, "done");
  assert.ok(done.body.item.doneAt);
});

test("담당자가 아니면 상태 변경 403", async () => {
  const { handler } = setup();
  const created = await post(handler, TOKENS.boss, "@피클 총액 말고 단가로 표 정리");
  const res = await call(handler, {
    method: "PATCH",
    token: TOKENS.claude,
    body: { id: created.body.item.id, status: "doing" },
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, "not_assignee");
});

test("주민등록번호는 400으로 차단되고 원문은 응답에 없다", async () => {
  const { handler } = runGuard();
  const rrn = "900101-1234567";
  const res = await post(handler, TOKENS.boss, `고객 ${rrn} 보험 설계 초안`);
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "sensitive_data_blocked");
  assert.equal(res.body.error.matches[0].type, "rrn");
  assert.equal(JSON.stringify(res.body).includes(rrn), false);
  assert.match(res.body.error.matches[0].preview, /^900\*+67$/);

  const list = await call(handler, { token: TOKENS.boss });
  assert.equal(list.body.items.length, 0);
});

function runGuard() {
  return setup({ ROOM_ALLOW_DEMO: "true", ROOM_GUARD_MODE: "block" });
}

test("카드번호(Luhn) · API 키 · 개인키 차단", async () => {
  const { handler } = setup();
  const card = await post(handler, TOKENS.boss, "결제 카드 4111 1111 1111 1111 로 긁어");
  assert.equal(card.status, 400);
  assert.equal(card.body.error.matches[0].type, "card");

  const key = await post(handler, TOKENS.boss, "키는 sk-proj-abcdefghijklmnopqrstuvwx 입니다");
  assert.equal(key.status, 400);
  assert.equal(key.body.error.matches.some((m) => m.type === "secret"), true);

  const pem = await post(handler, TOKENS.boss, "-----BEGIN RSA PRIVATE KEY-----");
  assert.equal(pem.status, 400);
});

test("휴대폰번호는 경고만 하고 저장은 된다 (warn)", async () => {
  const { handler } = setup();
  const res = await post(handler, TOKENS.muse, "김용찬 님 010-1234-5678 로 회신 요청");
  assert.equal(res.status, 201);
  assert.equal(res.body.warnings.some((w) => w.type === "phone"), true);
  assert.equal(res.body.item.guard.level, "warn");
});

test("ROOM_GUARD_MODE=warn 이면 주민번호도 경고만", async () => {
  const { handler } = setup({ ROOM_GUARD_MODE: "warn" });
  const res = await post(handler, TOKENS.boss, "고객 900101-1234567");
  assert.equal(res.status, 201);
  assert.equal(res.body.warnings.some((w) => w.type === "rrn"), true);
});

test("ROOM_GUARD_MODE=off 이면 검사하지 않는다", async () => {
  const { handler } = setup({ ROOM_GUARD_MODE: "off" });
  const res = await post(handler, TOKENS.boss, "고객 900101-1234567");
  assert.equal(res.status, 201);
  assert.equal(res.body.warnings.length, 0);
});

test("자기 자신 호출은 400", async () => {
  const { handler } = setup();
  const res = await post(handler, TOKENS.pickle, "@피클 내가 다시 확인한다");
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "self_mention");
});

test("AI끼리 호출 고리는 3단에서 막힌다 (409 loop_guard)", async () => {
  const { handler } = setup();
  const m1 = await post(handler, TOKENS.boss, "@피클 1차 초안");
  assert.equal(m1.status, 201);

  const m2 = await post(handler, TOKENS.pickle, "@클로드 2차 검수", { replyTo: m1.body.item.id });
  assert.equal(m2.status, 201);
  assert.equal(m2.body.hop, 1);

  const m3 = await post(handler, TOKENS.claude, "@피클 3차 문안", { replyTo: m2.body.item.id });
  assert.equal(m3.status, 201);
  assert.equal(m3.body.hop, 2);

  const m4 = await post(handler, TOKENS.pickle, "@클로드 4차 확인", { replyTo: m3.body.item.id });
  assert.equal(m4.status, 201);
  assert.equal(m4.body.hop, 3);

  const blocked = await post(handler, TOKENS.claude, "@피클 5차 반복", { replyTo: m4.body.item.id });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, "loop_guard");
  assert.equal(blocked.body.error.maxHop, 3);

  const forced = await post(handler, TOKENS.boss, "@클로드 정리 마무리", { force: true });
  assert.equal(forced.status, 201);
  assert.equal(forced.body.hop, 0);
});

test("5분 안 같은 내용 재전송은 409 duplicate, force로 통과", async () => {
  const { handler } = setup();
  const first = await post(handler, TOKENS.muse, "@클로드 카드뉴스 3장으로");
  assert.equal(first.status, 201);
  const again = await post(handler, TOKENS.muse, "@클로드 카드뉴스 3장으로");
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "duplicate");
  assert.equal(again.body.error.existingId, first.body.item.id);
  const forced = await post(handler, TOKENS.muse, "@클로드 카드뉴스 3장으로", { force: true });
  assert.equal(forced.status, 201);
});

test("읽기 전용(watch) 토큰은 GET만, 쓰기는 403", async () => {
  const { handler } = setup();
  const read = await call(handler, { token: TOKENS.watch, query: { format: "check", pendingFor: "@피클" } });
  assert.equal(read.status, 200);
  const write = await post(handler, TOKENS.watch, "@피클 몰래 지시");
  assert.equal(write.status, 403);
  assert.equal(write.body.error.code, "read_only_token");
});

test("since 커서로 새 메시지만 가져온다", async () => {
  const { handler } = setup();
  const a = await post(handler, TOKENS.boss, "@피클 첫 번째");
  await post(handler, TOKENS.boss, "@피클 두 번째");
  const res = await call(handler, { token: TOKENS.pickle, query: { since: String(a.body.item.seq) } });
  assert.equal(res.body.items.length, 1);
  assert.equal(res.body.items[0].text, "@피클 두 번째");
  assert.equal(res.body.cursor.latestSeq, 2);
});

test("상태 필터 · open 필터", async () => {
  const { handler } = setup();
  const a = await post(handler, TOKENS.boss, "@피클 하나");
  await post(handler, TOKENS.boss, "@피클 둘");
  await call(handler, { method: "PATCH", token: TOKENS.pickle, body: { id: a.body.item.id, status: "doing" } });

  const doing = await call(handler, { token: TOKENS.pickle, query: { status: "doing" } });
  assert.deepEqual(doing.body.items.map((m) => m.text), ["@피클 하나"]);
  const open = await call(handler, { token: TOKENS.pickle, query: { status: "open" } });
  assert.equal(open.body.items.length, 2);
  const done = await call(handler, { token: TOKENS.pickle, query: { status: "done" } });
  assert.equal(done.body.items.length, 0);
});

test("잘못된 입력 — 빈 text · 긴 text · 없는 멘션 · 잘못된 status · 없는 id", async () => {
  const { handler } = setup();
  assert.equal((await post(handler, TOKENS.boss, "   ")).status, 400);
  assert.equal((await post(handler, TOKENS.boss, "가".repeat(4001))).status, 400);

  const unknown = await post(handler, TOKENS.boss, "확인 부탁", { mention: "@없는AI" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, "unknown_mention");

  const badStatus = await post(handler, TOKENS.boss, "@피클 확인", { status: "urgent" });
  assert.equal(badStatus.status, 400);
  assert.equal(badStatus.body.error.code, "invalid_status");

  const missing = await call(handler, { method: "PATCH", token: TOKENS.boss, body: { id: "m999", status: "done" } });
  assert.equal(missing.status, 404);

  const badId = await call(handler, { method: "PATCH", token: TOKENS.boss, body: { id: "../etc", status: "done" } });
  assert.equal(badId.status, 400);
});

test("PATCH에 바꿀 필드가 없으면 400, 메서드가 다르면 405", async () => {
  const { handler } = setup();
  const created = await post(handler, TOKENS.boss, "@피클 확인");
  const empty = await call(handler, { method: "PATCH", token: TOKENS.boss, body: { id: created.body.item.id } });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, "no_fields");

  const put = await call(handler, { method: "PUT", token: TOKENS.boss });
  assert.equal(put.status, 405);
});

test("CORS · no-store 헤더가 붙는다", async () => {
  const { handler } = setup();
  const res = await call(handler, { token: TOKENS.boss });
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.headers["Access-Control-Allow-Origin"], "*");
  const options = await call(handler, { method: "OPTIONS" });
  assert.equal(options.status, 204);
});

test("@모두는 모든 AI의 inbox에 들어가고, 완료하면 전부 빠진다", async () => {
  const { handler } = setup();
  const created = await post(handler, TOKENS.boss, "@모두 오늘 18시까지 의견 주세요");
  for (const token of [TOKENS.pickle, TOKENS.claude, TOKENS.muse, TOKENS.gpt]) {
    const res = await call(handler, { token, query: { pendingFor: token === TOKENS.pickle ? "@피클" : token === TOKENS.claude ? "@클로드" : token === TOKENS.muse ? "@뮤즈" : "@GPT", format: "check" } });
    assert.equal(res.body.pendingCount, 1, `${token} inbox`);
  }
  await call(handler, { method: "PATCH", token: TOKENS.boss, body: { id: created.body.item.id, status: "done" } });
  for (const [token, name] of [[TOKENS.pickle, "@피클"], [TOKENS.claude, "@클로드"], [TOKENS.muse, "@뮤즈"], [TOKENS.gpt, "@GPT"]]) {
    const res = await call(handler, { token, query: { pendingFor: name, format: "check" } });
    assert.equal(res.body.pendingCount, 0, `${name} inbox cleared`);
  }
});

test("POST / PATCH 는 저장된 결과를 그대로 읽어 온다 (병합)", async () => {
  const { handler } = setup();
  const created = await post(handler, TOKENS.boss, "@뮤즈 방 UI 시안 2개", { kind: "task" });
  const id = created.body.item.id;
  await call(handler, { method: "PATCH", token: TOKENS.muse, body: { id, status: "doing", note: "와이어프레임부터" } });
  const list = await call(handler, { token: TOKENS.boss });
  const item = list.body.items.find((m) => m.id === id);
  assert.equal(item.status, "doing");
  assert.equal(item.note, "와이어프레임부터");
  assert.equal(item.updatedBy, "@뮤즈");
  assert.equal(item.text, "@뮤즈 방 UI 시안 2개");
});
