// Banco Aurora: customers, accounts, point-of-sale financing, and the checks the risk agent runs.
import express from "express";
import { readSeed, isoDate, logRequests, errorHandler } from "./include/common.js";
import { openStore } from "./include/store.js";

function seed() {
  const s = readSeed("bank.json");
  return {
    customers: s.customers,
    config: [{ key: "financingRules", value: s.financingRules }],
    installmentPlans: s.installmentPlans,
    incomeChecks: s.incomeChecks ?? [],
    bureauReports: s.bureauReports ?? [],
    kybRecords: s.kybRecords ?? [],
  };
}

const store = await openStore({
  system: "bank",
  seed,
  unique: [["customers", "id"], ["installmentPlans", "id"], ["installmentPlans", "merchantReference"]],
});

const app = express.Router();
app.use(express.json());
app.use(logRequests("bank"));

const mask = (n) => `•••• ${n.slice(-4)}`;
const round2 = (x) => Math.round(x * 100) / 100;

function presentAccount(a) {
  const base = { id: a.id, type: a.type, number: mask(a.number), currency: a.currency };
  return a.type === "credit_card"
    ? { ...base, creditLimit: a.creditLimit, balance: a.balance, available: a.creditLimit - a.balance }
    : { ...base, balance: a.balance };
}

function monthlyPayment(amount, months, apr) {
  if (apr === 0) return round2(amount / months);
  const r = apr / 12;
  return round2((amount * r) / (1 - Math.pow(1 + r, -months)));
}

async function evaluate(customer, amount) {
  const rules = (await store.findOne("config", { key: "financingRules" })).value;
  const reasons = [];
  if (customer.creditScore < rules.minCreditScore) reasons.push("credit_score_below_minimum");
  const options = rules.options
    .filter((o) => customer.creditScore >= o.minScore)
    .map((o) => {
      const payment = monthlyPayment(amount, o.months, o.apr);
      const dti = (customer.monthlyDebtPayments + payment) / customer.monthlyIncome;
      return {
        months: o.months,
        label: o.label,
        apr: o.apr,
        monthlyPayment: payment,
        totalCost: o.apr === 0 ? amount : round2(payment * o.months),
        debtToIncomeAfter: round2(dti),
        approved: reasons.length === 0 && dti <= rules.maxDebtToIncome,
      };
    });
  const approvedOptions = options.filter((o) => o.approved);
  if (reasons.length === 0 && approvedOptions.length === 0) reasons.push("debt_to_income_too_high");
  return { eligible: approvedOptions.length > 0, reasons, options };
}

async function findCustomer(id, res) {
  const c = await store.findOne("customers", { id: String(id).toUpperCase() });
  if (!c) res.status(404).json({ error: "customer_not_found", customerId: id });
  return c;
}

app.get("/health", (_req, res) => res.json({ status: "ok", service: "banco-aurora", storage: store.info }));

app.get("/customers/:id", async (req, res) => {
  const c = await findCustomer(req.params.id, res);
  if (c) res.json({ id: c.id, name: c.name, segment: c.segment, creditScore: c.creditScore });
});

app.get("/customers/:id/accounts", async (req, res) => {
  const c = await findCustomer(req.params.id, res);
  if (c) res.json({ customerId: c.id, accounts: c.accounts.map(presentAccount) });
});

app.get("/customers/:id/risk-profile", async (req, res) => {
  const c = await findCustomer(req.params.id, res);
  if (!c) return;
  const r = c.risk ?? {};
  res.json({
    customerId: c.id,
    name: c.name,
    segment: c.segment,
    customerSinceMonths: r.customerSinceMonths ?? null,
    onTimePayments12m: r.onTimePayments12m ?? null,
    latePayments12m: r.latePayments12m ?? null,
    averageBalance: r.averageBalance ?? null,
    products: r.products ?? [],
    monthlyIncomeOnFile: r.incomeOnFile ?? c.monthlyIncome,
    incomeVerified: Boolean(r.incomeVerified),
    monthlyDebtPayments: c.monthlyDebtPayments,
  });
});

app.get("/income-checks/:customerId", async (req, res) => {
  const r = await store.findOne("incomeChecks", { customerId: req.params.customerId.toUpperCase() });
  r ? res.json(r) : res.status(404).json({ error: "no_income_record" });
});

app.get("/bureau/:customerId", async (req, res) => {
  const r = await store.findOne("bureauReports", { customerId: req.params.customerId.toUpperCase() });
  r ? res.json({ ...r, bureau: "Credit bureau (simulated)", reportDate: isoDate(0) }) : res.status(404).json({ error: "no_bureau_record" });
});

app.get("/kyb/:taxId", async (req, res) => {
  const record = await store.findOne("kybRecords", { taxId: req.params.taxId });
  record ? res.json(record) : res.status(404).json({ error: "tax_id_not_found", taxId: req.params.taxId });
});

app.post("/financing/eligibility", async (req, res) => {
  const { customerId, amount } = req.body ?? {};
  if (!(amount > 0)) return res.status(400).json({ error: "amount_must_be_positive" });
  const c = await findCustomer(customerId, res);
  if (c) res.json({ customerId: c.id, amount, currency: "USD", ...(await evaluate(c, amount)) });
});

app.post("/financing/plans", async (req, res) => {
  const { customerId, amount, months, merchantReference } = req.body ?? {};
  if (!(amount > 0) || !months || !merchantReference)
    return res.status(400).json({ error: "customerId_amount_months_merchantReference_required" });
  const c = await findCustomer(customerId, res);
  if (!c) return;
  const existing = await store.findOne("installmentPlans", { merchantReference });
  if (existing) return res.status(409).json({ error: "plan_already_exists", plan: existing });
  const option = (await evaluate(c, amount)).options.find((o) => o.months === Number(months));
  if (!option?.approved)
    return res.status(422).json({ error: "financing_not_approved", months, option: option ?? null });

  const plan = {
    id: `PLN-${await store.nextId("plan", 5000)}`,
    customerId: c.id,
    merchantReference,
    amount,
    currency: "USD",
    months: option.months,
    label: option.label,
    apr: option.apr,
    monthlyPayment: option.monthlyPayment,
    totalCost: option.totalCost,
    firstPaymentDate: isoDate(30),
    status: "active",
  };
  try {
    await store.insertOne("installmentPlans", plan);
  } catch (err) {
    if (err.code === 11000) {
      const winner = await store.findOne("installmentPlans", { merchantReference });
      return res.status(409).json({ error: "plan_already_exists", plan: winner });
    }
    throw err;
  }
  await store.updateOne("customers", { id: c.id }, { $inc: { monthlyDebtPayments: plan.monthlyPayment } });
  res.status(201).json(plan);
});

app.post("/admin/reset", async (_req, res) => {
  await store.reset();
  res.json({ status: "reset", storage: store.info });
});

app.use(errorHandler);

export default app;
