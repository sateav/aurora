// Choreo IAM checks shared by the APIs: token validation, live roles and permissions.
import { isAbsolute, resolve } from "node:path";
import { projectRoot } from "./common.js";
import { JwtValidator, rolesOf } from "./auth.js";

if (process.env.IS_CA_CERT_PATH && !isAbsolute(process.env.IS_CA_CERT_PATH)) {
  process.env.IS_CA_CERT_PATH = resolve(projectRoot, process.env.IS_CA_CERT_PATH);
}

let validator = null;
export let identityProblem = process.env.IS_BASE_URL ? null : "IS_BASE_URL is not set";
if (!identityProblem) {
  try {
    validator = JwtValidator.fromEnv();
  } catch (err) {
    identityProblem =
      err.code === "ENOENT" ? `IS certificate not found: ${process.env.IS_CA_CERT_PATH}` : `IS settings invalid: ${err.message}`;
  }
}

export function requireToken(opts = {}) {
  return validator
    ? validator.middleware(opts)
    : (_req, res) => res.status(503).json({ error: "identity_provider_not_configured", message: identityProblem });
}

export const identityStatus = () => identityProblem ?? "configured";

export async function validateToken(token, opts = {}) {
  if (!validator) throw Object.assign(new Error(identityProblem ?? "identity provider not configured"), { status: 503 });
  return validator.validate(token, opts);
}

export const liveRolesOn = !/^(0|false|no|off)$/i.test(process.env.LIVE_ROLES ?? "");
const cacheMs = Number(process.env.LIVE_ROLES_CACHE_MS ?? 3000);
const isBase = String(process.env.IS_BASE_URL ?? "").replace(/\/+$/, "");
const rolesApi = {
  clientId: process.env.IS_ROLES_CLIENT_ID ?? "",
  clientSecret: process.env.IS_ROLES_CLIENT_SECRET ?? "",
  url: (process.env.IS_ROLES_API_URL || `${isBase}/scim2/v2/Roles`).replace(/\/+$/, ""),
  tokenUrl: process.env.IS_ROLES_TOKEN_URL || `${isBase}/oauth2/token`,
};
export const livePermissionsOn = liveRolesOn && Boolean(rolesApi.clientId && rolesApi.clientSecret);
if (liveRolesOn && !livePermissionsOn && validator) {
  console.warn("[identity] IS_ROLES_CLIENT_ID/SECRET not set: roles are live, permissions come from the token.");
}

export const accessMode = () =>
  !liveRolesOn ? "token" : livePermissionsOn ? "live roles and permissions (userinfo + Roles API)" : "live roles (userinfo), permissions from the token";

class IsUnavailable extends Error {}
const userinfoCache = new Map();
const roleCache = new Map();
const m2m = new Map();

// One token request at a time per scope: IS revokes a client's previous token when it issues a new one,
// so parallel requests would invalidate each other.
const m2mPending = new Map();
function m2mToken(scope = "internal_role_mgt_view") {
  const hit = m2m.get(scope);
  if (hit && Date.now() < hit.expiresAt) return Promise.resolve(hit.token);
  if (!m2mPending.has(scope)) {
    m2mPending.set(scope, fetchM2mToken(scope).finally(() => m2mPending.delete(scope)));
  }
  return m2mPending.get(scope);
}

async function fetchM2mToken(scope) {
  const basic = Buffer.from(`${encodeURIComponent(rolesApi.clientId)}:${encodeURIComponent(rolesApi.clientSecret)}`).toString("base64");
  const { status, text } = await validator.request(rolesApi.tokenUrl, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`,
  });
  const body = JSON.parse(text || "{}");
  if (status !== 200 || !body.access_token) throw new IsUnavailable(`roles API login failed (HTTP ${status} ${body.error ?? ""})`.trim());
  m2m.set(scope, { token: body.access_token, expiresAt: Date.now() + Math.max(30, (body.expires_in ?? 3600) - 60) * 1000 });
  return body.access_token;
}

async function rolesApiGet(path) {
  const call = async () =>
    validator.request(`${rolesApi.url}${path}`, { headers: { Authorization: `Bearer ${await m2mToken()}`, Accept: "application/scim+json" } });
  let r = await call();
  if (r.status === 401) {
    m2m.clear();
    r = await call();
  }
  if (r.status !== 200) {
    const hint =
      r.status === 403
        ? ": the M2M app (IS_ROLES_CLIENT_ID) needs API Authorization for the SCIM2 Roles V2 API with internal_role_mgt_view"
        : r.status === 401
          ? ": IS didn't accept the M2M app's token"
          : "";
    throw new IsUnavailable(`roles API GET ${new URL(rolesApi.url).pathname}${path.split("?")[0]} answered HTTP ${r.status}${hint}`);
  }
  return JSON.parse(r.text);
}

async function permissionsOfRole(name) {
  const hit = roleCache.get(name);
  if (hit && Date.now() - hit.at < cacheMs) return hit.permissions;
  const list = await rolesApiGet(`?filter=${encodeURIComponent(`displayName eq ${name}`)}`);
  const permissions = new Set();
  for (const r of list.Resources ?? []) {
    const role = await rolesApiGet(`/${encodeURIComponent(r.id)}`);
    for (const p of role.permissions ?? []) if (p?.value) permissions.add(p.value);
  }
  if (roleCache.size > 200) roleCache.clear();
  roleCache.set(name, { at: Date.now(), permissions: [...permissions] });
  return [...permissions];
}

const roleNames = new Map();
export async function roleName(id) {
  if (!livePermissionsOn || !id) return null;
  const hit = roleNames.get(id);
  if (hit && Date.now() - hit.at < 300_000) return hit.name;
  try {
    const role = await rolesApiGet(`/${encodeURIComponent(id)}`);
    roleNames.set(id, { at: Date.now(), name: role.displayName ?? null });
    return role.displayName ?? null;
  } catch {
    return null;
  }
}

let people = { at: 0, list: null, problem: null };
const usersUrl = (process.env.IS_USERS_API_URL || `${isBase}/scim2/Users`).replace(/\/+$/, "");
export async function userDirectory() {
  if (!livePermissionsOn) return null;
  if (Date.now() - people.at < (people.list ? 60_000 : 30_000)) return people.list;
  try {
    const r = await validator.request(`${usersUrl}?count=200&attributes=userName,name.givenName`, {
      headers: { Authorization: `Bearer ${await m2mToken("internal_user_mgt_view")}`, Accept: "application/scim+json" },
    });
    if (r.status !== 200) throw new Error(`SCIM2 Users answered HTTP ${r.status}`);
    const list = (JSON.parse(r.text).Resources ?? []).map((u) => ({
      id: u.id,
      username: String(u.userName ?? "").replace(/^[A-Z_]+\//, ""),
      name: u.name?.givenName || null,
    }));
    people = { at: Date.now(), list, problem: null };
  } catch (err) {
    if (people.problem !== err.message) {
      console.warn(`[identity] audit trail keeps IS's masks: ${err.message} (the M2M app needs the SCIM2 Users API with internal_user_mgt_view)`);
    }
    people = { at: Date.now(), list: null, problem: err.message };
  }
  return people.list;
}

export async function currentAccess(req, res, next) {
  const tokenScopes = String(req.auth.scope ?? "").split(/\s+/).filter(Boolean);
  if (!liveRolesOn || !validator) {
    req.roles = rolesOf(req.auth, validator?.rolesClaim);
    req.rolesSource = "token";
    req.scopes = tokenScopes;
    req.scopesSource = "token";
    return next();
  }
  const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  try {
    let hit = userinfoCache.get(token);
    if (!hit || Date.now() - hit.at >= cacheMs) {
      const { status, claims } = await validator.userinfo(token);
      hit = { at: Date.now(), status, roles: claims ? rolesOf(claims, validator.rolesClaim) : [], claims: claims ?? null };
      if (userinfoCache.size > 500) userinfoCache.clear();
      userinfoCache.set(token, hit);
    }
    if (hit.status === 401 || hit.status === 403) {
      res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token", error_description="Choreo IAM no longer accepts this token"');
      return res.status(401).json({
        error: "invalid_token",
        error_description: "Choreo IAM no longer accepts this token: the session was ended or the token revoked.",
        details: { checkedWith: "userinfo" },
      });
    }
    if (hit.status >= 400) throw new IsUnavailable(`userinfo answered HTTP ${hit.status}`);
    req.roles = hit.roles;
    req.rolesSource = "is";
    req.userinfo = hit.claims;
    if (livePermissionsOn) {
      const granted = await Promise.all(hit.roles.map(permissionsOfRole));
      req.scopes = [...new Set(granted.flat())];
      req.roleGrants = Object.fromEntries(hit.roles.map((r, i) => [r, granted[i]]));
      req.scopesSource = "is";
    } else {
      req.scopes = tokenScopes;
      req.scopesSource = "token";
    }
  } catch (err) {
    console.error(`[identity] ${err.message}`);
    return res.status(503).json({ error: "identity_provider_unreachable", message: `Live access needs Choreo IAM: ${err.message}` });
  }
  next();
}

export function verifyIdToken(idToken) {
  if (!validator) throw new Error("Choreo IAM is not configured");
  return validator.validate(idToken);
}

export function requirePermission(...needed) {
  return (req, res, next) => {
    const missing = needed.filter((p) => !req.scopes.includes(p));
    if (missing.length === 0) return next();
    res.status(403).json({
      error: "insufficient_scope",
      error_description: `missing permission(s): ${missing.join(", ")}`,
      details: { requiredScopes: needed, missingScopes: missing, scopesNow: req.scopes, scopesSource: req.scopesSource, rolesNow: req.roles },
    });
  };
}
