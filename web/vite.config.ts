import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Settings come from the project's single .env (one folder up), like every other Aurora service.
// Only VITE_* variables reach the browser; secrets in the same file stay on the server side.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, "..", "");
  const port = Number(env.WEB_PORT || 5173);
  return {
    plugins: [react()],
    envDir: "..",
    // ../services/src/include/access-policy.js is shared with the APIs (src/policy.ts): let the dev server serve it.
    server: { host: "localhost", port, strictPort: true, fs: { allow: [".", "../services/src/include/access-policy.js"] } },
    preview: { host: "localhost", port, strictPort: true },
  };
});
