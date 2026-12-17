// The decision ledger: every API call the console makes, who made it and what the API decided.
// Kept for the browser tab (sessionStorage), so it survives the trips to IS for step-up and
// switching user: the teller's denied attempt is still there when the admin signs in. Sign-out clears it.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { config } from "../config";
import { useSession } from "./session";
import { useI18n, type Key } from "./i18n";

export type Outcome = "allowed" | "denied" | "error" | "changed";

export type Entry = {
  id: number;
  at: Date;
  actor: "person" | "agent" | "is";
  by: string;
  action: string;
  method: string;
  path: string;
  status: number;
  outcome: Outcome;
  reason?: string;
};

export type ApiResult<T = any> = { status: number; ok: boolean; body: T };

type Ledger = {
  entries: Entry[];
  record: (e: Omit<Entry, "id" | "at">) => void;
  clear: () => void;
  call: <T = any>(
    action: { key: Key; vars?: Record<string, string> },
    method: string,
    path: string,
    body?: unknown,
    opts?: { withIdToken?: boolean }
  ) => Promise<ApiResult<T>>;
  explain: (status: number, body: any) => string | undefined;
};

const Ctx = createContext<Ledger | null>(null);
const STORE_KEY = "aurora.ledger";

function loadEntries(): Entry[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORE_KEY) ?? "[]") as (Omit<Entry, "at"> & { at: string })[];
    return saved.map((e) => ({ ...e, at: new Date(e.at) }));
  } catch {
    return [];
  }
}
let nextId = Math.max(0, ...loadEntries().map((e) => e.id)) + 1;

export function LedgerProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<Entry[]>(loadEntries);
  useEffect(() => {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(entries));
    } catch {
      // storage full or blocked: the ledger still works for this page
    }
  }, [entries]);
  const session = useSession();
  const { t } = useI18n();

  const record = useCallback((e: Omit<Entry, "id" | "at">) => {
    setEntries((list) => [{ ...e, id: nextId++, at: new Date() }, ...list].slice(0, 60));
  }, []);
  const clear = useCallback(() => setEntries([]), []);

  // Turns an API refusal into one plain sentence, using the details our APIs return.
  const explain = useCallback(
    (status: number, body: any): string | undefined => {
      if (status < 400) return undefined;
      const d = body?.details ?? {};
      if (body?.error === "step_up_required") return t("reason.stepUp");
      if (d.requiredAut) return t("reason.aut");
      if (d.requiredAnyRole) return t("reason.role", { roles: d.requiredAnyRole.join(", ") });
      if (d.missingScopes) return t("reason.scope", { scopes: d.missingScopes.join(", ") });
      return body?.error_description ?? body?.message ?? body?.error ?? `HTTP ${status}`;
    },
    [t]
  );

  const call = useCallback(
    async <T,>(
      action: { key: Key; vars?: Record<string, string> },
      method: string,
      path: string,
      body?: unknown,
      opts: { withIdToken?: boolean } = {}
    ): Promise<ApiResult<T>> => {
      const label = t(action.key, action.vars);
      const by = session.name || String(session.access?.sub ?? "");
      try {
        const res = await fetch(`${config.consoleApiUrl}${path}`, {
          method,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${session.accessToken}`,
            // Approvals: the ID token carries the proof of the second factor (IS may leave it out of the access token)
            ...(opts.withIdToken && session.idToken ? { "X-ID-Token": session.idToken } : {}),
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const json = await res.json().catch(() => ({}));
        // 401/403 are decisions, and so is a gateway's 429 (a quota); 404 is an answer; 5xx is a failure.
        const outcome: Outcome = res.status === 401 || res.status === 403 || res.status === 429 ? "denied" : res.status >= 500 ? "error" : "allowed";
        record({ actor: "person", by, action: label, method, path, status: res.status, outcome, reason: explain(res.status, json) });
        return { status: res.status, ok: res.ok, body: json as T };
      } catch {
        const reason = t("reason.network", { url: config.consoleApiUrl });
        record({ actor: "person", by, action: label, method, path, status: 0, outcome: "error", reason });
        return { status: 0, ok: false, body: { error: "network", message: reason } as T };
      }
    },
    [session.accessToken, session.idToken, session.name, session.access, record, explain, t]
  );

  const value = useMemo(() => ({ entries, record, clear, call, explain }), [entries, record, clear, call, explain]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLedger() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useLedger outside LedgerProvider");
  return ctx;
}
