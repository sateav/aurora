// All of Aurora's services in one process, each under its prefix, on 127.0.0.1:AURORA_PORT.
import express from "express";
import { auroraPort, start } from "./common.js";

const modules = [
  ["retail", "../retail.js"],
  ["bank", "../bank.js"],
  ["inventory-ops", "../inventory-ops.js"],
  ["risk-ops", "../risk-ops.js"],
  ["console", "../console-api.js"],
  ["chat", "../chat.js"],
];

const app = express();
app.disable("x-powered-by");
for (const [prefix, file] of modules) app.use(`/${prefix}`, (await import(file)).default);

app.get("/health", async (_req, res) => {
  const base = `http://127.0.0.1:${auroraPort()}`;
  const entries = await Promise.all(
    modules.map(async ([prefix]) => {
      try {
        const r = await fetch(`${base}/${prefix}/health`, { signal: AbortSignal.timeout(5_000) });
        return [prefix, await r.json()];
      } catch (err) {
        return [prefix, { status: "down", error: err.message }];
      }
    })
  );
  const down = entries.filter(([, h]) => h.status !== "ok").map(([p]) => p);
  res.status(down.length ? 503 : 200).json({ status: down.length ? "degraded" : "ok", service: "aurora-services", modules: Object.fromEntries(entries) });
});

app.get("/", (_req, res) => res.type("text").send(["Grupo Aurora", "", "  GET /health", ...modules.map(([p]) => `  /${p}/...`)].join("\n")));
app.use((req, res) => res.status(404).json({ error: "not_found", path: req.originalUrl }));

start(app, "aurora-services", auroraPort());
