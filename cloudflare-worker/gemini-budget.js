// The interactive features' shared daily Gemini allowance. callGemini (shared.js), callGeminiJson
// (deep-search.js) and callAttributionModel (exchange-attribution.js) ask it before every request
// to Gemini, retries and fallbacks included: ReportGate (/gemini-claim) counts the request on the
// first model of the chain still under its cap for the Pacific day and names it, for every
// account, admin included, so interactive use can never eat the quota the map's collection needs.
// Worker only: index.js puts it on env.__geminiBudget; no page loads this file and
// tools/deploy_mirror.sh does not stage it.
import { gateCall, jsonResponse, cleanText } from "./shared.js";

const CLAIM_TIMEOUT_MS = 5000;
const UNAVAILABLE = "The daily AI allowance could not be checked, so no AI request was sent. Please retry in a minute.";
const FEATURE_NAMES = Object.freeze({
  report: "Situation Reports",
  deep_search_plan: "Custom Intelligence",
  deep_search_report: "Custom Intelligence",
  crypto_attribution: "The AI exchange attribution"
});
// What each refusal answers, and the outcome its row in the admin search history gets.
const ANSWERS = Object.freeze({
  used_up: { status: 429, code: "ai_daily_cap", outcome: "capped" },
  switched_off: { status: 503, code: "ai_switched_off", outcome: "capped" },
  not_configured: { status: 503, code: "ai_model_not_configured", outcome: "failed" },
  unavailable: { status: 503, code: "ai_budget_unavailable", outcome: "failed" }
});
let parisClock;

function parisClockTime(ms) {
  parisClock ||= new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return parisClock.format(new Date(ms));
}

// "45 min" under an hour and a half, whole hours after that.
function roughly(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  return minutes < 90 ? `${Math.ceil(minutes / 5) * 5} min` : `${Math.round(minutes / 60)} h`;
}

function geminiCapMessage(feature, reason, resetsAt, now = Date.now()) {
  const name = FEATURE_NAMES[feature] || "This AI feature";
  if (reason === "switched_off") return `${name} cannot run: the administrator has switched AI off for now. The map keeps updating as usual.`;
  if (reason === "not_configured") return `${name} cannot run: the daily AI allowance has no cap for the model it uses. Please tell the administrator. The map keeps updating as usual.`;
  return `Today's AI allowance is used up. ${name} will work again at ${parisClockTime(resetsAt)} Paris time, in about ${roughly(resetsAt - now)}. The map keeps updating as usual.`;
}

class GeminiBudgetError extends Error {
  constructor(reason, message, resetsAt = null) {
    super(message);
    this.name = "GeminiBudgetError";
    Object.assign(this, ANSWERS[reason], { reason, resetsAt });
  }

  // The route's answer. No retry_after_seconds: the Custom Intelligence page would append
  // "Retry in approximately 720 minute(s)." to the message.
  toResponse(env, now = Date.now()) {
    const body = { error: this.message, code: this.code };
    if (this.reason === "used_up") body.resets_at = new Date(this.resetsAt).toISOString();
    if (this.reason === "unavailable") body.retryable = true;
    const response = jsonResponse(body, this.status, env);
    if (this.reason === "used_up") {
      response.headers.set("Retry-After", String(Math.max(1, Math.ceil((this.resetsAt - now) / 1000))));
    }
    return response;
  }
}

function interactiveGeminiBudget(env) {
  // ReportGate's interactiveGeminiCapMode reads the same variable the same way: only "count".
  const countOnly = String(env?.GEMINI_INTERACTIVE_CAP_MODE ?? "").trim().toLowerCase() === "count";
  return {
    // The model to send this attempt to, counted. Throws GeminiBudgetError when the request is
    // refused or cannot be counted (unless counting only).
    async claim(candidates, { feature = "other", need = 1 } = {}) {
      let response = null, answer = {}, timer;
      try {
        // A gate stub takes no abort signal, so the deadline races the call (setTimeout, so tests can mock it).
        const late = new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("No answer in time."), { name: "TimeoutError" })), CLAIM_TIMEOUT_MS);
        });
        response = await Promise.race([gateCall(env, "/gemini-claim", { candidates, feature, need }), late]);
        answer = await response.json().catch(() => ({}));
      } catch (error) {
        console.error("Gemini allowance unreachable", cleanText(error?.name, 40));
      } finally {
        clearTimeout(timer);
      }
      if (response?.ok && candidates.includes(answer?.model)) return answer.model;
      const reason = ["used_up", "switched_off", "not_configured"].includes(answer?.reason) ? answer.reason : "";
      const resetsAt = Date.parse(answer?.resets_at);
      if (response?.status === 429 && answer?.capped === true && reason && (reason !== "used_up" || Number.isFinite(resetsAt))) {
        if (reason === "not_configured") {
          console.error("Interactive Gemini allowance has no cap for",
            (Array.isArray(answer.models) ? answer.models : []).map(model => cleanText(model, 64)).join(","));
        } else {
          console.log("Interactive Gemini request refused", feature, reason, cleanText(answer.pacific_day, 10));
        }
        throw new GeminiBudgetError(reason, geminiCapMessage(feature, reason, resetsAt), resetsAt);
      }
      // An answer that neither names a model nor refuses (an old gate's 404 during a deploy, a 500):
      // its status only, never its body.
      if (response) console.error("Gemini allowance gave no usable answer", response.status);
      if (countOnly) {
        console.error("Gemini request sent uncounted: GEMINI_INTERACTIVE_CAP_MODE is count");
        return candidates[0];
      }
      throw new GeminiBudgetError("unavailable", UNAVAILABLE);
    }
  };
}

export { interactiveGeminiBudget, GeminiBudgetError, geminiCapMessage };
