// Step-up: the console API is the only judge of whether an approval has a strong enough sign-in.
// The console calls the API first and sends the person to IS only when the API answers step_up_required,
// and at most once in a row: back from IS, if the API still refuses, it shows the API's reason instead of
// sending them again (no loop, whatever IS or the tokens do).
const STEPPED_UP_AT = "aurora.steppedUpAt";
const WINDOW_MS = 10 * 60 * 1000;

/** Call right before sending the person to IS for step-up. */
export function markStepUp() {
  try {
    sessionStorage.setItem(STEPPED_UP_AT, String(Date.now()));
  } catch {
    // storage blocked: the guard just won't apply
  }
}

/** Did this tab just come back from a step-up (in the last few minutes)? */
export function steppedUpRecently(): boolean {
  try {
    const at = Number(sessionStorage.getItem(STEPPED_UP_AT) ?? 0);
    return at > 0 && Date.now() - at < WINDOW_MS;
  } catch {
    return false;
  }
}

/** The approval went through: the next refusal may send the person to IS again. */
export function clearStepUp() {
  try {
    sessionStorage.removeItem(STEPPED_UP_AT);
  } catch {
    // nothing to clear
  }
}

// Why the console API refused a step-up approval, in one line (from its 403 details).
export function stepUpWhy(body: unknown): string {
  const d = ((body as { details?: Record<string, unknown> })?.details ?? {}) as Record<string, unknown>;
  if (typeof d.idTokenProblem === "string") return d.idTokenProblem;
  const amr = Array.isArray(d.tokenAmr) ? (d.tokenAmr as string[]).join(", ") : "";
  return `acr ${String(d.tokenAcr ?? "none")}, amr ${amr || "none"} (required acr: ${String(d.requiredAcr ?? "?")})`;
}
