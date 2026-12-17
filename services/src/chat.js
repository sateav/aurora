// The agents' room: Mariana and the agents in one conversation, with Choreo IAM's checks in the margin.
import express from "express";
import { logRequests, errorHandler } from "./include/common.js";
import { rolesOf } from "./include/auth.js";
import { requireToken, identityProblem, identityStatus } from "./include/identity.js";
import { roomNames } from "./include/access-policy.js";
import { roomNameOf } from "./include/room.js";
import { openStore } from "./include/store.js";

if (identityProblem) console.warn(`[chat] ${identityProblem}: the agents' routes will answer 503.`);

const app = express.Router();
app.use(express.json());
app.use(logRequests("chat", { skip: ["/rooms"] }));

app.get("/health", (_req, res) => res.json({ status: "ok", service: "aurora-chat", identityProvider: identityStatus() }));

const store = await openStore({ system: "chat", seed: () => ({ rooms: [] }), unique: [["rooms", "id"]] });
const now = () => new Date().toISOString();
const load = (id) => store.findOne("rooms", { id: String(id ?? "").toUpperCase() });
async function save(r) {
  const { id, ...fields } = r;
  await store.updateOne("rooms", { id }, { $set: fields });
}

const queues = new Map();
function exclusive(id, fn) {
  const key = String(id ?? "").toUpperCase();
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => queues.get(key) === tail && queues.delete(key));
  return run;
}

const clip = (v, n) => String(v ?? "").trim().slice(0, n);

const VERDICTS = ["allowed", "denied", "waiting"];

function append(req, res, next, build, after) {
  exclusive(req.params.id, async () => {
    const r = await load(req.params.id);
    if (!r) return res.status(404).json({ error: "room_not_found" });
    const entry = build(r);
    if (entry.error) return res.status(400).json(entry);
    r.seq += 1;
    const stored = { seq: r.seq, at: now(), ...entry };
    r.entries.push(stored);
    await save(r);
    res.status(201).json(stored);
    after?.(r);
  }).catch(next);
}

app.post("/rooms", async (req, res) => {
  const createdBy = clip(req.body?.createdBy, 80) || null;
  const room = {
    id: `ROOM-${await store.nextId("room", 5000)}`,
    title: clip(req.body?.title, 120) || "Agents' room",
    createdBy,
    createdAt: now(),
    seq: 0,
    entries: [],
  };
  await store.insertOne("rooms", room);
  res.status(201).json(room);
});

app.get("/rooms", async (_req, res) => {
  const all = await store.find("rooms");
  res.json(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10).map(({ entries, ...meta }) => ({ ...meta, entries: entries.length })));
});

app.get("/rooms/:id", async (req, res) => {
  const r = await load(req.params.id);
  if (!r) return res.status(404).json({ error: "room_not_found" });
  const after = Number(req.query.after ?? 0) || 0;
  res.json({ ...r, entries: r.entries.filter((e) => e.seq > after) });
});

app.post("/rooms/:id/messages", (req, res, next) =>
  append(req, res, next, () => {
    const kind = req.body?.from?.kind === "system" ? "system" : "person";
    const text = clip(req.body?.text, 1000);
    if (!text) return { error: "text_required" };
    return { type: "message", from: { kind, name: clip(req.body?.from?.name, 80) || (kind === "system" ? "Aurora" : "?") }, text };
  })
);

app.post("/rooms/:id/notes", (req, res, next) =>
  append(req, res, next, (r) => {
    const b = req.body ?? {};
    if (!VERDICTS.includes(b.verdict)) return { error: "verdict_must_be_allowed_denied_or_waiting" };
    return {
      type: "note",
      actor: clip(b.actor, 40) || null,
      asks: clip(b.asks, 40) || null,
      onBehalfOf: r.createdBy,
      permission: clip(b.permission, 80) || null,
      verdict: b.verdict,
      detail: clip(b.detail, 300),
      ...(b.card && typeof b.card === "object" ? { card: b.card } : {}),
    };
  })
);

app.post("/admin/reset", async (_req, res) => {
  await store.reset();
  res.json({ status: "reset", storage: store.info });
});

const requireRoomAgent = requireToken({ agentOnly: true, roles: Object.keys(roomNames) });

app.post("/api/agent/rooms/:id/messages", requireRoomAgent, (req, res, next) =>
  append(req, res, next, () => {
    const name = roomNameOf(rolesOf(req.auth), roomNames);
    const text = clip(req.body?.text, 1500);
    if (!text) return { error: "text_required" };
    return { type: "message", from: { kind: "agent", name, sub: req.auth.sub }, text };
  })
);

app.use(errorHandler);

export default app;
