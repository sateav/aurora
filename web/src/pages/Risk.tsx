import { useEffect, useRef, useState } from "react";
import { useI18n, type Key } from "../lib/i18n";
import { takePendingAction, useSession } from "../lib/session";
import { useLedger } from "../lib/ledger";
import { config } from "../config";
import { PageHead } from "../components/Shell";
import { permissions } from "../policy";
import { Locked } from "../components/Locked";
import { clearStepUp, steppedUpRecently, stepUpWhy } from "../lib/stepup";
import { Dialog, IconAgent, IconBureau, IconCustomers, IconIncome, IconPerson, IconShield, Notice, Stamp, shortId } from "../components/ui";

// Credit screening. Mariana asks; the risk agent (its own identity in Choreo IAM) decides which checks this
// customer needs and runs them with its own permissions. The bureau also needs her consent, with a second
// factor. The page follows the screening's timeline as the agent works.

type Tool = "history" | "income" | "bureau" | "recommendation";
type Step = {
  at: string;
  tool: Tool;
  scope: string | null;
  reason: string | null;
  outcome: "ok" | "denied" | "paused" | "error";
  summary: string;
  data?: Record<string, any>;
};
type Screening = {
  id: string;
  customerId: string;
  customerName: string;
  segment: string;
  amount: number;
  requestedBy: string | null;
  status: "running" | "awaiting_consent" | "completed" | "failed";
  agent: { sub: string } | null;
  steps: Step[];
  consent: { grantedBy: string | null; at: string } | null;
  recommendation: { decision: "approve" | "review" | "decline"; reasons: string[] } | null;
  error: string | null;
};
type PendingConsent = { kind: "bureau_consent"; screeningId: string };

// Every visit draws 4 of the bank's 8 customers, each with an amount between 0.2 and 4 times their monthly income,
// so the agent's path (history only, income, bureau) and its verdict change from one demo to the next.
const CUSTOMERS: [string, number][] = [
  ["C-1001", 5200], ["C-1002", 3100], ["C-1003", 4400], ["C-1004", 3500],
  ["C-1005", 7800], ["C-1006", 2600], ["C-1007", 4000], ["C-1008", 6100],
];
type Sample = { id: string; amount: number };
function drawSamples(): Sample[] {
  const pool = [...CUSTOMERS];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 4).map(([id, income]) => ({ id, amount: Math.max(500, Math.round((income * (0.2 + Math.random() * 3.8)) / 100) * 100) }));
}

const TOOLS: { tool: Exclude<Tool, "recommendation">; title: Key; scope: string; path: string; Icon: typeof IconAgent }[] = [
  { tool: "history", title: "risk.tool.history", scope: "get_customer_history", path: "/api/agent/risk/history", Icon: IconCustomers },
  { tool: "income", title: "risk.tool.income", scope: "verify_income", path: "/api/agent/risk/income", Icon: IconIncome },
  { tool: "bureau", title: "risk.tool.bureau", scope: "query_credit_bureau", path: "/api/agent/risk/bureau", Icon: IconBureau },
];

export function Risk() {
  const { t, money } = useI18n();
  const s = useSession();
  const { call, record, explain } = useLedger();
  const [samples, setSamples] = useState<Sample[]>(drawSamples);
  const [customerId, setCustomerId] = useState(samples[0].id);
  const [amount, setAmount] = useState(String(samples[0].amount));
  const [screening, setScreening] = useState<Screening | null>(null);
  const [busy, setBusy] = useState(false);
  const [consenting, setConsenting] = useState(false);
  const [problem, setProblem] = useState("");
  const [stepUpFor, setStepUpFor] = useState<string | null>(null);
  const [resumed, setResumed] = useState(false);
  const seen = useRef(0); // steps already posted to the ledger
  const sectionRef = useRef<HTMLElement>(null);
  const lastRef = useRef<HTMLLIElement>(null);

  // Follow the screening while the agent works (not through the ledger: it's background polling).
  const id = screening?.id;
  const live = screening?.status === "running";
  useEffect(() => {
    if (!id || !live || !s.accessToken) return;
    let stopped = false;
    const poll = async () => {
      try {
        const r = await fetch(`${config.consoleApiUrl}/api/screenings/${encodeURIComponent(id)}`, {
          headers: { Authorization: `Bearer ${s.accessToken}`, Accept: "application/json" },
        });
        if (r.ok && !stopped) setScreening(await r.json());
      } catch {
        // a moment without the API: keep the last state
      }
    };
    const timer = window.setInterval(poll, 1200);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [id, live, s.accessToken]);

  // The agent's own calls go to the ledger too, under its identity, as they appear.
  useEffect(() => {
    if (!screening) return;
    for (const step of screening.steps.slice(seen.current)) {
      const tool = TOOLS.find((x) => x.tool === step.tool);
      record({
        actor: "agent",
        by: screening.agent?.sub ?? "risk-agent",
        action: step.tool === "recommendation" ? t("risk.ledger.recommendation") : t(tool!.title),
        method: "POST",
        path: tool?.path ?? "/api/agent/risk/recommendation",
        status: step.outcome === "ok" ? 200 : step.outcome === "denied" ? 403 : step.outcome === "paused" ? 409 : 502,
        outcome: step.outcome === "ok" ? "allowed" : step.outcome === "paused" ? "changed" : step.outcome === "denied" ? "denied" : "error",
        reason: step.outcome === "denied" ? t("reason.scope", { scopes: step.scope ?? "" }) : step.outcome === "paused" ? t("risk.ledger.paused") : undefined,
      });
    }
    seen.current = screening.steps.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screening?.steps.length]);

  // Follow the agent on screen: a new screening scrolls into view, then each new step (or the pause, or the
  // verdict) as it arrives. "nearest": nothing moves while what's new is already visible.
  const behavior: ScrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  useEffect(() => {
    if (screening?.id) sectionRef.current?.scrollIntoView({ behavior, block: "start" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screening?.id]);
  useEffect(() => {
    if (!screening?.steps.length) return;
    lastRef.current?.scrollIntoView({ behavior, block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screening?.steps.length, screening?.status]);

  const load = async (screeningId: string) => {
    const r = await call<Screening>({ key: "action.screening", vars: { id: screeningId } }, "GET", `/api/screenings/${encodeURIComponent(screeningId)}`);
    if (r.ok) {
      seen.current = r.body.steps.length;
      setScreening(r.body);
    }
  };

  // Back from step-up: show the screening that was waiting for consent, ready to authorize.
  useEffect(() => {
    if (!s.ready || !s.can.risk) return;
    const pending = takePendingAction<PendingConsent>();
    if (pending?.kind === "bureau_consent") {
      setResumed(true);
      void load(pending.screeningId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.ready, s.can.risk]);

  if (!s.accessKnown) return <div className="page"><PageHead title={t("risk.title")} /></div>;
  if (!s.can.risk) {
    return (
      <div className="page">
        <PageHead title={t("risk.title")} />
        <Locked rule={permissions.runCreditScreening} action={{ key: "action.screen" }} method="POST" path="/api/screenings" body={{ customerId: "C-1003", amount: 1400 }} />
      </div>
    );
  }

  const start = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setProblem("");
    setResumed(false);
    setScreening(null);
    const r = await call<Screening>({ key: "action.screen" }, "POST", "/api/screenings", { customerId: customerId.trim().toUpperCase(), amount: Number(amount) });
    setBusy(false);
    if (r.ok) {
      seen.current = 0;
      setScreening(r.body);
    } else setProblem(explain(r.status, r.body) ?? "");
  };

  // The API decides whether the sign-in is strong enough (see lib/stepup.ts): never a loop.
  const consent = async () => {
    if (!screening) return;
    setConsenting(true);
    setProblem("");
    const r = await call<Screening>({ key: "action.bureauConsent", vars: { id: screening.id } }, "POST", `/api/screenings/${encodeURIComponent(screening.id)}/bureau-consent`, undefined, { withIdToken: true });
    setConsenting(false);
    setResumed(false);
    if (r.ok) {
      clearStepUp();
      setScreening(r.body);
    } else if ((r.body as { error?: string })?.error === "step_up_required") {
      if (steppedUpRecently()) setProblem(t("stepup.apiDisagrees", { why: stepUpWhy(r.body) }));
      else setStepUpFor(screening.id);
    } else setProblem(explain(r.status, r.body) ?? "");
  };

  const pick = (sample: Sample) => {
    setCustomerId(sample.id);
    setAmount(String(sample.amount));
  };
  const shuffle = () => {
    const next = drawSamples();
    setSamples(next);
    pick(next[0]);
  };

  const stepText = (step: Step): string => {
    const d = step.data ?? {};
    if (step.outcome === "denied") return t("risk.step.denied", { scope: step.scope ?? "" });
    if (step.outcome === "paused") return t("risk.step.paused");
    if (step.outcome === "error") return step.summary;
    if (step.tool === "history")
      return t("risk.step.history", {
        months: String(d.customerSinceMonths ?? "?"),
        late: String(d.latePayments12m ?? "?"),
        income: money(Number(d.monthlyIncomeOnFile ?? 0)),
        verified: d.incomeVerified ? t("risk.verified") : t("risk.notVerified"),
        ratio: String(d.amountToMonthlyIncome ?? "?"),
      });
    if (step.tool === "income")
      return t("risk.step.income", {
        income: money(Number(d.verifiedMonthlyIncome ?? 0)),
        source: String(d.source ?? ""),
        diff: `${Number(d.differencePercent) > 0 ? "+" : ""}${d.differencePercent ?? "?"}`,
      });
    if (step.tool === "bureau")
      return t("risk.step.bureau", { score: String(d.score ?? "?"), late: String(d.delinquencies90d ?? "?"), worst: String(d.worstStatus ?? "") });
    return "";
  };

  const status = screening?.status;
  const used = new Set(screening?.steps.map((x) => x.tool));
  const decision = screening?.recommendation?.decision;

  return (
    <div className="page risk">
      <PageHead title={t("risk.title")} />

      <div className="risk__bar">
      <form className="search" onSubmit={start}>
        <label className="field">
          <span className="field__label">{t("financing.customer")}</span>
          <input className="input" value={customerId} onChange={(e) => setCustomerId(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
        <label className="field">
          <span className="field__label">{t("financing.amount")}</span>
          <input className="input" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} inputMode="decimal" />
        </label>
        <button className="btn btn--primary" type="submit" disabled={busy || status === "running"}>
          <IconAgent /> {t("risk.start")}
        </button>
      </form>
      <div className="risk__samples">
        <span className="muted">{t("risk.samples")}</span>
        {samples.map((x) => (
          <button key={x.id} type="button" className={`chip${customerId === x.id ? " is-active" : ""}`} onClick={() => pick(x)}>
            {x.id} <span className="muted">{money(x.amount)}</span>
          </button>
        ))}
        <button type="button" className="btn btn--quiet btn--sm" onClick={shuffle} disabled={busy || status === "running"}>
          {t("risk.shuffle")}
        </button>
      </div>
      </div>

      {problem && <Notice tone="danger">{problem}</Notice>}

      {screening && (
        <section className="screening" aria-live="polite" ref={sectionRef}>
          <header className="screening__head">
            <div>
              <div className="screening__id tabular">{screening.id}</div>
              <h2 className="section__title">
                {screening.customerName} <span className="muted">{screening.customerId}</span>
              </h2>
              <p className="muted">
                {t("risk.loan", { amount: money(screening.amount), segment: screening.segment })}
                {screening.agent && <> · <span title={screening.agent.sub}>{t("risk.agentId", { sub: shortId(screening.agent.sub) })}</span></>}
              </p>
            </div>
            <span className={`pill pill--${status}`}>{t(`risk.status.${status}` as Key)}</span>
          </header>

          <div className="screening__body">
          <ol className="timeline">
            {screening.steps
              .filter((x) => x.tool !== "recommendation")
              .map((step, i, list) => {
                const tool = TOOLS.find((x) => x.tool === step.tool)!;
                const last = i === list.length - 1 && status !== "running";
                return (
                  <li key={i} className={`tl tl--${step.outcome}`} ref={last ? lastRef : undefined}>
                    <span className="tl__icon"><tool.Icon size={18} /></span>
                    <div className="tl__body">
                      <div className="tl__top">
                        <strong>{t(tool.title)}</strong>
                        {step.outcome === "paused" ? (
                          <span className="stamp stamp--changed">{t("risk.paused")}</span>
                        ) : (
                          <Stamp outcome={step.outcome === "ok" ? "allowed" : step.outcome === "denied" ? "denied" : "error"} />
                        )}
                      </div>
                      {step.reason && (
                        <p className="tl__reason">
                          <span className="tl__why">{t("risk.why")}</span> “{step.reason}”
                        </p>
                      )}
                      <p className="tl__result">{stepText(step)}</p>
                      <code className="tl__scope">{tool.scope}</code>
                    </div>
                  </li>
                );
              })}
            {status === "running" && (
              <li className="tl tl--working" ref={lastRef}>
                <span className="tl__icon"><IconAgent size={18} /></span>
                <div className="tl__body"><p>{t("risk.working")}</p></div>
              </li>
            )}
            {status === "completed" &&
              TOOLS.filter((x) => !used.has(x.tool)).map((x) => (
                <li key={x.tool} className="tl tl--skipped">
                  <span className="tl__icon"><x.Icon size={18} /></span>
                  <div className="tl__body">
                    <div className="tl__top"><strong>{t(x.title)}</strong></div>
                    <p className="tl__result">{t("risk.notNeeded")}</p>
                  </div>
                </li>
              ))}
          </ol>

          <aside className="screening__side">
          {status === "running" && !decision && <p className="screening__waiting">{t("risk.sideWaiting")}</p>}

          {status === "awaiting_consent" &&
            (s.allow.approveBureauCheck ? (
              <div className="consent">
                <IconBureau size={26} />
                <div>
                  <h3>{t("risk.consentTitle", { name: screening.customerName })}</h3>
                  <p>{t("risk.consentBody")}</p>
                  {resumed && s.strongAuth && <p className="consent__ready">{t("risk.consentReady")}</p>}
                  <button className={`btn ${resumed && s.strongAuth ? "btn--primary" : "btn--foil"}`} onClick={() => void consent()} disabled={consenting}>
                    <IconShield /> {consenting ? t("risk.consenting") : t("risk.consent")}
                  </button>
                </div>
              </div>
            ) : (
              <Notice tone="foil">{t("risk.consentOther", { perm: permissions.approveBureauCheck })}</Notice>
            ))}

          {screening.consent && <p className="muted withIcon"><IconShield size={15} /> {t("risk.consentBy", { name: screening.consent.grantedBy ?? "?" })}</p>}

          {decision && (
            <div className={`verdict verdict--${decision}`}>
              <div className="verdict__top">
                <span className="verdict__label">{t("risk.recommendation")}</span>
                <span className={`stamp stamp--${decision === "approve" ? "allowed" : decision === "decline" ? "denied" : "changed"} stamp--land`}>{t(`risk.decision.${decision}` as Key)}</span>
              </div>
              <ul>
                {screening.recommendation!.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
              <p className="muted">{t("risk.humanDecides")}</p>
            </div>
          )}

          {status === "failed" && <Notice tone="danger">{t("risk.failed", { why: screening.error ?? "" })}</Notice>}
          </aside>
          </div>
        </section>
      )}


      {stepUpFor && (
        <Dialog title={t("stepup.title")} onClose={() => setStepUpFor(null)}>
          <p>{t("risk.stepUpBody")}</p>
          <div className="dialog__actions">
            <button className="btn btn--foil" onClick={() => void s.stepUp("/risk", { kind: "bureau_consent", screeningId: stepUpFor } satisfies PendingConsent)}>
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
