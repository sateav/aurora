import { useEffect, useRef, useState } from "react";
import { useI18n } from "../lib/i18n";
import { takePendingAction, useSession } from "../lib/session";
import { useLedger } from "../lib/ledger";
import { config } from "../config";
import { PageHead } from "../components/Shell";
import { permissions } from "../policy";
import { Locked } from "../components/Locked";
import { clearStepUp, steppedUpRecently, stepUpWhy } from "../lib/stepup";
import { Dialog, IconAgent, IconLock, IconPerson, IconShield, Notice, Stamp } from "../components/ui";

// The agents' room ("Mesa de agentes"). Mariana talks to the agents in one conversation; an agent she names
// (@inventario) works with its own identity, and asks another agent when it needs one (agent to agent). In the
// margin, what Choreo IAM saw on every call: who asked, for whom, with which permission, and the verdict.

type Message = { seq: number; at: string; type: "message"; from: { kind: "person" | "agent" | "system"; name: string }; text: string };
type Card = { type: "purchase_order"; poId: string; sku: string; units: number; total: number; supplier: string; limit: number };
type Note = {
  seq: number;
  at: string;
  type: "note";
  actor: string | null;
  asks: string | null;
  onBehalfOf: string | null;
  permission: string | null;
  verdict: "allowed" | "denied" | "waiting";
  detail: string;
  card?: Card;
};
type Entry = Message | Note;
type Room = { id: string; title: string; createdBy: string | null; seq: number; entries: Entry[] };
// What waits for Mariana's second factor: an order above the agent's limit.
type PendingApproval = { kind: "room_purchase_order"; roomId: string; poId: string };
type Approval = { kind: PendingApproval["kind"]; id: string };

// Each message with the notes that came after it, side by side: the margin stays next to its line.
type Row = { message: Message | null; notes: Note[] };
function rowsOf(entries: Entry[]): Row[] {
  const rows: Row[] = [];
  for (const e of entries) {
    if (e.type === "message") rows.push({ message: e, notes: [] });
    else if (rows.length) rows[rows.length - 1].notes.push(e);
    else rows.push({ message: null, notes: [e] });
  }
  return rows;
}

const ROOM_KEY = "aurora.room"; // the open room, kept for the tab: it survives the trip to IS for step-up
const remember = (id: string | null) => {
  try {
    if (id) sessionStorage.setItem(ROOM_KEY, id);
    else sessionStorage.removeItem(ROOM_KEY);
  } catch {
    // private mode: the room just isn't remembered
  }
};
const remembered = () => {
  try {
    return sessionStorage.getItem(ROOM_KEY);
  } catch {
    return null;
  }
};

// What Mariana can ask, ready to send.
const PROMPTS = [
  "@inventory We're out of LAP-14 and Central Distribution can't deliver for 6 weeks. Get 10 from another supplier.",
  "@inventory A school district wants 25 TAB-11 tablets this week, and Atlantic is out until next month. Find them somewhere else.",
  "@inventory Central's TV-55s are stuck at the port for 3 weeks. Get 15 from a new supplier before the weekend sale.",
];

export function Room() {
  const { t, money } = useI18n();
  const s = useSession();
  const { call, explain } = useLedger();
  const [room, setRoom] = useState<Room | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [approving, setApproving] = useState<string | null>(null);
  const [approved, setApproved] = useState<string[]>([]);
  const [stepUpFor, setStepUpFor] = useState<Approval | null>(null);
  const [resumed, setResumed] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  // Open the remembered room (or none), and after step-up, the order that was waiting.
  useEffect(() => {
    if (!s.ready || !s.can.agents) return;
    const pending = takePendingAction<PendingApproval>();
    const known = pending?.kind === "room_purchase_order";
    const id = known ? pending.roomId : remembered();
    if (known) setResumed(pending.poId);
    if (id) void open(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.ready, s.can.agents]);

  // Follow the room: new lines and notes since the last one (background polling, not through the ledger).
  const roomId = room?.id;
  useEffect(() => {
    if (!roomId || !s.accessToken) return;
    let stopped = false;
    const poll = async () => {
      try {
        const after = room?.seq ?? 0;
        const r = await fetch(`${config.consoleApiUrl}/api/rooms/${encodeURIComponent(roomId)}?after=${after}`, {
          headers: { Authorization: `Bearer ${s.accessToken}`, Accept: "application/json" },
        });
        if (!r.ok || stopped) return;
        const next = (await r.json()) as Room;
        if (next.entries.length) setRoom((cur) => (cur && cur.id === next.id ? { ...next, entries: [...cur.entries, ...next.entries.filter((e) => e.seq > cur.seq)] } : cur));
      } catch {
        // a moment without the API: keep what we have
      }
    };
    const timer = window.setInterval(poll, 1200);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [roomId, room?.seq, s.accessToken]);

  // Braces on purpose: an effect may only return a cleanup function. Recent Chrome versions make scrollIntoView
  // return a Promise, and React would call it as the cleanup on the next change: "TypeError: n is not a function".
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [room?.entries.length]);

  async function open(id: string) {
    const r = await call<Room>({ key: "action.roomOpen", vars: { id } }, "GET", `/api/rooms/${encodeURIComponent(id)}`);
    if (r.ok) setRoom(r.body);
    else remember(null);
  }

  if (!s.accessKnown) return <div className="page"><PageHead title={t("room.title")} /></div>;
  if (!s.can.agents) {
    return (
      <div className="page">
        <PageHead title={t("room.title")} />
        <Locked rule={permissions.runAgents} action={{ key: "action.roomNew" }} method="POST" path="/api/rooms" />
      </div>
    );
  }

  const newRoom = async () => {
    setProblem("");
    const r = await call<Room>({ key: "action.roomNew" }, "POST", "/api/rooms", {});
    if (r.ok) {
      remember(r.body.id);
      setRoom(r.body);
      setApproved([]);
    } else setProblem(explain(r.status, r.body) ?? "");
  };

  const send = async (e?: React.FormEvent, said = text) => {
    e?.preventDefault();
    if (!said.trim() || !room) return;
    setBusy(true);
    setProblem("");
    const r = await call({ key: "action.roomSay" }, "POST", `/api/rooms/${encodeURIComponent(room.id)}/messages`, { text: said.trim() });
    setBusy(false);
    if (r.ok) setText("");
    else setProblem(explain(r.status, r.body) ?? "");
  };

  // The API decides whether the sign-in is strong enough (lib/stepup.ts): never a loop.
  const approve = async (a: Approval) => {
    if (!room) return;
    setApproving(a.id);
    setProblem("");
    const id = encodeURIComponent(a.id);
    const r = await call({ key: "action.approvePurchaseOrder", vars: { id: a.id } }, "POST", `/api/purchase-orders/${id}/approve`, undefined, { withIdToken: true });
    setApproving(null);
    setResumed(null);
    if (r.ok) {
      clearStepUp();
      setApproved((ids) => [...ids, a.id]);
    } else if ((r.body as { error?: string })?.error === "step_up_required") {
      if (steppedUpRecently()) setProblem(t("stepup.apiDisagrees", { why: stepUpWhy(r.body) }));
      else setStepUpFor(a);
    } else if (r.status === 409) setApproved((ids) => [...ids, a.id]);
    else setProblem(explain(r.status, r.body) ?? "");
  };

  const decidedInRoom = new Set(
    (room?.entries ?? []).filter((e): e is Message => e.type === "message" && e.from.kind === "system").flatMap((m) => m.text.match(/PO-\d+/g) ?? [])
  );

  const approveButton = (a: Approval, label: string) =>
    approved.includes(a.id) || decidedInRoom.has(a.id) ? (
      <span className="stamp stamp--allowed">{t("room.approved")}</span>
    ) : (
      <button className={`btn ${resumed === a.id && s.strongAuth ? "btn--primary" : "btn--foil"}`} disabled={approving === a.id} onClick={() => void approve(a)}>
        <IconShield /> {approving === a.id ? t("room.approving") : label}
      </button>
    );
  const lacking = (perm: string) => (
    <span className="muted withIcon"><IconLock size={15} /> {t("perm.missing", { perm })}</span>
  );

  const note = (e: Note) => (
    <div key={e.seq} className={`room__note room__note--${e.verdict}`}>
      <div className="room__noteTop">
        <span>
          <strong>{e.actor}</strong>
          {e.asks && <> → <strong>{e.asks}</strong></>}
        </span>
        {e.verdict === "waiting" ? <span className="stamp stamp--changed">{t("room.waiting")}</span> : <Stamp outcome={e.verdict === "allowed" ? "allowed" : "denied"} />}
      </div>
      <p>{e.detail}</p>
      {(e.permission || e.onBehalfOf) && (
        <p className="room__noteMeta">
          {e.permission && <code className="tl__scope">{e.permission}</code>}
          {e.onBehalfOf && <span>{t("room.forWhom", { name: e.onBehalfOf })}</span>}
        </p>
      )}
      {e.card?.type === "purchase_order" && (
        <div className="room__card">
          <p>{t("room.poCard", { id: e.card.poId, units: String(e.card.units), sku: e.card.sku, supplier: e.card.supplier, total: money(e.card.total), limit: money(e.card.limit) })}</p>
          {s.allow.approvePurchaseOrders ? approveButton({ kind: "room_purchase_order", id: e.card.poId }, t("room.approve")) : lacking(permissions.approvePurchaseOrders)}
        </div>
      )}
    </div>
  );

  return (
    <div className="page room">
      <PageHead title={t("room.title")} />

      <div className="room__bar">
        <button className="btn btn--primary" onClick={() => void newRoom()}>
          {room ? t("room.new") : t("room.open")}
        </button>
        {room && <span className="muted tabular">{room.id} · {t("room.openedBy", { name: room.createdBy ?? "?" })}</span>}
      </div>

      {problem && <Notice tone="danger">{problem}</Notice>}

      {room && (
        <section className="room__table" aria-live="polite">
          <div className="room__heads" aria-hidden="true">
            <span>{t("room.conversation")}</span>
            <span>{t("room.margin")}</span>
          </div>
          {room.entries.length === 0 && <p className="muted room__empty">{t("room.empty")}</p>}
          {rowsOf(room.entries).map((row) => (
            <div key={(row.message ?? row.notes[0]).seq} className="room__row">
              {row.message ? (
                <div className={`room__line room__line--${row.message.from.kind}`}>
                  <span className="room__who">
                    {row.message.from.kind === "agent" ? <IconAgent size={16} /> : row.message.from.kind === "person" ? <IconPerson size={16} /> : <IconShield size={16} />}
                    {row.message.from.kind === "agent" ? t("room.agentName", { name: row.message.from.name }) : row.message.from.name}
                  </span>
                  <p className="room__text">{row.message.text}</p>
                </div>
              ) : (
                <div />
              )}
              {row.notes.length > 0 && <div className="room__notes">{row.notes.map(note)}</div>}
            </div>
          ))}
          <div ref={end} />
        </section>
      )}

      {room && (
        <>
          <form className="room__say" onSubmit={(e) => void send(e)}>
            <label className="sr-only" htmlFor="room-say">{t("room.sayLabel")}</label>
            <input id="room-say" className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder={t("room.placeholder")} autoComplete="off" />
            <button className="btn btn--primary" type="submit" disabled={busy || !text.trim()}>{t("room.send")}</button>
          </form>
          <div className="risk__samples">
            <span className="muted">{t("room.try")}</span>
            {PROMPTS.map((p) => (
              <button key={p} type="button" className="chip" onClick={() => setText(p)}>
                {p.length > 64 ? `${p.slice(0, 62)}…` : p}
              </button>
            ))}
          </div>
        </>
      )}


      {stepUpFor && room && (
        <Dialog title={t("stepup.title")} onClose={() => setStepUpFor(null)}>
          <p>{t("room.stepUpBody")}</p>
          <div className="dialog__actions">
            <button className="btn btn--foil" onClick={() =>
                void s.stepUp("/room", { kind: stepUpFor.kind, roomId: room.id, poId: stepUpFor.id } satisfies PendingApproval)
              }>
              <IconShield /> {t("stepup.go")}
            </button>
            <button className="btn btn--quiet" onClick={() => setStepUpFor(null)}>{t("stepup.cancel")}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
