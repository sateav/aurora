// Risk operations API end to end: bank mock (in memory) + mock Choreo IAM (JWKS) + risk-ops.
// The risk agent's permissions per tool, the bureau's consent gate, and the screening timeline.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BANK_PORT = 19302;
const RISK_PORT = 19306;
const API = `http://127.0.0.1:${RISK_PORT}/risk-ops`;

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "is-key", use: "sig", alg: "RS256" };
const is = http.createServer((req, res) => (req.url === "/oauth2/jwks" ? res.end(JSON.stringify({ keys: [jwk] })) : res.writeHead(404).end()));
let IS;
const now = () => Math.floor(Date.now() / 1000);
let jti = 0;
function token(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const h = enc({ alg: "RS256", kid: "is-key" });
  const p = enc({ iss: `${IS}/oauth2/token`, aud: "risk-agent-app", sub: "risk-agent-01", iat: now(), exp: now() + 600, jti: `t${++jti}`, ...claims });
  return `${h}.${p}.${sign("sha256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url")}`;
}
const ALL = "get_customer_history verify_income query_credit_bureau";
const RISK_AGENT = { aut: "AGENT", scope: ALL, roles: ["risk-agent-role"] };

const children = [];
function startNode(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, script)], { env: { ...process.env, AURORA_NO_DOTENV: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let out = "";
    const onData = (d) => (out += d) && out.includes("listening") && resolve(child);
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => reject(new Error(`${script} exited (${code}):\n${out}`)));
  });
}
before(async () => {
  await new Promise((r) => is.listen(0, "127.0.0.1", r));
  IS = `http://127.0.0.1:${is.address().port}`;
  await startNode("services/src/include/server.js", { AURORA_PORT: BANK_PORT });
  await startNode("services/src/include/server.js", { AURORA_PORT: RISK_PORT, BANK_API_URL: `http://127.0.0.1:${BANK_PORT}/bank`, IS_BASE_URL: IS, TOKEN_AUDIENCE: "risk-agent-app" });
});
after(() => {
  for (const c of children) c.kill();
  is.close();
});

const call = (method, path, { bearer, body } = {}) =>
  fetch(`${API}${path}`, {
    method,
    headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
const screen = async (customerId, amount) => (await call("POST", "/screenings", { body: { customerId, amount, requestedBy: "Mariana" } })).body;
const agent = (tool, screeningId, claims = RISK_AGENT, extra = {}) =>
  call("POST", `/api/agent/risk/${tool}`, { bearer: token(claims), body: { screeningId, reason: `test: ${tool}`, ...extra } });

test("a new customer: history, then the bureau waits for a manager's consent, then the recommendation", async () => {
  const s = await screen("C-1003", 1400);
  assert.equal(s.status, "running");
  assert.equal(s.customerName, "Sophia Bennett");

  const h = await agent("history", s.id);
  assert.equal(h.status, 200);
  assert.equal(h.body.result.customerSinceMonths, 3);

  const paused = await agent("bureau", s.id);
  assert.equal(paused.status, 409);
  assert.equal(paused.body.error, "consent_required");
  assert.equal((await call("GET", `/screenings/${s.id}`)).body.status, "awaiting_consent");
  assert.equal((await agent("recommendation", s.id, RISK_AGENT, { decision: "approve" })).body.error, "consent_pending", "no verdict while the bureau waits");

  const consent = await call("POST", `/screenings/${s.id}/consent`, { body: { grantedBy: "Mariana" } });
  assert.equal(consent.body.status, "running");
  assert.equal((await call("POST", `/screenings/${s.id}/consent`, { body: { grantedBy: "Mariana" } })).status, 409, "consent is given once");

  const b = await agent("bureau", s.id);
  assert.equal(b.status, 200);
  assert.equal(b.body.result.score, 731);
  assert.equal(b.body.result.consentBy, "Mariana");

  const rec = await agent("recommendation", s.id, RISK_AGENT, { decision: "approve", reasons: ["Clean bureau report", "Income verified"] });
  assert.equal(rec.status, 200);
  const done = (await call("GET", `/screenings/${s.id}`)).body;
  assert.equal(done.status, "completed");
  assert.deepEqual(done.steps.map((x) => [x.tool, x.outcome]), [["history", "ok"], ["bureau", "paused"], ["bureau", "ok"], ["recommendation", "ok"]]);
  assert.equal(done.steps[0].reason, "test: history", "the agent's own words are kept");
  assert.equal(done.agent.sub, "risk-agent-01");
  assert.equal((await agent("history", s.id)).status, 409, "a closed screening takes no more calls");
});

test("each tool is its own permission: a refusal is recorded in the timeline", async () => {
  const s = await screen("C-1004", 12000);
  const noIncome = { ...RISK_AGENT, scope: "get_customer_history query_credit_bureau" };
  const r = await agent("income", s.id, noIncome);
  assert.equal(r.status, 403);
  assert.deepEqual(r.body.details.missingScopes, ["verify_income"]);
  const steps = (await call("GET", `/screenings/${s.id}`)).body.steps;
  assert.deepEqual([steps[0].tool, steps[0].outcome, steps[0].scope], ["income", "denied", "verify_income"]);
  const ok = await agent("income", s.id);
  assert.equal(ok.body.result.verifiedMonthlyIncome, 3650);
  assert.equal(ok.body.result.differencePercent, 4);
});

test("only the risk agent: a person's token or another agent is refused", async () => {
  const s = await screen("C-1001", 1000);
  assert.equal((await agent("history", s.id, { scope: ALL, roles: ["risk-agent-role"] })).status, 403, "not an agent token (aut)");
  assert.equal((await agent("history", s.id, { aut: "AGENT", scope: ALL, roles: ["inventory-agent"] })).status, 403, "wrong agent");
  assert.equal((await call("POST", "/api/agent/risk/history", { body: { screeningId: s.id } })).status, 401);
});

test("a repeated check returns the same result without a new step; a verdict needs the history first", async () => {
  const s = await screen("C-1001", 1000);
  assert.equal((await agent("recommendation", s.id, RISK_AGENT, { decision: "approve" })).body.error, "history_required");
  const first = await agent("history", s.id);
  const again = await agent("history", s.id);
  assert.equal(again.body.repeated, true);
  assert.deepEqual(again.body.result, first.body.result);
  assert.equal(first.body.result.amountToMonthlyIncome, 0.2);
  assert.equal((await call("GET", `/screenings/${s.id}`)).body.steps.length, 1);
  assert.equal((await agent("recommendation", s.id, RISK_AGENT, { decision: "maybe" })).status, 400);
});

test("bad input: unknown screening, unknown customer", async () => {
  assert.equal((await agent("history", "SCR-0")).status, 404);
  assert.equal((await call("POST", "/screenings", { body: { customerId: "C-9999", amount: 10 } })).status, 404);
  assert.equal((await call("POST", "/screenings", { body: { customerId: "C-1001" } })).status, 400);
});

test("calls that arrive together lose nothing: each one's step is in the timeline", async () => {
  const s = await screen("C-1002", 2000);
  const results = await Promise.all([agent("history", s.id), agent("income", s.id), agent("bureau", s.id), call("GET", `/screenings/${s.id}`)]);
  assert.deepEqual(results.slice(0, 3).map((r) => r.status), [200, 200, 409]);
  const after = (await call("GET", `/screenings/${s.id}`)).body;
  assert.deepEqual(after.steps.map((x) => x.tool).sort(), ["bureau", "history", "income"]);
  assert.equal(after.status, "awaiting_consent");
});

test("reset clears the screenings and numbering starts again", async () => {
  await screen("C-1001", 1000);
  assert.equal((await call("POST", "/admin/reset")).body.status, "reset");
  assert.deepEqual((await call("GET", "/screenings")).body, []);
  assert.equal((await screen("C-1001", 1000)).id, "SCR-2001");
});
