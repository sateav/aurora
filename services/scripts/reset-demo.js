// Puts the demo back to its starting state: cd services && npm run reset
import { auroraUrl } from "../src/include/common.js";

const systems = [
  ["Aurora Retail", auroraUrl("retail", "RETAIL_API_URL")],
  ["Banco Aurora", auroraUrl("bank", "BANK_API_URL")],
  ["Screenings and KYBs", auroraUrl("risk-ops", "RISK_OPS_API_URL")],
  ["Restock runs", auroraUrl("inventory-ops", "INVENTORY_OPS_API_URL")],
  ["Agents' rooms", auroraUrl("chat", "CHAT_API_URL")],
];

let failed = 0;
for (const [name, url] of systems) {
  try {
    const r = await fetch(`${url}/admin/reset`, { method: "POST", signal: AbortSignal.timeout(20_000) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status} ${body.message ?? body.error ?? ""}`.trim());
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    const why = err.cause?.code === "ECONNREFUSED" ? `not running at ${url}` : err.message;
    console.log(`  FAIL  ${name.padEnd(18)} ${why}`);
  }
}
console.log(failed ? `\n${failed} system(s) not reset: start Aurora (npm start) and run this again.` : "\nThe demo is back to its starting state.");
process.exit(failed ? 1 : 0);
