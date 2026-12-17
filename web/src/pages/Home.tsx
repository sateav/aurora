import { useI18n, type Key } from "../lib/i18n";
import { methodName, useSession } from "../lib/session";
import { PageHead, RoleBadges } from "../components/Shell";
import { permissions, sections } from "../policy";
import { Countdown, IconLock, IconShield, Notice, Rosette } from "../components/ui";

export function Home() {
  const { t, lang } = useI18n();
  const s = useSession();
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "home.morning" : hour < 19 ? "home.afternoon" : "home.evening";
  const now = Math.floor(Date.now() / 1000);

  type Cap = { label: Key; rule: string; state: "allowed" | "stepup" | "denied" };
  const withMfa = (ok: boolean) => (!ok ? "denied" : s.strongAuth ? "allowed" : "stepup");
  const P = permissions;
  const caps: Cap[] = [
    { label: "cap.lookup", rule: P.getCustomers, state: s.allow.getCustomers ? "allowed" : "denied" },
    { label: "cap.review", rule: P.getFinancingOptions, state: s.allow.getFinancingOptions ? "allowed" : "denied" },
    { label: "cap.approve", rule: P.approveFinancing, state: withMfa(s.allow.approveFinancing) },
    { label: "cap.agent", rule: P.runAgents, state: s.allow.runAgents ? "allowed" : "denied" },
    { label: "cap.approvePo", rule: P.approvePurchaseOrders, state: withMfa(s.allow.approvePurchaseOrders) },
    { label: "cap.screen", rule: P.runCreditScreening, state: s.allow.runCreditScreening ? "allowed" : "denied" },
    { label: "cap.bureau", rule: P.approveBureauCheck, state: withMfa(s.allow.approveBureauCheck) },
    { label: "cap.audit", rule: P.getAuditTrail, state: s.allow.getAuditTrail ? "allowed" : "denied" },
  ];

  return (
    <div className="page">
      <PageHead title={t(greeting, { name: s.name })} />

      <div className="home">
        <section className="document" aria-labelledby="identity-title">
          <Rosette className="document__rosette" size={420} petals={22} rings={6} />
          <h2 id="identity-title" className="section__title">
            {t("home.identity")}
          </h2>
          <dl className="facts">
            <div>
              <dt>{t("token.holder")}</dt>
              <dd>
                {s.name}
                {s.email && <span className="facts__sub">{s.email}</span>}
              </dd>
            </div>
            <div>
              <dt>{t("home.roles")}</dt>
              <dd className="facts__badges">
                <RoleBadges />
              </dd>
            </div>
            <div>
              <dt>{t("home.howSignedIn")}</dt>
              <dd>
                <span className={`seal${s.strongAuth ? " seal--strong" : ""}`}>
                  <IconShield size={16} /> {s.strongAuth ? t("home.strong") : t("home.passwordOnly")}
                </span>
                {s.strongAuth && s.amr.length > 0 && <span className="facts__sub">{s.amr.map((m) => methodName(m, lang)).join(" + ")}</span>}
              </dd>
            </div>
          </dl>
          {!s.anySection && s.rolesCheckedAt !== null && <Notice tone="info">{t("home.noRoles", { customers: sections.customers, financing: sections.financing, agents: sections.agents })}</Notice>}
          <p className="document__foot">
            {s.expiresAt > now ? (
              <>
                {t("home.session", { time: "" })}
                <Countdown until={s.expiresAt} />
              </>
            ) : (
              t("home.sessionExpired")
            )}
          </p>
          {(s.allow.approveFinancing || s.allow.approvePurchaseOrders) && !s.strongAuth && (
            <button className="btn btn--foil" onClick={() => void s.stepUp("/home")}>
              <IconShield /> {t("home.stepUpNow")}
            </button>
          )}
        </section>

        <section aria-labelledby="caps-title">
          <h2 id="caps-title" className="section__title">
            {t("home.capabilities")}
          </h2>
          <ul className="caps">
            {caps.map((c) => (
              <li key={c.label} className={`cap cap--${c.state}`}>
                <div>
                  <div className="cap__label">{t(c.label)}</div>
                  <code className="cap__rule">{c.rule}</code>
                </div>
                <div className="cap__state">
                  {c.state === "denied" && <IconLock size={15} />}
                  {c.state === "stepup" && <IconShield size={15} />}
                  {c.state === "allowed" ? t("cap.allowed") : c.state === "stepup" ? t("cap.needsStepUp") : t("cap.denied")}
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
