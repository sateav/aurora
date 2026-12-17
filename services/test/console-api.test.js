// Console API end to end: mock Choreo IAM (JWKS) + mock inventory agent + the console API.
// AURORA_NO_DOTENV keeps the developer's own .env out of the results.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONSOLE_PORT = 19205;
const BANK_PORT = 19202;
const RETAIL_PORT = 19201;
const SPA = "http://localhost:5173";

// ---- mock Choreo IAM (JWKS, userinfo, client credentials, SCIM2 Roles v2) and token signer
// userinfo answers with the token's own claims, unless a test changed that person's roles in "IS"
// (rolesInIs) or revoked the token (revoked). The Roles API answers from permsInIs, which tests change
// too: what the console API must notice without a new token.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "is", use: "sig", alg: "RS256" };
const rolesInIs = new Map();
const revoked = new Set();
let userinfoCalls = 0;
const DEFAULT_PERMS = {
  customers: ["get_customers"],
  financing: ["get_financing_options", "approve_financing", "get_credit_scores"],
  agents: ["run_agents", "get_purchase_orders", "approve_purchase_orders"],
  audit: ["get_audit_trail"],
  risk: ["run_credit_screening", "approve_bureau_check"],
};
const permsInIs = new Map(Object.entries(DEFAULT_PERMS));
const M2M = { id: "roles-reader", secret: "s3cret", token: "m2m-token" };
const is = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.url === "/oauth2/jwks") return res.end(JSON.stringify({ keys: [jwk] }));
  if (url.pathname === "/oauth2/token" && req.method === "POST") {
    const basic = Buffer.from(`${M2M.id}:${M2M.secret}`).toString("base64");
    if (req.headers.authorization !== `Basic ${basic}`) return res.writeHead(401).end(JSON.stringify({ error: "invalid_client" }));
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: M2M.token, expires_in: 3600 }));
  }
  if (url.pathname.startsWith("/scim2/v2/Roles")) {
    if (req.headers.authorization !== `Bearer ${M2M.token}`) return res.writeHead(401).end("{}");
    if (M2M.forbidden) return res.writeHead(403).end("{}"); // the M2M app lacks internal_role_mgt_view
    const id = url.pathname.split("/")[4];
    if (id) return res.writeHead(200).end(JSON.stringify({ id, displayName: id, permissions: (permsInIs.get(id) ?? []).map((value) => ({ value })) }));
    const name = (url.searchParams.get("filter") ?? "").replace(/^displayName eq /, "");
    const found = permsInIs.has(name) ? [{ id: name, displayName: name }] : [];
    return res.writeHead(200).end(JSON.stringify({ totalResults: found.length, Resources: found }));
  }
  if (url.pathname === "/scim2/Users") {
    // the people behind the IDs and masks in the audit log (test/fixtures/is-audit.log)
    if (req.headers.authorization !== `Bearer ${M2M.token}`) return res.writeHead(401).end("{}");
    if (M2M.usersForbidden) return res.writeHead(403).end("{}"); // no internal_user_mgt_view
    return res.writeHead(200).end(JSON.stringify({ Resources: USERS_IN_IS }));
  }
  if (req.url === "/oauth2/userinfo") {
    userinfoCalls++;
    const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (revoked.has(bearer)) return res.writeHead(401).end(JSON.stringify({ error: "invalid_token" }));
    const claims = JSON.parse(Buffer.from(bearer.split(".")[1], "base64url").toString());
    const live = rolesInIs.has(claims.sub) ? { sub: claims.sub, roles: rolesInIs.get(claims.sub) } : claims;
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(live));
  }
  res.writeHead(404).end();
});
const USERS_IN_IS = [
  { id: "11111111-1111-4111-8111-111111111111", userName: "PRIMARY/john", name: { givenName: "Carlos" } },
  { id: "22222222-2222-4222-8222-222222222222", userName: "jane", name: { givenName: "Mariana" } },
  { id: "33333333-3333-4333-8333-333333333333", userName: "admin" },
];
let IS;
const now = () => Math.floor(Date.now() / 1000);
function token(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const h = enc({ alg: "RS256", kid: "is" });
  const p = enc({ iss: `${IS}/oauth2/token`, aud: "spa-client-id", sub: "mariana", iat: now(), exp: now() + 600, ...claims });
  return `${h}.${p}.${sign("sha256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url")}`;
}
const USER = { username: "mariana", email: "mariana@aurora.mx", scope: "openid profile", groups: ["viewer"] };
// Roles are named after the console's sections: customers, financing, agents. "scope" is what the token
// carries; with the Roles API configured, the API goes by what the roles grant in IS instead.
const ALL_PERMS = Object.values(DEFAULT_PERMS).flat().join(" ");
const ADMIN = { ...USER, scope: `openid ${ALL_PERMS}`, "http://wso2.org/claims/role": "Agents,Financing,customers,viewer" };
const TELLER = { ...USER, sub: "luis", username: "luis", scope: "openid get_customers", roles: ["customers"] };

// ---- mock inventory agent
let agentCalls = [];
const agent = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c)).on("end", () => {
    agentCalls.push({ url: req.url, body: JSON.parse(raw || "{}"), auth: req.headers.authorization });
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, message: "Inventory reconciliation completed successfully." }));
  });
});

const children = [];
function startNode(env, script = "services/src/include/server.js") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, script)], {
      env: {
        ...process.env,
        AURORA_NO_DOTENV: "1",
        LIVE_ROLES_CACHE_MS: "0",
        RESTOCK_SCENARIO: "fixed",
        IS_ROLES_CLIENT_ID: M2M.id,
        IS_ROLES_CLIENT_SECRET: M2M.secret,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let out = "";
    const onData = (d) => (out += d) && out.includes("listening") && resolve(child);
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => reject(new Error(`console-api exited (${code}):\n${out}`)));
  });
}

let consoleApi;
before(async () => {
  await new Promise((r) => is.listen(0, "127.0.0.1", r));
  IS = `http://127.0.0.1:${is.address().port}`;
  await new Promise((r) => agent.listen(0, "127.0.0.1", r));
  await startNode({ AURORA_PORT: BANK_PORT });
  await startNode({ AURORA_PORT: RETAIL_PORT });
  consoleApi = await startNode({
    BANK_API_URL: `http://127.0.0.1:${BANK_PORT}/bank`,
    RETAIL_API_URL: `http://127.0.0.1:${RETAIL_PORT}/retail`,
    AURORA_PORT: CONSOLE_PORT,
    IS_BASE_URL: IS,
    TOKEN_AUDIENCE: "spa-client-id,agent-app-client-id",
    INVENTORY_AGENT_URL: `http://127.0.0.1:${agent.address().port}`,
  });
});
after(() => {
  for (const c of children) c.kill();
  is.close();
  agent.close();
});

const call = (method, path, bearer, { port = CONSOLE_PORT, origin, body, idToken } = {}) =>
  fetch(`http://127.0.0.1:${port}/console${path}`, {
    method,
    headers: {
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(idToken ? { "X-ID-Token": idToken } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, headers: r.headers, body: r.status === 204 ? null : await r.json() }));

test("GET /api/me: the response shape for any signed-in user", async () => {
  const { status, body } = await call("GET", "/api/me", token(USER));
  assert.equal(status, 200);
  assert.deepEqual(body.user, { sub: "mariana", username: "mariana", email: "mariana@aurora.mx" });
  assert.deepEqual(body.tokenMeta.scope, ["openid", "profile"]);
  assert.deepEqual(body.tokenMeta.roles, ["viewer"]);
  assert.equal((await call("GET", "/api/me", null)).status, 401);
});

test("CORS: the SPA's origin is allowed (preflight too), others aren't", async () => {
  const pre = await call("OPTIONS", "/api/me", null, { origin: SPA });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), SPA);
  assert.match(pre.headers.get("access-control-allow-headers"), /Authorization/);
  const ok = await call("GET", "/api/me", token(USER), { origin: SPA });
  assert.equal(ok.headers.get("access-control-allow-origin"), SPA);
  const evil = await call("GET", "/api/me", token(USER), { origin: "https://evil.example" });
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
});

test("expired and forged user tokens: 401, and the service stays up", async () => {
  for (const bad of [token({ ...ADMIN, exp: now() - 3600 }), token(ADMIN).slice(0, -5) + "AAAAA"]) {
    assert.equal((await call("GET", "/api/me", bad)).status, 401);
  }
  assert.equal(consoleApi.exitCode, null);
  assert.equal((await call("GET", "/api/me", token(USER))).status, 200);
});

test("customers: get_customers; the credit score only with get_credit_scores", async () => {
  assert.equal((await call("GET", "/api/customers/C-1001", token(USER))).status, 403);
  const teller = await call("GET", "/api/customers/c-1001", token(TELLER));
  assert.equal(teller.status, 200);
  assert.equal(teller.body.customer.name, "Emily Carter");
  assert.equal(teller.body.customer.creditScore, undefined);
  assert.ok(teller.body.accounts.every((a) => a.number.startsWith("••••")), "account numbers stay masked");
  const admin = await call("GET", "/api/customers/C-1001", token(ADMIN));
  assert.equal(admin.body.customer.creditScore, 712);
  assert.equal((await call("GET", "/api/customers/C-9999", token(TELLER))).status, 404);
});

test("financing: get_financing_options and approve_financing; customers alone can't", async () => {
  assert.equal((await call("POST", "/api/financing/eligibility", token(TELLER), { body: { customerId: "C-1001", amount: 1000 } })).status, 403);
  const elig = await call("POST", "/api/financing/eligibility", token(ADMIN), { body: { customerId: "C-1001", amount: 1000 } });
  assert.equal(elig.status, 200);
  assert.ok(elig.body.options.some((o) => o.months === 6 && o.approved));
  const tellerApproves = await call("POST", "/api/financing/plans", token(TELLER), { body: { customerId: "C-1001", amount: 1000, months: 6 } });
  assert.equal(tellerApproves.status, 403);
  const adminApproves = await call("POST", "/api/financing/plans", token(ADMIN), { body: { customerId: "C-1001", amount: 1000, months: 6 } });
  assert.equal(adminApproves.status, 201);
  assert.match(adminApproves.body.id, /^PLN-/);
});

test("step-up: with STEP_UP_ACR set, approving needs a token with that acr", async () => {
  const port = CONSOLE_PORT + 2;
  await startNode({ AURORA_PORT: port, IS_BASE_URL: IS, BANK_API_URL: `http://127.0.0.1:${BANK_PORT}/bank`, STEP_UP_ACR: "mfa" });
  const body = { customerId: "C-1001", amount: 500, months: 3 };
  const noMfa = await call("POST", "/api/financing/plans", token(ADMIN), { port, body });
  assert.equal(noMfa.status, 403);
  assert.equal(noMfa.body.error, "step_up_required");
  const mfa = await call("POST", "/api/financing/plans", token({ ...ADMIN, acr: "mfa" }), { port, body });
  assert.equal(mfa.status, 201);
  // IS lists the methods used in "amr": a second factor there counts too; the password alone doesn't.
  const pwdOnly = await call("POST", "/api/financing/plans", token({ ...ADMIN, amr: ["BasicAuthenticator"] }), { port, body: { ...body, customerId: "C-1002" } });
  assert.equal(pwdOnly.status, 403);
  const otp = await call("POST", "/api/financing/plans", token({ ...ADMIN, amr: ["BasicAuthenticator", "email-otp-authenticator"] }), { port, body: { ...body, customerId: "C-1002" } });
  assert.notEqual(otp.status, 403);
});

test("purchase orders: get_purchase_orders lists them, approve_purchase_orders and approve the ones above the agent's limit, with step-up", async () => {
  const port = CONSOLE_PORT + 3;
  await startNode({ AURORA_PORT: port, IS_BASE_URL: IS, RETAIL_API_URL: `http://127.0.0.1:${RETAIL_PORT}/retail`, STEP_UP_ACR: "mfa" });
  // What inventory-ops does for the agent: create an order that waits for approval.
  const created = await fetch(`http://127.0.0.1:${RETAIL_PORT}/retail/purchase-orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sku: "LAP-14", units: 10, unitCost: 770, status: "awaiting_approval", requestedBy: "agent" }),
  }).then((r) => r.json());

  assert.equal((await call("GET", "/api/purchase-orders", token(TELLER), { port })).status, 403);
  const list = await call("GET", "/api/purchase-orders", token(ADMIN), { port });
  assert.equal(list.status, 200);
  assert.ok(list.body.some((o) => o.id === created.id));

  const path = `/api/purchase-orders/${created.id}/approve`;
  assert.equal((await call("POST", path, token(TELLER), { port })).status, 403);
  const noMfa = await call("POST", path, token(ADMIN), { port });
  assert.equal(noMfa.status, 403);
  assert.equal(noMfa.body.error, "step_up_required");
  const ok = await call("POST", path, token({ ...ADMIN, acr: "mfa" }), { port });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, "submitted");
  assert.equal(ok.body.approvedBy, "mariana");
  assert.equal((await call("POST", path, token({ ...ADMIN, acr: "mfa" }), { port })).status, 409, "approved only once");
});

test("live roles: a role changed in IS applies on the next call, with the same token", async () => {
  const luis = token(TELLER); // issued with "customers"
  assert.equal((await call("GET", "/api/customers/C-1001", luis)).status, 200);
  let me = await call("GET", "/api/me", luis);
  assert.equal(me.body.rolesSource, "is");
  assert.equal(me.body.permissionsSource, "is");
  assert.deepEqual(me.body.sections, { customers: "get_customers", financing: "get_financing_options", agents: "run_agents", risk: "run_credit_screening" }, "the console names permissions from here");
  assert.equal(me.body.can.getCustomers, true);

  rolesInIs.set("luis", ["financing"]); // an admin moves Luis from customers to financing in IS
  const denied = await call("GET", "/api/customers/C-1001", luis);
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body.details.rolesNow, ["financing"]);
  assert.deepEqual(denied.body.details.missingScopes, ["get_customers"]);
  assert.equal((await call("POST", "/api/financing/eligibility", luis, { body: { customerId: "C-1001", amount: 500 } })).status, 200);
  me = await call("GET", "/api/me", luis);
  assert.equal(me.body.can.getCustomers, false);
  assert.equal(me.body.can.getFinancingOptions, true);
  assert.ok(me.body.tokenMeta.roles.includes("customers"), "the token itself still says customers");
  rolesInIs.delete("luis");
});

test("live roles: a token revoked in IS is refused at once", async () => {
  const t = token(ADMIN);
  assert.equal((await call("GET", "/api/me", t)).status, 200);
  revoked.add(t);
  const r = await call("GET", "/api/me", t);
  assert.equal(r.status, 401);
  assert.equal(r.body.error, "invalid_token");
  assert.match(r.body.error_description, /no longer accepts/);
});

test("live permissions: a permission removed from a role in IS applies on the next call", async () => {
  const luis = token(TELLER); // customers role, and get_customers in the token
  assert.equal((await call("GET", "/api/customers/C-1001", luis)).status, 200);
  permsInIs.set("customers", []); // an IS admin removes get_customers from the customers role
  const r = await call("GET", "/api/customers/C-1001", luis);
  assert.equal(r.status, 403);
  assert.deepEqual(r.body.details.missingScopes, ["get_customers"]);
  assert.ok(r.body.details.rolesNow.includes("customers"), "he still has the role");
  assert.equal(r.body.details.scopesSource, "is");
  const me = await call("GET", "/api/me", luis);
  assert.ok(me.body.tokenMeta.scope.includes("get_customers"), "the token itself still carries it");
  permsInIs.set("customers", DEFAULT_PERMS.customers); // given back: allowed again
  assert.equal((await call("GET", "/api/customers/C-1001", luis)).status, 200);
});

test("live permissions: without the roles app, permissions come from the token; a bad secret fails closed", async () => {
  const port = CONSOLE_PORT + 5;
  await startNode({ AURORA_PORT: port, IS_BASE_URL: IS, BANK_API_URL: `http://127.0.0.1:${BANK_PORT}/bank`, IS_ROLES_CLIENT_ID: "" });
  permsInIs.set("customers", []);
  const me = await call("GET", "/api/me", token(TELLER), { port });
  assert.equal(me.body.permissionsSource, "token");
  assert.equal((await call("GET", "/api/customers/C-1001", token(TELLER), { port })).status, 200, "the token's get_customers counts");
  permsInIs.set("customers", DEFAULT_PERMS.customers);

  const bad = CONSOLE_PORT + 6;
  await startNode({ AURORA_PORT: bad, IS_BASE_URL: IS, IS_ROLES_CLIENT_SECRET: "wrong" });
  const r = await call("GET", "/api/me", token(TELLER), { port: bad });
  assert.equal(r.status, 503);
  assert.match(r.body.message, /roles API login failed/);

  // Logged in, but not allowed to read roles (no internal_role_mgt_view): 503 that says what to fix.
  const noScope = CONSOLE_PORT + 7;
  M2M.forbidden = true;
  await startNode({ AURORA_PORT: noScope, IS_BASE_URL: IS });
  const forbidden = await call("GET", "/api/me", token(TELLER), { port: noScope });
  M2M.forbidden = false;
  assert.equal(forbidden.status, 503);
  assert.match(forbidden.body.message, /GET \/scim2\/v2\/Roles answered HTTP 403: .*SCIM2 Roles V2 API with internal_role_mgt_view/);
});

test("LIVE_ROLES=false: roles from the token only, no IS call per request", async () => {
  const port = CONSOLE_PORT + 4;
  await startNode({ AURORA_PORT: port, IS_BASE_URL: IS, BANK_API_URL: `http://127.0.0.1:${BANK_PORT}/bank`, LIVE_ROLES: "false" });
  rolesInIs.set("luis", []);
  const before = userinfoCalls;
  const r = await call("GET", "/api/customers/C-1001", token(TELLER), { port });
  assert.equal(r.status, 200, "the token's customers role still counts");
  assert.equal(userinfoCalls, before);
  assert.equal((await call("GET", "/api/me", token(TELLER), { port })).body.rolesSource, "token");
  rolesInIs.delete("luis");
});

test("step-up proven by the ID token, when IS leaves amr/acr out of the access token", async () => {
  const port = CONSOLE_PORT + 8;
  await startNode({ AURORA_PORT: port, IS_BASE_URL: IS, BANK_API_URL: `http://127.0.0.1:${BANK_PORT}/bank`, STEP_UP_ACR: "mfa" });
  const access = token({ ...ADMIN, jti: "step-up-test" }); // like IS 7.3: no amr, no acr in the access token
  const atHash = createHash("sha256").update(access).digest().subarray(0, 16).toString("base64url");
  const id = (claims) => token({ sub: "mariana", amr: ["BasicAuthenticator", "email-otp-authenticator"], auth_time: now(), at_hash: atHash, ...claims });
  const approve = (idToken, customerId) =>
    call("POST", "/api/financing/plans", access, { port, idToken, body: { customerId, amount: 500, months: 3 } });

  const none = await approve(undefined, "C-1003");
  assert.equal(none.status, 403);
  assert.equal(none.body.error, "step_up_required");

  const ok = await approve(id({}), "C-1003");
  assert.notEqual(ok.status, 403, JSON.stringify(ok.body));

  const cases = [
    [id({ amr: ["BasicAuthenticator"] }), /no second factor/],
    [id({ sub: "luis" }), /another person/],
    [id({ at_hash: "AAAAAAAAAAAAAAAAAAAAAA" }), /wasn't issued with this access token/],
    [id({ auth_time: now() - 3600 }), /older than 900 s/],
    [id({ exp: now() - 120 }), /ID token not accepted: token expired/],
    [id({}).replace(/\.[^.]+$/, ".c2lnbmF0dXJl"), /ID token not accepted: invalid signature/],
  ];
  for (const [idToken, why] of cases) {
    const r = await approve(idToken, "C-1004");
    assert.equal(r.status, 403, `should refuse: ${why}`);
    assert.match(r.body.details.idTokenProblem, why);
  }
});

test("audit trail: get_audit_trail; IS's audit log translated, with names from IS, and only newer events", async () => {
  const { copyFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const log = join(mkdtempSync(join(tmpdir(), "audit-")), "audit.log");
  copyFileSync(join(root, "services", "test", "fixtures", "is-audit.log"), log);
  const AUDITOR = { ...USER, sub: "jane", scope: "openid get_audit_trail", roles: ["audit"] };

  // Not configured: the route says so (the console then hides the tab's content)
  assert.deepEqual((await call("GET", "/api/audit-trail", token(AUDITOR))).body, { configured: false, events: [] });

  const port = CONSOLE_PORT + 9;
  await startNode({ AURORA_PORT: port, IS_BASE_URL: IS, IS_AUDIT_LOG: log });
  const denied = await call("GET", "/api/audit-trail", token(TELLER), { port });
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body.details.missingScopes, ["get_audit_trail"]);

  const r = await call("GET", "/api/audit-trail", token(AUDITOR), { port });
  assert.equal(r.status, 200);
  assert.equal(r.body.namesFromIs, true);
  const ev = r.body.events;
  assert.equal(ev.length, 18);
  const first = ev[0];
  assert.deepEqual([first.type, first.who.name, first.app, first.methods], ["login", "Carlos", "banco-aurora", ["password"]]);
  const failed = ev.find((e) => e.type === "login_failed" && e.app === "banco-aurora");
  assert.deepEqual([failed.who.name, failed.outcome], ["Carlos", "denied"], "the mask j**n is matched to john");
  const removed = ev.find((e) => e.type === "permissions_changed");
  assert.deepEqual([removed.by.name, removed.role, removed.removed], ["admin", "customers", ["get_customers"]]);
  assert.ok(ev.some((e) => e.type === "login" && e.who.name === "Mariana" && e.methods.includes("email_otp")));
  assert.equal(ev.find((e) => e.type === "session_ended").who.name, "Carlos");
  assert.deepEqual(ev.find((e) => e.type === "agent_login").who, { kind: "agent", name: "inventory-agent", masked: null });
  const out = ev.find((e) => e.type === "members_changed");
  assert.deepEqual([out.change, out.target, out.isGroup, out.users[0].name], ["removed", "individual", true, "Carlos"]);
  assert.ok(ev.every((e) => !("raw" in e) && !("trace" in e)), "raw lines never leave the API");

  const last = ev.at(-1).seq;
  const none = await call("GET", `/api/audit-trail?epoch=${r.body.epoch}&after=${last}`, token(AUDITOR), { port });
  assert.deepEqual(none.body.events, []);
  const stale = await call("GET", `/api/audit-trail?epoch=old&after=${last}`, token(AUDITOR), { port });
  assert.equal(stale.body.events.length, 18, "after a restart of the API, the console gets everything again");
});

test("audit trail without IS's user list: IS's masks stay (its privacy, not a failure)", async () => {
  const { copyFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const log = join(mkdtempSync(join(tmpdir(), "audit-")), "audit.log");
  copyFileSync(join(root, "services", "test", "fixtures", "is-audit.log"), log);
  M2M.usersForbidden = true;
  try {
    const port = CONSOLE_PORT + 10;
    await startNode({ AURORA_PORT: port, IS_BASE_URL: IS, IS_AUDIT_LOG: log });
    const r = await call("GET", "/api/audit-trail", token({ ...USER, roles: ["audit"] }), { port });
    assert.equal(r.status, 200);
    assert.equal(r.body.namesFromIs, false);
    const failed = r.body.events.find((e) => e.type === "login_failed" && e.app === "banco-aurora");
    assert.deepEqual(failed.who, { kind: "person", name: null, username: null, masked: "j**n" });
    assert.equal(r.body.events.find((e) => e.type === "permissions_changed").role, "customers", "role names still come from the Roles API");
  } finally {
    M2M.usersForbidden = false;
  }
});

test("credit screening: the agent screens, pauses for the bureau, and finishes after the manager's consent", async () => {
  const RISK_PORT = 19306 + 100;
  const riskAgentToken = () =>
    token({ sub: "risk-agent-01", aut: "AGENT", aud: "spa-client-id", scope: "get_customer_history verify_income query_credit_bureau", roles: ["risk-agent-role"], jti: String(Math.random()) });
  // A stand-in for the Ballerina risk agent: history, then the bureau; after consent, the bureau and a verdict.
  const calls = [];
  const riskAgent = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", async () => {
      const job = JSON.parse(raw || "{}");
      calls.push(job);
      const tool = (name, body = {}) =>
        fetch(`http://127.0.0.1:${RISK_PORT}/risk-ops/api/agent/risk/${name}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${riskAgentToken()}`, "Content-Type": "application/json" },
          body: JSON.stringify({ screeningId: job.screeningId, reason: "test", ...body }),
        }).then((r) => r.status);
      if (!job.resume) {
        await tool("history");
        await tool("bureau"); // 409: waits for consent
      } else {
        await tool("bureau");
        await tool("recommendation", { decision: "approve", reasons: ["clean bureau"] });
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => riskAgent.listen(0, "127.0.0.1", r));
  await startNode({ AURORA_PORT: RISK_PORT, BANK_API_URL: `http://127.0.0.1:${BANK_PORT}/bank`, IS_BASE_URL: IS, TOKEN_AUDIENCE: "spa-client-id" });
  const port = CONSOLE_PORT + 11;
  const env = { IS_BASE_URL: IS, RISK_OPS_API_URL: `http://127.0.0.1:${RISK_PORT}/risk-ops`, RISK_AGENT_URL: `http://127.0.0.1:${riskAgent.address().port}` };
  await startNode({ ...env, AURORA_PORT: port });
  const MANAGER = { ...USER, given_name: "Mariana", roles: ["risk"] };
  const until = async (id, status) => {
    for (let i = 0; i < 50; i++) {
      const r = await call("GET", `/api/screenings/${id}`, token(MANAGER), { port });
      if (r.body.status === status) return r.body;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error(`screening ${id} never reached ${status}`);
  };
  try {
    assert.equal((await call("POST", "/api/screenings", token(TELLER), { port, body: { customerId: "C-1003", amount: 25000 } })).status, 403);
    const started = await call("POST", "/api/screenings", token(MANAGER), { port, body: { customerId: "C-1003", amount: 25000 } });
    assert.equal(started.status, 202);
    assert.equal(started.body.requestedBy, "Mariana");
    const waiting = await until(started.body.id, "awaiting_consent");
    assert.deepEqual(waiting.steps.map((x) => [x.tool, x.outcome]), [["history", "ok"], ["bureau", "paused"]]);

    const consent = await call("POST", `/api/screenings/${started.body.id}/bureau-consent`, token(MANAGER), { port });
    assert.equal(consent.status, 202);
    const done = await until(started.body.id, "completed");
    assert.equal(done.consent.grantedBy, "Mariana");
    assert.equal(done.recommendation.decision, "approve");
    assert.deepEqual(calls.map((c) => c.resume), [false, true], "the agent is started, then resumed; never given Mariana's token");

    // With step-up enforced, consenting needs the second factor
    const strict = CONSOLE_PORT + 12;
    await startNode({ ...env, AURORA_PORT: strict, STEP_UP_ACR: "mfa" });
    const again = await call("POST", "/api/screenings", token(MANAGER), { port: strict, body: { customerId: "C-1002", amount: 35000 } });
    await until(again.body.id, "awaiting_consent");
    const noMfa = await call("POST", `/api/screenings/${again.body.id}/bureau-consent`, token(MANAGER), { port: strict });
    assert.equal(noMfa.status, 403);
    assert.equal(noMfa.body.error, "step_up_required");

    // Agent down: the screening says so instead of spinning forever
    const down = CONSOLE_PORT + 13;
    await startNode({ ...env, AURORA_PORT: down, RISK_AGENT_URL: "http://127.0.0.1:19298" });
    const lost = await call("POST", "/api/screenings", token(MANAGER), { port: down, body: { customerId: "C-1001", amount: 1000 } });
    const failed = await until(lost.body.id, "failed");
    assert.match(failed.error, /isn't reachable at http:\/\/127\.0\.0\.1:19298\/screen/);
  } finally {
    riskAgent.close();
  }
});

test("restock run: the agent orders above its limit, the manager approves with a second factor, the run completes", async () => {
  const OPS_PORT = 19306 + 110;
  const agentToken = () =>
    token({ sub: "inventory-agent-01", aut: "AGENT", aud: "spa-client-id", scope: "reconcile_inventory create_purchase_orders", roles: ["inventory-agent"], jti: String(Math.random()) });
  // A stand-in for the Ballerina inventory agent: the stock, an order for the laptops, skip the headphones, finish.
  const calls = [];
  const agent = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", async () => {
      const job = JSON.parse(raw || "{}");
      calls.push({ path: req.url, ...job });
      const tool = (name, body = {}) =>
        fetch(`http://127.0.0.1:${OPS_PORT}/inventory-ops/api/agent/restock/${name}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${agentToken()}`, "Content-Type": "application/json" },
          body: JSON.stringify({ runId: job.runId, reason: "test", ...body }),
        }).then((r) => r.status);
      await tool("stock");
      await tool("order", { sku: "LAP-14", units: 10 });
      await tool("skip", { sku: "HDP-NC" });
      await tool("finish", { summary: ["done"] });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => agent.listen(0, "127.0.0.1", r));
  await fetch(`http://127.0.0.1:${RETAIL_PORT}/retail/admin/reset`, { method: "POST" });
  const retailUrl = `http://127.0.0.1:${RETAIL_PORT}/retail`;
  await startNode({ AURORA_PORT: OPS_PORT, RETAIL_API_URL: retailUrl, IS_BASE_URL: IS, TOKEN_AUDIENCE: "spa-client-id" });
  const port = CONSOLE_PORT + 14;
  await startNode({
    IS_BASE_URL: IS, AURORA_PORT: port, STEP_UP_ACR: "mfa", RETAIL_API_URL: retailUrl,
    INVENTORY_OPS_API_URL: `http://127.0.0.1:${OPS_PORT}/inventory-ops`, INVENTORY_AGENT_URL: `http://127.0.0.1:${agent.address().port}`,
  });
  const MANAGER = { ...USER, given_name: "Mariana", roles: ["agents"] };
  const until = async (id, status) => {
    for (let i = 0; i < 50; i++) {
      const r = await call("GET", `/api/restock-runs/${id}`, token(MANAGER), { port });
      if (r.body.status === status) return r.body;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error(`run ${id} never reached ${status}`);
  };
  try {
    assert.equal((await call("POST", "/api/restock-runs", token(TELLER), { port })).status, 403);
    const started = await call("POST", "/api/restock-runs", token(MANAGER), { port });
    assert.equal(started.status, 202);
    assert.equal(started.body.requestedBy, "Mariana");
    const waiting = await until(started.body.id, "awaiting_approval");
    const po = waiting.orders[0];
    assert.equal(po.status, "awaiting_approval");
    assert.deepEqual(calls.map((c) => c.path), ["/restock"], "the agent is started with the run ID only, never Mariana's token");

    const noMfa = await call("POST", `/api/purchase-orders/${po.id}/approve`, token(MANAGER), { port });
    assert.equal(noMfa.body.error, "step_up_required");
    const ok = await call("POST", `/api/purchase-orders/${po.id}/approve`, token({ ...MANAGER, acr: "mfa" }), { port });
    assert.equal(ok.status, 200);
    const done = await until(started.body.id, "completed");
    assert.equal(done.steps.at(-1).tool, "approval");
    assert.equal(done.orders[0].approvedBy, "Mariana");
  } finally {
    agent.close();
  }
});
