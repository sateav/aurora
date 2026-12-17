// What Choreo IAM itself recorded (its audit log), as the console API translates it: /api/audit-trail.
// Shown next to the console's own decision ledger, so each act has both sides: what changed in IS, and
// what the APIs decided because of it. Needs the get_audit_trail permission; polled like /api/me.
import { useEffect, useRef, useState } from "react";
import { config } from "../config";
import { useSession } from "./session";
import type { Key } from "./i18n";
import type { Outcome } from "./ledger";

export type Who = { kind: "person" | "agent"; name: string | null; username?: string | null; masked: string | null } | null;

export type AuditEvent = {
  seq: number;
  at: string;
  type: "login" | "login_failed" | "logout" | "agent_login" | "session_ended" | "permissions_changed" | "members_changed";
  outcome: Outcome;
  who: Who;
  by: Who;
  app: string | null;
  methods: string[];
  role: string | null;
  added: string[];
  removed: string[];
  target: string | null;
  isGroup: boolean;
  users: Who[];
  change: "added" | "removed" | "changed" | null;
};

export type AuditTrail = {
  /** null until the API answers; false when IS_AUDIT_LOG isn't set on the console API. */
  configured: boolean | null;
  events: AuditEvent[]; // newest first
  /** IS's own user list was available: names instead of IS's masks. */
  namesFromIs: boolean;
  problem: string | null;
};

const EMPTY: AuditTrail = { configured: null, events: [], namesFromIs: true, problem: null };

export function useAuditTrail(): AuditTrail {
  const s = useSession();
  const allowed = s.allow.getAuditTrail;
  const token = s.accessToken;
  const [trail, setTrail] = useState<AuditTrail>(EMPTY);
  const cursor = useRef<{ epoch: string; after: number }>({ epoch: "", after: 0 });

  useEffect(() => {
    if (!allowed || !token) {
      setTrail(EMPTY);
      cursor.current = { epoch: "", after: 0 };
      return;
    }
    let stopped = false;
    const poll = async () => {
      if (stopped || document.visibilityState === "hidden") return;
      try {
        const { epoch, after } = cursor.current;
        const r = await fetch(`${config.consoleApiUrl}/api/audit-trail?epoch=${encodeURIComponent(epoch)}&after=${after}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
        const body = await r.json().catch(() => ({}));
        if (stopped) return;
        if (!r.ok) {
          setTrail((t) => ({ ...t, problem: body?.message ?? body?.error ?? `HTTP ${r.status}` }));
          return;
        }
        if (!body.configured) {
          setTrail({ ...EMPTY, configured: false });
          return;
        }
        const fresh: AuditEvent[] = body.events ?? [];
        const restarted = body.epoch !== epoch; // the API restarted: it sent everything again
        cursor.current = { epoch: body.epoch, after: fresh.length ? fresh[fresh.length - 1].seq : restarted ? 0 : after };
        setTrail((t) => ({
          configured: true,
          namesFromIs: Boolean(body.namesFromIs),
          problem: null,
          events: [...fresh.slice().reverse(), ...(restarted ? [] : t.events)].slice(0, 100),
        }));
      } catch {
        // API unreachable for a moment: keep what we have
      }
    };
    void poll();
    const timer = window.setInterval(poll, config.rolesPollMs);
    document.addEventListener("visibilitychange", poll);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [allowed, token]);

  return trail;
}

type T = (key: Key, vars?: Record<string, string>) => string;

const nameOf = (w: Who, t: T) => (!w ? "?" : w.name ?? w.masked ?? (w.kind === "agent" ? t("audit.anAgent") : "?"));

function appName(app: string | null, t: T) {
  if (!app) return t("audit.app.unknown");
  if (app === "Console") return t("audit.app.isConsole");
  if (app === "My Account") return t("audit.app.myAccount");
  // The console's own app in IS ("grupo-aurora", or "banco-aurora" from before the rename...): the brand name
  if (["grupo aurora", "banco aurora"].includes(app.toLowerCase().replace(/[-_\s]+/g, " "))) return t("brand.name");
  return app;
}

const METHOD_KEYS: Record<string, Key> = {
  password: "audit.method.password",
  email_otp: "audit.method.email_otp",
  sms_otp: "audit.method.sms_otp",
  totp: "audit.method.totp",
};
const methodName = (m: string, t: T) => (METHOD_KEYS[m] ? t(METHOD_KEYS[m]) : m);

/** One event in plain words: the headline and, when useful, a detail line. */
export function describe(e: AuditEvent, t: T): { action: string; detail?: string } {
  const who = nameOf(e.who, t);
  const by = nameOf(e.by, t);
  const app = appName(e.app, t);
  switch (e.type) {
    case "login":
      return {
        action: t("audit.login", { who, app }),
        detail: e.methods.length ? t("audit.with", { methods: e.methods.map((m) => methodName(m, t)).join(t("audit.and")) }) : undefined,
      };
    case "login_failed":
      return {
        action: t("audit.loginFailed", { who, app }),
        detail: e.methods[0] === "password" ? t("audit.wrongPassword") : e.methods[0] ? t("audit.failedStep", { method: methodName(e.methods[0], t) }) : undefined,
      };
    case "logout":
      return { action: t("audit.logout", { who, app }) };
    case "agent_login":
      return { action: t("audit.agentLogin", { who }), detail: t("audit.agentDetail", { app }) };
    case "session_ended":
      return { action: t("audit.sessionEnded", { by, who }), detail: t("audit.sessionEndedDetail") };
    case "permissions_changed":
      return {
        action: t("audit.permissions", { by, role: e.role ?? "?" }),
        detail: [
          e.removed.length ? t("audit.removed", { list: e.removed.join(", ") }) : "",
          e.added.length ? t("audit.added", { list: e.added.join(", ") }) : "",
        ]
          .filter(Boolean)
          .join("; "),
      };
    case "members_changed": {
      const users = e.users.map((u) => nameOf(u, t)).join(", ");
      const target = e.target ?? "?";
      const kind = e.isGroup ? "group" : "role";
      if (e.change === "added") return { action: t(`audit.addedTo.${kind}`, { by, users, target }) };
      if (e.change === "removed") return { action: t(`audit.removedFrom.${kind}`, { by, users, target }) };
      return { action: t(`audit.membersChanged.${kind}`, { by, target }) };
    }
  }
}
