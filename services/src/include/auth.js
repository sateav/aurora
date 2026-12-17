// JWT checks against Choreo IAM's JWKS: issuer, audience, expiry, roles and scopes.
import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";

export class TokenError extends Error {
  constructor(message, { status = 401, code = "invalid_token", details } = {}) {
    super(message);
    this.name = "TokenError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const ROLE_CLAIMS = ["groups", "roles", "http://wso2.org/claims/role"];
const toList = (v, split) =>
  Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(split) : v == null ? [] : [String(v)];

export function rolesOf(claims, rolesClaim) {
  const values = (rolesClaim ? [rolesClaim] : ROLE_CLAIMS).flatMap((c) => toList(claims?.[c], /[,\s]+/));
  return [...new Set(values.map((r) => r.trim().toLowerCase()).filter(Boolean))];
}

export const scopesOf = (claims) => toList(claims?.scope ?? claims?.scp, /\s+/).map((s) => s.trim()).filter(Boolean);

export const isAgentToken = (claims) => String(claims?.aut ?? "").toUpperCase() === "AGENT";

const ALGS = {
  RS256: { hash: "sha256" },
  RS384: { hash: "sha384" },
  RS512: { hash: "sha512" },
  PS256: { hash: "sha256", pss: true },
  PS384: { hash: "sha384", pss: true },
  PS512: { hash: "sha512", pss: true },
  ES256: { hash: "sha256", dsa: true },
  ES384: { hash: "sha384", dsa: true },
  ES512: { hash: "sha512", dsa: true },
};
const b64json = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
const defined = (o = {}) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export class JwtValidator {
  #o;
  #agent;
  #lib;
  #keys = new Map();
  #keysFetchedAt = 0;
  #keysInflight = null;

  constructor(o) {
    if (!o?.jwksUri || !o?.issuer) throw new Error("JwtValidator: jwksUri and issuer are required");
    this.#o = {
      algorithms: ["RS256"],
      clockToleranceSeconds: 60,
      jwksCacheSeconds: 3600,
      timeoutMs: 10_000,
      ...defined(o),
      audience: o.audience?.length ? o.audience : null,
      tls: { verifyHostname: true, ...defined(o.tls) },
    };
    const isHttps = o.jwksUri.startsWith("https:");
    this.#lib = isHttps ? https : http;
    const { caCertPath, verifyHostname } = this.#o.tls;
    this.#agent = isHttps
      ? new https.Agent({
          keepAlive: true,
          ca: caCertPath ? readFileSync(caCertPath) : undefined,
          ...(verifyHostname ? {} : { checkServerIdentity: () => undefined }),
        })
      : new http.Agent({ keepAlive: true });
  }

  static fromEnv(env = process.env) {
    const base = String(env.IS_BASE_URL ?? "").replace(/\/+$/, "");
    const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
    return new JwtValidator({
      jwksUri: env.IS_JWKS_URI || `${base}/oauth2/jwks`,
      userinfoUri: env.IS_USERINFO_URI || `${base}/oauth2/userinfo`,
      issuer: env.TOKEN_ISSUER || `${base}/oauth2/token`,
      audience: list(env.TOKEN_AUDIENCE),
      algorithms: list(env.TOKEN_ALGORITHMS),
      rolesClaim: env.TOKEN_ROLES_CLAIM || undefined,
      tls: {
        caCertPath: env.IS_CA_CERT_PATH || undefined,
        verifyHostname: !/^(0|false|no)$/i.test(env.IS_TLS_VERIFY_HOSTNAME ?? ""),
      },
    });
  }

  get rolesClaim() {
    return this.#o.rolesClaim;
  }

  async validate(token, { scopes = [], roles = [], agentOnly = false } = {}) {
    if (typeof token !== "string" || token.length === 0) throw new TokenError("missing token", { code: "invalid_request" });
    const claims = await this.#verify(token);

    if (agentOnly && !isAgentToken(claims)) {
      throw new TokenError("only AI agent tokens (aut=AGENT) are accepted here", {
        status: 403,
        code: "insufficient_scope",
        details: { requiredAut: "AGENT", tokenAut: claims.aut ?? null, sub: claims.sub ?? null },
      });
    }
    if (roles.length) {
      const required = roles.map((r) => r.toLowerCase());
      const tokenRoles = rolesOf(claims, this.#o.rolesClaim);
      if (!tokenRoles.some((r) => required.includes(r))) {
        throw new TokenError(`token has none of the required role(s): ${roles.join(", ")}`, {
          status: 403,
          code: "insufficient_scope",
          details: { requiredAnyRole: required, rolesInToken: tokenRoles },
        });
      }
    }
    const granted = scopesOf(claims);
    const missing = scopes.filter((s) => !granted.includes(s));
    if (missing.length) {
      throw new TokenError(`token lacks required scope(s): ${missing.join(", ")}`, {
        status: 403,
        code: "insufficient_scope",
        details: { requiredScopes: scopes, scopesInToken: granted, missingScopes: missing },
      });
    }
    return claims;
  }

  middleware(opts = {}) {
    return async (req, res, next) => {
      const match = (req.headers?.authorization ?? "").match(/^Bearer\s+(.+)$/i);
      try {
        req.auth = await this.validate(match?.[1], opts);
      } catch (err) {
        if (!(err instanceof TokenError)) {
          console.error(`[auth] ${err.message}`);
          return res.status(503).json({ error: "token_validation_unavailable", message: err.message });
        }
        res.setHeader("WWW-Authenticate", `Bearer error="${err.code}", error_description="${err.message.replace(/"/g, "'")}"`);
        return res
          .status(err.status)
          .json({ error: err.code, error_description: err.message, ...(err.details ? { details: err.details } : {}) });
      }
      next();
    };
  }

  async #verify(token) {
    const parts = token.split(".");
    if (parts.length !== 3) throw new TokenError("token is not a JWT");
    const [h, p, s] = parts;
    let header, payload;
    try {
      header = b64json(h);
      payload = b64json(p);
    } catch {
      throw new TokenError("malformed JWT");
    }
    const alg = ALGS[header.alg];
    if (!alg || !this.#o.algorithms.includes(header.alg)) throw new TokenError(`signing algorithm ${header.alg} not accepted`);

    const key = await this.#getKey(header.kid);
    const ok = cryptoVerify(
      alg.hash,
      Buffer.from(`${h}.${p}`),
      { key, ...(alg.pss ? { padding: 6, saltLength: -1 } : {}), ...(alg.dsa ? { dsaEncoding: "ieee-p1363" } : {}) },
      Buffer.from(s, "base64url")
    );
    if (!ok) throw new TokenError("invalid signature");

    const now = Math.floor(Date.now() / 1000);
    const tol = this.#o.clockToleranceSeconds;
    if (typeof payload.exp === "number" && now > payload.exp + tol) throw new TokenError("token expired");
    if (typeof payload.nbf === "number" && now + tol < payload.nbf) throw new TokenError("token not yet valid");
    if (payload.iss !== this.#o.issuer) throw new TokenError(`unexpected issuer "${payload.iss}" (expected "${this.#o.issuer}")`);
    if (this.#o.audience && ![].concat(payload.aud ?? []).some((a) => this.#o.audience.includes(a))) {
      throw new TokenError(`token audience ${JSON.stringify(payload.aud)} not accepted`);
    }
    return payload;
  }

  async #getKey(kid) {
    if (Date.now() - this.#keysFetchedAt > this.#o.jwksCacheSeconds * 1000) await this.#loadKeys();
    let key = this.#pick(kid);
    if (!key && Date.now() - this.#keysFetchedAt > 30_000) {
      await this.#loadKeys();
      key = this.#pick(kid);
    }
    if (!key) throw new TokenError(`no matching signing key (kid=${kid ?? "none"}) in IS JWKS`);
    return key;
  }

  #pick(kid) {
    if (kid) return this.#keys.get(kid);
    return this.#keys.size === 1 ? [...this.#keys.values()][0] : undefined;
  }

  #loadKeys() {
    this.#keysInflight ??= this.#getJson(this.#o.jwksUri)
      .then((jwks) => {
        const keys = new Map();
        for (const jwk of jwks.keys ?? []) {
          if (jwk.use && jwk.use !== "sig") continue;
          try {
            keys.set(jwk.kid ?? `key-${keys.size}`, createPublicKey({ key: jwk, format: "jwk" }));
          } catch {
          }
        }
        if (keys.size === 0) throw new Error(`no usable signing keys at ${this.#o.jwksUri}`);
        this.#keys = keys;
        this.#keysFetchedAt = Date.now();
      })
      .finally(() => (this.#keysInflight = null));
    return this.#keysInflight;
  }

  async userinfo(token) {
    if (!this.#o.userinfoUri) throw new Error("no userinfo endpoint configured");
    const { status, text } = await this.#request(this.#o.userinfoUri, { Authorization: `Bearer ${token}` });
    if (status >= 400) return { status, claims: null };
    try {
      return { status, claims: JSON.parse(text) };
    } catch {
      throw new Error("IS userinfo returned non-JSON");
    }
  }

  async #getJson(url) {
    const { status, text } = await this.#request(url);
    const path = new URL(url).pathname;
    if (status >= 400) throw new Error(`GET ${path} -> HTTP ${status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`GET ${path} returned non-JSON`);
    }
  }

  #request(url, headers = {}) {
    return this.request(url, { headers });
  }

  request(url, { method = "GET", headers = {}, body } = {}) {
    const u = new URL(url);
    return new Promise((resolve, reject) => {
      const req = this.#lib.request(
        u,
        { method, agent: this.#agent, timeout: this.#o.timeoutMs, headers: { Accept: "application/json", ...headers } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
        }
      );
      req.on("timeout", () => req.destroy(new Error(`timed out after ${this.#o.timeoutMs} ms`)));
      req.on("error", (err) => reject(new Error(`cannot reach IS at ${u.origin}: ${err.message}`)));
      req.end(body);
    });
  }
}
