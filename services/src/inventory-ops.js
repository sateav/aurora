// Inventory operations API: called only by the inventory agent, with its own Choreo IAM token.
import express from "express";
import { logRequests, errorHandler, auroraUrl } from "./include/common.js";
import { rolesOf, scopesOf } from "./include/auth.js";
import { requireToken, identityProblem, identityStatus } from "./include/identity.js";
import { inventoryAgent } from "./include/access-policy.js";
import { fetchInventory, reconcile } from "./include/reconcile.js";
import { openStore } from "./include/store.js";
import { roomNote } from "./include/room.js";
import { roomNames } from "./include/access-policy.js";
const num = (v, fallback) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : fallback);
const config = {
  retailApiUrl: auroraUrl("retail", "RETAIL_API_URL"),
  riskOpsUrl: auroraUrl("risk-ops", "RISK_OPS_API_URL"),
  requiredRoles: inventoryAgent.roles,
  requiredScopes: inventoryAgent.reconcileScopes,
  lowStockThreshold: num(process.env.LOW_STOCK_THRESHOLD, 2),
  targetStock: num(process.env.TARGET_STOCK, 5),
  purchasingScopes: inventoryAgent.purchasingScopes,
  agentPoLimit: num(process.env.AGENT_PO_LIMIT, 5000),
  supplierCostRatio: num(process.env.SUPPLIER_COST_RATIO, 0.6),
};

if (identityProblem) console.warn(`[inventory-ops] ${identityProblem}: agent routes will answer 503.`);

const usd = (n) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);

const app = express.Router();
app.use(express.json());
app.use(logRequests("inventory-ops"));

app.get("/health", (_req, res) =>
  res.json({ status: "ok", service: "aurora-inventory-ops", identityProvider: identityStatus() })
);

const agentOf = (c) => ({ sub: c.sub, aut: c.aut ?? null, iss: c.iss, aud: c.aud, roles: rolesOf(c), scopes: scopesOf(c) });

async function retail(path, init = {}) {
  const res = await fetch(`${config.retailApiUrl}${path}`, {
    method: init.method ?? "GET",
    headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`retail API ${path} -> HTTP ${res.status} ${body.error ?? ""}`.trim());
  return { status: res.status, body };
}

const store = await openStore({ system: "inventory", seed: () => ({ runs: [] }), unique: [["runs", "id"]] });
const now = () => new Date().toISOString();
const loadRun = (id) => store.findOne("runs", { id: String(id ?? "") });
async function saveRun(r) {
  const { id, ...fields } = r;
  await store.updateOne("runs", { id }, { $set: fields });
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
const record = (r, step) => r.steps.push({ at: now(), ...step });
const reasonOf = (req) => String(req.body?.reason ?? "").trim().slice(0, 300) || null;
const settle = (r) => {
  if (r.summary) r.status = r.orders.some((o) => o.status === "awaiting_approval") ? "awaiting_approval" : "completed";
};

// A random market for one run: which products run short, where, how fast they sell, and whether a new model
// is coming. Aurora Retail's own stock doesn't change; the run keeps its scenario, so every run tells a new story.
const pick = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
function randomScenario(inventory, products) {
  const skus = inventory.map((i) => i.sku).sort(() => Math.random() - 0.5);
  const short = new Set(skus.slice(0, pick(2, 4)));
  const stock = inventory.map((item) => {
    const spots = short.has(item.sku) ? new Set(item.locations.map((l) => l.locationId).sort(() => Math.random() - 0.5).slice(0, pick(1, 3))) : new Set();
    return { ...item, locations: item.locations.map((l) => ({ ...l, units: spots.has(l.locationId) ? pick(0, 2) : spots.size ? pick(3, 6) : pick(5, 16) })) };
  });
  const replaced = Math.random() < 0.6 ? [...short][pick(0, short.size - 1)] : null;
  const catalog = products.map((p) => {
    const { replacedBy, ...rest } = p;
    if (p.sku !== replaced) return { ...rest, sold30d: pick(2, 30) };
    return { ...rest, sold30d: pick(1, 8), replacedBy: { sku: `${p.sku}-2`, name: `${p.name} (new model)`, arrivesInDays: pick(7, 45) } };
  });
  return { inventory: stock, products: catalog };
}

app.post("/runs", async (req, res) => {
  let scenario = null;
  if (req.body?.random) {
    try {
      const [inventory, products] = await Promise.all([fetchInventory(config.retailApiUrl), retail("/products").then((x) => x.body)]);
      scenario = randomScenario(inventory, products);
    } catch (err) {
      return res.status(502).json({ error: "retail_unavailable", message: err.message });
    }
  }
  const r = {
    scenario,
    id: `RUN-${await store.nextId("run", 4000)}`,
    requestedBy: req.body?.requestedBy ?? null,
    status: "running",
    createdAt: now(),
    limit: config.agentPoLimit,
    agent: null,
    shortages: null,
    decisions: {},
    orders: [],
    steps: [],
    summary: null,
    error: null,
  };
  await store.insertOne("runs", r);
  res.status(201).json(r);
});

app.get("/runs", async (_req, res) => {
  const all = await store.find("runs");
  res.json(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20));
});

app.get("/runs/:id", async (req, res) => {
  const r = await loadRun(req.params.id);
  r ? res.json(r) : res.status(404).json({ error: "run_not_found" });
});

app.post("/runs/:id/failed", (req, res, next) =>
  exclusive(req.params.id, async () => {
    const r = await loadRun(req.params.id);
    if (!r) return res.status(404).json({ error: "run_not_found" });
    if (r.status === "running") {
      r.status = "failed";
      r.error = String(req.body?.message ?? "the agent stopped");
      await saveRun(r);
    }
    res.json(r);
  }).catch(next)
);

app.post("/purchase-orders/:id/approved", async (req, res, next) => {
  try {
    const poId = req.params.id.toUpperCase();
    const owners = (await store.find("runs")).filter((r) => r.orders.some((o) => o.id === poId));
    const runs = [];
    for (const owner of owners) {
      runs.push(await exclusive(owner.id, async () => {
        const run = await loadRun(owner.id);
        const o = run.orders.find((x) => x.id === poId);
        if (o.status !== "awaiting_approval") return run;
        o.status = "submitted";
        o.approvedBy = req.body?.approvedBy ?? null;
        record(run, { tool: "approval", scope: "approve_purchase_orders", reason: null, outcome: "ok", by: "person", sku: o.sku,
          data: { orderId: poId, approvedBy: o.approvedBy },
          summary: `${poId} approved by ${o.approvedBy ?? "a manager"} with a second factor, and sent to the supplier` });
        settle(run);
        await saveRun(run);
        return run;
      }));
    }
    res.json({ recorded: runs.length > 0, runs: runs.map((r) => ({ id: r.id, status: r.status })) });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/reset", async (_req, res) => {
  await store.reset();
  res.json({ status: "reset", storage: store.info });
});

const requireAnyInventoryAgent = requireToken({ agentOnly: true, roles: config.requiredRoles });

function agentRoute(path, handle) {
  app.post(path, requireAnyInventoryAgent, (req, res, next) =>
    exclusive(String(req.body?.runId ?? ""), async () => {
      const r = await loadRun(req.body?.runId);
      if (!r) return res.status(404).json({ error: "run_not_found", message: "Unknown runId: use the one you were given." });
      if (r.status !== "running") return res.status(409).json({ error: "run_closed", status: r.status });
      r.agent ??= agentOf(req.auth);
      const [status, body] = await handle(r, req);
      await saveRun(r);
      res.status(status).json(body);
    }).catch(next)
  );
}

function needsScope(r, req, tool, scope) {
  const granted = scopesOf(req.auth);
  if (granted.includes(scope)) return null;
  record(r, { tool, scope, reason: reasonOf(req), outcome: "denied", summary: `Missing permission: ${scope}` });
  return [403, { error: "insufficient_scope", error_description: `missing permission: ${scope}`, details: { requiredScopes: [scope], missingScopes: [scope], scopesInToken: granted } }];
}

const STOCK_SCOPE = inventoryAgent.reconcileScopes[0];
const ORDER_SCOPE = inventoryAgent.purchasingScopes[0];

agentRoute("/api/agent/restock/stock", async (r, req) => {
  const refused = needsScope(r, req, "stock", STOCK_SCOPE);
  if (refused) return refused;
  if (r.shortages) return [200, { ok: true, repeated: true, runId: r.id, limit: config.agentPoLimit, shortages: r.shortages }];
  let inventory, products;
  try {
    [inventory, products] = r.scenario
      ? [r.scenario.inventory, r.scenario.products]
      : await Promise.all([fetchInventory(config.retailApiUrl), retail("/products").then((x) => x.body)]);
  } catch (err) {
    record(r, { tool: "stock", scope: STOCK_SCOPE, reason: reasonOf(req), outcome: "error", summary: err.message });
    return [502, { error: "retail_unavailable", message: err.message }];
  }
  const report = reconcile(inventory, config);
  const short = new Map();
  for (const e of report.unresolved) {
    const s = short.get(e.sku) ?? { sku: e.sku, product: e.product, unitsShort: 0, locations: [] };
    s.unitsShort += e.unresolvedUnits;
    s.locations.push({ location: e.location, units: e.units, short: e.unresolvedUnits });
    short.set(e.sku, s);
  }
  r.shortages = [...short.values()].map((s) => {
    const p = products.find((x) => x.sku === s.sku) ?? {};
    const stock = inventory.find((i) => i.sku === s.sku)?.locations.reduce((n, l) => n + l.units, 0) ?? 0;
    const unitCost = Math.round((p.price ?? 0) * config.supplierCostRatio);
    return {
      ...s,
      unitCost,
      costOfShortage: unitCost * s.unitsShort,
      unitsInStock: stock,
      soldLast30Days: p.sold30d ?? null,
      daysOfCover: p.sold30d ? Math.round((stock / p.sold30d) * 30) : null,
      replacedBy: p.replacedBy ?? null,
    };
  });
  const list = r.shortages.map((s) => `${s.sku} (${s.unitsShort})`).join(", ");
  record(r, {
    tool: "stock", scope: STOCK_SCOPE, reason: reasonOf(req), outcome: "ok", data: r.shortages,
    summary: `${report.recommendations.length} warehouse transfer(s) cover part of it; still short: ${list || "nothing"}`,
  });
  return [200, { ok: true, runId: r.id, transfersRecommended: report.recommendations.length, limit: config.agentPoLimit, shortages: r.shortages }];
});

agentRoute("/api/agent/restock/order", async (r, req) => {
  const refused = needsScope(r, req, "order", ORDER_SCOPE);
  if (refused) return refused;
  const sku = String(req.body?.sku ?? "").toUpperCase();
  const units = Number(req.body?.units);
  if (!r.shortages) return [409, { error: "stock_check_required", message: "Check the stock first." }];
  const s = r.shortages.find((x) => x.sku === sku);
  if (!s) return [409, { error: "not_short", message: `${sku} isn't short after transfers: nothing to order.` }];
  if (r.decisions[sku]) {
    return [409, { error: "already_decided", message: `${sku} already has a decision in this run (${r.decisions[sku]}): one order per SKU, an order can't be split.` }];
  }
  if (!Number.isInteger(units) || units < 1 || units > 2 * s.unitsShort) {
    return [400, { error: "units_out_of_range", message: `Order between 1 and ${2 * s.unitsShort} units of ${sku} (twice the shortage).` }];
  }
  const total = units * s.unitCost;
  let po;
  try {
    po = (await retail("/purchase-orders", {
      method: "POST",
      body: { sku, units, unitCost: s.unitCost, status: total <= config.agentPoLimit ? "submitted" : "awaiting_approval", requestedBy: req.auth.sub, reason: reasonOf(req) ?? "Restock run", runId: r.scenario ? r.id : null },
    })).body;
  } catch (err) {
    record(r, { tool: "order", scope: ORDER_SCOPE, reason: reasonOf(req), outcome: "error", summary: err.message, sku });
    return [502, { error: "retail_unavailable", message: err.message }];
  }
  r.decisions[sku] = "ordered";
  r.orders.push({ id: po.id, sku, units: po.units, total: po.total, status: po.status, existing: Boolean(po.existing), approvedBy: po.approvedBy ?? null });
  const waiting = po.status === "awaiting_approval";
  const money = usd(po.total);
  record(r, {
    tool: "order", scope: ORDER_SCOPE, reason: reasonOf(req), outcome: waiting ? "waiting" : "ok", sku,
    data: { orderId: po.id, units: po.units, total: po.total, status: po.status, existing: Boolean(po.existing), limit: config.agentPoLimit },
    summary: po.existing
      ? `${po.id} was already open for ${sku} (${po.units} units, ${money}, ${po.status})`
      : `${po.id}: ${po.units} x ${sku}, ${money}, ${waiting ? `above the ${usd(config.agentPoLimit)} limit: waits for a manager with a second factor` : "sent to the supplier"}`,
  });
  return [waiting ? 202 : 200, {
    ok: true, runId: r.id, order: po,
    ...(waiting ? { awaitingApproval: true, message: `Above your limit of ${usd(config.agentPoLimit)}: the order waits for a manager's approval. Continue with the other SKUs.` } : {}),
  }];
});

agentRoute("/api/agent/restock/skip", async (r, req) => {
  const sku = String(req.body?.sku ?? "").toUpperCase();
  if (!r.shortages) return [409, { error: "stock_check_required", message: "Check the stock first." }];
  if (!r.shortages.some((x) => x.sku === sku)) return [409, { error: "not_short", message: `${sku} isn't short after transfers.` }];
  if (r.decisions[sku]) return [409, { error: "already_decided", message: `${sku} already has a decision in this run (${r.decisions[sku]}).` }];
  if (!reasonOf(req)) return [400, { error: "reason_required", message: "Say why you don't order it." }];
  r.decisions[sku] = "skipped";
  record(r, { tool: "skip", scope: null, reason: reasonOf(req), outcome: "skipped", sku, summary: `No order for ${sku}` });
  return [200, { ok: true, runId: r.id, sku, decision: "skipped" }];
});

agentRoute("/api/agent/restock/finish", async (r, req) => {
  if (!r.shortages) return [409, { error: "stock_check_required", message: "Check the stock first." }];
  const open = r.shortages.filter((s) => !r.decisions[s.sku]).map((s) => s.sku);
  if (open.length) return [409, { error: "undecided", message: `Decide on every short SKU first (order or skip): ${open.join(", ")}.`, undecided: open }];
  const summary = (Array.isArray(req.body?.summary) ? req.body.summary : [req.body?.summary]).filter(Boolean).map(String).slice(0, 6);
  r.summary = summary.length ? summary : ["Done."];
  record(r, { tool: "finish", scope: null, reason: r.summary[0], outcome: "ok", summary: `${r.orders.length} order(s), ${Object.values(r.decisions).filter((d) => d === "skipped").length} skipped` });
  settle(r);
  return [200, { ok: true, runId: r.id, status: r.status }];
});

const INVENTORY = roomNames["inventory-agent"] ?? "inventory";
const roomOf = (req) => (req.body?.roomId ? String(req.body.roomId) : null);

async function kybDecision(supplierId) {
  const r = await fetch(`${config.riskOpsUrl}/kyb?supplierId=${encodeURIComponent(supplierId)}`, { signal: AbortSignal.timeout(10_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`risk-ops KYB lookup: HTTP ${r.status}`);
  return (await r.json()).decision ?? null;
}

function sourcingScope(req, res, scope, what) {
  const granted = scopesOf(req.auth);
  if (granted.includes(scope)) return true;
  roomNote(roomOf(req), { actor: INVENTORY, permission: scope, verdict: "denied", detail: `${INVENTORY} lacks the permission ${scope}: it can't ${what}` });
  res.status(403).json({ error: "insufficient_scope", error_description: `missing permission: ${scope}`, details: { requiredScopes: [scope], missingScopes: [scope], scopesInToken: granted } });
  return false;
}

app.post("/api/agent/sourcing/suppliers", requireAnyInventoryAgent, async (req, res, next) => {
  try {
    if (!sourcingScope(req, res, STOCK_SCOPE, "look up suppliers")) return;
    const sku = String(req.body?.sku ?? "").toUpperCase();
    if (!sku) return res.status(400).json({ error: "sku_required" });
    const [suppliers, products] = await Promise.all([retail(`/suppliers?sku=${encodeURIComponent(sku)}`).then((x) => x.body), retail("/products").then((x) => x.body)]);
    const product = products.find((p) => p.sku === sku);
    if (!product) return res.status(404).json({ error: "sku_not_found", sku });
    const list = await Promise.all(
      suppliers.map(async (x) => ({
        supplierId: x.id,
        name: x.name,
        taxId: x.taxId,
        relationship: x.relationship,
        kyb: x.relationship === "current" ? "not_needed" : (await kybDecision(x.id)) ?? "none",
        offer: x.offers[0],
      }))
    );
    roomNote(roomOf(req), { actor: INVENTORY, permission: STOCK_SCOPE, verdict: "allowed", detail: `${INVENTORY} looks up who offers ${sku} (${list.length} supplier(s))` });
    res.json({ ok: true, sku, product: product.name, retailPrice: product.price, limit: config.agentPoLimit, suppliers: list });
  } catch (err) {
    next(err);
  }
});

app.post("/api/agent/sourcing/order", requireAnyInventoryAgent, async (req, res, next) => {
  try {
    if (!sourcingScope(req, res, ORDER_SCOPE, "place orders")) return;
    const roomId = roomOf(req);
    const supplierId = String(req.body?.supplierId ?? "").toUpperCase();
    const sku = String(req.body?.sku ?? "").toUpperCase();
    const units = Number(req.body?.units);
    const supplier = (await retail(`/suppliers?sku=${encodeURIComponent(sku)}`)).body.find((x) => x.id === supplierId);
    if (!supplier) return res.status(404).json({ error: "no_such_offer", message: `${supplierId} doesn't offer ${sku}.` });
    const offer = supplier.offers[0];
    if (!Number.isInteger(units) || units < 1 || units > Math.min(offer.available, 50)) {
      return res.status(400).json({ error: "units_out_of_range", message: `Order between 1 and ${Math.min(offer.available, 50)} units of ${sku} from ${supplier.name}.` });
    }
    if (supplier.relationship !== "current") {
      const kyb = await kybDecision(supplierId);
      if (kyb !== "verified") {
        const error = kyb === "rejected" ? "kyb_rejected" : "kyb_required";
        roomNote(roomId, { actor: INVENTORY, permission: ORDER_SCOPE, verdict: "denied",
          detail: kyb === "rejected" ? `Order to ${supplier.name} refused: its KYB was rejected` : `Order to ${supplier.name} refused: a new supplier without a KYB` });
        return res.status(409).json({ error, message: kyb === "rejected"
          ? `${supplier.name} failed its KYB: no orders to it.`
          : `${supplier.name} is a new supplier: ask the risk agent for its KYB first.` });
      }
    }
    const total = units * offer.unitCost;
    const status = total <= config.agentPoLimit ? "submitted" : "awaiting_approval";
    const po = (await retail("/purchase-orders", {
      method: "POST",
      body: { sku, units, unitCost: offer.unitCost, status, requestedBy: req.auth.sub, reason: reasonOf(req) ?? "Sourcing in the agents' room", supplierId, roomId },
    })).body;
    const waiting = po.status === "awaiting_approval";
    roomNote(roomId, {
      actor: INVENTORY, permission: ORDER_SCOPE, verdict: waiting ? "waiting" : "allowed",
      detail: po.existing
        ? `${po.id} was already open with ${supplier.name}`
        : `${po.id}: ${po.units} × ${sku} from ${supplier.name}, ${usd(po.total)}${waiting ? `, above the ${usd(config.agentPoLimit)} limit: a person approves it with a second factor` : ""}`,
      ...(waiting ? { card: { type: "purchase_order", poId: po.id, sku, units: po.units, total: po.total, supplier: supplier.name, limit: config.agentPoLimit } } : {}),
    });
    res.status(waiting ? 202 : 200).json({
      ok: true, order: po,
      ...(waiting ? { awaitingApproval: true, message: `Above your limit of ${usd(config.agentPoLimit)}: the order waits for a manager's approval.` } : {}),
    });
  } catch (err) {
    next(err);
  }
});

app.use(errorHandler);

export default app;
