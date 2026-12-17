import { useState } from "react";
import { useI18n } from "../lib/i18n";
import { methodName, useSession } from "../lib/session";
import { PageHead } from "../components/Shell";
import { Countdown, Notice, Rosette, WaveBand } from "../components/ui";

const str = (v: unknown) => (Array.isArray(v) ? v.join(", ") : v == null ? "" : String(v));

export function Token() {
  const { t, lang, dateTime } = useI18n();
  const s = useSession();
  const [raw, setRaw] = useState(false);
  const a = s.access;

  return (
    <div className="page">
      <PageHead title={t("token.title")} />

      {!a ? (
        <Notice tone="info">{t("token.notJwt")}</Notice>
      ) : (
        <article className="certificate" aria-label={t("token.access")}>
          <WaveBand className="certificate__band" />
          <Rosette className="certificate__rosette" size={420} petals={24} rings={6} />
          <div className="certificate__body">
            <div className="certificate__head">
              <h2 className="certificate__title">{t("token.access")}</h2>
              <div className="certificate__serial tabular">{str(a.jti) || str(a.sub)}</div>
            </div>
            <dl className="facts facts--grid">
              <div><dt>{t("token.holder")}</dt><dd>{s.name}<span className="facts__sub tabular">{str(a.sub)}</span></dd></div>
              <div><dt>{t("token.type")}</dt><dd>{str(a.aut) === "AGENT" ? t("ledger.agent") : t("token.person")}<span className="facts__sub">aut = {str(a.aut) || "—"}</span></dd></div>
              <div><dt>{t("token.issuer")}</dt><dd className="breakable">{str(a.iss)}</dd></div>
              <div><dt>{t("token.audience")}</dt><dd className="breakable tabular">{str(a.aud)}</dd></div>
              <div><dt>{t("token.rolesInToken")}</dt><dd>{s.tokenRoles.join(", ") || "—"}</dd></div>
              {s.rolesSource === "is" && (
                <div>
                  <dt>{t("token.rolesNow")}</dt>
                  <dd>
                    {s.roles.join(", ") || "—"}
                  </dd>
                </div>
              )}
              <div><dt>{t("token.scopes")}</dt><dd className="breakable">{s.scopes.join(" ") || "—"}</dd></div>
              {s.permissionsSource === "is" && (
                <div>
                  <dt>{t("token.permsNow")}</dt>
                  <dd className="breakable">{s.permissions.join(" ") || "—"}</dd>
                </div>
              )}
              <div><dt>{t("token.issued")}</dt><dd>{a.iat ? dateTime(Number(a.iat)) : "—"}</dd></div>
              <div><dt>{t("token.expires")}</dt><dd>{a.exp ? <>{dateTime(Number(a.exp))}<span className="facts__sub"><Countdown until={Number(a.exp)} /></span></> : "—"}</dd></div>
              <div><dt>{t("token.methods")}</dt><dd>{s.amr.map((m) => methodName(m, lang)).join(" + ") || "—"}</dd></div>
              <div><dt>{t("token.level")}</dt><dd className="tabular">{s.acr || "—"}</dd></div>
            </dl>
          </div>
          <WaveBand className="certificate__band certificate__band--bottom" />
        </article>
      )}

      <button className="btn btn--quiet" onClick={() => setRaw((r) => !r)} aria-expanded={raw}>
        {raw ? t("token.hideRaw") : t("token.raw")}
      </button>
      {raw && (
        <div className="raw">
          <div>
            <h3 className="section__subtitle">{t("token.access")}</h3>
            <pre className="code">{JSON.stringify(s.access, null, 2)}</pre>
          </div>
          <div>
            <h3 className="section__subtitle">{t("token.id")}</h3>
            <pre className="code">{JSON.stringify(s.id, null, 2)}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
