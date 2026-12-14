// 토큰 인증 — 토큰은 응답·로그·에러 메시지에 절대 싣지 않는다.

import { normalizeName } from "./config.js";

function first(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}

export function extractToken({ headers = {}, query = {}, body = {} } = {}) {
  const auth = first(headers.authorization ?? headers.Authorization);
  if (typeof auth === "string" && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, "").trim();
  }
  const headerToken = first(headers["x-room-token"] ?? headers["X-Room-Token"]);
  if (typeof headerToken === "string" && headerToken.trim()) return headerToken.trim();
  const q = first(query?.token);
  if (typeof q === "string" && q.trim()) return q.trim();
  const b = body && typeof body === "object" ? body.token : "";
  if (typeof b === "string" && b.trim()) return b.trim();
  return "";
}

export function authenticate({ headers, query, body }, config) {
  const token = extractToken({ headers, query, body });
  if (!token) {
    return { ok: false, code: "token_required", message: "토큰이 없습니다. Authorization: Bearer <토큰> 또는 ?token= 을 붙여 주세요." };
  }
  const actor = config.tokens.get(token);
  if (!actor) {
    return { ok: false, code: "invalid_token", message: "토큰이 올바르지 않습니다." };
  }
  return { ok: true, actor: { name: normalizeName(actor.name), role: actor.role } };
}

export function canWrite(actor) {
  return actor.role === "boss" || actor.role === "agent";
}
