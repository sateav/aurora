// What the console knows about the signed-in person, read from the tokens Choreo IAM issued.
// Decoding here is for display and UI gating only; the APIs verify signatures and enforce access.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useAuthContext } from "@asgardeo/auth-react";
import { config } from "../config";
import { permissions, sections } from "../policy";
import { markStepUp } from "./stepup";

export type Claims = Record<string, unknown>;

export function decodeJwt(token: string | undefined | null): Claims | null {
  if (!token) return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
}

const toList = (v: unknown, split: RegExp): string[] =>
  Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(split) : v == null ? [] : [String(v)];

// Same rule as the APIs: roles from groups, roles and the IS role claim, together.
export function rolesOf(claims: Claims | null): string[] {
  if (!claims) return [];
  const all = ["groups", "roles", "http://wso2.org/claims/role"].flatMap((c) => toList(claims[c], /[,\s]+/));
  return [...new Set(all.map((r) => r.trim().toLowerCase()).filter(Boolean))];
}

export const scopesOf = (claims: Claims | null): string[] =>
  toList(claims?.scope ?? claims?.scp, /\s+/).map((s) => s.trim()).filter(Boolean);

// Password-type methods. Anything else in "amr" (TOTP, email/SMS OTP, passkey...) counts as strong.
const PASSWORD_METHODS = new Set(["basicauthenticator", "basic", "pwd", "password", "identifierexecutor"]);

export type Session = {
  ready: boolean;
  accessToken: string;
  /** The raw ID token: sent with approvals, where it proves the second factor (see console-api.js). */
  idToken: string;
  access: Claims | null;
  id: Claims | null;
  name: string;
  email: string;
  /** Roles right now: live from IS (through the console API) once known, else from the tokens. */
  roles: string[];
  /** Roles as the tokens carry them (fixed when they were issued). */
  tokenRoles: string[];
  rolesSource: "is" | "token";
  rolesCheckedAt: number | null;
  /** IS no longer accepts this session's token (ended or revoked in IS). */
  sessionEnded: boolean;
  scopes: string[];
  /** Which sections the person may open, as the console API decides it (nothing until its first answer). */
  can: Sections<boolean>;
  /** Each permission (by its key in the access policy): does the person have it now? */
  allow: Record<PermissionKey, boolean>;
  /** Permissions right now: live from IS once known (or from the token, if the API says so). */
  permissions: string[];
  permissionsSource: "is" | "token";
  /** The roles that grant console permissions (all roles when the API can't tell). */
  consoleRoles: string[];
  /** The console API has answered at least once, so "can" is known (pages wait for it). */
  accessKnown: boolean;
  anySection: boolean;
  amr: string[];
  acr: string;
  strongAuth: boolean;
  expiresAt: number;
  refresh: () => Promise<void>;
  signIn: (returnTo?: string) => Promise<void>;
  signOut: () => Promise<void>;
  switchUser: () => Promise<void>;
  stepUp: (returnTo: string, pending?: unknown) => Promise<void>;
};

type Sections<T> = { customers: T; financing: T; agents: T; risk: T };
export type PermissionKey = keyof typeof permissions;
const NO_ACCESS: Sections<boolean> = { customers: false, financing: false, agents: false, risk: false };
const NOTHING = Object.fromEntries(Object.keys(permissions).map((k) => [k, false])) as Record<PermissionKey, boolean>;

const Ctx = createContext<Session | null>(null);

const RETURN_KEY = "aurora.returnTo";
const PENDING_KEY = "aurora.pendingAction";
const STEP_UP_KEY = "aurora.stepUp";
const SWITCH_KEY = "aurora.switchUser";

export function takeReturnTo(): string {
  const v = sessionStorage.getItem(RETURN_KEY) || "/home";
  sessionStorage.removeItem(RETURN_KEY);
  return v;
}

/** The action that was waiting for step-up (e.g. the plan to approve), if any. Read once. */
export function takePendingAction<T>(): T | null {
  const v = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  return v ? (JSON.parse(v) as T) : null;
}

/** Parameters for the next trip to IS: step-up asks for a stronger login, switch-user for a fresh one. */
export function takeSignInParams(): Record<string, string> {
  const params: Record<string, string> = {};
  if (sessionStorage.getItem(STEP_UP_KEY)) {
    params.prompt = "login";
    if (config.stepUpAcr) params.acr_values = config.stepUpAcr;
  } else if (sessionStorage.getItem(SWITCH_KEY)) {
    params.prompt = "login";
  }
  sessionStorage.removeItem(STEP_UP_KEY);
  sessionStorage.removeItem(SWITCH_KEY);
  return params;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const auth = useAuthContext();
  const isAuthenticated = Boolean(auth.state?.isAuthenticated);
  const [tokens, setTokens] = useState<{ accessToken: string; idToken: string; access: Claims | null; id: Claims | null } | null>(null);
  const [live, setLive] = useState<{
    token: string;
    roles: string[];
    source: "is" | "token";
    permissions: string[];
    permissionsSource: "is" | "token";
    consoleRoles: string[];
    at: number;
  } | null>(null);
  const [ended, setEnded] = useState(false);

  const refresh = useCallback(async () => {
    if (!isAuthenticated) {
      setTokens(null);
      return;
    }
    const accessToken = (await auth.getAccessToken()) ?? "";
    let id: Claims | null = null;
    let idToken = "";
    try {
      id = (await auth.getDecodedIDToken()) as Claims;
      idToken = (await auth.getIDToken()) ?? "";
    } catch {
      id = null;
    }
    setTokens({ accessToken, idToken, access: decodeJwt(accessToken), id });
  }, [auth, isAuthenticated]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Keep the menu in step with IS: ask the console API for the person's roles now, every few seconds
  // and whenever the tab comes back into view. Not through the ledger: it's background polling.
  const accessToken = tokens?.accessToken ?? "";
  useEffect(() => {
    if (!accessToken) return;
    setEnded(false);
    let stopped = false;
    const check = async () => {
      if (stopped || document.visibilityState === "hidden") return;
      try {
        const r = await fetch(`${config.consoleApiUrl}/api/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
        const body = await r.json().catch(() => ({}));
        if (stopped) return;
        if (r.ok && Array.isArray(body.roles)) {
          setLive({
            token: accessToken,
            roles: body.roles,
            source: body.rolesSource === "is" ? "is" : "token",
            permissions: Array.isArray(body.permissions) ? body.permissions : [],
            permissionsSource: body.permissionsSource === "is" ? "is" : "token",
            consoleRoles: Array.isArray(body.consoleRoles) ? body.consoleRoles : body.roles,
            at: Date.now(),
          });
        } else if (r.status === 401 && body?.details?.checkedWith) {
          setEnded(true);
        }
      } catch {
        // API unreachable for a moment: keep the last known roles
      }
    };
    void check();
    const timer = window.setInterval(check, config.rolesPollMs);
    document.addEventListener("visibilitychange", check);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [accessToken]);

  const signIn = useCallback(
    async (returnTo?: string) => {
      if (returnTo) sessionStorage.setItem(RETURN_KEY, returnTo);
      await auth.signIn(takeSignInParams());
    },
    [auth]
  );

  // Clear only the console's own keys: the SDK needs its session data to log out of IS properly.
  const signOut = useCallback(async () => {
    Object.keys(sessionStorage)
      .filter((k) => k.startsWith("aurora."))
      .forEach((k) => sessionStorage.removeItem(k));
    await auth.signOut();
  }, [auth]);

  // End only this app's session (IS keeps its own) and come back through /signin with prompt=login.
  const restartSignIn = useCallback(
    async (flag: string, returnTo: string, pending?: unknown) => {
      sessionStorage.setItem(flag, "1");
      sessionStorage.setItem(RETURN_KEY, returnTo);
      if (pending !== undefined) sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
      try {
        await auth.revokeAccessToken();
      } catch {
        // already gone: the redirect below still starts a fresh sign-in
      }
      window.location.assign("/signin");
    },
    [auth]
  );
  const stepUp = useCallback(
    (returnTo: string, pending?: unknown) => {
      markStepUp();
      return restartSignIn(STEP_UP_KEY, returnTo, pending);
    },
    [restartSignIn]
  );
  const switchUser = useCallback(() => restartSignIn(SWITCH_KEY, "/home"), [restartSignIn]);

  const value = useMemo<Session>(() => {
    const access = tokens?.access ?? null;
    const id = tokens?.id ?? null;
    const tokenRoles = [...new Set([...rolesOf(access), ...rolesOf(id)])];
    const current = live && live.token === tokens?.accessToken ? live : null;
    const roles = current ? current.roles.map((r) => r.toLowerCase()) : tokenRoles;
    const granted = new Set(current?.permissions ?? []);
    const allow = current
      ? (Object.fromEntries(Object.entries(permissions).map(([k, p]) => [k, granted.has(p)])) as Record<PermissionKey, boolean>)
      : NOTHING;
    const can = current
      ? {
          customers: granted.has(sections.customers),
          financing: granted.has(sections.financing),
          agents: granted.has(sections.agents),
          risk: granted.has(sections.risk),
        }
      : NO_ACCESS;
    const amr = toList(id?.amr ?? access?.amr, /[,\s]+/).filter(Boolean);
    const acr = String(id?.acr ?? access?.acr ?? "");
    const strongAuth =
      amr.some((m) => !PASSWORD_METHODS.has(m.toLowerCase())) || (Boolean(config.stepUpAcr) && acr === config.stepUpAcr);
    const pick = (...keys: string[]) =>
      keys.map((k) => id?.[k] ?? access?.[k]).find((v) => typeof v === "string" && v.trim()) as string | undefined;
    const name =
      pick("given_name", "name", "preferred_username", "username") ?? auth.state?.displayName ?? auth.state?.username ?? "";
    return {
      ready: isAuthenticated && tokens !== null,
      accessToken: tokens?.accessToken ?? "",
      idToken: tokens?.idToken ?? "",
      access,
      id,
      name: name.split("@")[0],
      email: pick("email") ?? auth.state?.email ?? "",
      roles,
      tokenRoles,
      rolesSource: current?.source ?? "token",
      rolesCheckedAt: current?.at ?? null,
      sessionEnded: ended,
      scopes: scopesOf(access),
      can,
      allow,
      permissions: current?.permissions ?? [],
      permissionsSource: current?.permissionsSource ?? "token",
      consoleRoles: current?.consoleRoles ?? [],
      accessKnown: current !== null,
      anySection: can.customers || can.financing || can.agents || can.risk,
      amr,
      acr,
      strongAuth,
      expiresAt: Number(access?.exp ?? 0),
      refresh,
      signIn,
      signOut,
      switchUser,
      stepUp,
    };
  }, [tokens, live, ended, isAuthenticated, auth.state, refresh, signIn, signOut, switchUser, stepUp]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useSession outside SessionProvider");
  return ctx;
}

/** Friendly names for common Choreo IAM authenticators in "amr". */
export function methodName(m: string, lang: "en" | "es" | "pt"): string {
  const k = m.toLowerCase();
  const pick = (en: string, es: string, pt: string) => (lang === "es" ? es : lang === "pt" ? pt : en);
  if (PASSWORD_METHODS.has(k)) return pick("Password", "Contraseña", "Senha");
  if (k.includes("totp")) return pick("Authenticator app (TOTP)", "App autenticadora (TOTP)", "App autenticador (TOTP)");
  if (k.includes("email")) return pick("Email code", "Código por correo", "Código por e-mail");
  if (k.includes("sms")) return pick("SMS code", "Código por SMS", "Código por SMS");
  if (k.includes("fido") || k.includes("passkey") || k.includes("webauthn")) return pick("Passkey", "Llave de acceso (passkey)", "Chave de acesso (passkey)");
  return m;
}
