import { useState, type FormEvent } from "react";
import { useI18n } from "../lib/i18n";
import { useSession } from "../lib/session";
import { useLedger } from "../lib/ledger";
import { PageHead } from "../components/Shell";
import { permissions } from "../policy";
import { Locked } from "../components/Locked";
import { IconLock, Notice } from "../components/ui";

type Account = { id: string; type: "checking" | "credit_card"; number: string; currency: string; balance: number; creditLimit?: number; available?: number };
type CustomerResult = { customer: { id: string; name: string; segment: string; creditScore?: number }; accounts: Account[] };

export function Customers() {
  const { t, money } = useI18n();
  const s = useSession();
  const { call, explain } = useLedger();
  const [id, setId] = useState("C-1001");
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<CustomerResult | null>(null);
  const [problem, setProblem] = useState("");

  if (!s.accessKnown) return <div className="page"><PageHead title={t("customers.title")} /></div>;
  if (!s.can.customers) {
    return (
      <div className="page">
        <PageHead title={t("customers.title")} />
        <Locked rule={permissions.getCustomers} action={{ key: "action.customer", vars: { id: "C-1001" } }} method="GET" path="/api/customers/C-1001" />
      </div>
    );
  }

  const lookup = async (e?: FormEvent, value = id) => {
    e?.preventDefault();
    const clean = value.trim().toUpperCase();
    if (!clean) return;
    setBusy(true);
    setProblem("");
    const r = await call<CustomerResult>({ key: "action.customer", vars: { id: clean } }, "GET", `/api/customers/${encodeURIComponent(clean)}`);
    setBusy(false);
    if (r.ok) setData(r.body);
    else {
      setData(null);
      setProblem(r.status === 404 ? t("customers.notFound", { id: clean }) : explain(r.status, r.body) ?? "");
    }
  };

  return (
    <div className="page">
      <PageHead title={t("customers.title")} />

      <form className="search" onSubmit={lookup}>
        <label className="field">
          <span className="field__label">{t("customers.label")}</span>
          <input className="input" value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
        <button className="btn btn--primary" type="submit" disabled={busy}>
          {busy ? t("customers.searching") : t("customers.search")}
        </button>
        <div className="search__picks">
          {["C-1001", "C-1002", "C-1003", "C-1004"].map((c) => (
            <button
              key={c}
              type="button"
              className="chip tabular"
              onClick={() => {
                setId(c);
                void lookup(undefined, c);
              }}
            >
              {c}
            </button>
          ))}
        </div>
      </form>

      {problem && <Notice tone="danger">{problem}</Notice>}

      {data && (
        <section className="customer">
          <header className="customer__head">
            <div>
              <div className="customer__id tabular">{data.customer.id}</div>
              <h2 className="customer__name">{data.customer.name}</h2>
            </div>
            <dl className="facts facts--inline">
              <div>
                <dt>{t("customers.segment")}</dt>
                <dd>{data.customer.segment}</dd>
              </div>
              <div>
                <dt>{t("customers.score")}</dt>
                <dd>
                  {data.customer.creditScore !== undefined ? (
                    <span>{data.customer.creditScore}</span>
                  ) : (
                    <span className="muted withIcon">
                      <IconLock size={15} /> {t("customers.scoreHidden")}
                    </span>
                  )}
                </dd>
              </div>
            </dl>
          </header>

          <h3 className="section__subtitle">{t("customers.accounts")}</h3>
          <table className="table">
            <tbody>
              {data.accounts.map((a) => (
                <tr key={a.id}>
                  <th scope="row">
                    {t(a.type === "credit_card" ? "customers.credit_card" : "customers.checking")}
                    <span className="table__sub tabular">{a.number}</span>
                  </th>
                  <td className="num">
                    <span className="table__label">{t("customers.balance")}</span>
                    {money(a.balance)}
                  </td>
                  <td className="num">
                    {a.type === "credit_card" && a.available !== undefined ? (
                      <>
                        <span className="table__label">{t("customers.available")}</span>
                        {money(a.available)}
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
