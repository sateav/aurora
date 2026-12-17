// End to end: real Aurora Retail mock (in memory) + mock Choreo IAM (JWKS) + the inventory operations API.
// AURORA_NO_DOTENV keeps the developer's own .env (real IS issuer, ports) out of the results.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { reconcile } from "../src/include/reconcile.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const RETAIL_PORT = 19101;
const OPS_PORT = 19104;
const OPS_NO_IS_PORT = 19105;

// ---- mock Choreo IAM: just the JWKS endpoint, plus a signer for test tokens
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "is-key", use: "sig", alg: "RS256" };
const is = http.createServer((req, res) =>
  req.url === "/oauth2/jwks" ? res.end(JSON.stringify({ keys: [jwk] })) : res.writeHead(404).end()
);
let IS;
const now = () => Math.floor(Date.now() / 1000);
function token(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const h = enc({ alg: "RS256", kid: "is-key" });
  const p = enc({ iss: `${IS}/oauth2/token`, aud: "agent-app-client-id", sub: "inventory-agent-01", iat: now(), exp: now() + 600, ...claims });
  return `${h}.${p}.${sign("sha256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url")}`;
}
const AGENT = {
  aut: "AGENT",
  scope: "reconcile_inventory",
  "http://wso2.org/claims/role": "inventory-agent",
};

// ---- child processes
const children = [];
function startNode(script, env, readyText) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, AURORA_NO_DOTENV: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let out = "";
    const onData = (d) => {
      out += d;
      if (out.includes(readyText)) resolve(child);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => reject(new Error(`${script} exited (${code}):\n${out}`)));
  });
}

let agentApi;
before(async () => {
  await new Promise((r) => is.listen(0, "127.0.0.1", r));
  IS = `http://127.0.0.1:${is.address().port}`;
  const common = { TZ: "America/Mexico_City" };
  await startNode(join(root, "services/src/include/server.js"), { ...common, AURORA_PORT: RETAIL_PORT }, "listening");
  agentApi = await startNode(
    join(root, "services/src/include/server.js"),
    {
      ...common,
      AURORA_PORT: OPS_PORT,
      RETAIL_API_URL: `http://127.0.0.1:${RETAIL_PORT}/retail`,
      IS_BASE_URL: IS,
      TOKEN_AUDIENCE: "spa-client-id,agent-app-client-id",
    },
    "listening"
  );
  await startNode(join(root, "services/src/include/server.js"), { ...common, AURORA_PORT: OPS_NO_IS_PORT, IS_BASE_URL: "" }, "listening");
});
after(() => {
  for (const c of children) c.kill();
  is.close();
});

// The agent's first restock call (the stock check): it needs reconcile_inventory, inside a run the console started.
const call = async (bearer, port = OPS_PORT) => {
  const base = `http://127.0.0.1:${port}/inventory-ops`;
  const run = await fetch(`${base}/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).then((r) => r.json());
  return fetch(`${base}/api/agent/restock/stock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ runId: run.id, reason: "test" }),
  }).then(async (r) => ({ status: r.status, body: await r.json(), www: r.headers.get("www-authenticate") }));
};

test("rejections: no token 401, user token 403, wrong role 403, missing scope 403", async () => {
  const none = await call(null);
  assert.equal(none.status, 401);
  assert.match(none.www, /^Bearer error="invalid_request"/);

  const user = await call(token({ ...AGENT, aut: "APPLICATION_USER" }));
  assert.equal(user.status, 403);
  assert.equal(user.body.details.requiredAut, "AGENT");

  const role = await call(token({ ...AGENT, "http://wso2.org/claims/role": "viewer" }));
  assert.equal(role.status, 403);
  assert.deepEqual(role.body.details.rolesInToken, ["viewer"]);

  const scope = await call(token({ ...AGENT, scope: "openid" }));
  assert.equal(scope.status, 403);
  assert.deepEqual(scope.body.details.missingScopes, ["reconcile_inventory"]);

  const otherApp = await call(token({ ...AGENT, aud: "someone-else" }));
  assert.equal(otherApp.status, 401);
});

// A token that fails verification inside an async callback must not crash the process.
test("expired, forged and garbage tokens get 401 and the server stays up", async () => {
  const expired = token({ ...AGENT, exp: now() - 3600 });
  const forged = token(AGENT).slice(0, -5) + "AAAAA";
  for (const bad of [expired, forged, token({ ...AGENT, aud: "x" }), "abc.def.ghi", "not-a-jwt"]) {
    assert.equal((await call(bad)).status, 401);
  }
  assert.equal(agentApi.exitCode, null, "still running");
  assert.equal((await call(token(AGENT))).status, 200);
});

test("without IS settings the service starts and the agent route answers 503", async () => {
  const r = await call(token(AGENT), OPS_NO_IS_PORT);
  assert.equal(r.status, 503);
  assert.equal(r.body.error, "identity_provider_not_configured");
});

test("reconcile(): stores are restocked but never used as donors", () => {
  const inv = [
    {
      sku: "X",
      name: "X",
      locations: [
        { locationId: "ST-A", name: "Store", units: 30 },
        { locationId: "WH-B", name: "Warehouse", units: 1 },
      ],
    },
  ];
  const r = reconcile(inv, { lowStockThreshold: 2, targetStock: 5 });
  assert.equal(r.recommendations.length, 0);
  assert.equal(r.unresolved[0].unresolvedUnits, 4);
});

test("a missing IS certificate doesn't crash the service: /health says why", async () => {
  const port = 19106;
  await startNode(
    join(root, "services/src/include/server.js"),
    { AURORA_PORT: port, IS_BASE_URL: "https://localhost:9444", IS_CA_CERT_PATH: "./certs/missing.pem" },
    "listening"
  );
  const health = await (await fetch(`http://127.0.0.1:${port}/inventory-ops/health`)).json();
  assert.match(health.identityProvider, /IS certificate not found: .*certs\/missing\.pem/);
  assert.equal((await call(token(AGENT), port)).status, 503);
});

const PURCHASING_AGENT = { ...AGENT, scope: `${AGENT.scope} create_purchase_orders` };

// ---------------------------------------------------------------- restock runs (the AI agent decides)
const ops = (method, path, body, bearer) =>
  fetch(`http://127.0.0.1:${OPS_PORT}/inventory-ops${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
const tool = (name, body, claims = PURCHASING_AGENT) => ops("POST", `/api/agent/restock/${name}`, body, token(claims));

test("restock run: the API holds the line whatever the model decides", async () => {
  await fetch(`http://127.0.0.1:${RETAIL_PORT}/retail/admin/reset`, { method: "POST" });
  const run = (await ops("POST", "/runs", { requestedBy: "Mariana" })).body;
  assert.match(run.id, /^RUN-\d+$/);
  const runId = run.id;

  assert.equal((await tool("order", { runId, sku: "LAP-14", units: 10, reason: "x" })).body.error, "stock_check_required");
  const stock = await tool("stock", { runId, reason: "Reviso qué falta" });
  assert.equal(stock.status, 200);
  const bySku = Object.fromEntries(stock.body.shortages.map((s) => [s.sku, s]));
  assert.equal(bySku["LAP-14"].unitsShort, 10);
  assert.equal(bySku["LAP-14"].soldLast30Days, 21);
  assert.equal(bySku["HDP-NC"].unitsShort, 5);
  assert.equal(bySku["HDP-NC"].replacedBy.sku, "HDP-NC2");

  assert.equal((await tool("order", { runId, sku: "PHN-X", units: 3, reason: "x" })).body.error, "not_short");
  assert.equal((await tool("order", { runId, sku: "LAP-14", units: 21, reason: "x" })).body.error, "units_out_of_range");
  const lap = await tool("order", { runId, sku: "LAP-14", units: 12, reason: "Sells well: covers the shortage plus two" });
  assert.equal(lap.status, 202, "above the limit: accepted, waiting for a person");
  assert.equal(lap.body.order.status, "awaiting_approval");
  assert.equal((await tool("order", { runId, sku: "LAP-14", units: 3, reason: "x" })).body.error, "already_decided", "no splitting");

  const early = await tool("finish", { runId, summary: ["x"] });
  assert.equal(early.body.error, "undecided");
  assert.deepEqual(early.body.undecided, ["HDP-NC"]);
  assert.equal((await tool("skip", { runId, sku: "HDP-NC" })).body.error, "reason_required");
  assert.equal((await tool("skip", { runId, sku: "HDP-NC", reason: "Lo reemplaza HDP-NC2 en 21 días" })).status, 200);
  const done = await tool("finish", { runId, summary: ["Pedí 12 laptops; no pedí audífonos"] });
  assert.equal(done.body.status, "awaiting_approval");
  assert.equal((await tool("stock", { runId, reason: "x" })).body.error, "run_closed");

  // A person approves in Aurora Retail; the console API tells inventory-ops, and the run completes.
  const poId = lap.body.order.id;
  await fetch(`http://127.0.0.1:${RETAIL_PORT}/retail/purchase-orders/${poId}/approve`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approvedBy: "Mariana" }),
  });
  assert.equal((await ops("POST", `/purchase-orders/${poId}/approved`, { approvedBy: "Mariana" })).body.recorded, true);
  const after = (await ops("GET", `/runs/${runId}`)).body;
  assert.equal(after.status, "completed");
  assert.deepEqual(after.steps.map((s) => `${s.tool}:${s.outcome}`), ["stock:ok", "order:waiting", "skip:skipped", "finish:ok", "approval:ok"]);
  assert.equal(after.orders[0].approvedBy, "Mariana");
});

test("restock run: ordering needs create_purchase_orders, and the refusal is in the timeline", async () => {
  const runId = (await ops("POST", "/runs", { requestedBy: "Mariana" })).body.id;
  assert.equal((await tool("stock", { runId, reason: "x" }, AGENT)).status, 200);
  const refused = await tool("order", { runId, sku: "HDP-NC", units: 5, reason: "x" }, AGENT);
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.body.details.missingScopes, ["create_purchase_orders"]);
  const r = (await ops("GET", `/runs/${runId}`)).body;
  assert.equal(r.steps.at(-1).outcome, "denied");
  assert.equal((await tool("stock", { runId, reason: "x" }, { ...AGENT, aut: "APPLICATION_USER" })).status, 403, "people can't call the agent's tools");
});

test("random restock runs: each run has its own market and its own orders", async () => {
  const shortages = [];
  for (let i = 0; i < 2; i++) {
    const run = await ops("POST", "/runs", { random: true });
    assert.equal(run.status, 201);
    const stock = await tool("stock", { runId: run.body.id, reason: "test" });
    assert.equal(stock.status, 200);
    assert.ok(stock.body.shortages.length >= 1, "something is always short");
    for (const s of stock.body.shortages) assert.ok(s.unitsShort > 0 && s.soldLast30Days > 0);
    const first = stock.body.shortages[0];
    const order = await tool("order", { runId: run.body.id, sku: first.sku, units: first.unitsShort, reason: "test" });
    assert.ok([200, 202].includes(order.status));
    assert.ok(!order.body.order.existing, "a new market never reuses another run's order");
    shortages.push(stock.body.shortages);
  }
  const retailStock = await (await fetch(`http://127.0.0.1:${RETAIL_PORT}/retail/inventory/LAP-14`)).json();
  assert.equal(retailStock.locations.find((l) => l.locationId === "WH-DAL").units, 0, "Aurora Retail's own stock doesn't change");
});
