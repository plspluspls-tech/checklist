// 요청 처리 핵심 로직 — Vercel 핸들러와 로컬 서버, 테스트가 함께 쓴다.

import crypto from "node:crypto";
import { KINDS, STATUSES, normalizeName, loadConfig } from "./config.js";
import { authenticate, canWrite } from "./auth.js";
import { scan } from "./guard.js";
import { createStore, StorageError } from "./store.js";

const MAX_TEXT = 4000;
const MAX_EVIDENCE = 5;
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

const TRANSITIONS = {
  todo: ["doing", "review", "todo"],
  doing: ["review", "todo"],
  review: ["done", "doing", "todo"],
  done: ["todo"],
};

function first(value) {
  return Array.isArray(value) ? value[0] : value;
}

function str(value) {
  const v = first(value);
  return typeof v === "string" ? v.trim() : "";
}

function toInt(value, fallback) {
  const n = Number.parseInt(String(first(value) ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function fail(status, code, message, extra = {}) {
  return { status, body: { ok: false, error: { code, message, ...extra } } };
}

function parseBody(body) {
  if (body === undefined || body === null || body === "") return {};
  if (Buffer.isBuffer(body)) body = body.toString("utf8");
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return { __invalid: true };
    }
  }
  if (typeof body === "object") return body;
  return {};
}

function normalizeEvidence(raw) {
  if (raw === undefined || raw === null || raw === "") return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const entry of list.slice(0, MAX_EVIDENCE)) {
    if (typeof entry === "string") {
      const value = entry.trim();
      if (value) out.push({ label: value.length > 120 ? value.slice(0, 117) + "…" : value, url: value });
      continue;
    }
    if (entry && typeof entry === "object") {
      const url = String(entry.url || entry.link || "").trim();
      const label = String(entry.label || entry.name || url || "").trim();
      const note = String(entry.note || "").trim();
      if (url || label) {
        out.push({
          label: (label || url).slice(0, 160),
          url: url.slice(0, 800),
          ...(note ? { note: note.slice(0, 300) } : {}),
        });
      }
    }
  }
  return out;
}

function mentionsIn(text, agents) {
  const found = new Set();
  const sorted = [...agents].sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const plain = name.replace(/^@/, "");
    const re = new RegExp(`@${plain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
    if (re.test(text)) found.add(name);
  }
  return [...found];
}

function hashText(text, mention) {
  return crypto.createHash("sha256").update(`${mention || ""}\n${text}`).digest("hex").slice(0, 16);
}

function chainLength(messages, bossName) {
  let chain = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.author === bossName || m.role === "boss") break;
    const targets = (m.mentions || []).filter((name) => name !== bossName);
    if (!targets.length) break;
    chain += 1;
    if (chain > 12) break;
  }
  return chain;
}

export function createRoomHandler({ env, config, store } = {}) {
  let cfg = config;
  let st = store;

  const setup = () => {
    if (!cfg) cfg = loadConfig(env || process.env);
    if (!st) st = createStore(cfg);
    return { cfg, st };
  };

  const baseHeaders = (cfg) => ({
    "Access-Control-Allow-Origin": cfg.allowOrigin,
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Room-Token",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });

  async function handleGet({ q, headers, cfg, st }) {
    if (q.health || q.healthcheck) {
      return {
        status: 200,
        body: {
          ok: true,
          service: "ai-command-room",
          version: cfg.version,
          time: new Date().toISOString(),
          storage: { mode: cfg.storage.mode, persistent: cfg.storage.persistent },
          guard: { mode: cfg.guardMode },
          demo: cfg.demo,
        },
      };
    }

    const auth = authenticate({ headers, query: q, body: null }, cfg);
    if (!auth.ok) return fail(401, auth.code, auth.message);
    const actor = auth.actor;

    const room = q.room && /^[a-z0-9-]{1,24}$/.test(q.room) ? q.room : "main";
    const limit = clamp(toInt(q.limit, 50), 1, 200);
    const since = clamp(toInt(q.since, 0), 0, Number.MAX_SAFE_INTEGER);
    const status = q.status ? String(q.status) : "";
    const mention = q.mention ? normalizeName(q.mention) : "";
    const assignee = q.assignee ? normalizeName(q.assignee) : "";
    const search = q.q ? String(q.q).toLowerCase() : "";
    const pendingFor = q.pendingFor ? normalizeName(q.pendingFor) : "";
    const format = q.format ? String(q.format) : "";

    if (status && status !== "open" && !STATUSES.includes(status)) {
      return fail(400, "invalid_status", `status는 ${STATUSES.join(", ")}, open 중 하나여야 합니다.`);
    }
    if (mention && !cfg.agents.includes(mention)) {
      return fail(400, "unknown_mention", "등록되지 않은 AI 이름입니다.", { agents: cfg.agents });
    }

    let items = await st.read(room, { since, limit });
    if (mention) {
      items = items.filter(
        (m) => (m.mentions || []).includes(mention) || (mention !== "@모두" && (m.mentions || []).includes("@모두")),
      );
    }
    if (assignee) items = items.filter((m) => m.assignee === assignee);
    if (status === "open") items = items.filter((m) => m.status !== "done");
    else if (status) items = items.filter((m) => m.status === status);
    if (search) {
      items = items.filter(
        (m) =>
          String(m.text || "").toLowerCase().includes(search) ||
          String(m.author || "").toLowerCase().includes(search),
      );
    }

    let pending = [];
    if (pendingFor) {
      pending = (await st.inbox(room, pendingFor, 20)).filter(
        (m) => m.status !== "done" && m.author !== pendingFor,
      );
    }

    const latestSeq = await st.latest(room);
    const counts = { total: items.length, todo: 0, doing: 0, review: 0, done: 0, open: 0 };
    for (const m of items) {
      if (m.status && counts[m.status] !== undefined) counts[m.status] += 1;
      if (m.status !== "done") counts.open += 1;
    }

    if (format === "check") {
      return {
        status: 200,
        body: {
          ok: true,
          room,
          serverTime: new Date().toISOString(),
          latestSeq,
          pendingCount: pending.length,
          pending: pending.slice(0, 10).map((m) => ({
            id: m.id,
            seq: m.seq,
            author: m.author,
            status: m.status || null,
            assignee: m.assignee || null,
            text: String(m.text || "").slice(0, 300),
          })),
        },
      };
    }

    return {
      status: 200,
      body: {
        ok: true,
        room,
        serverTime: new Date().toISOString(),
        me: actor,
        demo: cfg.demo,
        storage: { mode: cfg.storage.mode, persistent: cfg.storage.persistent },
        guard: { mode: cfg.guardMode },
        cursor: { latestSeq, since },
        countScope: { limit },
        counts,
        items,
        pending: pending.map((m) => m.id),
      },
    };
  }

  async function handlePost({ q, headers, body, cfg, st }) {
    const auth = authenticate({ headers, query: q, body }, cfg);
    if (!auth.ok) return fail(401, auth.code, auth.message);
    const actor = auth.actor;
    if (!canWrite(actor)) {
      return fail(403, "read_only_token", "이 토큰은 읽기 전용입니다. 쓰기 토큰으로 보내 주세요.");
    }

    const room = q.room && /^[a-z0-9-]{1,24}$/.test(q.room) ? q.room : "main";
    const text = String(body.text ?? body.message ?? "").trim();
    if (!text) return fail(400, "empty_text", "text(지시 내용)가 비어 있습니다.");
    if (text.length > MAX_TEXT) return fail(400, "text_too_long", `text는 ${MAX_TEXT}자 이내여야 합니다.`);

    const kind = KINDS.includes(body.kind) ? body.kind : "task";
    if (body.status !== undefined && body.status !== null && body.status !== "" && !STATUSES.includes(body.status)) {
      return fail(400, "invalid_status", `status는 ${STATUSES.join(", ")} 중 하나여야 합니다.`);
    }
    const evidence = normalizeEvidence(body.evidence);

    let mention = body.mention ? normalizeName(body.mention) : "";
    if (mention && !cfg.agents.includes(mention)) {
      return fail(400, "unknown_mention", "등록되지 않은 AI 이름입니다.", { agents: cfg.agents });
    }
    const found = mentionsIn(text, cfg.agents);
    if (!mention && found.length) mention = found.includes("@모두") ? "@모두" : found[0];

    let assignee = body.assignee ? normalizeName(body.assignee) : "";
    if (assignee && !cfg.agents.includes(assignee)) {
      return fail(400, "unknown_assignee", "등록되지 않은 담당자입니다.", { agents: cfg.agents });
    }
    if (!assignee) assignee = mention && mention !== "@모두" ? mention : null;

    if (actor.role === "agent" && mention === actor.name) {
      return fail(400, "self_mention", "자기 자신을 호출할 수 없습니다. 결과는 담당자(또는 @종혁)에게 넘기세요.");
    }

    const guard = scan(
      [text, ...evidence.map((e) => `${e.label} ${e.url}`)].join("\n"),
      cfg.guardMode,
    );
    if (guard.level === "block") {
      return fail(
        400,
        "sensitive_data_blocked",
        "개인정보·고객DB·토큰으로 보이는 값이 있어 전송을 막았습니다. 해당 부분은 로컬에서 처리하고, 방에는 파일 위치나 '처리 완료'만 남겨 주세요.",
        { matches: guard.matches },
      );
    }

    const latest = await st.latest(room);
    const recent = await st.read(room, { since: Math.max(0, latest - 30), limit: 30 });

    const fingerprint = hashText(text, mention);
    if (!body.force) {
      const duplicate = [...recent].reverse().find(
        (m) =>
          m.author === actor.name &&
          m.fingerprint === fingerprint &&
          Date.now() - Date.parse(m.createdAt || 0) < DUPLICATE_WINDOW_MS,
      );
      if (duplicate) {
        return fail(409, "duplicate", "5분 안에 같은 내용을 이미 보냈습니다. 정말 다시 보내려면 force:true를 붙여 주세요.", {
          existingId: duplicate.id,
        });
      }
    }

    let hop = 0;
    const replyTo = body.replyTo ? String(body.replyTo).trim() : "";
    if (replyTo) {
      const parent = recent.find((m) => m.id === replyTo);
      if (!parent) return fail(400, "invalid_reply", "replyTo 메시지를 찾을 수 없습니다.");
      hop = Math.max(hop, (parent.hop || 0) + 1);
    }
    if (actor.role === "agent" && mention && mention !== cfg.bossName && mention !== "@모두") {
      hop = Math.max(hop, chainLength(recent, cfg.bossName) + 1);
    }
    if (hop > cfg.maxHop && !body.force) {
      return fail(
        409,
        "loop_guard",
        `AI끼리 자동 호출 고리가 ${cfg.maxHop}단을 넘었습니다. @종혁 확인 후 force:true로 보내 주세요.`,
        { hop, maxHop: cfg.maxHop },
      );
    }

    let status = STATUSES.includes(body.status) ? body.status : null;
    if (!status) status = kind === "task" ? "todo" : kind === "result" ? "review" : null;

    const targets = new Set();
    const requested = found.length ? found : mention ? [mention] : [];
    for (const name of requested) {
      if (name === "@모두") {
        for (const agent of cfg.agents) if (agent !== actor.name) targets.add(agent);
      } else if (name !== actor.name) {
        targets.add(name);
      }
    }

    const message = {
      room,
      createdAt: new Date().toISOString(),
      author: actor.name,
      role: actor.role,
      text,
      kind,
      mention: mention || null,
      mentions: found.length ? found : mention ? [mention] : [],
      assignee: assignee || null,
      status,
      evidence,
      replyTo: replyTo || null,
      hop,
      ackedBy: [],
      fingerprint,
      ...(guard.level === "warn" ? { guard: { level: "warn", types: guard.matches.map((m) => m.type) } } : {}),
    };

    const saved = await st.append(room, message, status === "done" ? [] : [...targets]);
    const response = {
      status: 201,
      body: {
        ok: true,
        item: saved,
        warnings: guard.level === "warn" ? guard.matches : [],
        hop,
        storage: { mode: cfg.storage.mode, persistent: cfg.storage.persistent },
      },
    };
    if (cfg.demo) response.body.demoNote = "데모 토큰/메모리 저장 중입니다. 배포 후 ROOM_TOKENS_JSON과 Upstash를 설정하세요.";
    return response;
  }

  async function handlePatch({ q, headers, body, cfg, st }) {
    const auth = authenticate({ headers, query: q, body }, cfg);
    if (!auth.ok) return fail(401, auth.code, auth.message);
    const actor = auth.actor;
    if (!canWrite(actor)) {
      return fail(403, "read_only_token", "이 토큰은 읽기 전용입니다.");
    }

    const room = q.room && /^[a-z0-9-]{1,24}$/.test(q.room) ? q.room : "main";
    const id = String(body.id || "").trim();
    if (!/^m\d+$/.test(id)) return fail(400, "invalid_id", "id는 m12 형태여야 합니다.");

    const seq = Number(id.slice(1));
    const found = await st.read(room, { since: Math.max(0, seq - 1), limit: 1 });
    const current = found.find((m) => m.id === id);
    if (!current) return fail(404, "not_found", "해당 작업을 찾을 수 없습니다.");

    if (actor.role === "agent" && current.assignee !== actor.name && current.author !== actor.name) {
      return fail(403, "not_assignee", "담당자나 작성자만 상태를 바꿀 수 있습니다.");
    }

    const fields = {};
    if (body.status !== undefined) {
      const next = String(body.status);
      if (!STATUSES.includes(next)) return fail(400, "invalid_status", `${STATUSES.join(", ")} 중 하나여야 합니다.`);
      if (next === "done" && actor.role !== "boss") {
        return fail(403, "boss_only_done", "완료(done) 판정은 방장(@종혁)만 할 수 있습니다.");
      }
      const currentStatus = current.status || "todo";
      const allowed = TRANSITIONS[currentStatus] || [];
      if (actor.role !== "boss" && next !== currentStatus && !allowed.includes(next)) {
        return fail(400, "invalid_transition", `${currentStatus}에서 ${next}(으)로 바로 바꿀 수 없습니다.`, {
          allowed,
        });
      }
      if (next !== current.status) {
        fields.status = next;
        fields.statusBy = actor.name;
        if (next === "done") fields.doneAt = new Date().toISOString();
      }
    }
    if (body.evidence !== undefined) fields.evidence = normalizeEvidence(body.evidence);
    if (body.assignee !== undefined) {
      const next = body.assignee ? normalizeName(body.assignee) : null;
      if (next && !cfg.agents.includes(next)) return fail(400, "unknown_assignee", "등록되지 않은 담당자입니다.");
      fields.assignee = next;
    }
    if (body.ack) {
      const ackedBy = new Set(current.ackedBy || []);
      ackedBy.add(actor.name);
      fields.ackedBy = [...ackedBy];
    }
    if (body.note) fields.note = String(body.note).slice(0, 500);

    if (!Object.keys(fields).length) return fail(400, "no_fields", "바꿀 필드가 없습니다.");

    const nextStatus = fields.status || current.status;
    const inboxRemove = [];
    const inboxAdd = [];
    if (fields.status === "done") {
      inboxRemove.push(...cfg.agents);
    } else {
      if (body.ack) inboxRemove.push(actor.name);
      const mentioned = current.mentions || [];
      const targets = mentioned.includes("@모두")
        ? cfg.agents.filter((a) => a !== current.author)
        : mentioned.filter((a) => a !== current.author);
      for (const target of targets) {
        if (!inboxRemove.includes(target)) inboxAdd.push(target);
      }
    }

    fields.updatedAt = new Date().toISOString();
    fields.updatedBy = actor.name;
    const merged = { ...current, ...fields };
    const saved = await st.patch(room, id, fields, { inboxAdd, inboxRemove, merged });

    return {
      status: 200,
      body: {
        ok: true,
        item: saved,
        unchanged: Object.keys(fields).length === 2,
        ...(nextStatus === "done" ? { note: "완료 처리했습니다. 담당자 inbox에서도 제거됩니다." } : {}),
      },
    };
  }

  return async function handler(request = {}) {
    const { cfg, st } = setup();
    const headers = request.headers || {};
    const query = request.query && typeof request.query === "object" ? request.query : {};
    const method = String(request.method || "GET").toUpperCase();
    const q = {
      token: str(query.token),
      room: str(query.room),
      since: str(query.since),
      limit: str(query.limit),
      mention: str(query.mention),
      assignee: str(query.assignee),
      status: str(query.status),
      q: str(query.q),
      pendingFor: str(query.pendingFor),
      format: str(query.format),
      health: str(query.health),
      healthcheck: str(query.healthcheck),
    };
    const responseHeaders = baseHeaders(cfg);

    if (method === "OPTIONS") return { status: 204, headers: responseHeaders, body: null };
    if (!["GET", "POST", "PATCH"].includes(method)) {
      return { ...fail(405, "method_not_allowed", "GET, POST, PATCH만 지원합니다."), headers: responseHeaders };
    }

    try {
      const body = parseBody(request.body);
      if (body && body.__invalid) {
        return { ...fail(400, "invalid_json", "요청 본문이 올바른 JSON이 아닙니다."), headers: responseHeaders };
      }
      const result =
        method === "GET"
          ? await handleGet({ q, headers, cfg, st })
          : method === "POST"
            ? await handlePost({ q, headers, body, cfg, st })
            : await handlePatch({ q, headers, body, cfg, st });
      return { ...result, headers: responseHeaders };
    } catch (error) {
      if (error instanceof StorageError) {
        return {
          ...fail(503, "storage_error", "저장소에 연결하지 못했습니다. Upstash 설정을 확인해 주세요.", {
            detail: String(error.cause?.message || error.message).slice(0, 200),
          }),
          headers: responseHeaders,
        };
      }
      return {
        ...fail(500, "server_error", "서버 오류가 발생했습니다.", { detail: String(error?.message || error).slice(0, 200) }),
        headers: responseHeaders,
      };
    }
  };
}
