import { useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../lib/i18n";
import type { Outcome } from "../lib/ledger";

// ---------- Security-print ornaments ----------

/** A guilloche rosette (hypotrochoid curves), the fine-line pattern of banknotes and cheques. */
export function Rosette({ size = 220, petals = 18, rings = 5, className }: { size?: number; petals?: number; rings?: number; className?: string }) {
  const c = size / 2;
  const paths = Array.from({ length: rings }, (_, ring) => {
    const R = c * (0.92 - ring * 0.09);
    const r = R / petals;
    const d = r * (2.4 + ring * 0.35);
    const pts: string[] = [];
    for (let i = 0; i <= 720; i++) {
      const t = (i / 720) * Math.PI * 2;
      const k = (R - r) / r;
      const x = c + (R - r - d * 0.25) * Math.cos(t) + d * Math.cos(k * t) * 0.5;
      const y = c + (R - r - d * 0.25) * Math.sin(t) - d * Math.sin(k * t) * 0.5;
      pts.push(`${i ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`);
    }
    return pts.join("") + "Z";
  });
  return (
    <svg className={className} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" focusable="false">
      {paths.map((d, i) => (
        <path key={i} d={d} fill="none" stroke="currentColor" strokeWidth={0.55} opacity={0.75 - i * 0.1} />
      ))}
    </svg>
  );
}

/** A band of interleaved sine waves, used as the border of security documents. */
export function WaveBand({ className }: { className?: string }) {
  const w = 600;
  const h = 28;
  const lines = Array.from({ length: 7 }, (_, j) => {
    const phase = (j * Math.PI) / 7;
    const pts: string[] = [];
    for (let x = 0; x <= w; x += 3) {
      const y = h / 2 + Math.sin(x / 11 + phase) * 8 * Math.cos(x / 97 + j) + Math.sin(x / 5.3 + phase * 2) * 2;
      pts.push(`${x ? "L" : "M"}${x},${y.toFixed(2)}`);
    }
    return pts.join("");
  });
  return (
    <svg className={className} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
      {lines.map((d, i) => (
        <path key={i} d={d} fill="none" stroke="currentColor" strokeWidth={0.6} opacity={0.55} />
      ))}
    </svg>
  );
}

/** The bank's mark: an aurora arc over the horizon. */
export function Mark({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="7" fill="var(--intaglio)" />
      <path d="M6 23a10 10 0 0 1 20 0" fill="none" stroke="var(--paper)" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M10.5 23a5.5 5.5 0 0 1 11 0" fill="none" stroke="var(--foil-light)" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

// ---------- Stamps ----------

/** A rubber stamp: the ledger's verdict on an API call. */
/** A UUID shortened for the screen (a3fcd25b…); show the whole one in a title. Anything else as it is. */
export const shortId = (value: string): string =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? `${value.slice(0, 8)}…` : value;

export function Stamp({ outcome, land = false }: { outcome: Outcome; land?: boolean }) {
  const { t } = useI18n();
  const label = { allowed: t("ledger.allowed"), denied: t("ledger.denied"), error: t("ledger.error"), changed: t("ledger.changed") }[outcome];
  return (
    <span className={`stamp stamp--${outcome}${land ? " stamp--land" : ""}`} role="status">
      {label}
    </span>
  );
}

// ---------- Icons (inline, 20px grid) ----------

const icon = (d: ReactNode) =>
  function Icon({ size = 18 }: { size?: number }) {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        {d}
      </svg>
    );
  };

export const IconLock = icon(<><rect x="4" y="9" width="12" height="8" rx="1.5" /><path d="M7 9V6.5a3 3 0 0 1 6 0V9" /></>);
export const IconPerson = icon(<><circle cx="10" cy="6.5" r="3" /><path d="M4 17c.8-3.2 3.2-5 6-5s5.2 1.8 6 5" /></>);
export const IconAgent = icon(<><rect x="4" y="6" width="12" height="10" rx="2" /><path d="M10 3v3M7.5 11h.01M12.5 11h.01M8 14h4" /></>);
export const IconHome = icon(<><path d="M3.5 9 10 3.5 16.5 9" /><path d="M5.5 8v8h9V8" /></>);
export const IconCustomers = icon(<><circle cx="7.5" cy="7" r="2.5" /><path d="M3 16c.6-2.6 2.3-4 4.5-4s3.9 1.4 4.5 4" /><path d="M13 5.2a2.4 2.4 0 1 1 0 4.6M14.5 12.2c1.4.5 2.2 1.8 2.5 3.8" /></>);
export const IconFinancing = icon(<><rect x="3" y="5" width="14" height="10" rx="1.5" /><path d="M3 8.5h14M6 12h3" /></>);
export const IconToken = icon(<><path d="M5 3.5h7l3 3V16.5H5z" /><path d="M12 3.5v3h3M7.5 10h5M7.5 13h3" /></>);
export const IconLedger = icon(<><path d="M5 3.5h10v13H5z" /><path d="M8 7h4M8 10h4M8 13h2" /></>);
export const IconShield = icon(<><path d="M10 2.8 16 5v4.5c0 3.8-2.6 6.4-6 7.7-3.4-1.3-6-3.9-6-7.7V5z" /><path d="m7.4 9.8 1.8 1.8 3.6-3.6" /></>);
export const IconClose = icon(<path d="m5 5 10 10M15 5 5 15" />);
export const IconRisk = icon(<><path d="M3.5 16.5h13" /><path d="M5.5 13.5 9 9.5l2.5 2.5 4-5" /><path d="M13 7h2.5v2.5" /></>);
export const IconBureau = icon(<><rect x="4" y="3.5" width="12" height="13" rx="1.5" /><path d="M7 7.5h6M7 10.5h6M7 13.5h3.5" /></>);
export const IconIncome = icon(<><circle cx="10" cy="10" r="6.5" /><path d="M12 7.6c-.4-.6-1.1-.9-2-.9-1.2 0-2 .6-2 1.5 0 2.2 4.2 1.1 4.2 3.4 0 .9-.9 1.6-2.2 1.6-1 0-1.8-.4-2.2-1M10 5.5v1.2M10 13.3v1.2" /></>);
export const IconStock = icon(<><path d="M10 3 16.5 6.5v7L10 17l-6.5-3.5v-7z" /><path d="M3.5 6.5 10 10l6.5-3.5M10 10v7" /></>);
export const IconOrder = icon(<><path d="M2.5 5.5h9v7.5h-9z" /><path d="M11.5 8.5h3l2.5 2.8V13h-5.5" /><circle cx="5.5" cy="14.5" r="1.4" /><circle cx="14" cy="14.5" r="1.4" /></>);
export const IconRoom = icon(<><path d="M3.5 5.5h9v6h-5l-3 2.5v-2.5h-1z" /><path d="M12.5 8h4v6h-1v2.5l-3-2.5H9" /></>);
export const IconSkip = icon(<><circle cx="10" cy="10" r="6.5" /><path d="m5.5 14.5 9-9" /></>);

// ---------- Small pieces ----------

export function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(id);
  }, []);
  const left = Math.max(0, until - now);
  const m = Math.floor(left / 60);
  const s = left % 60;
  return <span className="tabular">{`${m}:${String(s).padStart(2, "0")}`}</span>;
}

export function Notice({ tone = "info", children }: { tone?: "info" | "danger" | "success" | "foil"; children: ReactNode }) {
  return <div className={`notice notice--${tone}`}>{children}</div>;
}

/** Modal dialog with focus moved inside and Escape to close. */
export function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("button, [href], input")?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="dialog__backdrop" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title" ref={ref} onClick={(e) => e.stopPropagation()}>
        <WaveBand className="dialog__band" />
        <h2 id="dialog-title" className="dialog__title">
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}
