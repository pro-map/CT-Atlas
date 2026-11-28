"use strict";
// The Worker's side of the shared daily Gemini allowance (cloudflare-worker/gemini-budget.js). Before
// every model request of a Situation Report, Custom Intelligence or the AI exchange attribution, the
// Worker claims one request at the gate, which names the model to use. When the gate refuses, or
// cannot count, nothing is sent and the page gets a short message saying when AI comes back. Every
// account, token, wallet and event here is invented.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const moduleUrl = file => pathToFileURL(path.resolve("cloudflare-worker", file)).href;
const entry = import(moduleUrl("index.js"));
const budgetModule = import(moduleUrl("gemini-budget.js"));
const sharedModule = import(moduleUrl("shared.js"));

const FLASH_LITE = "gemini-3.5-flash-lite";
const FLASH = "gemini-3.6-flash";
const LITE_31 = "gemini-3.1-flash-lite";
// callGemini's and Custom Intelligence's chain, in the order a first attempt offers it.
const CHAIN = [FLASH_LITE, FLASH, LITE_31];
// Friday 27 Nov 2026 at noon in Los Angeles: the quota day resets at 08:00 UTC on the 28th, 09:00 Paris.
const NOW = Date.parse("2026-11-27T20:00:00.000Z");

// Every console line written while fn runs, one array of strings each.
async function logged(fn) {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const level of Object.keys(saved)) console[level] = (...args) => lines.push(args.map(String));
  try {
    return { result: await fn(), lines };
  } finally {
    Object.assign(console, saved);
  }
}

// ---------------------------------------------------------------- W1: the model rotation

test("candidates()[0] then use() picks exactly the model next() picks, on any run of 429s", async () => {
  const { geminiModelRotation } = await sharedModule;
  let seed = 20261127;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const chains = [CHAIN, [FLASH, FLASH_LITE, LITE_31], [FLASH_LITE, LITE_31], ["a", "b", "a", "", "c"], ["only"]];
  for (let run = 0; run < 500; run++) {
    const chain = chains[run % chains.length];
    const models = chain.filter((model, index) => model && chain.indexOf(model) === index);
    // How an attempt picked its model before the allowance, and how it picks it now.
    const before = geminiModelRotation(chain);
    const now = geminiModelRotation(chain);
    const spent = new Set();
    for (let attempt = 0; attempt < 8; attempt++) {
      const offered = now.candidates();
      const model = before.next();
      assert.equal(offered[0], model, `run ${run}, attempt ${attempt}`);
      const fresh = models.filter(candidate => !spent.has(candidate));
      assert.deepEqual([...offered].sort(), [...(fresh.length ? fresh : models)].sort(),
        "every model once, without those that answered 429 while another remains");
      now.use(offered[0]);
      if (random() < 0.4) {
        before.spent(model);
        now.spent(model);
        spent.add(model);
      }
    }
  }
});

// ---------------------------------------------------------------- W15: the messages

test("the refusal texts say what happened, when AI comes back and that the map is unaffected", async () => {
  const { geminiCapMessage, interactiveGeminiBudget } = await budgetModule;
  const { ReportGate } = await entry;
  const { nextPacificMidnight, interactiveGeminiCapMode } = ReportGate.geminiBudget;
  const reset = nextPacificMidnight(NOW);
  assert.equal(new Date(reset).toISOString(), "2026-11-28T08:00:00.000Z");
  for (const [feature, name] of [["report", "Situation Reports"], ["deep_search_plan", "Custom Intelligence"],
    ["deep_search_report", "Custom Intelligence"], ["crypto_attribution", "The AI exchange attribution"], ["other", "This AI feature"]]) {
    const texts = {
      used_up: `Today's AI allowance is used up. ${name} will work again at 09:00 Paris time, in about 12 h. The map keeps updating as usual.`,
      switched_off: `${name} cannot run: the administrator has switched AI off for now. The map keeps updating as usual.`,
      not_configured: `${name} cannot run: the daily AI allowance has no cap for the model it uses. Please tell the administrator. The map keeps updating as usual.`
    };
    for (const [reason, text] of Object.entries(texts)) {
      assert.equal(geminiCapMessage(feature, reason, reset, NOW), text);
      assert.ok(text.length < 200, `${feature} ${reason}: ${text.length} characters`);
    }
  }
  // Los Angeles is on summer time, Paris not yet: the reset is at 08:00 Paris.
  const spring = Date.parse("2027-03-20T12:00:00Z");
  assert.match(geminiCapMessage("report", "used_up", nextPacificMidnight(spring), spring), / will work again at 08:00 Paris time, /);
  assert.match(geminiCapMessage("report", "used_up", reset, reset - 45 * 60000), / in about 45 min\. /);
  assert.match(geminiCapMessage("report", "used_up", reset, reset - 89 * 60000), / in about 90 min\. /);
  assert.match(geminiCapMessage("report", "used_up", reset, reset - 150 * 60000), / in about 3 h\. /);

  // The Worker and the gate read GEMINI_INTERACTIVE_CAP_MODE the same way: only "count" counts without refusing.
  const unreachable = { idFromName: name => name, get: () => ({ fetch: async () => { throw new Error("gate down"); } }) };
  for (const value of ["count", " Count ", "COUNT", "off", "enforce", "", "x", undefined]) {
    const env = value === undefined ? {} : { GEMINI_INTERACTIVE_CAP_MODE: value };
    const { result: model } = await logged(() => interactiveGeminiBudget({ ...env, REPORT_GATE: unreachable }).claim(CHAIN).catch(error => error.code));
    assert.equal(model === FLASH_LITE ? "count" : model === "ai_budget_unavailable" ? "enforce" : model, interactiveGeminiCapMode(env), String(value));
  }
});
