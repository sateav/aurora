// Unit tests for auth.js: a mock IS signs real RS256 JWTs and serves its JWKS.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { JwtValidator, TokenError } from "../src/include/auth.js";

let keys = [mkKey("key-1")];
let jwksHits = 0;
function mkKey(kid) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" } };
}

let BASE;
const now = () => Math.floor(Date.now() / 1000);
function jwt(claims = {}, { key = keys[0], iss = `${BASE}/oauth2/token` } = {}) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const h = enc({ alg: "RS256", kid: key.kid });
  const p = enc({ iss, sub: "agent-7c1f", aud: "agent-app", scope: "openid orders:read", exp: now() + 3600, iat: now(), ...claims });
  return `${h}.${p}.${sign("sha256", Buffer.from(`${h}.${p}`), key.privateKey).toString("base64url")}`;
}
function jwksHandler(req, res) {
  if (req.url !== "/oauth2/jwks") return res.writeHead(404).end();
  jwksHits++;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ keys: keys.map((k) => k.jwk) }));
}

const server = http.createServer(jwksHandler);
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  BASE = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const v = (env = {}) => JwtValidator.fromEnv({ IS_BASE_URL: BASE, TOKEN_AUDIENCE: "agent-app", ...env });

test("valid JWT returns its claims", async () => {
  assert.equal((await v().validate(jwt(), { scopes: ["orders:read"] })).sub, "agent-7c1f");
});

test("401: tampered, expired, wrong issuer, wrong audience, not a JWT", async () => {
  const val = v();
  const [h, , s] = jwt().split(".");
  const tampered = `${h}.${Buffer.from(JSON.stringify({ sub: "admin" })).toString("base64url")}.${s}`;
  const cases = [
    [tampered, /invalid signature/],
    [jwt({ exp: now() - 3600 }), /expired/],
    [jwt({}, { iss: "https://evil.example/oauth2/token" }), /unexpected issuer/],
    [jwt({ aud: "other-app" }), /audience/],
    ["abc.def.ghi", /malformed JWT/],
    ["opaque-token", /not a JWT/],
  ];
  for (const [token, msg] of cases) {
    await assert.rejects(val.validate(token), (e) => e instanceof TokenError && e.status === 401 && msg.test(e.message));
  }
});

test("403 with details: not an agent, missing role, missing scope", async () => {
  const val = v();
  const opts = { agentOnly: true, roles: ["inventory-agent"], scopes: ["agent_inventory_read", "agent_inventory_write"] };
  const agent = { aut: "AGENT", scope: "agent_inventory_read agent_inventory_write", "http://wso2.org/claims/role": "Inventory-Agent,other" };
  assert.equal((await val.validate(jwt(agent), opts)).aut, "AGENT", "IS role claim as comma string, any case");
  assert.ok(await val.validate(jwt({ ...agent, "http://wso2.org/claims/role": undefined, groups: ["inventory-agent"] }), opts));
  assert.ok(await val.validate(jwt({ ...agent, groups: ["staff"] }), opts), "groups present doesn't hide the role claim");

  const reject = (claims, re) =>
    assert.rejects(val.validate(jwt(claims), opts), (e) => e.status === 403 && re.test(e.message) && Boolean(e.details));
  await reject({ ...agent, aut: "APPLICATION_USER" }, /only AI agent tokens/);
  await reject({ ...agent, "http://wso2.org/claims/role": "viewer" }, /none of the required role/);
  await reject({ ...agent, scope: "agent_inventory_read" }, /lacks required scope.*agent_inventory_write/);
});

test("JWKS is cached, and a rotated key is picked up", async () => {
  const val = v();
  jwksHits = 0;
  for (let i = 0; i < 10; i++) await val.validate(jwt());
  assert.equal(jwksHits, 1, "10 validations, 1 JWKS download");
  keys = [mkKey("key-2"), ...keys];
  const rotated = jwt({}, { key: keys[0] });
  await assert.rejects(val.validate(rotated), /no matching signing key/, "no refetch storm within 30 s");
  assert.equal((await v().validate(rotated)).sub, "agent-7c1f", "a later fetch finds the new key");
});

test("middleware: an error in the route handler isn't reported as a token problem", async () => {
  const req = { headers: { authorization: `Bearer ${jwt()}` } };
  const res = { status() { throw new Error("middleware must not answer"); }, setHeader() {} };
  await assert.rejects(v().middleware()(req, res, () => { throw new Error("handler bug"); }), /handler bug/);
});

// The original problem: IS on HTTPS with a self-signed cert that says CN=localhost.
test("TLS: self-signed IS cert rejected by default, trusted with IS_CA_CERT_PATH", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "is-tls-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  } catch {
    return t.skip("openssl not available");
  }
  const tls = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, jwksHandler);
  await new Promise((r) => tls.listen(0, "127.0.0.1", r));
  const httpsBase = `https://127.0.0.1:${tls.address().port}`;
  const token = jwt({}, { iss: `${httpsBase}/oauth2/token` });
  const env = { IS_BASE_URL: httpsBase, TOKEN_AUDIENCE: "agent-app" };
  try {
    await assert.rejects(JwtValidator.fromEnv(env).validate(token), /self-signed certificate/);
    await assert.rejects(
      JwtValidator.fromEnv({ ...env, IS_CA_CERT_PATH: join(dir, "c.pem") }).validate(token),
      /does not match|altnames/,
      "trusted cert, but it says localhost and we called 127.0.0.1"
    );
    const ok = JwtValidator.fromEnv({ ...env, IS_CA_CERT_PATH: join(dir, "c.pem"), IS_TLS_VERIFY_HOSTNAME: "false" });
    assert.equal((await ok.validate(token)).sub, "agent-7c1f");
  } finally {
    tls.close();
  }
});
