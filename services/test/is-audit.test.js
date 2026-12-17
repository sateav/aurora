// IS audit log → demo events. The fixture is a real Choreo IAM (IS 7.3) audit.log from the demo (IDs replaced):
// Carlos (john) and Mariana (jane) signing in, a wrong password, Mariana's email code, the admin removing and
// restoring get_customers, ending Carlos's session, removing him from a group and back, and the agent's login.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAuditTrail, eventsFrom, maskFits, parseLine } from "../src/include/is-audit.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "is-audit.log");
const lines = readFileSync(fixture, "utf8").split("\n").filter(Boolean);
const JOHN = "11111111-1111-4111-8111-111111111111";
const JANE = "22222222-2222-4222-8222-222222222222";
const ADMIN = "33333333-3333-4333-8333-333333333333";

test("both line formats parse; anything else is ignored", () => {
  const pipes = parseLine(lines.find((l) => l.includes("Action : update-permissions-of-role")));
  assert.equal(pipes.action, "update-permissions-of-role");
  assert.equal(pipes.initiator, ADMIN);
  assert.deepEqual(pipes.data.DeletedPermissions, ["get_customers"]);
  const equals = parseLine(lines.find((l) => l.includes("Action=Update-Users-of-Role")));
  assert.equal(equals.target, "individual");
  assert.deepEqual(equals.data.Users, ["j**n"]);
  assert.equal(parseLine("TID: [-1234] something else"), null);
  assert.equal(parseLine(""), null);
});

test("the fixture becomes the demo's story, without the noise", () => {
  const events = eventsFrom(lines.map(parseLine).filter(Boolean));
  assert.deepEqual(
    events.map((e) => e.type),
    [
      // the IS console's sign-ins appear twice (a session refresh): the trail reader drops the repeat
      "login", "logout", "login", "login", "permissions_changed", "permissions_changed", "login", "logout", "login",
      "login_failed", "login", "logout", "login_failed", "login", "login", "session_ended", "login", "agent_login",
      "members_changed", "members_changed",
    ]
  );
  assert.ok(events.length < lines.length / 5, "most lines are profile reads, not events");
});

test("sign-ins name the person and the factors; a refusal names the factor that failed", () => {
  const events = eventsFrom(lines.map(parseLine).filter(Boolean));
  const logins = events.filter((e) => e.type === "login" && e.app === "banco-aurora");
  assert.deepEqual(logins[0].who, { id: JOHN, kind: "person" });
  assert.deepEqual(logins[0].methods, ["password"]);
  const stepUp = logins.find((e) => e.who.id === JANE && e.methods.includes("email_otp"));
  assert.ok(stepUp, "Mariana's step-up shows the email code");
  const failed = events.find((e) => e.type === "login_failed" && e.app === "banco-aurora");
  assert.deepEqual(failed.who, { mask: "j**n", kind: "person" });
  assert.equal(failed.method, "password");
});

test("administration: permissions, ended sessions and group membership, by whom", () => {
  const events = eventsFrom(lines.map(parseLine).filter(Boolean));
  const [removed, restored] = events.filter((e) => e.type === "permissions_changed");
  assert.deepEqual([removed.removed, removed.added, removed.roleId], [["get_customers"], [], "customers"]);
  assert.deepEqual(restored.added, ["get_customers"]);
  assert.equal(removed.by.id, ADMIN);
  const ended = events.find((e) => e.type === "session_ended");
  assert.deepEqual([ended.by.id, ended.who.mask], [ADMIN, "j**n"]);
  const [out, back] = events.filter((e) => e.type === "members_changed");
  assert.deepEqual([out.change, out.target, out.isGroup], ["removed", "individual", true]);
  assert.equal(back.change, "added");
});

test("the agent signs in with its own identity", () => {
  const agent = eventsFrom(lines.map(parseLine).filter(Boolean)).find((e) => e.type === "agent_login");
  assert.deepEqual(agent.who, { mask: "i*************t", kind: "agent" });
  assert.equal(agent.app, "agent-app");
  assert.ok(maskFits(agent.who.mask, "inventory-agent"));
});

test("IS's masks: same length, first and last character", () => {
  assert.ok(maskFits("j**n", "john"));
  assert.ok(!maskFits("j**n", "jane"));
  assert.ok(!maskFits("j**n", "jon"));
  assert.ok(maskFits("a***n", "admin"));
  assert.ok(maskFits("jane", "jane"));
  assert.ok(!maskFits(null, "jane"));
});

test("follows the file as IS writes it, skips repeated sign-ins, and survives rotation", () => {
  const dir = mkdtempSync(join(tmpdir(), "is-audit-"));
  const path = join(dir, "audit.log");
  copyFileSync(fixture, path);
  const trail = createAuditTrail({ path });
  const first = trail.read();
  // The admin console logs in twice within 2 s (a session refresh): counted once.
  assert.equal(first.filter((e) => e.type === "login" && e.app === "Console").length, 2);
  assert.ok(first.every((e, i) => e.seq === i + 1));
  assert.equal(trail.read().length, first.length, "nothing new, nothing added");

  const removal = lines.find((l) => l.includes("update-permissions-of-role")).replace("17:33:39", "18:00:00").replace(/\[[0-9a-f-]{36}\]/, "[trace-new]");
  appendFileSync(path, removal + "\n");
  const more = trail.read();
  assert.equal(more.length, first.length + 1);
  assert.equal(more.at(-1).type, "permissions_changed");

  renameSync(path, join(dir, "audit-old.log")); // IS rotates: a new, shorter file
  writeFileSync(path, lines.find((l) => l.includes("Action : TerminateSession")) + "\n");
  assert.equal(trail.read().at(-1).type, "session_ended");
});
