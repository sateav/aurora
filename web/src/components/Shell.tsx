import { useEffect, useRef, useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { LanguagePicker, useI18n } from "../lib/i18n";
import { useSession } from "../lib/session";
import { useLedger } from "../lib/ledger";
import { describe, useAuditTrail, type AuditTrail } from "../lib/auditTrail";
import {
  IconAgent, IconClose, IconCustomers, IconFinancing, IconHome, IconLedger, IconLock, IconPerson, IconRisk, IconRoom, IconShield, IconToken, Mark, Notice, Stamp, shortId,
} from "./ui";

// The roles that give the person console permissions, by their names in IS (customers, financing, agents).
export function RoleBadges() {
  const { t } = useI18n();
  const s = useSession();
  const held = s.consoleRoles;
  if (held.length === 0) return <span className="badge badge--muted">{t("role.none")}</span>;
  return (
    <>
      {held.map((r) => (
        <span key={r} className="badge badge--role">{r}</span>
      ))}
    </>
  );
}

// Posts to the ledger when IS changes the person's roles mid-session (seen through the console
// API's live check), and when IS stops accepting the token.
function IdentityWatcher() {
  const { t } = useI18n();
  const s = useSession();
  const { record } = useLedger();
  const last = useRef<{ sub: string; roles: string[]; perms: string[] } | null>(null);
  const sub = String(s.access?.sub ?? "");
  const key = s.rolesSource === "is" ? `${[...s.roles].sort().join(",")}|${[...s.permissions].sort().join(",")}` : null;

  useEffect(() => {
    if (key === null || !sub) return;
    const prev = last.current;
    last.current = { sub, roles: s.roles, perms: s.permissions };
    if (!prev || prev.sub !== sub) return;
    const diff = (now: string[], before: string[]) => [now.filter((x) => !before.includes(x)), before.filter((x) => !now.includes(x))];
    const [added, removed] = diff(s.roles, prev.roles);
    const [permsAdded, permsRemoved] = diff(s.permissions, prev.perms);
    if (added.length + removed.length + permsAdded.length + permsRemoved.length === 0) return;
    record({
      actor: "is",
      by: s.name,
      action: t("ledger.rolesChanged"),
      method: "GET",
      path: "/api/me",
      status: 200,
      outcome: "changed",
      reason: [
        added.length ? t("ledger.rolesAdded", { roles: added.join(", ") }) : "",
        removed.length ? t("ledger.rolesRemoved", { roles: removed.join(", ") }) : "",
        permsAdded.length ? t("ledger.permsAdded", { perms: permsAdded.join(", ") }) : "",
        permsRemoved.length ? t("ledger.permsRemoved", { perms: permsRemoved.join(", ") }) : "",
      ]
        .filter(Boolean)
        .join("; "),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sub]);

  useEffect(() => {
    if (!s.sessionEnded) return;
    record({ actor: "is", by: s.name, action: t("ledger.sessionEnded"), method: "GET", path: "/api/me", status: 401, outcome: "denied" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.sessionEnded]);
  return null;
}

function Rail() {
  const { t } = useI18n();
  const s = useSession();
  const groups = [
    [{ to: "/home", label: t("nav.home"), Icon: IconHome, allowed: true }],
    [
      { to: "/customers", label: t("nav.customers"), Icon: IconCustomers, allowed: s.can.customers },
      { to: "/financing", label: t("nav.financing"), Icon: IconFinancing, allowed: s.can.financing },
    ],
    [
      { to: "/agents", label: t("nav.agents"), Icon: IconAgent, allowed: s.can.agents },
      { to: "/risk", label: t("nav.risk"), Icon: IconRisk, allowed: s.can.risk },
      { to: "/room", label: t("nav.room"), Icon: IconRoom, allowed: s.can.agents },
    ],
    [{ to: "/token", label: t("nav.token"), Icon: IconToken, allowed: true }],
  ];
  return (
    <nav className="rail" aria-label={t("brand.console")}>
      {groups.map((items, g) => (
        <div className="rail__group" key={g}>
          {items.map(({ to, label, Icon, allowed }) => (
            <NavLink key={to} to={to} className={({ isActive }) => `rail__link${isActive ? " is-active" : ""}${allowed ? "" : " is-locked"}`}>
              <Icon />
              <span>{label}</span>
              {!allowed && (
                <span className="rail__lock" title={t("nav.locked")}>
                  <IconLock size={15} />
                  <span className="sr-only">{t("nav.locked")}</span>
                </span>
              )}
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  );
}

function Topbar() {
  const { t } = useI18n();
  const s = useSession();
  return (
    <header className="topbar">
      <div className="topbar__brand">
        <Mark size={28} />
        <span className="topbar__name">{t("brand.name")}</span>
        <span className="topbar__product">{t("brand.console")}</span>
      </div>
      <div className="topbar__roles">
        <RoleBadges />
        <span className={`topbar__source${s.rolesSource === "is" ? " is-live" : ""}`}>
          {s.rolesSource === "is" ? t("role.live") : t("role.fromToken")}
        </span>
      </div>
      <div className="topbar__end">
        <LanguagePicker />
        <details className="usermenu">
          <summary className="usermenu__button">
            <span className="usermenu__avatar" aria-hidden="true">{(s.name || "?").slice(0, 1).toUpperCase()}</span>
            <span className="usermenu__name">{s.name}</span>
          </summary>
          <div className="usermenu__panel">
            <button className="usermenu__item" onClick={() => void s.switchUser()}>{t("nav.switchUser")}</button>
            <button className="usermenu__item" onClick={() => void s.signOut()}>{t("nav.signOut")}</button>
          </div>
        </details>
      </div>
    </header>
  );
}

function Clock({ at }: { at: Date }) {
  const { locale } = useI18n();
  return (
    <time className="entry__time tabular" dateTime={at.toISOString()}>
      {at.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: locale === "en-US" ? "h12" : "h23" })}
    </time>
  );
}

function Decisions() {
  const { t } = useI18n();
  const { entries } = useLedger();
  if (entries.length === 0) return <p className="ledger__empty">{t("ledger.empty")}</p>;
  return (
    <ol className="ledger__list" aria-live="polite">
      {entries.map((e, i) => (
        <li key={e.id} className={`entry entry--${e.outcome}`}>
          <div className="entry__top">
            <Clock at={e.at} />
            <Stamp outcome={e.outcome} land={i === 0} />
          </div>
          <div className="entry__action">{e.action}</div>
          <div className="entry__by">
            {e.actor === "agent" ? <IconAgent size={15} /> : e.actor === "is" ? <IconShield size={15} /> : <IconPerson size={15} />}
            <span title={e.by}>
              {e.actor === "agent" ? t("ledger.agent") : e.actor === "is" ? t("ledger.is") : t("ledger.person")}: {shortId(e.by)}
            </span>
          </div>
          <div className="entry__call">
            <span className="entry__method">{e.method}</span> {e.path}
            {e.status > 0 && <span className="entry__status"> {e.status}</span>}
          </div>
          {e.reason && <div className="entry__reason">{e.reason}</div>}
        </li>
      ))}
    </ol>
  );
}

// What Choreo IAM itself recorded (its audit log), translated by the console API.
function IsTrail({ trail }: { trail: AuditTrail }) {
  const { t } = useI18n();
  if (trail.configured === false) return <p className="ledger__empty">{t("audit.notConfigured")}</p>;
  return (
    <>
      {trail.problem && <p className="ledger__note ledger__note--problem">{t("audit.problem", { message: trail.problem })}</p>}
      {trail.configured && !trail.namesFromIs && <p className="ledger__note">{t("audit.masked")}</p>}
      {trail.events.length === 0 ? (
        <p className="ledger__empty">{t("audit.empty")}</p>
      ) : (
        <ol className="ledger__list" aria-live="polite">
          {trail.events.map((e, i) => {
            const { action, detail } = describe(e, t);
            return (
              <li key={e.seq} className={`entry entry--${e.outcome} entry--is`}>
                <div className="entry__top">
                  <Clock at={new Date(e.at)} />
                  <Stamp outcome={e.outcome} land={i === 0} />
                </div>
                <div className="entry__action">{action}</div>
                <div className="entry__by">
                  {e.type === "agent_login" ? <IconAgent size={15} /> : <IconShield size={15} />}
                  <span>{t("audit.recorded")}</span>
                </div>
                {detail && <div className="entry__reason">{detail}</div>}
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}

function LedgerPanel({ open, onClose, trail }: { open: boolean; onClose: () => void; trail: AuditTrail }) {
  const { t } = useI18n();
  const { entries, clear } = useLedger();
  const s = useSession();
  const [tab, setTab] = useState<"decisions" | "is">("decisions");
  const showIs = s.allow.getAuditTrail && tab === "is";
  return (
    <aside className={`ledger${open ? " is-open" : ""}`} aria-label={t("ledger.title")}>
      <header className="ledger__head">
        <div>
          <h2 className="ledger__title">{t("ledger.title")}</h2>
        </div>
        <div className="ledger__tools">
          {!showIs && entries.length > 0 && (
            <button className="btn btn--quiet btn--sm" onClick={clear}>
              {t("ledger.clear")}
            </button>
          )}
          <button className="btn btn--quiet btn--icon ledger__close" onClick={onClose} aria-label={t("ledger.close")}>
            <IconClose />
          </button>
        </div>
      </header>
      {s.allow.getAuditTrail && (
        <div className="ledger__tabs" role="tablist" aria-label={t("ledger.title")}>
          {(["decisions", "is"] as const).map((k) => (
            <button
              key={k}
              role="tab"
              aria-selected={tab === k}
              className={`ledger__tab${tab === k ? " is-active" : ""}`}
              onClick={() => setTab(k)}
            >
              {k === "is" && <IconShield size={15} />}
              {t(k === "is" ? "ledger.tab.is" : "ledger.tab.decisions")}
              <span className="ledger__tabcount tabular">{k === "is" ? trail.events.length : entries.length}</span>
            </button>
          ))}
        </div>
      )}
      {showIs ? <IsTrail trail={trail} /> : <Decisions />}
    </aside>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const { entries } = useLedger();
  const s = useSession();
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const trail = useAuditTrail(); // polled even with the panel closed, so it's current when opened
  return (
    <div className="shell">
      <IdentityWatcher />
      <Topbar />
      <Rail />
      <main className="main" id="main">
        {s.sessionEnded && (
          <Notice tone="danger">
            <div className="ended">
              <strong>{t("session.endedTitle")}</strong>
              <span>{t("session.endedBody")}</span>
              <button className="btn btn--sm btn--secondary" onClick={() => void s.signOut()}>
                {t("session.signInAgain")}
              </button>
            </div>
          </Notice>
        )}
        {children}
      </main>
      <LedgerPanel open={ledgerOpen} onClose={() => setLedgerOpen(false)} trail={trail} />
      <button className="ledger__toggle btn btn--primary" onClick={() => setLedgerOpen(true)}>
        <IconLedger /> {t("ledger.open")}
        {entries.length > 0 && <span className="ledger__count tabular">{entries.length}</span>}
      </button>
    </div>
  );
}

export function PageHead({ title, lead, children }: { title: string; lead?: string; children?: ReactNode }) {
  return (
    <header className="page__head">
      <h1 className="page__title">{title}</h1>
      {lead && <p className="page__lead">{lead}</p>}
      {children}
    </header>
  );
}
