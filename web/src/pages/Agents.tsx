import { useEffect, useRef, useState, type RefObject } from "react";
import { useI18n, type Key } from "../lib/i18n";
import { methodName, takePendingAction, useSession } from "../lib/session";
import { useLedger } from "../lib/ledger";
import { PageHead } from "../components/Shell";
import { permissions } from "../policy";
import { Locked } from "../components/Locked";
import { clearStepUp, steppedUpRecently, stepUpWhy } from "../lib/stepup";
import { config } from "../config";
import { Dialog, IconAgent, IconLedger, IconLock, IconOrder, IconShield, IconSkip, IconStock, Notice, Stamp, shortId } from "../components/ui";

type PurchaseOrder = {
  id: string;
  product: string;
  units: number;
  total: number;
  status: "awaiting_approval" | "submitted";
  approvedBy: string | null;
};
type PendingApproval = { kind: "purchase_order"; id: string; limit: number | null; runId?: string | null };

// The AI restock run: the agent decides what to order and why; inventory-ops keeps the timeline and the limits.
type RestockTool = "stock" | "order" | "skip" | "finish" | "approval";
type Shortage = { sku: string; product: string; unitsShort: number; soldLast30Days: number | null; replacedBy: { sku: string; arrivesInDays: number } | null };
type RestockStep = {
  at: string;
  tool: RestockTool;
  scope: string | null;
  reason: string | null;
  outcome: "ok" | "waiting" | "skipped" | "denied" | "error";
  summary: string;
  sku?: string;
  by?: "person";
  data?: any;
};
type RestockRun = {
  id: string;
  status: "running" | "awaiting_approval" | "completed" | "failed";
  limit: number;
  agent: { sub: string } | null;
  shortages: Shortage[] | null;
  orders: { id: string; sku: string; status: string }[];
  steps: RestockStep[];
  summary: string[] | null;
  error: string | null;
};
const RESTOCK_TOOLS: Record<RestockTool, { title: Key; Icon: typeof IconAgent; path?: string }> = {
  stock: { title: "restock.tool.stock", Icon: IconStock, path: "/api/agent/restock/stock" },
  order: { title: "restock.tool.order", Icon: IconOrder, path: "/api/agent/restock/order" },
  skip: { title: "restock.tool.skip", Icon: IconSkip, path: "/api/agent/restock/skip" },
  finish: { title: "restock.tool.finish", Icon: IconLedger, path: "/api/agent/restock/finish" },
  approval: { title: "restock.tool.approval", Icon: IconShield },
};

export function Agents() {
  const { t, lang, money } = useI18n();
  const s = useSession();
  const { call, record, explain } = useLedger();
  const [orders, setOrders] = useState<PurchaseOrder[] | null>(null);
  const [limit, setLimit] = useState<number | null>(null);
  const [approving, setApproving] = useState<string | null>(null);
  const [approvedNow, setApprovedNow] = useState<string[]>([]);
  const [stepUpFor, setStepUpFor] = useState<string | null>(null);
  const [resumed, setResumed] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [restock, setRestock] = useState<RestockRun | null>(null);
  const [restocking, setRestocking] = useState(false);
  const seen = useRef(0); // restock steps already posted to the ledger
  const runRef = useRef<HTMLDivElement>(null);
  const lastRef = useRef<HTMLElement>(null);

  // Background reads of the run (not through the ledger): while the agent works, and after an approval.
  const fetchRun = async (runId: string): Promise<RestockRun | null> => {
    try {
      const r = await fetch(`${config.consoleApiUrl}/api/restock-runs/${encodeURIComponent(runId)}`, {
        headers: { Authorization: `Bearer ${s.accessToken}`, Accept: "application/json" },
      });
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  };
  const runId = restock?.id;
  const runLive = restock?.status === "running";
  useEffect(() => {
    if (!runId || !runLive || !s.accessToken) return;
    let stopped = false;
    const timer = window.setInterval(async () => {
      const next = await fetchRun(runId);
      if (next && !stopped) setRestock(next);
    }, 1200);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, runLive, s.accessToken]);

  // Follow the agent on screen: a new run scrolls into view, then each new step, the pause and the summary.
  const behavior: ScrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  useEffect(() => {
    if (restock?.id) runRef.current?.scrollIntoView({ behavior, block: "start" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restock?.id]);
  useEffect(() => {
    if (!restock?.steps.length) return;
    lastRef.current?.scrollIntoView({ behavior, block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restock?.steps.length, restock?.status]);

  // When the agent finishes (running -> anything else), show the purchase orders, with the one waiting for approval.
  const lastStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    const was = lastStatus.current;
    lastStatus.current = restock?.status;
    if (restock && was === "running" && restock.status !== "running") {
      setLimit(restock.limit);
      void loadOrders();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restock?.status]);

  // The agent's own calls go to the ledger, under its identity, as they appear (a person's approval is
  // already there: it was this console's own call).
  useEffect(() => {
    if (!restock) return;
    for (const step of restock.steps.slice(seen.current)) {
      if (step.by === "person") continue;
      const tool = RESTOCK_TOOLS[step.tool];
      record({
        actor: "agent",
        by: restock.agent?.sub ?? "inventory-agent",
        action: step.tool === "finish" ? t("restock.ledger.finish") : step.tool === "skip" ? t("restock.ledger.skip", { sku: step.sku ?? "" }) : t(tool.title),
        method: "POST",
        path: tool.path ?? "",
        status: step.outcome === "denied" ? 403 : step.outcome === "waiting" ? 202 : step.outcome === "error" ? 502 : 200,
        outcome: step.outcome === "denied" ? "denied" : step.outcome === "error" ? "error" : step.outcome === "waiting" ? "changed" : "allowed",
        reason: step.outcome === "denied" ? t("reason.scope", { scopes: step.scope ?? "" }) : step.outcome === "waiting" ? t("restock.ledger.waiting") : undefined,
      });
    }
    seen.current = restock.steps.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restock?.steps.length]);

  const loadOrders = async () => {
    const r = await call<PurchaseOrder[]>({ key: "action.listPurchaseOrders" }, "GET", "/api/purchase-orders");
    if (r.ok) setOrders(r.body);
  };

  // Back from step-up: show the orders again, with the one that was waiting ready to approve.
  useEffect(() => {
    if (!s.ready || !s.can.agents) return;
    const pending = takePendingAction<PendingApproval>();
    if (pending?.kind === "purchase_order") {
      setResumed(pending.id);
      setLimit(pending.limit);
      void loadOrders();
      if (pending.runId) {
        void fetchRun(pending.runId).then((r) => {
          if (r) {
            seen.current = r.steps.length;
            setRestock(r);
          }
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.ready, s.can.agents]);

  if (!s.accessKnown) return <div className="page"><PageHead title={t("agents.title")} /></div>;
  if (!s.can.agents) {
    return (
      <div className="page">
        <PageHead title={t("agents.title")} />
        <Locked rule={permissions.runAgents} action={{ key: "action.restock" }} method="POST" path="/api/restock-runs" />
      </div>
    );
  }

  const startRestock = async () => {
    setRestocking(true);
    setProblem("");
    setRestock(null);
    const r = await call<RestockRun>({ key: "action.restock" }, "POST", "/api/restock-runs");
    setRestocking(false);
    if (r.ok) {
      seen.current = 0;
      setRestock(r.body);
    } else setProblem(explain(r.status, r.body) ?? "");
  };

  const restockText = (step: RestockStep): React.ReactNode => {
    const d = step.data ?? {};
    const product = restock?.shortages?.find((x) => x.sku === step.sku)?.product ?? step.sku ?? "";
    if (step.outcome === "denied") return t("risk.step.denied", { scope: step.scope ?? "" });
    if (step.outcome === "error") return step.summary;
    if (step.tool === "stock") {
      const list: Shortage[] = d && Array.isArray(d) ? d : restock?.shortages ?? [];
      if (!list.length) return t("restock.stockNone");
      return (
        <>
          {t("restock.stock")}
          <ul className="tl__list">
            {list.map((x) => (
              <li key={x.sku}>
                {t("restock.short", { product: x.product, units: String(x.unitsShort), sold: String(x.soldLast30Days ?? "?") })}
                {x.replacedBy && <>; {t("restock.replaced", { sku: x.replacedBy.sku, days: String(x.replacedBy.arrivesInDays) })}</>}
              </li>
            ))}
          </ul>
        </>
      );
    }
    if (step.tool === "order") {
      const vars = { id: d.orderId ?? "", units: String(d.units ?? "?"), total: money(Number(d.total ?? 0)), limit: money(Number(d.limit ?? restock?.limit ?? 0)) };
      if (d.existing) return t("restock.orderedExisting", vars);
      return step.outcome === "waiting" ? t("restock.orderedWaiting", vars) : t("restock.ordered", vars);
    }
    if (step.tool === "skip") return t("restock.skipped", { product });
    if (step.tool === "approval") return t("restock.approved", { id: d.orderId ?? "", name: d.approvedBy ?? "" });
    return "";
  };

  // The API decides whether the sign-in is strong enough; the console only follows its answer.
  const approve = async (id: string) => {
    setApproving(id);
    setProblem("");
    const r = await call<PurchaseOrder>(
      { key: "action.approvePurchaseOrder", vars: { id } },
      "POST",
      `/api/purchase-orders/${encodeURIComponent(id)}/approve`,
      undefined,
      { withIdToken: true }
    );
    setApproving(null);
    setResumed(null);
    if (r.ok) {
      clearStepUp();
      setOrders((list) => (list ?? []).map((o) => (o.id === id ? r.body : o)));
      setApprovedNow((ids) => [...ids, id]);
      if (restock) {
        const next = await fetchRun(restock.id);
        if (next) setRestock(next);
      }
    } else if ((r.body as { error?: string })?.error === "step_up_required") {
      // First refusal: verify with IS. Just back from IS and still refused: say why, never loop.
      if (steppedUpRecently()) setProblem(t("stepup.apiDisagrees", { why: stepUpWhy(r.body) }));
      else setStepUpFor(id);
    }
    else setProblem(r.status === 409 ? t("po.alreadyApproved") : explain(r.status, r.body) ?? "");
  };

  return (
    <div className="page">
      <PageHead title={t("agents.title")} />

      <section className="restock" aria-labelledby="restock-title" aria-live="polite">
        <div className="restock__ask">
          <div>
            <h2 id="restock-title" className="section__title">{t("restock.title")}</h2>
            <p>{t("restock.body", { limit: money(restock?.limit ?? limit ?? 5000) })}</p>
          </div>
          <button className="btn btn--primary" onClick={() => void startRestock()} disabled={restocking || restock?.status === "running"}>
            <IconAgent /> {restocking || restock?.status === "running" ? t("agents.running") : t("restock.start")}
          </button>
        </div>

        {restock && (
          <div className="screening" ref={runRef}>
            <header className="screening__head">
              <div>
                <div className="screening__id tabular">{restock.id}</div>
                <h2 className="section__title">{t("restock.title")}</h2>
                {restock.agent && <p className="muted" title={restock.agent.sub}>{t("risk.agentId", { sub: shortId(restock.agent.sub) })}</p>}
              </div>
              <span className={`pill pill--${restock.status}`}>{t(`restock.status.${restock.status}` as Key)}</span>
            </header>
            <ol className="timeline">
              {restock.steps
                .filter((x) => x.tool !== "finish")
                .map((step, i, list) => {
                  const tool = RESTOCK_TOOLS[step.tool];
                  const cls = step.outcome === "skipped" ? "skip" : step.outcome;
                  const last = i === list.length - 1 && restock.status !== "running" && !restock.summary;
                  return (
                    <li key={i} className={`tl tl--${cls}`} ref={last ? (lastRef as RefObject<HTMLLIElement>) : undefined}>
                      <span className="tl__icon"><tool.Icon size={18} /></span>
                      <div className="tl__body">
                        <div className="tl__top">
                          <strong>
                            {t(tool.title)}
                            {step.sku && step.tool !== "approval" && <span className="muted"> · {restock.shortages?.find((x) => x.sku === step.sku)?.product ?? step.sku}</span>}
                          </strong>
                          {step.outcome === "waiting" ? (
                            <span className="stamp stamp--changed">{t("restock.waiting")}</span>
                          ) : step.outcome === "skipped" ? null : (
                            <Stamp outcome={step.outcome === "ok" ? "allowed" : step.outcome === "denied" ? "denied" : "error"} />
                          )}
                        </div>
                        {step.reason && (
                          <p className="tl__reason">
                            <span className="tl__why">{t("risk.why")}</span> “{step.reason}”
                          </p>
                        )}
                        <div className="tl__result">{restockText(step)}</div>
                        {step.scope && <code className="tl__scope">{step.scope}</code>}
                      </div>
                    </li>
                  );
                })}
              {restock.status === "running" && (
                <li className="tl tl--working" ref={lastRef as RefObject<HTMLLIElement>}>
                  <span className="tl__icon"><IconAgent size={18} /></span>
                  <div className="tl__body"><p>{t("restock.working")}</p></div>
                </li>
              )}
            </ol>
            {restock.summary && (
              <div className="restock__summary" ref={lastRef as RefObject<HTMLDivElement>}>
                <strong>{t("restock.summary")}</strong>
                <ul>
                  {restock.summary.map((x) => <li key={x}>{x}</li>)}
                </ul>
              </div>
            )}
            {restock.status === "awaiting_approval" && <Notice tone="foil">{t("restock.approveBelow")}</Notice>}
            {restock.status === "failed" && <Notice tone="danger">{t("restock.failed", { why: restock.error ?? "" })}</Notice>}
          </div>
        )}
      </section>

      {orders && (
        <section className="orders" aria-labelledby="po-title">
          <h2 id="po-title" className="section__title">{t("po.title")}</h2>
          <p className="section__lead">
            {limit !== null ? t("po.mandate", { limit: money(limit) }) : t("po.mandateUnknown")}
          </p>
          {resumed && s.strongAuth && (
            <Notice tone="foil">
              <IconShield /> {t("stepup.done", { methods: s.amr.map((m) => methodName(m, lang)).join(" + ") })}
            </Notice>
          )}
          {problem && <Notice tone="danger">{problem}</Notice>}
          {orders.length === 0 ? (
            <p className="muted">{t("po.none")}</p>
          ) : (
            <table className="table table--orders">
              <thead>
                <tr>
                  <th scope="col">{t("po.order")}</th>
                  <th scope="col">{t("po.product")}</th>
                  <th scope="col" className="num">{t("po.units")}</th>
                  <th scope="col" className="num">{t("po.total")}</th>
                  <th scope="col" className="table__action">{t("po.status")}</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
                  <tr key={o.id}>
                    <th scope="row" className="tabular">{o.id}</th>
                    <td>{o.product}</td>
                    <td className="num">{o.units}</td>
                    <td className="num">{money(o.total)}</td>
                    <td className="table__action">
                      {approvedNow.includes(o.id) ? (
                        <span className="withIcon">
                          <Stamp outcome="allowed" land /> <span className="muted">{t("po.approvedBy", { name: o.approvedBy ?? "" })}</span>
                        </span>
                      ) : o.status === "submitted" ? (
                        <span className="badge badge--teller">{o.approvedBy ? t("po.submittedBy", { name: o.approvedBy }) : t("po.submittedByAgent")}</span>
                      ) : (
                        <span className="withIcon">
                          <span className="badge badge--foil">{t("po.awaiting")}</span>
                          {s.allow.approvePurchaseOrders ? (
                            <button
                              className={`btn btn--sm ${resumed === o.id && s.strongAuth ? "btn--primary" : "btn--secondary"}`}
                              disabled={approving !== null}
                              onClick={() => void approve(o.id)}
                            >
                              {!s.strongAuth && <IconShield size={15} />}
                              {approving === o.id ? t("po.approving") : t("po.approve")}
                            </button>
                          ) : (
                            <span className="muted withIcon">
                              <IconLock size={15} /> {t("perm.missing", { perm: permissions.approvePurchaseOrders })}
                            </span>
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}


      {stepUpFor && (
        <Dialog title={t("stepup.title")} onClose={() => setStepUpFor(null)}>
          <p>{t("po.stepUpBody")}</p>
          <div className="dialog__actions">
            <button className="btn btn--foil" onClick={() => void s.stepUp("/agents", { kind: "purchase_order", id: stepUpFor, limit, runId: restock?.id ?? null } satisfies PendingApproval)}>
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
