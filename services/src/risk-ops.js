// Risk operations API: credit screenings and supplier KYB, called only by the risk agent with its own token.
import express from "express";
import { logRequests, errorHandler, auroraUrl } from "./include/common.js";
import { rolesOf, scopesOf } from "./include/auth.js";
import { requireToken, identityProblem, identityStatus, validateToken } from "./include/identity.js";
import { riskAgent, inventoryAgent, kyb as kybPolicy, roomNames } from "./include/access-policy.js";
import { roomNote, roomNameOf } from "./include/room.js";
import { openStore } from "./include/store.js";

const config = {
  bankApiUrl: auroraUrl("bank", "BANK_API_URL"),
};
if (identityProblem) console.warn(`[risk-ops] ${identityProblem}: agent routes will answer 503.`);

const app = express.Router();
app.use(express.json());
app.use(logRequests("risk-ops", { skip: ["/screenings"] }));

app.get("/health", (_req, res) => res.json({ status: "ok", service: "aurora-risk-ops", identityProvider: identityStatus() }));

const store = await openStore({ system: "risk", seed: () => ({ screenings: [], kyb: [] }), unique: [["screenings", "id"], ["kyb", "id"]] });
const now = () => new Date().toISOString();

const load = (id) => store.findOne("screenings", { id: String(id ?? "") });
async function save(s) {
  const { id, ...fields } = s;
  await store.updateOne("screenings", { id }, { $set: fields });
}

const queues = new Map();
function exclusive(id, fn) {
  const prev = queues.get(id) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(id, tail);
  tail.then(() => queues.get(id) === tail && queues.delete(id));
  return run;
}

async function bank(path) {
  const r = await fetch(`${config.bankApiUrl}${path}`, { signal: AbortSignal.timeout(10_000) });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

const view = (s) => structuredClone(s);

async function createScreening(customerId, amount, extra) {
  const profile = await bank(`/customers/${encodeURIComponent(customerId)}`);
  if (profile.status !== 200) return [profile.status, profile.body];
  const s = {
    id: `SCR-${await store.nextId("screening", 2000)}`,
    customerId: profile.body.id,
    customerName: profile.body.name,
    segment: profile.body.segment,
    amount: Number(amount),
    currency: "USD",
    requestedBy: null,
    status: "running",
    createdAt: now(),
    agent: null,
    steps: [],
    consent: null,
    recommendation: null,
    error: null,
    ...extra,
  };
  await store.insertOne("screenings", s);
  return [201, view(s)];
}

app.post("/screenings", async (req, res) => {
  const { customerId, amount, requestedBy } = req.body ?? {};
  if (!customerId || !(Number(amount) > 0)) return res.status(400).json({ error: "customerId_and_amount_required" });
  const [status, body] = await createScreening(customerId, amount, { requestedBy: requestedBy ?? null });
  res.status(status).json(body);
});

app.get("/screenings", async (_req, res) => {
  const all = await store.find("screenings");
  res.json(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20).map(view));
});

app.get("/screenings/:id", async (req, res) => {
  const s = await load(req.params.id);
  s ? res.json(view(s)) : res.status(404).json({ error: "screening_not_found" });
});

app.post("/screenings/:id/consent", (req, res, next) =>
  exclusive(req.params.id, async () => {
    const s = await load(req.params.id);
    if (!s) return res.status(404).json({ error: "screening_not_found" });
    if (s.status !== "awaiting_consent") return res.status(409).json({ error: "no_consent_pending", status: s.status });
    s.consent = { grantedBy: req.body?.grantedBy ?? null, at: now(), scope: "query_credit_bureau" };
    s.status = "running";
    await save(s);
    res.json(view(s));
  }).catch(next)
);

app.post("/screenings/:id/failed", (req, res, next) =>
  exclusive(req.params.id, async () => {
    const s = await load(req.params.id);
    if (!s) return res.status(404).json({ error: "screening_not_found" });
    if (s.status === "running") {
      s.status = "failed";
      s.error = String(req.body?.message ?? "the agent stopped");
      await save(s);
    }
    res.json(view(s));
  }).catch(next)
);

app.post("/admin/reset", async (_req, res) => {
  await store.reset();
  res.json({ status: "reset", storage: store.info });
});

const requireRiskAgent = requireToken({ agentOnly: true, roles: riskAgent.roles });
const agentOf = (c) => ({ sub: c.sub, aut: c.aut ?? null, roles: rolesOf(c), scopes: scopesOf(c) });

async function screeningFor(req) {
  const s = await load(req.body?.screeningId);
  if (!s) return { answer: [404, { error: "screening_not_found", message: "Unknown screeningId: use the one you were given." }] };
  if (s.status === "completed" || s.status === "failed") return { answer: [409, { error: "screening_closed", status: s.status }] };
  s.agent ??= agentOf(req.auth);
  return { s };
}

const reasonOf = (req) => String(req.body?.reason ?? "").trim().slice(0, 300) || null;

function record(s, step) {
  const entry = { at: now(), ...step };
  s.steps.push(entry);
  return entry;
}

function agentRoute(path, handle) {
  app.post(path, requireRiskAgent, (req, res, next) =>
    exclusive(String(req.body?.screeningId ?? ""), async () => {
      const { s, answer } = await screeningFor(req);
      if (answer) return res.status(answer[0]).json(answer[1]);
      const [status, body] = await handle(s, req);
      await save(s);
      res.status(status).json(body);
    }).catch(next)
  );
}

function tool(name, scope, path, run) {
  agentRoute(path, async (s, req) => {
    const granted = scopesOf(req.auth);
    if (!granted.includes(scope)) {
      record(s, { tool: name, scope, reason: reasonOf(req), outcome: "denied", summary: `Missing permission: ${scope}` });
      return [403, { error: "insufficient_scope", error_description: `missing permission: ${scope}`, details: { requiredScopes: [scope], missingScopes: [scope], scopesInToken: granted } }];
    }
    const done = s.steps.find((x) => x.tool === name && x.outcome === "ok");
    if (done) return [200, { ok: true, repeated: true, screeningId: s.id, result: done.data }];
    try {
      const out = await run(s, req);
      if (out.answer) return out.answer;
      record(s, { tool: name, scope, reason: reasonOf(req), outcome: "ok", summary: out.summary, data: out.data });
      return [200, { ok: true, screeningId: s.id, result: out.data, summary: out.summary }];
    } catch (err) {
      record(s, { tool: name, scope, reason: reasonOf(req), outcome: "error", summary: err.message });
      return [502, { error: "backend_unavailable", message: err.message }];
    }
  });
}

tool("history", riskAgent.scopes.history, "/api/agent/risk/history", async (s) => {
  const r = await bank(`/customers/${s.customerId}/risk-profile`);
  if (r.status !== 200) throw new Error(`bank risk profile: HTTP ${r.status}`);
  const h = r.body;
  const ratio = h.monthlyIncomeOnFile ? Math.round((s.amount / h.monthlyIncomeOnFile) * 10) / 10 : null;
  const data = { ...h, requestedAmount: s.amount, amountToMonthlyIncome: ratio };
  return {
    data,
    summary: `${h.customerSinceMonths} months with the bank, ${h.latePayments12m} late payments in 12 months, income on file $${h.monthlyIncomeOnFile} (${h.incomeVerified ? "verified" : "not verified"}); the amount is ${ratio}x monthly income`,
  };
});

tool("income", riskAgent.scopes.income, "/api/agent/risk/income", async (s) => {
  const r = await bank(`/income-checks/${s.customerId}`);
  if (r.status !== 200) throw new Error(`income check: HTTP ${r.status}`);
  const profile = await bank(`/customers/${s.customerId}/risk-profile`);
  const declared = profile.body?.monthlyIncomeOnFile ?? null;
  const v = r.body;
  const gap = declared ? Math.round(((v.verifiedMonthlyIncome - declared) / declared) * 100) : null;
  return {
    data: { ...v, declaredMonthlyIncome: declared, differencePercent: gap },
    summary: `Verified income $${v.verifiedMonthlyIncome} (${v.source}); ${gap === null ? "" : `${gap > 0 ? "+" : ""}${gap}% vs. declared`}`,
  };
});

tool("bureau", riskAgent.scopes.bureau, "/api/agent/risk/bureau", async (s, req) => {
  if (!s.consent) {
    const already = s.status === "awaiting_consent";
    s.status = "awaiting_consent";
    if (!already) {
      record(s, { tool: "bureau", scope: riskAgent.scopes.bureau, reason: reasonOf(req), outcome: "paused", summary: "Waiting for a manager's consent (approve_bureau_check, second factor)" });
    }
    return {
      answer: [409, {
        error: "consent_required",
        message: "Querying the credit bureau needs a manager's consent for this screening. Stop here and report that you are waiting for it.",
        screeningId: s.id,
      }],
    };
  }
  const r = await bank(`/bureau/${s.customerId}`);
  if (r.status !== 200) throw new Error(`bureau: HTTP ${r.status}`);
  const b = r.body;
  return {
    data: { ...b, consentBy: s.consent.grantedBy },
    summary: `Bureau score ${b.score}, ${b.delinquencies90d} delinquencies over 90 days, worst status: ${b.worstStatus}`,
  };
});

agentRoute("/api/agent/risk/recommendation", async (s, req) => {
  const decision = String(req.body?.decision ?? "").toLowerCase();
  if (!["approve", "review", "decline"].includes(decision)) return [400, { error: "decision_must_be_approve_review_or_decline" }];
  if (!s.steps.some((x) => x.tool === "history" && x.outcome === "ok")) {
    return [409, { error: "history_required", message: "Check the customer's history before recommending." }];
  }
  if (s.status === "awaiting_consent") {
    return [409, { error: "consent_pending", message: "The bureau check is waiting for a manager's consent: don't recommend yet." }];
  }
  const reasons = (Array.isArray(req.body?.reasons) ? req.body.reasons : [req.body?.reasons]).filter(Boolean).map(String).slice(0, 6);
  s.recommendation = { decision, reasons, at: now() };
  s.status = "completed";
  record(s, { tool: "recommendation", scope: null, reason: reasons[0] ?? null, outcome: "ok", summary: decision });
  return [200, { ok: true, screeningId: s.id, recommendation: s.recommendation }];
});

const loadKyb = (id) => store.findOne("kyb", { id: String(id ?? "").toUpperCase() });
async function saveKyb(k) {
  const { id, ...fields } = k;
  await store.updateOne("kyb", { id }, { $set: fields });
}
const RISK = roomNames["risk-agent-role"] ?? "risk";

app.get("/kyb", async (req, res) => {
  const supplierId = String(req.query.supplierId ?? "").toUpperCase();
  const all = (await store.find("kyb")).filter((k) => !supplierId || k.supplierId === supplierId);
  const sorted = all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!supplierId) return res.json(sorted.slice(0, 20));
  const decided = sorted.find((k) => k.decision);
  decided
    ? res.json({ supplierId, decision: decided.decision.decision, kybId: decided.id, at: decided.decision.at })
    : res.status(404).json({ error: "no_kyb_decision", supplierId });
});

app.get("/kyb/:id", async (req, res) => {
  const k = await loadKyb(req.params.id);
  k ? res.json(k) : res.status(404).json({ error: "kyb_not_found" });
});

app.post("/api/agent/risk/kyb-requests", requireRiskAgent, async (req, res, next) => {
  try {
    const b = req.body ?? {};
    const supplierId = String(b.supplierId ?? "").toUpperCase();
    const taxId = String(b.taxId ?? "").trim();
    if (!supplierId || !taxId) return res.status(400).json({ error: "supplierId_and_taxId_required" });
    const roomId = b.roomId ? String(b.roomId) : null;
    const callerToken = String(req.headers["x-requested-by"] ?? "").replace(/^Bearer\s+/i, "");
    const scope = inventoryAgent.kybRequestScope;

    let caller = null;
    let refusal = null;
    if (!callerToken) refusal = [401, { error: "caller_token_required", message: "Say who is asking: the asking agent's token goes in X-Requested-By." }];
    else {
      try {
        caller = await validateToken(callerToken, { agentOnly: true });
      } catch (err) {
        refusal = [err.status ?? 401, { error: err.code ?? "invalid_caller_token", message: `The asking agent's token was not accepted: ${err.message}` }];
      }
    }
    const asker = caller ? roomNameOf(rolesOf(caller), roomNames) ?? caller.sub : "?";
    if (caller && !scopesOf(caller).includes(scope)) {
      refusal = [403, {
        error: "caller_not_allowed",
        error_description: `the asking agent (${asker}) lacks the permission ${scope}`,
        asker,
        details: { requiredScopes: [scope], missingScopes: [scope], scopesInCallerToken: scopesOf(caller) },
      }];
    }

    const k = {
      id: `KYB-${await store.nextId("kyb", 6000)}`,
      supplierId,
      legalName: String(b.legalName ?? "").slice(0, 160) || null,
      taxId,
      question: String(b.question ?? "").trim().slice(0, 300) || null,
      roomId,
      requestedBy: caller ? { agent: asker, sub: caller.sub, aut: caller.aut ?? null, permission: scope } : null,
      checkedBy: agentOf(req.auth),
      status: refusal ? "refused" : "open",
      createdAt: now(),
      steps: [],
      findings: null,
      decision: null,
    };
    record(k, { tool: "request", scope, by: asker, outcome: refusal ? "denied" : "ok",
      summary: refusal ? refusal[1].error_description ?? refusal[1].message : `${asker} asks for a KYB of ${supplierId}` });
    await store.insertOne("kyb", k);
    roomNote(roomId, {
      actor: asker, asks: RISK, permission: scope, verdict: refusal ? "denied" : "allowed",
      detail: refusal
        ? caller ? `${asker} lacks the permission ${scope}: it can't ask for a KYB` : "Choreo IAM didn't accept the asking agent's token"
        : `${asker} asks ${RISK} for a KYB of ${k.legalName ?? supplierId} (${k.id})`,
    });
    if (refusal) return res.status(refusal[0]).json({ ...refusal[1], kybId: k.id });
    res.status(201).json({ ok: true, kybId: k.id, supplierId, legalName: k.legalName, taxId, requestedBy: k.requestedBy });
  } catch (err) {
    next(err);
  }
});

function kybRoute(path, handle) {
  app.post(path, requireRiskAgent, (req, res, next) =>
    exclusive(String(req.body?.kybId ?? "").toUpperCase(), async () => {
      const k = await loadKyb(req.body?.kybId);
      if (!k) return res.status(404).json({ error: "kyb_not_found", message: "Unknown kybId: use the one you were given." });
      if (k.status !== "open") return res.status(409).json({ error: "kyb_closed", status: k.status });
      const [status, body] = await handle(k, req);
      await saveKyb(k);
      res.status(status).json(body);
    }).catch(next)
  );
}

function findingsOf(rec) {
  const blocking = [];
  const warnings = [];
  if (rec.taxIdStatus !== "active") blocking.push(`tax ID ${rec.taxId} is ${rec.taxIdStatus} at the IRS`);
  if (rec.sanctionsHit) blocking.push(`matches the ${rec.sanctionsList ?? "sanctions list"}`);
  if (!rec.bankAccountHolderMatches) warnings.push("the bank account's holder doesn't match the tax ID");
  if (!rec.beneficialOwnersDeclared) warnings.push("beneficial owners not declared");
  if (rec.yearsOperating < 2) warnings.push(`operating for only ${rec.yearsOperating} year(s)`);
  return { blocking, warnings };
}

kybRoute("/api/agent/risk/kyb/check", async (k, req) => {
  const scope = kybPolicy.checkScope;
  const granted = scopesOf(req.auth);
  if (!granted.includes(scope)) {
    record(k, { tool: "check", scope, reason: reasonOf(req), outcome: "denied", summary: `Missing permission: ${scope}` });
    roomNote(k.roomId, { actor: RISK, permission: scope, verdict: "denied", detail: `${RISK} lacks the permission ${scope}` });
    return [403, { error: "insufficient_scope", error_description: `missing permission: ${scope}`, details: { requiredScopes: [scope], missingScopes: [scope], scopesInToken: granted } }];
  }
  if (k.findings) return [200, { ok: true, repeated: true, kybId: k.id, result: k.findings }];
  const r = await bank(`/kyb/${encodeURIComponent(k.taxId)}`);
  if (r.status !== 200) {
    record(k, { tool: "check", scope, reason: reasonOf(req), outcome: "error", summary: `registry: HTTP ${r.status}` });
    return [r.status === 404 ? 404 : 502, { error: r.status === 404 ? "tax_id_not_found" : "backend_unavailable", taxId: k.taxId }];
  }
  const { blocking, warnings } = findingsOf(r.body);
  k.findings = { legalName: r.body.legalName, taxId: k.taxId, yearsOperating: r.body.yearsOperating, blocking, warnings };
  const summary = blocking.length ? `Blocking: ${blocking.join("; ")}` : warnings.length ? `No blocking findings; ${warnings.join("; ")}` : "No findings";
  record(k, { tool: "check", scope, reason: reasonOf(req), outcome: "ok", summary, data: k.findings });
  roomNote(k.roomId, { actor: RISK, permission: scope, verdict: "allowed", detail: `${RISK} checks the IRS tax ID, the OFAC sanctions list and the bank account of ${k.legalName ?? k.supplierId}` });
  return [200, { ok: true, kybId: k.id, result: k.findings, summary }];
});

kybRoute("/api/agent/risk/kyb/decision", async (k, req) => {
  const decision = String(req.body?.decision ?? "").toLowerCase();
  if (!["verified", "rejected"].includes(decision)) return [400, { error: "decision_must_be_verified_or_rejected" }];
  if (!k.findings) return [409, { error: "check_required", message: "Check the supplier before deciding." }];
  if (decision === "verified" && k.findings.blocking.length) {
    return [409, { error: "kyb_blocking_findings", message: `It can't be verified: ${k.findings.blocking.join("; ")}.` }];
  }
  const reasons = (Array.isArray(req.body?.reasons) ? req.body.reasons : [req.body?.reasons]).filter(Boolean).map(String).slice(0, 4);
  k.decision = { decision, reasons, at: now() };
  k.status = "closed";
  record(k, { tool: "decision", scope: null, reason: reasons[0] ?? null, outcome: "ok", summary: decision });
  roomNote(k.roomId, { actor: RISK, permission: null, verdict: "allowed", detail: `${k.id}: supplier ${decision}` });
  return [200, { ok: true, kybId: k.id, supplierId: k.supplierId, decision: k.decision }];
});

app.use(errorHandler);

export default app;
