import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const projectRoot = join(root, "..");

(function loadDotEnv() {
  const file = join(root, "..", ".env");
  if (process.env.AURORA_NO_DOTENV || !existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[m[1]] === undefined && value !== "") process.env[m[1]] = value;
  }
})();

export const readSeed = (file) => JSON.parse(readFileSync(join(root, "data", file), "utf8"));

export function isoDate(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const logRequests = (name, { skip = [] } = {}) => (req, _res, next) => {
  if (!skip.includes(req.path)) console.log(`[${name}] ${req.method} ${req.originalUrl}`);
  next();
};

export function errorHandler(err, _req, res, _next) {
  console.error(err);
  res.status(503).json({ error: "backend_unavailable", message: err.message });
}

export function envPort(name, fallback) {
  const v = process.env[name];
  if (v == null || v === "") return fallback;
  const port = Number(v);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name}=${v} is not a valid port`);
  return port;
}

export const auroraPort = () => envPort("AURORA_PORT", 9001);

export const agentsUrl = (name, urlVar) =>
  (process.env[urlVar] || `http://127.0.0.1:${envPort("AGENTS_PORT", 9010)}/${name}`).replace(/\/+$/, "");

export const auroraUrl = (prefix, urlVar) =>
  (process.env[urlVar] || `http://127.0.0.1:${auroraPort()}/${prefix}`).replace(/\/+$/, "");

export function start(app, name, port) {
  const host = "127.0.0.1";
  app.listen(port, host, () => console.log(`${name} listening on http://${host}:${port}`));
}
