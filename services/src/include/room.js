// Notes the APIs send to the agents' room: what Choreo IAM allowed or denied on each call.
import { auroraUrl } from "./common.js";

const chatUrl = () => auroraUrl("chat", "CHAT_API_URL");

export function roomNote(roomId, note) {
  if (!roomId) return;
  fetch(`${chatUrl()}/rooms/${encodeURIComponent(roomId)}/notes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(note),
    signal: AbortSignal.timeout(5_000),
  }).catch((err) => console.warn(`[room] note for ${roomId} not delivered: ${err.message}`));
}

export function roomNameOf(roles, names) {
  for (const r of roles) if (names[r]) return names[r];
  for (const r of roles) {
    const hit = Object.keys(names).find((k) => k.toLowerCase() === String(r).toLowerCase());
    if (hit) return names[hit];
  }
  return null;
}
