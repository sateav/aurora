// Aurora Retail: products, stock per location, suppliers and purchase orders.
import express from "express";
import { readSeed, logRequests, errorHandler } from "./include/common.js";
import { openStore } from "./include/store.js";

function seed() {
  const s = readSeed("retail.json");
  return {
    locations: s.locations,
    products: s.products,
    inventory: Object.entries(s.inventory).map(([sku, stock]) => ({ sku, stock })),
    suppliers: s.suppliers ?? [],
    config: [{ key: "leadTimeDays", value: s.leadTimeDays }],
    purchaseOrders: [],
  };
}

const store = await openStore({
  system: "retail",
  seed,
  unique: [["inventory", "sku"], ["purchaseOrders", "id"], ["suppliers", "id"]],
});

const OPEN_PO = ["awaiting_approval", "submitted"];

const app = express.Router();
app.use(express.json());
app.use(logRequests("retail"));

async function reference() {
  const [locations, products, config] = await Promise.all([
    store.find("locations"),
    store.find("products"),
    store.findOne("config", { key: "leadTimeDays" }),
  ]);
  return {
    locations,
    products,
    locationName: (id) => locations.find((l) => l.id === id)?.name ?? id,
    leadTime: (city, id) => config?.value?.[city]?.[id] ?? 3,
  };
}

app.get("/health", (_req, res) => res.json({ status: "ok", service: "aurora-retail", storage: store.info }));

app.get("/products", async (_req, res) => {
  res.json((await store.find("products")).map((p) => ({ ...p, currency: "USD" })));
});

app.get("/inventory/:sku", async (req, res) => {
  const sku = req.params.sku.toUpperCase();
  const [item, ref] = await Promise.all([store.findOne("inventory", { sku }), reference()]);
  if (!item) return res.status(404).json({ error: "sku_not_found", sku });
  const city = req.query.deliverTo;
  res.json({
    sku,
    name: ref.products.find((p) => p.sku === sku)?.name,
    locations: Object.entries(item.stock).map(([id, units]) => ({
      locationId: id,
      name: ref.locationName(id),
      city: ref.locations.find((l) => l.id === id)?.city,
      units,
      ...(city ? { deliveryDaysTo: { city, days: ref.leadTime(city, id) } } : {}),
    })),
  });
});

app.get("/suppliers", async (req, res) => {
  const sku = String(req.query.sku ?? "").toUpperCase();
  const all = await store.find("suppliers");
  res.json(sku ? all.filter((x) => x.offers.some((o) => o.sku === sku)).map((x) => ({ ...x, offers: x.offers.filter((o) => o.sku === sku) })) : all);
});

app.get("/suppliers/:id", async (req, res) => {
  const supplier = await store.findOne("suppliers", { id: req.params.id.toUpperCase() });
  supplier ? res.json(supplier) : res.status(404).json({ error: "supplier_not_found", supplierId: req.params.id });
});

app.get("/purchase-orders", async (_req, res) => {
  const list = await store.find("purchaseOrders");
  res.json(list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
});

app.post("/purchase-orders", async (req, res) => {
  const { sku, units, unitCost, status, requestedBy, reason, supplierId = null, roomId = null, runId = null } = req.body ?? {};
  if (!sku || !(units > 0) || !(unitCost > 0) || !OPEN_PO.includes(status) || !requestedBy)
    return res.status(400).json({ error: "invalid_purchase_order", required: "sku, units > 0, unitCost > 0, status, requestedBy" });
  const product = (await store.find("products")).find((p) => p.sku === sku);
  if (!product) return res.status(404).json({ error: "sku_not_found", sku });

  const supplier = supplierId ? await store.findOne("suppliers", { id: String(supplierId).toUpperCase() }) : null;
  if (supplierId && !supplier) return res.status(404).json({ error: "supplier_not_found", supplierId });

  const open = (await store.find("purchaseOrders", { sku })).find((po) => OPEN_PO.includes(po.status) && (po.supplierId ?? null) === (supplier?.id ?? null) && (po.runId ?? null) === runId);
  if (open) return res.json({ ...open, existing: true });

  const po = {
    id: `PO-${await store.nextId("purchaseOrder", 3100)}`,
    sku,
    product: product.name,
    units,
    unitCost,
    total: units * unitCost,
    currency: "USD",
    status,
    supplierId: supplier?.id ?? null,
    supplier: supplier?.name ?? null,
    roomId: roomId ?? null,
    runId,
    reason: reason ?? null,
    requestedBy,
    createdAt: new Date().toISOString(),
    approvedBy: null,
    approvedAt: null,
  };
  await store.insertOne("purchaseOrders", po);
  res.status(201).json(po);
});

app.post("/purchase-orders/:id/approve", async (req, res) => {
  const id = req.params.id.toUpperCase();
  const { approvedBy } = req.body ?? {};
  if (!approvedBy) return res.status(400).json({ error: "approvedBy_required" });
  const ok = await store.updateOne(
    "purchaseOrders",
    { id, status: "awaiting_approval" },
    { $set: { status: "submitted", approvedBy, approvedAt: new Date().toISOString() } }
  );
  const po = await store.findOne("purchaseOrders", { id });
  if (!po) return res.status(404).json({ error: "purchase_order_not_found", id });
  if (!ok) return res.status(409).json({ error: "not_awaiting_approval", id, status: po.status });
  res.json(po);
});

app.post("/admin/reset", async (_req, res) => {
  await store.reset();
  res.json({ status: "reset", storage: store.info });
});

app.use(errorHandler);

export default app;
