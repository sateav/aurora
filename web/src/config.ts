import { permissions } from "./policy";

// Everything comes from the project's .env (VITE_* variables). See .env.example.
// Role names aren't here: the console API says which role each section needs (/api/me).
const env = import.meta.env;
const origin = window.location.origin;

export const config = {
  isBaseUrl: (env.VITE_IS_BASE_URL as string | undefined)?.replace(/\/+$/, "") ?? "",
  isClientId: (env.VITE_IS_CLIENT_ID as string | undefined) ?? "",
  signInRedirectUrl: (env.VITE_IS_SIGN_IN_REDIRECT_URL as string | undefined) || `${origin}/callback`,
  signOutRedirectUrl: (env.VITE_IS_SIGN_OUT_REDIRECT_URL as string | undefined) || origin,
  // OIDC scopes, plus every permission the console uses (from the shared access policy), so the token
  // carries them and the Access token screen can compare them with what IS grants now.
  scopes: [
    ...new Set([
      ...((env.VITE_IS_SCOPES as string | undefined) || "openid profile email groups roles").split(/[\s,]+/).filter(Boolean),
      ...Object.values(permissions),
    ]),
  ],
  consoleApiUrl: ((env.VITE_CONSOLE_API_URL as string | undefined) || "http://localhost:9001/console").replace(/\/+$/, ""),
  // How often the console asks the API for the person's roles right now (live from IS).
  rolesPollMs: Number(env.VITE_ROLES_POLL_MS || 4000),
  // acr_values sent to IS for step-up. IS's "ACR-based" adaptive authentication template maps it to a
  // second factor. Empty: step-up just asks IS to log in again (prompt=login).
  stepUpAcr: (env.VITE_STEP_UP_ACR as string | undefined) ?? "",
};

export function missingConfig(): string[] {
  const missing: string[] = [];
  if (!config.isBaseUrl) missing.push("VITE_IS_BASE_URL");
  if (!config.isClientId) missing.push("VITE_IS_CLIENT_ID");
  return missing;
}
