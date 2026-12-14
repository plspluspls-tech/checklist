// AI 통합 지휘실 — 설정 로더
// 환경변수가 없으면 데모 토큰으로 바로 동작한다(저장은 메모리, 재시작 시 소실).

export const STATUSES = ["todo", "doing", "review", "done"];
export const KINDS = ["task", "note", "result"];
export const DEFAULT_AGENTS = ["@종혁", "@피클", "@클로드", "@뮤즈", "@GPT"];

export const DEMO_TOKENS = Object.freeze({
  "demo-boss-0001": { name: "@종혁", role: "boss" },
  "demo-pickle-0001": { name: "@피클", role: "agent" },
  "demo-claude-0001": { name: "@클로드", role: "agent" },
  "demo-muse-0001": { name: "@뮤즈", role: "agent" },
  "demo-gpt-0001": { name: "@GPT", role: "agent" },
  "demo-watch-0001": { name: "@감시", role: "watch" },
});

export function normalizeName(value) {
  const name = String(value || "").trim();
  if (!name) return "";
  return name.startsWith("@") ? name : "@" + name;
}

export function parseTokens(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  let data;
  try {
    data = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw new Error("ROOM_TOKENS_JSON 형식이 올바른 JSON이 아닙니다.");
  }
  if (data && typeof data === "object" && data.tokens && typeof data.tokens === "object") {
    data = data.tokens;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("ROOM_TOKENS_JSON은 { \"토큰\": {\"name\":\"@피클\",\"role\":\"agent\"} } 형태여야 합니다.");
  }
  const out = new Map();
  for (const [token, value] of Object.entries(data)) {
    if (typeof token !== "string" || token.trim().length < 8) continue;
    let name = "";
    let role = "agent";
    if (typeof value === "string") {
      name = normalizeName(value);
    } else if (value && typeof value === "object") {
      name = normalizeName(value.name || value.actor || "");
      role = String(value.role || "agent").toLowerCase();
    }
    if (!name) continue;
    if (!["boss", "agent", "watch", "read"].includes(role)) role = "agent";
    if (role === "read") role = "watch";
    out.set(token.trim(), { name, role });
  }
  if (out.size === 0) throw new Error("ROOM_TOKENS_JSON에 쓸 수 있는 토큰이 없습니다.");
  return out;
}

function intEnv(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function loadConfig(env = process.env) {
  const custom = parseTokens(env.ROOM_TOKENS_JSON);
  const demoAllowed = String(env.ROOM_ALLOW_DEMO ?? "true").toLowerCase() !== "false";
  const demo = !custom && demoAllowed;
  const tokens = custom || new Map(Object.entries(DEMO_TOKENS).map(([k, v]) => [k, { ...v }]));

  const bossName = normalizeName(env.ROOM_BOSS_NAME || "@종혁");
  const guardMode = String(env.ROOM_GUARD_MODE || "block").toLowerCase();
  const agents = String(env.ROOM_AGENTS || DEFAULT_AGENTS.join(","))
    .split(",")
    .map(normalizeName)
    .filter(Boolean);

  const storageUrl = String(env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || "").replace(/\/+$/, "");
  const storageToken = String(env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "");

  return {
    demo,
    tokens,
    bossName,
    agents: agents.length ? Array.from(new Set([...agents, "@모두"])) : [...DEFAULT_AGENTS, "@모두"],
    guardMode: ["block", "warn", "off"].includes(guardMode) ? guardMode : "block",
    maxHop: intEnv(env.ROOM_MAX_HOP, 3, 1, 6),
    keep: intEnv(env.ROOM_KEEP, 500, 50, 2000),
    allowOrigin: String(env.ROOM_ALLOW_ORIGIN || "*"),
    storage: {
      url: storageUrl,
      token: storageToken,
      mode: storageUrl && storageToken ? "upstash" : "memory",
      persistent: Boolean(storageUrl && storageToken),
    },
    version: "1.0.0",
  };
}
