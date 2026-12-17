// The one Aurora process: every module under its prefix, one health, nothing at the root.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PORT = 19401;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
before(
  () =>
    new Promise((resolve, reject) => {
      child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "src", "include", "server.js")], {
        env: { ...process.env, AURORA_NO_DOTENV: "1", IS_BASE_URL: "", AURORA_PORT: String(PORT) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      const onData = (d) => (out += d) && out.includes("aurora-services listening") && resolve();
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", (code) => reject(new Error(`server exited (${code}):\n${out}`)));
    })
);
after(() => child?.kill());
const get = async (path, init) => {
  const r = await fetch(BASE + path, init);
  return { status: r.status, body: await r.json() };
};

test("one health for the process, with every module's own", async () => {
  const r = await get("/health");
  assert.equal(r.status, 200);
  assert.equal(r.body.service, "aurora-services");
  assert.deepEqual(Object.keys(r.body.modules), ["retail", "bank", "inventory-ops", "risk-ops", "console", "chat"]);
  for (const [name, h] of Object.entries(r.body.modules)) assert.equal(h.status, "ok", name);
});

test("each system answers under its prefix, and only there", async () => {
  assert.equal((await get("/bank/customers/C-1001")).body.name, "Emily Carter");
  assert.equal((await get("/retail/inventory/LAP-14")).body.sku, "LAP-14");
  assert.equal((await get("/customers/C-1001")).status, 404);
  assert.equal((await get("/admin/reset", { method: "POST" })).status, 404, "no reset at the root");
});

test("the protected modules stay protected: no token, no answer", async () => {
  assert.equal((await get("/console/api/me")).status, 503, "no IS configured: 503, never open");
  assert.equal((await get("/inventory-ops/api/agent/restock/stock", { method: "POST" })).status, 503);
});
