// Console API: the backend of the staff console. Every route checks the person's token and live permissions.
import express from "express";
import { logRequests, errorHandler, agentsUrl, auroraUrl } from "./include/common.js";
import { rolesOf, scopesOf } from "./include/auth.js";
import { permissions as P, sections, agentNames } from "./include/access-policy.js";
import { createAuditTrail, maskFits } from "./include/is-audit.js";
import { createHash } from "node:crypto";
import {
  requireToken, currentAccess, requirePermission, accessMode, identityProblem, identityStatus, verifyIdToken, roleName, userDirectory,
} from "./include/identity.js";

const words = (v, fallback) => String(v || fallback).split(/[\s,]+/).filter(Boolean);
const config = {
  corsOrigins: words(process.env.CORS_ORIGIN, "http://localhost:5173"),
  bankApiUrl: auroraUrl("bank", "BANK_API_URL"),
  retailApiUrl: auroraUrl("retail", "RETAIL_API_URL"),
  stepUpAcr: process.env.STEP_UP_ACR || "",
  inventoryAgentUrl: agentsUrl("inventory", "INVENTORY_AGENT_URL"),
  inventoryOpsUrl: auroraUrl("inventory-ops", "INVENTORY_OPS_API_URL"),
  restockTimeoutMs: 180_000,
  riskOpsUrl: auroraUrl("risk-ops", "RISK_OPS_API_URL"),
  riskAgentUrl: agentsUrl("risk", "RISK_AGENT_URL"),
  riskAgentTimeoutMs: 180_000,
  chatUrl: auroraUrl("chat", "CHAT_API_URL"),
  roomTurnTimeoutMs: 240_000,
  isAuditLog: process.env.IS_AUDIT_LOG || "",
};
if (identityProblem) console.warn(`[console] ${identityProblem}: protected routes will answer 503.`);

const app = express.Router();

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && config.corsOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, X-ID-Token");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});
app.use(express.json());
app.use(logRequests("console", { skip: ["/api/me"] }));

app.get("/health", (_req, res) =>
  res.json({
    status: "ok",
    service: "aurora-console-api",
    identityProvider: identityStatus(),
    access: accessMode(),
    inventoryAgent: config.inventoryAgentUrl,
  })
);

app.get("/", (_req, res) =>
  res.type("text").send(
    [
      "Aurora console API",
      "",
      "  GET  /health",
      "  GET  /api/me               (Bearer token)",
      "  GET  /api/customers/:id    (get_customers; credit score with get_credit_scores)",
      "  POST /api/financing/eligibility  (get_financing_options)",
      "  POST /api/financing/plans  (approve_financing; step-up if STEP_UP_ACR is set)",
      "  POST /api/restock-runs     (run_agents): the AI restock run",
      "  GET  /api/restock-runs/:id (run_agents)",
      "  GET  /api/purchase-orders  (get_purchase_orders)",
      "  POST /api/purchase-orders/:id/approve  (approve_purchase_orders; step-up if STEP_UP_ACR is set)",
      "  GET  /api/audit-trail      (get_audit_trail) ?after=<seq>",
      "  POST /api/screenings       (run_credit_screening) {customerId, amount}",
      "  GET  /api/screenings/:id   (run_credit_screening)",
      "  POST /api/screenings/:id/bureau-consent  (approve_bureau_check; step-up if STEP_UP_ACR is set)",
      "  POST /api/rooms            (run_agents): the agents' room",
      "  GET  /api/rooms/:id        (run_agents) ?after=<seq>",
      "  POST /api/rooms/:id/messages  (run_agents) {text}: @inventory calls the inventory agent",
    ].join("\n")
  )
);

const requireUser = [requireToken(), currentAccess];
const needs = (...perms) => [...requireUser, requirePermission(...perms)];
const has = (req, perm) => req.scopes.includes(perm);

const bank = (res, path, init) => relay(res, config.bankApiUrl, "Banco Aurora", path, init);
const retail = (res, path, init) => relay(res, config.retailApiUrl, "Aurora Retail", path, init);
async function relay(res, baseUrl, system, path, init = {}) {
  try {
    const upstream = await fetch(`${baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers: init.body ? { "Content-Type": "application/json" } : undefined,
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    res.status(upstream.status).json(await upstream.json().catch(() => ({})));
  } catch (e) {
    res.status(502).json({ error: "backend_unavailable", message: `${system} is not reachable at ${baseUrl}` });
  }
}

const PASSWORD_METHODS = new Set(["basicauthenticator", "basic", "pwd", "password", "identifierexecutor"]);
const amrOf = (c) => (Array.isArray(c.amr) ? c.amr : typeof c.amr === "string" ? c.amr.split(/[\s,]+/) : []).filter(Boolean);
const strong = (c) => c.acr === config.stepUpAcr || amrOf(c).some((m) => !PASSWORD_METHODS.has(String(m).toLowerCase()));
const stepUpMaxAge = Number(process.env.STEP_UP_MAX_AGE_SECONDS ?? 900);
const atHash = (accessToken) =>
  createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url");

async function hasStepUp(req, res) {
  if (!config.stepUpAcr || strong(req.auth)) return true;
  const details = { requiredAcr: config.stepUpAcr, tokenAcr: req.auth.acr ?? null, tokenAmr: amrOf(req.auth) };
  const idToken = req.headers["x-id-token"];
  if (idToken) {
    try {
      const id = await verifyIdToken(String(idToken));
      const accessToken = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const signedInAt = id.auth_time ?? id.iat ?? 0;
      Object.assign(details, { idTokenAcr: id.acr ?? null, idTokenAmr: amrOf(id), signedInSecondsAgo: Math.floor(Date.now() / 1000) - signedInAt });
      if (id.sub !== req.auth.sub) details.idTokenProblem = "the ID token belongs to another person";
      else if (id.at_hash && id.at_hash !== atHash(accessToken)) details.idTokenProblem = "the ID token wasn't issued with this access token";
      else if (details.signedInSecondsAgo > stepUpMaxAge) details.idTokenProblem = `the sign-in is older than ${stepUpMaxAge} s`;
      else if (strong(id)) return true;
      else details.idTokenProblem = "no second factor in the ID token either";
    } catch (err) {
      details.idTokenProblem = `ID token not accepted: ${err.message}`;
    }
  }
  res.status(403).json({
    error: "step_up_required",
    error_description: "This approval requires a stronger login (step-up MFA).",
    details,
  });
  return false;
}

app.get("/api/me", requireUser, (req, res) => {
  const c = req.auth;
  res.json({
    ok: true,
    user: {
      sub: c.sub,
      username: c.username ?? c.preferred_username ?? c.email ?? "user",
      email: c.email ?? null,
    },
    roles: req.roles,
    rolesSource: req.rolesSource,
    consoleRoles: req.roleGrants
      ? req.roles.filter((r) => req.roleGrants[r].some((p) => Object.values(P).includes(p)))
      : req.roles,
    permissions: req.scopes,
    permissionsSource: req.scopesSource,
    can: Object.fromEntries(Object.entries(P).map(([k, perm]) => [k, has(req, perm)])),
    names: P,
    sections,
    tokenMeta: {
      iss: c.iss,
      aud: c.aud,
      exp: c.exp,
      iat: c.iat,
      aut: c.aut ?? null,
      scope: scopesOf(c),
      roles: rolesOf(c),
    },
  });
});

const auditTrail = config.isAuditLog ? createAuditTrail({ path: config.isAuditLog }) : null;
const TENANT = "@carbon.super";

async function nameOf(who) {
  if (!who) return null;
  if (who.kind === "agent") {
    const agent = agentNames.find((n) => maskFits(who.mask, n));
    return { kind: "agent", name: agent ?? null, masked: agent ? null : who.mask };
  }
  const users = (await userDirectory()) ?? [];
  const user = who.id
    ? users.find((u) => u.id === who.id)
    : users.find((u) => [u.id, u.username, u.id + TENANT, u.username + TENANT].some((v) => maskFits(who.mask, v)));
  return { kind: "person", name: user ? user.name || user.username : null, username: user?.username ?? null, masked: user ? null : (who.mask ?? who.id) };
}

app.get("/api/audit-trail", needs(P.getAuditTrail), async (req, res) => {
  if (!auditTrail) return res.json({ configured: false, events: [] });
  let all;
  try {
    all = auditTrail.read();
  } catch (err) {
    return res.status(503).json({ error: "audit_log_unreadable", message: `Can't read ${auditTrail.path}: ${err.code ?? err.message}` });
  }
  const after = req.query.epoch === auditTrail.epoch ? Number(req.query.after ?? 0) : 0;
  const events = await Promise.all(
    all.filter((e) => e.seq > after).slice(-100).map(async (e) => ({
      seq: e.seq,
      at: e.at.toISOString(),
      type: e.type,
      outcome: e.outcome,
      who: await nameOf(e.who),
      by: await nameOf(e.by),
      app: e.app ?? null,
      methods: e.methods ?? (e.method ? [e.method] : []),
      role: e.roleId ? ((await roleName(e.roleId)) ?? e.roleId) : null,
      added: e.added ?? [],
      removed: e.removed ?? [],
      target: e.target ?? null,
      isGroup: e.isGroup ?? false,
      users: e.users ? await Promise.all(e.users.map(nameOf)) : [],
      change: e.change ?? null,
    }))
  );
  res.json({ configured: true, epoch: auditTrail.epoch, events, namesFromIs: (await userDirectory()) !== null });
});

const risk = (res, path, init) => relay(res, config.riskOpsUrl, "Aurora risk operations", path, init);
const personName = (req) => {
  const c = { ...req.auth, ...(req.userinfo ?? {}) };
  return c.given_name ?? c.name ?? c.username ?? c.preferred_username ?? c.email ?? c.sub;
};

const riskOps = (path, init) => internal(config.riskOpsUrl, path, init);
async function internal(base, path, init = {}) {
  const r = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: init.body ? { "Content-Type": "application/json" } : undefined,
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

function startRiskAgent(s, resume) {
  const fail = (message) => riskOps(`/screenings/${s.id}/failed`, { method: "POST", body: { message } }).catch(() => {});
  fetch(`${config.riskAgentUrl}/screen`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ screeningId: s.id, customerId: s.customerId, amount: s.amount, resume }),
    signal: AbortSignal.timeout(config.riskAgentTimeoutMs),
  })
    .then(async (r) => {
      const text = await r.text();
      if (!r.ok) return fail(`The risk agent answered HTTP ${r.status}: ${text.slice(0, 300)}`);
      const now = await riskOps(`/screenings/${s.id}`);
      if (now.body?.status === "running") fail("The risk agent finished without a recommendation.");
    })
    .catch((e) => {
      const reason = e?.cause?.code ?? e?.name ?? e.message;
      console.error(`[console] risk agent at ${config.riskAgentUrl} unreachable: ${reason}`);
      fail(`The risk agent isn't reachable at ${config.riskAgentUrl}/screen (${reason}).`);
    });
}

app.post("/api/screenings", needs(P.runCreditScreening), async (req, res) => {
  const { customerId, amount } = req.body ?? {};
  try {
    const created = await riskOps("/screenings", { method: "POST", body: { customerId, amount: Number(amount), requestedBy: personName(req) } });
    if (created.status !== 201) return res.status(created.status).json(created.body);
    console.log(`[console] screening ${created.body.id} for ${created.body.customerId} requested by ${req.auth.sub}`);
    startRiskAgent(created.body, false);
    res.status(202).json(created.body);
  } catch {
    res.status(502).json({ error: "backend_unavailable", message: `Aurora risk operations is not reachable at ${config.riskOpsUrl}` });
  }
});

app.get("/api/screenings/:id", needs(P.runCreditScreening), (req, res) => risk(res, `/screenings/${encodeURIComponent(req.params.id)}`));

app.post("/api/screenings/:id/bureau-consent", needs(P.approveBureauCheck), async (req, res) => {
  if (!(await hasStepUp(req, res))) return;
  try {
    const r = await riskOps(`/screenings/${encodeURIComponent(req.params.id)}/consent`, { method: "POST", body: { grantedBy: personName(req) } });
    if (r.status !== 200) return res.status(r.status).json(r.body);
    console.log(`[console] bureau check for ${r.body.id} authorized by ${req.auth.sub}`);
    startRiskAgent(r.body, true);
    res.status(202).json(r.body);
  } catch {
    res.status(502).json({ error: "backend_unavailable", message: `Aurora risk operations is not reachable at ${config.riskOpsUrl}` });
  }
});

const chat = (path, init) => internal(config.chatUrl, path, init);
const ROOM_AGENTS = {
  inventory: { url: config.inventoryAgentUrl, name: "inventory" },
};
const say = (roomId, text) => chat(`/rooms/${encodeURIComponent(roomId)}/messages`, { method: "POST", body: { from: { kind: "system", name: "Aurora" }, text } }).catch(() => {});

function wakeRoomAgent(agent, roomId, text, person) {
  fetch(`${agent.url}/room`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ roomId, message: text, from: person }),
    signal: AbortSignal.timeout(config.roomTurnTimeoutMs),
  })
    .then(async (r) => {
      if (!r.ok) say(roomId, `The ${agent.name} agent couldn't answer (HTTP ${r.status}).`);
    })
    .catch((e) => {
      const reason = e?.cause?.code ?? e?.name ?? e.message;
      console.error(`[console] room agent at ${agent.url} unreachable: ${reason}`);
      say(roomId, `The ${agent.name} agent isn't available (${reason}).`);
    });
}

app.post("/api/rooms", needs(P.runAgents), async (req, res) => {
  try {
    const r = await chat("/rooms", { method: "POST", body: { title: req.body?.title, createdBy: personName(req) } });
    res.status(r.status).json(r.body);
  } catch {
    res.status(502).json({ error: "backend_unavailable", message: `The agents' room is not reachable at ${config.chatUrl}` });
  }
});

app.get("/api/rooms/:id", needs(P.runAgents), (req, res) =>
  relay(res, config.chatUrl, "The agents' room", `/rooms/${encodeURIComponent(req.params.id)}?after=${Number(req.query.after ?? 0) || 0}`)
);

app.post("/api/rooms/:id/messages", needs(P.runAgents), async (req, res) => {
  const text = String(req.body?.text ?? "").trim().slice(0, 1000);
  if (!text) return res.status(400).json({ error: "text_required" });
  const person = personName(req);
  let posted;
  try {
    posted = await chat(`/rooms/${encodeURIComponent(req.params.id)}/messages`, { method: "POST", body: { from: { kind: "person", name: person }, text } });
  } catch {
    return res.status(502).json({ error: "backend_unavailable", message: `The agents' room is not reachable at ${config.chatUrl}` });
  }
  if (posted.status !== 201) return res.status(posted.status).json(posted.body);
  const called = Object.entries(ROOM_AGENTS).filter(([name]) => new RegExp(`@${name}\\b`, "i").test(text)).map(([, a]) => a);
  for (const agent of called) wakeRoomAgent(agent, req.params.id.toUpperCase(), text, person);
  console.log(`[console] ${req.auth.sub} spoke in ${req.params.id}${called.length ? `, calling ${called.map((a) => a.name).join(", ")}` : ""}`);
  res.status(201).json({ ...posted.body, called: called.map((a) => a.name) });
});

app.get("/api/customers/:id", needs(P.getCustomers), async (req, res) => {
  const id = encodeURIComponent(req.params.id.toUpperCase());
  try {
    const [profile, accounts] = await Promise.all(
      [`/customers/${id}`, `/customers/${id}/accounts`].map((p) =>
        fetch(`${config.bankApiUrl}${p}`, { signal: AbortSignal.timeout(10_000) }).then(async (r) => ({ status: r.status, body: await r.json() }))
      )
    );
    if (profile.status !== 200) return res.status(profile.status).json(profile.body);
    const { creditScore, ...customer } = profile.body;
    res.json({ customer: has(req, P.getCreditScores) ? profile.body : customer, accounts: accounts.body.accounts ?? [] });
  } catch (e) {
    res.status(502).json({ error: "bank_unavailable", message: `Banco Aurora is not reachable at ${config.bankApiUrl}` });
  }
});

app.post("/api/financing/eligibility", needs(P.getFinancingOptions), (req, res) => {
  const { customerId, amount } = req.body ?? {};
  bank(res, "/financing/eligibility", { method: "POST", body: { customerId, amount: Number(amount) } });
});

app.post("/api/financing/plans", needs(P.approveFinancing), async (req, res) => {
  if (!(await hasStepUp(req, res))) return;
  const { customerId, amount, months } = req.body ?? {};
  console.log(`[console] financing plan approved by ${req.auth.sub} for ${customerId}`);
  bank(res, "/financing/plans", {
    method: "POST",
    body: { customerId, amount: Number(amount), months: Number(months), merchantReference: `CONSOLE-${Date.now()}` },
  });
});

const inventoryOps = (path, init) => internal(config.inventoryOpsUrl, path, init);

function startRestockAgent(run) {
  const fail = (message) => inventoryOps(`/runs/${run.id}/failed`, { method: "POST", body: { message } }).catch(() => {});
  fetch(`${config.inventoryAgentUrl}/restock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ runId: run.id }),
    signal: AbortSignal.timeout(config.restockTimeoutMs),
  })
    .then(async (r) => {
      const text = await r.text();
      if (!r.ok) return fail(`The inventory agent answered HTTP ${r.status}: ${text.slice(0, 300)}`);
      const now = await inventoryOps(`/runs/${run.id}`);
      if (now.body?.status === "running") fail("The inventory agent finished without closing the run.");
    })
    .catch((e) => {
      const reason = e?.cause?.code ?? e?.name ?? e.message;
      console.error(`[console] inventory agent at ${config.inventoryAgentUrl} unreachable: ${reason}`);
      fail(`The inventory agent isn't reachable at ${config.inventoryAgentUrl}/restock (${reason}).`);
    });
}

app.post("/api/restock-runs", needs(P.runAgents), async (req, res) => {
  try {
    const created = await inventoryOps("/runs", { method: "POST", body: { requestedBy: personName(req), random: process.env.RESTOCK_SCENARIO !== "fixed" } });
    if (created.status !== 201) return res.status(created.status).json(created.body);
    console.log(`[console] restock run ${created.body.id} requested by ${req.auth.sub}`);
    startRestockAgent(created.body);
    res.status(202).json(created.body);
  } catch {
    res.status(502).json({ error: "backend_unavailable", message: `Aurora inventory operations is not reachable at ${config.inventoryOpsUrl}` });
  }
});

app.get("/api/restock-runs/:id", needs(P.runAgents), (req, res) =>
  relay(res, config.inventoryOpsUrl, "Aurora inventory operations", `/runs/${encodeURIComponent(req.params.id)}`)
);

app.get("/api/purchase-orders", needs(P.getPurchaseOrders), (_req, res) => retail(res, "/purchase-orders"));

app.post("/api/purchase-orders/:id/approve", needs(P.approvePurchaseOrders), async (req, res) => {
  if (!(await hasStepUp(req, res))) return;
  const id = encodeURIComponent(req.params.id);
  const approvedBy = personName(req);
  console.log(`[console] purchase order ${req.params.id} approved by ${req.auth.sub}`);
  let r;
  try {
    r = await internal(config.retailApiUrl, `/purchase-orders/${id}/approve`, { method: "POST", body: { approvedBy } });
  } catch {
    return res.status(502).json({ error: "backend_unavailable", message: `Aurora Retail is not reachable at ${config.retailApiUrl}` });
  }
  if (r.status === 200) {
    await inventoryOps(`/purchase-orders/${id}/approved`, { method: "POST", body: { approvedBy } }).catch((e) =>
      console.warn(`[console] couldn't record the approval in its restock run: ${e.message}`)
    );
    if (r.body.roomId) {
      say(r.body.roomId, `${approvedBy} approved ${r.body.id} with a second factor: ${r.body.units} × ${r.body.sku} from ${r.body.supplier ?? "the supplier"}, ${new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(r.body.total)}.`);
    }
  }
  res.status(r.status).json(r.body);
});

app.use(errorHandler);

export default app;
