import { useEffect, useState, type FormEvent } from "react";
import { useI18n } from "../lib/i18n";
import { methodName, takePendingAction, useSession } from "../lib/session";
import { useLedger } from "../lib/ledger";
import { PageHead } from "../components/Shell";
import { permissions } from "../policy";
import { Locked } from "../components/Locked";
import { clearStepUp, steppedUpRecently, stepUpWhy } from "../lib/stepup";
import { Dialog, IconLock, IconShield, Notice, Stamp } from "../components/ui";

type Option = { months: number; label: string; apr: number; monthlyPayment: number; totalCost: number; approved: boolean };
type Eligibility = { eligible: boolean; reasons: string[]; options: Option[] };
type Plan = { id: string; label: string; monthlyPayment: number; firstPaymentDate: string };
type Pending = { customerId: string; amount: number; months: number };

export function Financing() {
  const { t, money, date, lang } = useI18n();
  const s = useSession();
  const { call, explain } = useLedger();
  const [customerId, setCustomerId] = useState("C-1001");
  const [amount, setAmount] = useState("1000");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Eligibility | null>(null);
  const [problem, setProblem] = useState("");
  const [approving, setApproving] = useState<number | null>(null);
  const [approved, setApproved] = useState<Plan | null>(null);
  const [approvedMonths, setApprovedMonths] = useState<number | null>(null);
  const [stepUpFor, setStepUpFor] = useState<Pending | null>(null);
  const [resumed, setResumed] = useState<Pending | null>(null);

  const review = async (e?: FormEvent, cid = customerId, amt = amount) => {
    e?.preventDefault();
    setBusy(true);
    setProblem("");
    setApproved(null);
    setApprovedMonths(null);
    const r = await call<Eligibility>({ key: "action.eligibility" }, "POST", "/api/financing/eligibility", { customerId: cid.trim().toUpperCase(), amount: Number(amt) });
    setBusy(false);
    if (r.ok) setResult(r.body);
    else {
      setResult(null);
      setProblem(explain(r.status, r.body) ?? "");
    }
  };

  // Back from step-up: restore the form and the option that was waiting for approval.
  useEffect(() => {
    if (!s.ready) return;
    const pending = takePendingAction<Pending>();
    if (pending) {
      setCustomerId(pending.customerId);
      setAmount(String(pending.amount));
      setResumed(pending);
      void review(undefined, pending.customerId, String(pending.amount));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.ready]);

  const approve = async (opt: Option) => {
    const pending: Pending = { customerId: customerId.trim().toUpperCase(), amount: Number(amount), months: opt.months };
    // The API decides whether the sign-in is strong enough; the console only follows its answer.
    setApproving(opt.months);
    const r = await call<Plan>({ key: "action.approve" }, "POST", "/api/financing/plans", pending, { withIdToken: true });
    setApproving(null);
    setResumed(null);
    if (r.ok) {
      clearStepUp();
      setApproved(r.body);
      setApprovedMonths(pending.months);
    } else if ((r.body as { error?: string })?.error === "step_up_required") {
      // First refusal: verify with IS. Just back from IS and still refused: say why, never loop.
      if (steppedUpRecently()) setProblem(t("stepup.apiDisagrees", { why: stepUpWhy(r.body) }));
      else setStepUpFor(pending);
    } else setProblem(r.status === 409 ? t("financing.exists") : explain(r.status, r.body) ?? "");
  };

  if (!s.accessKnown) return <div className="page"><PageHead title={t("financing.title")} /></div>;
  if (!s.can.financing) {
    return (
      <div className="page">
        <PageHead title={t("financing.title")} />
        <Locked rule={permissions.getFinancingOptions} action={{ key: "action.eligibility" }} method="POST" path="/api/financing/eligibility" body={{ customerId: "C-1001", amount: 18500 }} />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHead title={t("financing.title")} />

      <form className="search" onSubmit={review}>
        <label className="field">
          <span className="field__label">{t("financing.customer")}</span>
          <input className="input" value={customerId} onChange={(e) => setCustomerId(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
        <label className="field">
          <span className="field__label">{t("financing.amount")}</span>
          <input className="input" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} inputMode="decimal" />
        </label>
        <button className="btn btn--primary" type="submit" disabled={busy}>
          {busy ? t("financing.checking") : t("financing.check")}
        </button>
      </form>

      {resumed && s.strongAuth && !approved && (
        <Notice tone="foil">
          <IconShield /> {t("stepup.done", { methods: s.amr.map((m) => methodName(m, lang)).join(" + ") })}
        </Notice>
      )}
      {problem && <Notice tone="danger">{problem}</Notice>}
      {approved && (
        <Notice tone="success">
          {t("financing.approved", { id: approved.id, label: approved.label, monthly: money(approved.monthlyPayment), date: date(approved.firstPaymentDate) })}
        </Notice>
      )}

      {result && !result.eligible && result.options.length === 0 && (
        <Notice tone="info">
          {t("financing.declined")}{" "}
          {result.reasons.map((r) => t(`financing.reason.${r}` as never)).join("; ")}.
        </Notice>
      )}

      {result && result.options.length > 0 && (
        <table className="table table--options">
          <thead>
            <tr>
              <th scope="col">{t("financing.term")}</th>
              <th scope="col">{t("financing.monthly")}</th>
              <th scope="col">{t("financing.total")}</th>
              <th scope="col">
                <span className="sr-only">{t("financing.approve")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {result.options.map((o) => (
              <tr key={o.months} className={o.approved ? "" : "is-muted"}>
                <th scope="row">{o.label}</th>
                <td className="num">{money(o.monthlyPayment)}</td>
                <td className="num">{money(o.totalCost)}</td>
                <td className="table__action">
                  {!o.approved ? (
                    <span className="muted">{t("financing.notQualifies")}</span>
                  ) : approvedMonths === o.months ? (
                    <Stamp outcome="allowed" land />
                  ) : s.allow.approveFinancing ? (
                    <button
                      className={`btn btn--sm ${resumed?.months === o.months && s.strongAuth ? "btn--primary" : "btn--secondary"}`}
                      disabled={approving !== null}
                      onClick={() => void approve(o)}
                    >
                      {!s.strongAuth && <IconShield size={15} />}
                      {approving === o.months ? t("financing.approving") : t("financing.approve")}
                    </button>
                  ) : (
                    <span className="muted withIcon">
                      <IconLock size={15} /> {t("perm.missing", { perm: permissions.approveFinancing })}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {stepUpFor && (
        <Dialog title={t("stepup.title")} onClose={() => setStepUpFor(null)}>
          <p>{t("stepup.body")}</p>
          <div className="dialog__actions">
            <button className="btn btn--foil" onClick={() => void s.stepUp("/financing", stepUpFor)}>
              <IconShield /> {t("stepup.go")}
            </button>
            <button className="btn btn--quiet" onClick={() => setStepUpFor(null)}>
              {t("stepup.cancel")}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
