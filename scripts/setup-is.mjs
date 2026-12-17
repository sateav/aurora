// Sets up a fresh Choreo IAM (IS 7.3) for Aurora, and writes the results into .env and agents/Config.toml.
// Safe to run again: it reuses what already exists.
//
//   node scripts/setup-is.mjs
//
// Optional: IS_URL (https://localhost:9443), IS_ADMIN_USER / IS_ADMIN_PASSWORD (admin / admin),
// IS_HOME (to point IS_AUDIT_LOG at <IS_HOME>/repository/logs/audit.log), DEMO_PASSWORD (the demo users' password).
import https from "node:https";
import tls from "node:tls";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// IS's folder, for its audit log: IS_HOME, or the folder of the IS running on this machine.
function runningIsHome() {
  try {
    const m = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" }).match(/-Dcarbon\.home=("?)([^"\s]+)\1/);
    return m && existsSync(join(m[2], "bin/wso2server.sh")) ? m[2] : null;
  } catch {
    return null;
  }
}
if (process.env.IS_HOME && !existsSync(join(process.env.IS_HOME, "bin/wso2server.sh"))) {
  console.error(`IS_HOME is ${process.env.IS_HOME}, but there's no bin/wso2server.sh there. Set it to the folder where you unzipped IS.`);
  process.exit(1);
}
const isHome = process.env.IS_HOME || runningIsHome();
const IS = new URL(process.env.IS_URL || "https://localhost:9443");
const ADMIN = `${process.env.IS_ADMIN_USER || "admin"}:${process.env.IS_ADMIN_PASSWORD || "admin"}`;
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || "Aurora-Demo-2026!";
const WEB = "http://localhost:5173";

const CONSOLE_SCOPES = [
  "get_customers", "get_credit_scores", "get_financing_options", "approve_financing", "run_agents",
  "get_purchase_orders", "approve_purchase_orders", "get_audit_trail", "run_credit_screening", "approve_bureau_check",
];
const CONSOLE_ROLES = {
  customers: ["get_customers"],
  financing: ["get_financing_options", "approve_financing", "get_credit_scores"],
  agents: ["run_agents", "get_purchase_orders", "approve_purchase_orders"],
  audit: ["get_audit_trail"],
  risk: ["run_credit_screening", "approve_bureau_check"],
};
const USERS = [
  { userName: "carlos", given: "Carlos", family: "Reyes", roles: ["customers"] },
  { userName: "mariana", given: "Mariana", family: "Lopez", roles: Object.keys(CONSOLE_ROLES) },
  { userName: "luis", given: "Luis", family: "Garza", roles: [], admin: true },
];
const AGENTS = [
  {
    key: "inventory", name: "inventory-agent", role: "inventory-agent", redirect: "http://localhost:9003/agent/callback",
    api: { name: "Aurora inventory API", identifier: "https://aurora-inventory-api" },
    scopes: ["reconcile_inventory", "create_purchase_orders", "request_supplier_kyb"],
  },
  {
    key: "risk", name: "risk-agent", role: "risk-agent-role", redirect: "http://localhost:9011/agent/callback",
    api: { name: "Aurora risk API", identifier: "https://aurora-risk-api" },
    scopes: ["get_customer_history", "verify_income", "query_credit_bureau", "verify_supplier"],
  },
];
const STEP_UP_SCRIPT = `var stepUpAcr = "mfa";
var onLoginRequest = function (context) {
    var selectedAcr = selectAcrFrom(context, [stepUpAcr]);
    context.selectedAcr = selectedAcr;
    executeStep(1);
    if (selectedAcr === stepUpAcr) {
        executeStep(2);
    }
};
`;

// ---------- HTTP against IS, trusting its own certificate ----------

let ca;
function fetchCertificate() {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: IS.hostname, port: Number(IS.port || 443), servername: IS.hostname, rejectUnauthorized: false }, () => {
      const raw = socket.getPeerCertificate(true).raw;
      socket.end();
      resolve(`-----BEGIN CERTIFICATE-----\n${raw.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`);
    });
    socket.on("error", reject);
  });
}

function call(method, path, body, { contentType = "application/json", auth = `Basic ${Buffer.from(ADMIN).toString("base64")}` } = {}) {
  const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(path, IS), {
      method, ca, checkServerIdentity: () => undefined,
      headers: { Authorization: auth, Accept: "application/json", ...(data ? { "Content-Type": contentType, "Content-Length": Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        const json = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
        if (res.statusCode >= 400) reject(new Error(`${method} ${path}: HTTP ${res.statusCode} ${typeof json === "string" ? json : JSON.stringify(json)}`));
        else resolve({ status: res.statusCode, headers: res.headers, body: json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
const scim = (method, path, body) => call(method, path, body, { contentType: "application/scim+json" });
const q = (v) => encodeURIComponent(v);

// ---------- find or create ----------

async function apiResource({ name, identifier }, scopes) {
  const found = (await call("GET", `/api/server/v1/api-resources?filter=identifier+eq+${q(identifier)}`)).body.apiResources?.[0];
  if (!found) {
    const created = (await call("POST", "/api/server/v1/api-resources", {
      name, identifier, requiresAuthorization: true, scopes: scopes.map((s) => ({ name: s, displayName: s.replaceAll("_", " ") })),
    })).body;
    console.log(`  created API resource ${identifier}`);
    return created.id;
  }
  const existing = (await call("GET", `/api/server/v1/api-resources/${found.id}`)).body.scopes.map((s) => s.name);
  const missing = scopes.filter((s) => !existing.includes(s));
  if (missing.length) {
    await call("PATCH", `/api/server/v1/api-resources/${found.id}`, { addedScopes: missing.map((s) => ({ name: s, displayName: s.replaceAll("_", " ") })) });
    console.log(`  added ${missing.join(", ")} to ${identifier}`);
  }
  return found.id;
}

const accessToken = { type: "JWT", userAccessTokenExpiryInSeconds: 3600, applicationAccessTokenExpiryInSeconds: 3600, accessTokenAttributes: ["roles"] };
const requestedClaims = (uris) => ({ dialect: "LOCAL", requestedClaims: uris.map((uri) => ({ claim: { uri }, mandatory: true })) });

async function application(name, definition) {
  const found = (await call("GET", `/api/server/v1/applications?filter=name+eq+${q(name)}`)).body.applications?.[0];
  let id = found?.id;
  if (!id) {
    const res = await call("POST", "/api/server/v1/applications", { name, ...definition });
    id = res.headers.location.split("/").pop();
    console.log(`  created application ${name}`);
  }
  const oidc = (await call("GET", `/api/server/v1/applications/${id}/inbound-protocols/oidc`)).body;
  return { id, clientId: oidc.clientId, clientSecret: oidc.clientSecret };
}

async function authorize(appId, apiId, scopes) {
  const current = (await call("GET", `/api/server/v1/applications/${appId}/authorized-apis`)).body.find((a) => a.id === apiId);
  if (!current) return call("POST", `/api/server/v1/applications/${appId}/authorized-apis`, { id: apiId, policyIdentifier: "RBAC", scopes });
  const missing = scopes.filter((s) => !current.authorizedScopes.some((a) => a.name === s));
  if (missing.length) await call("PATCH", `/api/server/v1/applications/${appId}/authorized-apis/${apiId}`, { addedScopes: missing });
}

async function role(displayName, audience, permissions) {
  const found = (await scim("GET", `/scim2/v2/Roles?filter=displayName+eq+${q(displayName)}`)).body.Resources?.find(
    (r) => (audience ? r.audience?.value === audience : r.audience?.type === "organization")
  );
  if (found) {
    const have = ((await scim("GET", `/scim2/v2/Roles/${found.id}`)).body.permissions ?? []).map((p) => p.value);
    const missing = permissions.filter((p) => !have.includes(p));
    if (missing.length) await scim("PATCH", `/scim2/v2/Roles/${found.id}`, patch("add", "permissions", missing.map((value) => ({ value }))));
    return found.id;
  }
  const created = (await scim("POST", "/scim2/v2/Roles", {
    displayName, audience: { type: "application", value: audience }, permissions: permissions.map((value) => ({ value })),
  })).body;
  console.log(`  created role ${displayName}`);
  return created.id;
}

const patch = (op, path, value) => ({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op, path, value }] });

async function assign(roleId, memberId) {
  const members = (await scim("GET", `/scim2/v2/Roles/${roleId}`)).body.users ?? [];
  if (!members.some((u) => u.value === memberId)) await scim("PATCH", `/scim2/v2/Roles/${roleId}`, patch("add", "users", [{ value: memberId }]));
}

async function user({ userName, given, family }) {
  const found = (await scim("GET", `/scim2/Users?filter=userName+eq+${q(userName)}`)).body.Resources?.[0];
  if (found) return found.id;
  const created = (await scim("POST", "/scim2/Users", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName, password: DEMO_PASSWORD, name: { givenName: given, familyName: family },
    emails: [{ value: `${userName}@aurora.example`, primary: true }],
  })).body;
  console.log(`  created user ${userName}`);
  return created.id;
}

async function agent(name, knownId, knownSecret) {
  if (knownId && !knownId.startsWith("<") && knownSecret && !knownSecret.startsWith("<")) {
    const still = await scim("GET", `/scim2/Agents/${knownId}`).catch(() => null);
    if (still) return { id: knownId, secret: knownSecret };
  }
  const created = (await scim("POST", "/scim2/Agents", {
    schemas: ["urn:scim:wso2:agent:schema"],
    "urn:scim:wso2:agent:schema": { DisplayName: name, Description: "Aurora demo agent" },
  })).body;
  console.log(`  created agent ${name}`);
  return { id: created.id, secret: created.password };
}

// ---------- settings files ----------

function setEnv(file, values) {
  let text = readFileSync(file, "utf8");
  for (const [k, v] of Object.entries(values)) {
    const line = `${k}=${v}`;
    text = new RegExp(`^${k}=.*$`, "m").test(text) ? text.replace(new RegExp(`^${k}=.*$`, "m"), line) : `${text.trimEnd()}\n${line}\n`;
  }
  writeFileSync(file, text);
}

function setToml(file, section, values) {
  const lines = readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === `[${section}]`);
  if (start < 0) throw new Error(`[${section}] not found in ${file}`);
  let end = lines.findIndex((l, i) => i > start && l.trim().startsWith("["));
  if (end < 0) end = lines.length;
  for (const [k, v] of Object.entries(values)) {
    const i = lines.slice(start + 1, end).findIndex((l) => new RegExp(`^#?\\s*${k}\\s*=`).test(l));
    const line = `${k} = "${v}"`;
    if (i >= 0) lines[start + 1 + i] = line;
    else lines.splice(end++, 0, line);
  }
  writeFileSync(file, lines.join("\n"));
}

const fromToml = (file, section, key) => {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const block = text.split(`[${section}]`)[1]?.split(/\n\[/)[0] ?? "";
  return block.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m"))?.[1];
};

// ---------- the setup ----------

async function main() {
  console.log(`Choreo IAM at ${IS.origin}`);
  const pem = await fetchCertificate();
  ca = pem;
  mkdirSync(join(ROOT, "certs"), { recursive: true });
  writeFileSync(join(ROOT, "certs/is-cert.pem"), pem);
  await call("GET", "/api/server/v1/applications?limit=1").catch((e) => {
    throw new Error(`Can't use the management APIs (${e.message}). Is IS running, and are the admin credentials right?`);
  });

  console.log("Console");
  const consoleApi = await apiResource({ name: "Aurora console API", identifier: "https://aurora-console-api" }, CONSOLE_SCOPES);
  const spa = await application("Aurora console", {
    claimConfiguration: requestedClaims(["http://wso2.org/claims/roles", "http://wso2.org/claims/givenname", "http://wso2.org/claims/emailaddress"]),
    inboundProtocolConfiguration: { oidc: {
      grantTypes: ["authorization_code", "refresh_token"],
      callbackURLs: [`regexp=(${WEB}/callback|${WEB})`],
      allowedOrigins: [WEB],
      publicClient: true,
      pkce: { mandatory: true, supportPlainTransformAlgorithm: false },
      accessToken: { ...accessToken, revokeTokensWhenIDPSessionTerminated: true },
    } },
  });
  await authorize(spa.id, consoleApi, CONSOLE_SCOPES);
  await call("PATCH", `/api/server/v1/applications/${spa.id}`, {
    advancedConfigurations: { skipLoginConsent: true, skipLogoutConsent: true },
    claimConfiguration: requestedClaims(["http://wso2.org/claims/roles", "http://wso2.org/claims/givenname", "http://wso2.org/claims/emailaddress"]),
    authenticationSequence: {
    type: "USER_DEFINED",
    steps: [
      { id: 1, options: [{ idp: "LOCAL", authenticator: "BasicAuthenticator" }] },
      { id: 2, options: [{ idp: "LOCAL", authenticator: "totp" }] },
    ],
    script: STEP_UP_SCRIPT, subjectStepId: 1, attributeStepId: 1,
  } });
  const roleIds = {};
  for (const [name, perms] of Object.entries(CONSOLE_ROLES)) roleIds[name] = await role(name, spa.id, perms);

  console.log("People");
  const adminRole = (await scim("GET", `/scim2/v2/Roles?filter=displayName+eq+admin`)).body.Resources?.find((r) => r.audience?.type === "organization")?.id;
  for (const u of USERS) {
    const id = await user(u);
    for (const r of u.roles) await assign(roleIds[r], id);
    if (u.admin && adminRole) await assign(adminRole, id);
  }

  console.log("Live permissions (the console API's own app)");
  const m2m = await application("Aurora console API", {
    inboundProtocolConfiguration: { oidc: { grantTypes: ["client_credentials"], accessToken } },
  });
  const systemApi = async (identifier) => (await call("GET", `/api/server/v1/api-resources?filter=identifier+eq+${q(identifier)}`)).body.apiResources[0].id;
  await authorize(m2m.id, await systemApi("/scim2/Roles"), ["internal_role_mgt_view"]);
  await authorize(m2m.id, await systemApi("/scim2/Users"), ["internal_user_mgt_view"]);

  console.log("Agents");
  const config = join(ROOT, "agents/Config.toml");
  if (!existsSync(config)) copyFileSync(join(ROOT, "agents/Config.example.toml"), config);
  const audience = [spa.clientId];
  for (const a of AGENTS) {
    const section = `grupo_aurora.agents.${a.key}`;
    const apiId = await apiResource(a.api, a.scopes);
    const app = await application(`Aurora ${a.name}`, {
      advancedConfigurations: { enableAPIBasedAuthentication: true },
      claimConfiguration: requestedClaims(["http://wso2.org/claims/roles"]),
      inboundProtocolConfiguration: { oidc: {
        grantTypes: ["authorization_code"], callbackURLs: [a.redirect], publicClient: true,
        pkce: { mandatory: true, supportPlainTransformAlgorithm: false }, accessToken,
      } },
    });
    await authorize(app.id, apiId, a.scopes);
    const id = await agent(a.name, fromToml(config, section, "agentId"), fromToml(config, section, "agentSecret"));
    await assign(await role(a.role, app.id, a.scopes), id.id);
    setToml(config, section, {
      agentClientId: app.clientId, agentRedirectUri: a.redirect, agentResource: a.api.identifier,
      agentScopes: a.scopes.join(" "), agentId: id.id, agentSecret: id.secret,
    });
    audience.push(app.clientId);
  }
  setToml(config, "grupo_aurora.agents.common", { agentAuthBaseUrl: `${IS.origin}/t/carbon.super` });

  const env = join(ROOT, ".env");
  if (!existsSync(env)) copyFileSync(join(ROOT, ".env.example"), env);
  setEnv(env, {
    IS_BASE_URL: IS.origin,
    TOKEN_ISSUER: `${IS.origin}/oauth2/token`,
    TOKEN_AUDIENCE: audience.join(","),
    IS_CA_CERT_PATH: "./certs/is-cert.pem",
    IS_ROLES_CLIENT_ID: m2m.clientId,
    IS_ROLES_CLIENT_SECRET: m2m.clientSecret,
    VITE_IS_BASE_URL: IS.origin,
    VITE_IS_CLIENT_ID: spa.clientId,
    ...(isHome ? { IS_AUDIT_LOG: join(isHome, "repository/logs/audit.log") } : {}),
  });

  console.log(`
Done. Written: .env, agents/Config.toml, certs/is-cert.pem
IS audit log: ${isHome ? join(isHome, "repository/logs/audit.log") : "not found (start IS on this machine, or set IS_HOME, and run this again)"}
Demo users (password ${process.env.DEMO_PASSWORD ? "from DEMO_PASSWORD" : DEMO_PASSWORD}):
  carlos   customers
  mariana  customers, financing, agents, audit, risk (TOTP for approvals)
  luis     Choreo IAM administrator (the IS console)
Still to add by hand: your OpenAI (or Anthropic) API key in agents/Config.toml.`);
}

main().catch((err) => {
  console.error(`\nSetup stopped: ${err.message}`);
  process.exit(1);
});
