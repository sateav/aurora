// The agents' room end to end, in one Aurora process + a mock Choreo IAM (JWKS): agents speak with their own
// token, the risk agent opens a supplier KYB with BOTH tokens (its own and the asking agent's), and inventory-ops
// refuses any order to a new supplier without a verified KYB. Each check leaves a note in the room.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = 19406;
const BASE = `http://127.0.0.1:${PORT}`;

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "is-key", use: "sig", alg: "RS256" };
const is = http.createServer((req, res) => (req.url === "/oauth2/jwks" ? res.end(JSON.stringify({ keys: [jwk] })) : res.writeHead(404).end()));
let IS;
const now = () => Math.floor(Date.now() / 1000);
let jti = 0;
function token(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const h = enc({ alg: "RS256", kid: "is-key" });
  const p = enc({ iss: `${IS}/oauth2/token`, aud: "agents", iat: now(), exp: now() + 600, jti: `t${++jti}`, ...claims });
  return `${h}.${p}.${sign("sha256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url")}`;
}
const INVENTORY = { sub: "inventory-agent-01", aut: "AGENT", roles: ["inventory-agent"], scope: "reconcile_inventory create_purchase_orders request_supplier_kyb" };
const RISK = { sub: "risk-agent-01", aut: "AGENT", roles: ["risk-agent-role"], scope: "get_customer_history verify_income query_credit_bureau verify_supplier" };

let child;
before(async () => {
  await new Promise((r) => is.listen(0, "127.0.0.1", r));
  IS = `http://127.0.0.1:${is.address().port}`;
  child = spawn(process.execPath, [join(root, "services/src/include/server.js")], {
    env: { ...process.env, AURORA_NO_DOTENV: "1", AURORA_PORT: String(PORT), IS_BASE_URL: IS, TOKEN_AUDIENCE: "agents" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let out = "";
    const onData = (d) => (out += d) && out.includes("listening") && resolve();
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => reject(new Error(`exited (${code}):\n${out}`)));
  });
});
after(() => {
  child?.kill();
  is.close();
});

const call = (method, path, { bearer, body, headers = {} } = {}) =>
  fetch(`${BASE}${path}`, {
    method,
    headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
const settle = () => new Promise((r) => setTimeout(r, 200)); // notes are fire-and-forget
const room = async () => (await call("POST", "/chat/rooms", { body: { createdBy: "Mariana" } })).body.id;
const notes = async (id) => (await call("GET", `/chat/rooms/${id}`)).body.entries.filter((e) => e.type === "note");

test("an agent speaks in the room under its role's name; a token without an agent role can't speak", async () => {
  const id = await room();
  const said = await call("POST", `/chat/api/agent/rooms/${id}/messages`, { bearer: token(INVENTORY), body: { text: "Hola" } });
  assert.equal(said.status, 201);
  assert.deepEqual([said.body.from.kind, said.body.from.name], ["agent", "inventory"]);
  const person = await call("POST", `/chat/api/agent/rooms/${id}/messages`, { bearer: token({ sub: "mariana", roles: ["manager"] }), body: { text: "Soy un agente" } });
  assert.equal(person.status, 403, "only agent tokens");
  const otherAgent = await call("POST", `/chat/api/agent/rooms/${id}/messages`, { bearer: token({ ...INVENTORY, roles: ["some-other-agent"] }), body: { text: "x" } });
  assert.equal(otherAgent.status, 403, "only the agents the room knows");
});

test("a supplier KYB needs the asking agent's token, with request_supplier_kyb", async () => {
  const id = await room();
  const ask = { supplierId: "SUP-MIDWEST", legalName: "Midwest Tech Wholesale Inc.", taxId: "41-2290318", roomId: id };
  const anonymous = await call("POST", "/risk-ops/api/agent/risk/kyb-requests", { bearer: token(RISK), body: ask });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.error, "caller_token_required");

  const weak = await call("POST", "/risk-ops/api/agent/risk/kyb-requests", {
    bearer: token(RISK), body: ask, headers: { "X-Requested-By": token({ ...INVENTORY, scope: "reconcile_inventory" }) },
  });
  assert.equal(weak.status, 403);
  assert.equal(weak.body.error, "caller_not_allowed");
  assert.equal(weak.body.asker, "inventory");
  assert.equal((await call("GET", `/risk-ops/kyb/${weak.body.kybId}`)).body.status, "refused", "the refusal is recorded");

  const notRisk = await call("POST", "/risk-ops/api/agent/risk/kyb-requests", { bearer: token(INVENTORY), body: ask, headers: { "X-Requested-By": token(INVENTORY) } });
  assert.equal(notRisk.status, 403, "only the risk agent opens KYB requests");

  await settle();
  const n = await notes(id);
  assert.ok(n.some((x) => x.verdict === "denied" && x.permission === "request_supplier_kyb" && x.asks === "risk" && x.onBehalfOf === "Mariana"));
});

test("a supplier on the OFAC sanctions list can't be verified; orders follow the KYB", async () => {
  const id = await room();
  const open = (supplierId, legalName, taxId) =>
    call("POST", "/risk-ops/api/agent/risk/kyb-requests", { bearer: token(RISK), body: { supplierId, legalName, taxId, roomId: id }, headers: { "X-Requested-By": token(INVENTORY) } });

  // No KYB yet: inventory-ops refuses the order, whatever the agent decided
  const early = await call("POST", "/inventory-ops/api/agent/sourcing/order", { bearer: token(INVENTORY), body: { roomId: id, supplierId: "SUP-PACIFIC", sku: "LAP-14", units: 10 } });
  assert.equal(early.status, 409);
  assert.equal(early.body.error, "kyb_required");

  const pacific = await open("SUP-PACIFIC", "Pacific Rapid Imports LLC", "88-1049372");
  assert.equal(pacific.status, 201);
  assert.equal(pacific.body.requestedBy.agent, "inventory");
  const decide = (kybId, decision) => call("POST", "/risk-ops/api/agent/risk/kyb/decision", { bearer: token(RISK), body: { kybId, decision, reasons: ["test"] } });
  assert.equal((await decide(pacific.body.kybId, "verified")).body.error, "check_required", "no decision before the check");
  const check = await call("POST", "/risk-ops/api/agent/risk/kyb/check", { bearer: token(RISK), body: { kybId: pacific.body.kybId, reason: "test" } });
  assert.equal(check.status, 200);
  assert.ok(check.body.result.blocking.some((b) => b.includes("OFAC")));
  assert.equal((await decide(pacific.body.kybId, "verified")).body.error, "kyb_blocking_findings", "the API, not the model, has the last word");
  assert.equal((await decide(pacific.body.kybId, "rejected")).status, 200);
  const refused = await call("POST", "/inventory-ops/api/agent/sourcing/order", { bearer: token(INVENTORY), body: { roomId: id, supplierId: "SUP-PACIFIC", sku: "LAP-14", units: 10 } });
  assert.equal(refused.body.error, "kyb_rejected");

  const midwest = await open("SUP-MIDWEST", "Midwest Tech Wholesale Inc.", "41-2290318");
  await call("POST", "/risk-ops/api/agent/risk/kyb/check", { bearer: token(RISK), body: { kybId: midwest.body.kybId, reason: "test" } });
  assert.equal((await decide(midwest.body.kybId, "verified")).status, 200);
  assert.equal((await call("GET", "/risk-ops/kyb?supplierId=SUP-MIDWEST")).body.decision, "verified");

  const suppliers = await call("POST", "/inventory-ops/api/agent/sourcing/suppliers", { bearer: token(INVENTORY), body: { roomId: id, sku: "LAP-14" } });
  assert.deepEqual(Object.fromEntries(suppliers.body.suppliers.map((x) => [x.supplierId, x.kyb])), { "SUP-CENTRAL": "not_needed", "SUP-PACIFIC": "rejected", "SUP-MIDWEST": "verified" });

  const order = await call("POST", "/inventory-ops/api/agent/sourcing/order", { bearer: token(INVENTORY), body: { roomId: id, supplierId: "SUP-MIDWEST", sku: "LAP-14", units: 10, reason: "test" } });
  assert.equal(order.status, 202, "$7,700 is above the $5,000 limit");
  assert.deepEqual([order.body.order.total, order.body.order.supplierId, order.body.order.roomId], [7700, "SUP-MIDWEST", id]);

  const noPerm = await call("POST", "/inventory-ops/api/agent/sourcing/order", { bearer: token({ ...INVENTORY, scope: "reconcile_inventory" }), body: { roomId: id, supplierId: "SUP-MIDWEST", sku: "LAP-14", units: 1 } });
  assert.equal(noPerm.status, 403);

  await settle();
  const n = await notes(id);
  const card = n.find((x) => x.card?.poId === order.body.order.id);
  assert.equal(card?.verdict, "waiting");
  assert.ok(n.some((x) => x.verdict === "denied" && x.permission === "create_purchase_orders"));
});
