// Vercel 서버리스 함수 — /api/room (GET · POST · PATCH)
import { createRoomHandler } from "../lib/room-core.js";

const handler = createRoomHandler();

export default async function room(req, res) {
  const result = await handler({
    method: req.method,
    query: req.query || {},
    headers: req.headers || {},
    body: req.body,
  });
  res.status(result.status);
  for (const [key, value] of Object.entries(result.headers || {})) {
    res.setHeader(key, value);
  }
  if (result.status === 204 || !result.body) {
    res.end();
    return;
  }
  res.end(JSON.stringify(result.body));
}
