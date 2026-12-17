// Reads Choreo IAM's audit log and turns it into a short list of events for the console.
import { closeSync, openSync, readSync, statSync } from "node:fs";

const HEADER = /^TID: \[(-?\d+)\] \[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),(\d{3})\] \[([^\]]*)\]\s+\w+\s+\{AUDIT_LOG\} - (.*)$/;
const PIPES = /^Initiator : (.*?) \| Action : (.*?) \|(?: Target : (.*?) \|)? Data : (.*) \| Result : (\S+)\s*$/;
const EQUALS = /^Initiator=(\S*) Action=(\S+) Target=(\S*) Data=(.*) Outcome=(\S+)\s*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseLine(line) {
  const h = HEADER.exec(line.trimEnd());
  if (!h) return null;
  const [, , time, ms, trace, rest] = h;
  const m = PIPES.exec(rest) ?? EQUALS.exec(rest);
  if (!m) return null;
  const [, initiator, action, target, data, result] = m;
  return {
    at: new Date(`${time.replace(" ", "T")}.${ms}`),
    trace,
    action: action.trim(),
    initiator: initiator.trim(),
    target: target?.trim() || null,
    data: parseData(data.trim()),
    raw: data.trim(),
    result: result.trim().toLowerCase(),
  };
}

function parseData(text) {
  for (const candidate of [text, text.replace(/^\{\s*(\{.*\})\s*\}$/, "$1")]) {
    try {
      const v = JSON.parse(candidate);
      if (v && typeof v === "object") return v;
    } catch {
    }
  }
  return {};
}

export function maskFits(mask, value) {
  if (!mask || !value || mask.length !== value.length) return false;
  if (!mask.includes("*")) return mask === value;
  return mask[0] === value[0] && mask.at(-1) === value.at(-1) && /^.\*+.$/.test(mask);
}

const METHODS = { basicauthenticator: "password", "email-otp-authenticator": "email_otp", "sms-otp-authenticator": "sms_otp", totp: "totp" };
const methodOf = (rec) => {
  const a = /Authenticator\s*:\s*([\w-]+)/i.exec(rec.raw)?.[1];
  return a ? (METHODS[a.toLowerCase()] ?? a) : null;
};

export function eventsFrom(records) {
  const traces = new Map();
  for (const r of records) {
    if (!traces.has(r.trace)) traces.set(r.trace, []);
    traces.get(r.trace).push(r);
  }
  const events = [];
  for (const group of traces.values()) {
    for (let i = 0; i < group.length; i++) {
      const r = group[i];
      const ev = translate(r, group, i);
      if (ev) events.push({ at: r.at, trace: r.trace, ...ev });
    }
  }
  return events.sort((a, b) => a.at - b.at);
}

function translate(r, group, i) {
  const d = r.data;
  const person = (value) => (UUID.test(value ?? "") ? { id: value, kind: "person" } : { mask: value, kind: "person" });
  switch (r.action) {
    case "Login": {
      const app = d.ServiceProviderName ?? null;
      const methods = group.filter((x) => x.action === "Authenticate" && x.result.startsWith("succ")).map(methodOf).filter(Boolean);
      if (r.result === "failed") {
        const failed = group.find((x) => x.action === "Authenticate" && x.result.startsWith("fail"));
        return { type: "login_failed", outcome: "denied", who: person(r.initiator), app, method: failed ? methodOf(failed) : null };
      }
      if (r.result !== "success") return null;
      if (d.UserStoreDomain === "AGENT") {
        const claims = group.find((x) => x.data?.Claims?.["http://wso2.org/claims/agent/Name"]);
        const name = claims?.data.Claims["http://wso2.org/claims/agent/Name"] ?? null;
        return { type: "agent_login", outcome: "allowed", who: { mask: name, kind: "agent" }, app };
      }
      const session = group.find((x) => x.action === "StoreSession" || x.action === "UpdateSession");
      const step = group.find((x) => x.action === "LoginStepSuccess");
      const who = UUID.test(session?.initiator ?? "") ? person(session.initiator) : person(step?.data?.AuthenticatedUser ?? d.AuthenticatedUser);
      return { type: "login", outcome: "allowed", who, app, methods: [...new Set(methods)] };
    }
    case "Logout":
      return { type: "logout", outcome: "changed", who: person(d.LoggedOutUser ?? r.initiator), app: d.ServiceProviderName ?? null };
    case "TerminateSession":
      return { type: "session_ended", outcome: "denied", by: person(r.initiator), who: person(d.AuthenticatedUser) };
    case "update-permissions-of-role": {
      const added = d.AddedPermissions ?? [];
      const removed = d.DeletedPermissions ?? [];
      if (!added.length && !removed.length) return null;
      return { type: "permissions_changed", outcome: "changed", by: person(r.initiator), roleId: r.target, added, removed };
    }
    case "Update-Users-of-Role": {
      const users = d.Users ?? [];
      const after = group.slice(i + 1).find((x) => x.action === "Get-Users-of-Role" && x.target === r.target);
      const now = after?.data?.Users ?? [];
      const change = after ? (users.every((u) => now.includes(u)) ? "added" : "removed") : "changed";
      const group_ = !String(r.target).includes("/");
      return { type: "members_changed", outcome: "changed", by: person(r.initiator), target: r.target, isGroup: group_, users: users.map(person), change };
    }
    default:
      return null;
  }
}

export function createAuditTrail({ path, keep = 300, startBytes = 256 * 1024 }) {
  let offset = null;
  let inode = null;
  let carry = "";
  let seq = 0;
  const epoch = Date.now().toString(36);
  let events = [];
  const recent = new Map();

  function readNew() {
    const st = statSync(path);
    if (offset === null || st.ino !== inode || st.size < offset) {
      const fresh = offset === null;
      inode = st.ino;
      offset = fresh ? Math.max(0, st.size - startBytes) : 0;
      carry = "";
      if (fresh && offset > 0) carry = null;
    }
    if (st.size === offset) return [];
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(st.size - offset);
      readSync(fd, buf, 0, buf.length, offset);
      offset = st.size;
      let text = buf.toString("utf8");
      if (carry === null) {
        text = text.slice(text.indexOf("\n") + 1);
        carry = "";
      }
      const lines = (carry + text).split("\n");
      carry = lines.pop() ?? "";
      return lines.map(parseLine).filter(Boolean);
    } finally {
      closeSync(fd);
    }
  }

  return {
    path,
    epoch,
    read() {
      const fresh = eventsFrom(readNew());
      for (const ev of fresh) {
        if (ev.type === "login" || ev.type === "agent_login") {
          const key = `${ev.type}|${ev.who.id ?? ev.who.mask}|${ev.app}`;
          const last = recent.get(key);
          recent.set(key, ev.at.getTime());
          if (last && ev.at.getTime() - last < 10_000) continue;
        }
        events.push({ ...ev, seq: ++seq });
      }
      if (events.length > keep) events = events.slice(-keep);
      if (recent.size > 500) recent.clear();
      return [...events];
    },
  };
}
