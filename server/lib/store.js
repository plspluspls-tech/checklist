// 저장소 — Upstash Redis(REST) 또는 메모리 폴백.
//
// 구조
//   acr:{room}:seq          메시지 일련번호 카운터
//   acr:{room}:msgs         ZSET  seq → 메시지 JSON (최근 ROOM_KEEP 건 유지)
//   acr:{room}:patch        HASH  메시지 id → 변경 필드 JSON (상태·증빙·확인)
//   acr:{room}:inbox:{name} ZSET  seq → 메시지 JSON (그 AI가 아직 처리하지 않은 지시)
//
// 감시(check.sh)는 inbox 하나만 ZRANGE 하므로 명령 1~2회로 끝난다.
// → 지시가 없을 때 에이전트를 깨우지 않고, 토큰도 쓰지 않는다.

export class StorageError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "StorageError";
    this.cause = cause;
  }
}

function inboxKey(name) {
  return String(name || "").replace(/^@/, "").replace(/[^0-9A-Za-z가-힣_-]/g, "_") || "unknown";
}

export function createMemoryStore() {
  const root = (globalThis.__acrMemory ||= { rooms: new Map() });
  const room = (name) => {
    if (!root.rooms.has(name)) {
      root.rooms.set(name, { seq: 0, msgs: new Map(), patches: new Map(), inbox: new Map() });
    }
    return root.rooms.get(name);
  };
  const merged = (state, seq) => {
    const base = state.msgs.get(seq);
    if (!base) return null;
    const patch = state.patches.get(seq);
    return patch ? { ...base, ...patch } : { ...base };
  };
  return {
    mode: "memory",
    persistent: false,
    async latest(name) {
      return room(name).seq;
    },
    async read(name, { since = 0, limit = 50 } = {}) {
      const state = room(name);
      const out = [];
      for (const id of [...state.msgs.keys()].sort((a, b) => a - b)) {
        if (id <= since) continue;
        out.push(merged(state, id));
        if (out.length >= limit) break;
      }
      return out.filter(Boolean);
    },
    async append(name, message, inboxNames = []) {
      const state = room(name);
      state.seq += 1;
      const seq = state.seq;
      const saved = { ...message, seq, id: `m${seq}` };
      state.msgs.set(seq, saved);
      for (const inbox of inboxNames) {
        if (!state.inbox.has(inbox)) state.inbox.set(inbox, new Map());
        state.inbox.get(inbox).set(seq, saved);
      }
      return saved;
    },
    async patch(name, id, fields, { inboxAdd = [], inboxRemove = [] } = {}) {
      const state = room(name);
      const seq = Number(String(id).replace(/^m/, ""));
      if (!state.msgs.has(seq)) return null;
      const next = { ...(state.patches.get(seq) || {}), ...fields };
      state.patches.set(seq, next);
      const updated = merged(state, seq);
      for (const inbox of inboxAdd) {
        if (!state.inbox.has(inbox)) state.inbox.set(inbox, new Map());
        state.inbox.get(inbox).set(seq, updated);
      }
      for (const inbox of inboxRemove) {
        state.inbox.get(inbox)?.delete(seq);
      }
      return updated;
    },
    async inbox(name, inboxName, limit = 10) {
      const state = room(name);
      const entries = state.inbox.get(inboxName);
      if (!entries) return [];
      return [...entries.entries()]
        .sort((a, b) => a[0] - b[0])
        .slice(0, limit)
        .map(([, msg]) => ({ ...msg }));
    },
    async health() {
      return { ok: true, mode: "memory" };
    },
    reset() {
      root.rooms.clear();
    },
  };
}

function createUpstashStore({ url, token }, keep) {
  const call = async (command, { timeout = 8000 } = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(command.map((part) => String(part))),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`upstash ${res.status}: ${text.slice(0, 200)}`);
      const data = text ? JSON.parse(text) : {};
      if (data.error) throw new Error(`upstash: ${data.error}`);
      return data.result;
    } catch (error) {
      if (error.name === "AbortError") throw new StorageError("저장소 응답 시간 초과", error);
      throw new StorageError("저장소 요청 실패", error);
    } finally {
      clearTimeout(timer);
    }
  };

  const pipeline = async (commands) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(`${url}/pipeline`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(commands.map((cmd) => cmd.map((part) => String(part)))),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`upstash ${res.status}: ${text.slice(0, 200)}`);
      const data = JSON.parse(text || "[]");
      if (!Array.isArray(data)) throw new Error(`upstash pipeline: ${text.slice(0, 200)}`);
      for (const row of data) {
        if (row && row.error) throw new Error(`upstash: ${row.error}`);
      }
      return data.map((row) => row?.result);
    } catch (error) {
      if (error.name === "AbortError") throw new StorageError("저장소 응답 시간 초과", error);
      if (error instanceof StorageError) throw error;
      throw new StorageError("저장소 요청 실패", error);
    } finally {
      clearTimeout(timer);
    }
  };

  const keys = (room) => ({
    seq: `acr:${room}:seq`,
    msgs: `acr:${room}:msgs`,
    patch: `acr:${room}:patch`,
    inbox: (name) => `acr:${room}:inbox:${inboxKey(name)}`,
  });

  const parseList = (rows) =>
    (rows || [])
      .map((raw) => {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

  return {
    mode: "upstash",
    persistent: true,
    async latest(room) {
      const value = await call(["GET", keys(room).seq]);
      return Number(value || 0);
    },
    async read(room, { since = 0, limit = 50 } = {}) {
      const k = keys(room);
      const [raw, patchFlat] = await pipeline([
        ["ZRANGEBYSCORE", k.msgs, `(${since}`, "+inf", "LIMIT", 0, limit],
        ["HGETALL", k.patch],
      ]);
      const items = parseList(raw);
      const patches = new Map();
      const flat = Array.isArray(patchFlat) ? patchFlat : [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        try {
          patches.set(flat[i], JSON.parse(flat[i + 1]));
        } catch {
          /* 무시 */
        }
      }
      return items.map((item) => (patches.has(item.id) ? { ...item, ...patches.get(item.id) } : item));
    },
    async append(room, message, inboxNames = []) {
      const k = keys(room);
      const seq = Number((await call(["INCR", k.seq])) || 0);
      if (!seq) throw new StorageError("일련번호 발급 실패");
      const saved = { ...message, seq, id: `m${seq}` };
      const json = JSON.stringify(saved);
      const commands = [
        ["ZADD", k.msgs, seq, json],
        ["ZREMRANGEBYRANK", k.msgs, 0, -(keep + 1)],
      ];
      for (const inbox of inboxNames) {
        commands.push(["ZADD", k.inbox(inbox), seq, json]);
        commands.push(["ZREMRANGEBYRANK", k.inbox(inbox), 0, -201]);
      }
      await pipeline(commands);
      return saved;
    },
    async patch(room, id, fields, { inboxAdd = [], inboxRemove = [], merged = null } = {}) {
      const k = keys(room);
      const commands = [["HSET", k.patch, id, JSON.stringify(fields)]];
      if (inboxAdd.length && merged) {
        const json = JSON.stringify(merged);
        for (const inbox of inboxAdd) commands.push(["ZADD", k.inbox(inbox), merged.seq, json]);
      }
      for (const inbox of inboxRemove) commands.push(["ZREM", k.inbox(inbox), merged?.seq ?? Number(String(id).replace(/^m/, ""))]);
      await pipeline(commands);
      return merged;
    },
    async inbox(room, name, limit = 10) {
      const k = keys(room);
      const raw = await call(["ZRANGE", k.inbox(name), 0, Math.max(0, limit - 1)]);
      return parseList(raw);
    },
    async health() {
      try {
        const pong = await call(["PING"], { timeout: 4000 });
        return { ok: pong === "PONG" || Boolean(pong), mode: "upstash" };
      } catch (error) {
        return { ok: false, mode: "upstash", error: error.message };
      }
    },
    reset() {
      throw new Error("reset은 메모리 저장소에서만 지원합니다.");
    },
  };
}

export function createStore(config) {
  const { storage, keep } = config;
  if (storage.mode === "upstash") return createUpstashStore(storage, keep);
  return createMemoryStore();
}
