import { useState } from "react";
import { useI18n, type Key } from "../lib/i18n";
import { useLedger } from "../lib/ledger";
import { IconLock, Stamp } from "./ui";

/**
 * Shown when the person's roles don't include a section. Offers to call the API anyway, so the
 * audience sees the real decision come from the API (and land in the ledger), not from the UI.
 */
export function Locked({ rule, action, method, path, body }: { rule: string; action: { key: Key; vars?: Record<string, string> }; method: string; path: string; body?: unknown }) {
  const { t } = useI18n();
  const { call } = useLedger();
  const [result, setResult] = useState<{ status: number; reason?: string } | null>(null);
  const { explain } = useLedger();
  return (
    <section className="locked">
      <IconLock size={28} />
      <h2 className="section__title">{t("locked.title")}</h2>
      <code className="locked__perm">{rule}</code>
      <button
        className="btn btn--secondary"
        onClick={async () => {
          const r = await call(action, method, path, body);
          setResult({ status: r.status, reason: explain(r.status, r.body) });
        }}
      >
        {t("locked.tryAnyway")}
      </button>
      {result && (
        <div className="locked__result">
          <Stamp outcome={result.status === 401 || result.status === 403 ? "denied" : result.status >= 400 || result.status === 0 ? "error" : "allowed"} land />
          <span className="tabular">HTTP {result.status}</span>
          {result.reason && <span>{result.reason}</span>}
        </div>
      )}
    </section>
  );
}
