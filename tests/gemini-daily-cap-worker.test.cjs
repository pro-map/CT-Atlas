"use strict";
// The Worker's side of the shared daily Gemini allowance (cloudflare-worker/gemini-budget.js). Before
// every model request of a Situation Report, Custom Intelligence or the AI exchange attribution, the
// Worker claims one request at the gate, which names the model to use. When the gate refuses, or
// cannot count, nothing is sent and the page gets a short message saying when AI comes back. The
// routes run through the real Worker entry (index.js) with a fake gate and a fake Gemini; the
// end-to-end test uses the real ReportGate over in-memory storage. Every account, token, wallet and
// event here is invented.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

const moduleUrl = file => pathToFileURL(path.resolve("cloudflare-worker", file)).href;
const entry = import(moduleUrl("index.js"));
const budgetModule = import(moduleUrl("gemini-budget.js"));
const sharedModule = import(moduleUrl("shared.js"));
const read = file => fs.readFileSync(path.join("cloudflare-worker", file), "utf8");

const ORIGIN = "https://ct-atlas.com";
const TOKEN = "invented-session-token";
const ROSTER = JSON.stringify({ analyst: "a".repeat(64), admin: "b".repeat(64) });
const BASE_ENV = { ALLOWED_ORIGIN: ORIGIN, AUTH_USERS_JSON: ROSTER, GEMINI_API_KEY: "invented-key" };
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const FLASH_LITE = "gemini-3.5-flash-lite";
const FLASH = "gemini-3.6-flash";
const LITE_31 = "gemini-3.1-flash-lite";
// callGemini's and Custom Intelligence's chain, in the order a first attempt offers it.
const CHAIN = [FLASH_LITE, FLASH, LITE_31];
const UNAVAILABLE = "The daily AI allowance could not be checked, so no AI request was sent. Please retry in a minute.";
// Friday 27 Nov 2026 at noon in Los Angeles: the quota day resets at 08:00 UTC on the 28th, 09:00 Paris.
const NOW = Date.parse("2026-11-27T20:00:00.000Z");
const QUESTION = "What attacks happened in Somalia recently?";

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

// ---------------------------------------------------------------- the fakes

// The Pacific day and its reset by the (possibly mocked) clock, and the gate's two answers to a claim.
async function quotaDay() {
  const { ReportGate } = await entry;
  const { pacificDayKey, nextPacificMidnight } = ReportGate.geminiBudget;
  return { day: pacificDayKey(Date.now()), resetsAt: new Date(nextPacificMidnight(Date.now())).toISOString() };
}
const granted = async model => Response.json({ ok: true, model, used: 1, cap: 50, pacific_day: (await quotaDay()).day });
async function refusal(reason, extra = {}) {
  const { day, resetsAt } = await quotaDay();
  return Response.json({ capped: true, reason, pacific_day: day, resets_at: resetsAt, ...extra }, { status: 429 });
}

// A fake ReportGate: each route answers from `answers` (a value, or a function of the payload that
// may return a Response), the usual answers otherwise. Every call is recorded.
function fakeGate(answers = {}) {
  const calls = [];
  const usual = {
    "/session-get": () => ({ username: "analyst" }),
    "/acquire": () => ({ permit_id: "permit-1", log_id: "log-1" }),
    "/cache-get": () => ({ hit: false }),
    "/gemini-claim": ({ candidates }) => granted(candidates[0])
  };
  const stub = {
    async fetch(url, init) {
      const route = new URL(url).pathname;
      const payload = JSON.parse(init.body);
      calls.push({ route, payload });
      const answer = answers[route] ?? usual[route] ?? (() => ({ ok: true }));
      const value = typeof answer === "function" ? await answer(payload) : answer;
      return value instanceof Response ? value : Response.json(value);
    }
  };
  return {
    REPORT_GATE: { idFromName: name => name, get: () => stub },
    calls,
    routes: () => calls.map(call => call.route),
    claims: () => calls.filter(call => call.route === "/gemini-claim").map(call => call.payload),
    logUpdate: () => calls.find(call => call.route === "/usage-log-update")?.payload.log_update
  };
}

// Gemini, faked: request n gets answers[n], the last answer repeating. Records each request's body.
async function withGemini(answers, run) {
  const requests = [], elsewhere = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== GEMINI_URL) {
      elsewhere.push(String(url));
      throw new TypeError("no network in this test");
    }
    requests.push(JSON.parse(init.body));
    return answers[Math.min(requests.length, answers.length) - 1]();
  };
  try {
    const result = await run(requests);
    assert.deepEqual(elsewhere, [], "nothing but Gemini is fetched");
    return result;
  } finally {
    globalThis.fetch = realFetch;
  }
}
const busy = () => new Response("busy", { status: 503, headers: { "retry-after": "0" } });
const answer = value => () => Response.json({ output_text: JSON.stringify(value) });
const REPORT_ANSWER = answer({ title: "T", analysis: "One paragraph [S01]." });
const WALLET = "TInventedExchangeWallet01";
const ATTRIBUTION_ANSWER = answer({ wallets: [{ address: WALLET, service_type: "exchange_hot_wallet", likely_exchange: "Unknown", confidence: "low", basis: ["High throughput."] }] });

// One request through the real Worker entry; it returns once the request's waitUntil work is done.
async function send(route, body, gate, { env = {}, token = TOKEN } = {}) {
  const { default: app } = await entry;
  const pending = [];
  const request = new Request("https://worker.test" + route, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", "X-Session-Token": token },
    body: JSON.stringify(body)
  });
  const response = await app.fetch(request, { ...BASE_ENV, REPORT_GATE: gate.REPORT_GATE, ...env }, { waitUntil: promise => { pending.push(promise); } });
  await Promise.allSettled(pending);
  return response;
}

// A report the page could send: one event it selected from its copy of the database.
const REPORT_BODY = {
  user_id: "analyst", region: "GLOBAL", topic: "ALL", period_days: 7,
  selection: {
    current_events: [{ title: "Invented event", url: "https://example.test/a", date: "2026-11-27", source: "Example" }],
    current_stats: {}, database_version: "test"
  }
};
const WALLETS = { user_id: "analyst", chain: "tron", wallets: [{ address: WALLET, score: 86 }] };

// Moves the mocked setTimeout a second at a time until the promise settles. Bounded by real time,
// not by turns: before its claim the route hashes on the thread pool, which a busy machine slows.
async function ticking(t, promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  const deadline = performance.now() + 20000;
  while (!settled && performance.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve));
    if (!settled) t.mock.timers.tick(1000);
  }
  assert.ok(settled, "the request settled");
  return promise;
}

// Durable Object storage with the real API's semantics, as in tests/gemini-daily-cap.test.cjs.
class Storage {
  constructor() { this.values = new Map(); this.alarm = null; }
  async get(key) {
    if (Array.isArray(key)) return new Map(key.filter(k => this.values.has(k)).map(k => [k, structuredClone(this.values.get(k))]));
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (key && typeof key === "object") {
      for (const [k, v] of Object.entries(key)) this.values.set(k, structuredClone(v));
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    const keys = Array.isArray(key) ? key : [key];
    let removed = 0;
    for (const k of keys) if (this.values.delete(k)) removed++;
    return Array.isArray(key) ? removed : removed > 0;
  }
  async list({ prefix = "", start, startAfter, end, reverse = false, limit = Infinity } = {}) {
    let keys = [...this.values.keys()]
      .filter(k => k.startsWith(prefix) && (start === undefined || k >= start) && (startAfter === undefined || k > startAfter) && (end === undefined || k < end))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (reverse) keys.reverse();
    return new Map(keys.slice(0, limit).map(k => [k, structuredClone(this.values.get(k))]));
  }
  async transaction(fn) {
    const saved = new Map(this.values);
    try { return await fn(this); } catch (error) { this.values = saved; throw error; }
  }
  async getAlarm() { return this.alarm; }
  async setAlarm(when) { this.alarm = when; }
  async deleteAlarm() { this.alarm = null; }
}

// The real ReportGate over in-memory storage. `call` reaches it directly; the binding is what the Worker uses.
async function realGate(env) {
  const { ReportGate } = await entry;
  const storage = new Storage();
  const gate = new ReportGate({ storage }, env);
  const routes = [];
  const call = async (route, body) => gate.fetch(new Request("https://gate.internal" + route, { method: "POST", body: JSON.stringify(body) }));
  return {
    storage, routes, call,
    REPORT_GATE: { idFromName: name => name, get: () => ({ fetch: (url, init) => { routes.push(new URL(url).pathname); return gate.fetch(new Request(url, init)); } }) }
  };
}

// A Worker file run as a script, for the functions it does not export: its shared.js imports come
// from the real module, and its own waits are instant (deep-search.js pauses between search batches).
async function sandbox(file, extra = {}) {
  const shared = await sharedModule;
  const source = read(file);
  const names = source.match(/^import\s*\{([\s\S]*?)\}\s*from\s*"\.\/shared\.js";/m)[1].split(",").map(name => name.trim()).filter(Boolean);
  const context = vm.createContext({
    ...Object.fromEntries(names.map(name => [name, shared[name]])),
    URL, URLSearchParams, Request, Response, Headers, AbortSignal, TextEncoder, crypto: globalThis.crypto,
    console, setTimeout: fn => fn(), ...extra
  });
  vm.runInContext(source
    .replace(/import\s*\{[\s\S]*?\}\s*from\s*["']\.\/[^"']+["'];\s*/g, "")
    .replace(/export\s*\{[\s\S]*?\};?\s*$/, "")
    .replace(/^export /gm, ""), context);
  return context;
}

// The planner's answer and the page's assembly, as tests/deep-search-steps.test.cjs builds them.
function planFixture(codes) {
  return {
    interpreted_request: "Recent attacks in Somalia",
    detected_period: { mode: "relative", relative_days: 30, explanation: "Last 30 days" },
    priority_languages: ["so"],
    queries: Object.fromEntries(codes.map(code => [code, { primary: `${code} Somalia attack`, secondary: `${code} Mogadishu bombing`, anchor: "somalia" }]))
  };
}
async function assemblyFor(plan) {
  const page = await sandbox("deep-search.js");
  const now = Date.now();
  const window = { mode: "relative", label: "Last 30 days", startDt: new Date(now - 30 * 86400000), endDt: new Date(now) };
  const rss = title => `<rss><channel><item><title>${title}</title><link>https://news.test/${encodeURIComponent(title)}</link>` +
    `<pubDate>${new Date(now - 2 * 86400000).toUTCString()}</pubDate><source url="https://news.test">News</source></item></channel></rss>`;
  const retrieval = await page.retrieveNews(plan, window, ["en", "fr", "ar"], async url => new Response(
    String(url).includes("gdelt") ? "{}" : rss(new URL(url).searchParams.get("q")?.split(" after:")[0] || "x")));
  const db = { last_updated: "2026-11-16T10:00:00Z", events: [{ id: "a1", title: "Somalia attack in Mogadishu kills soldiers", summary: "Somalia attack.",
    category: "Attacks", categories: ["Attacks"], is_attack: true, primary_event_type: "ATTACK", country: "Somalia",
    published: new Date(now - 86400000).toISOString(), url: "https://db.test/a1", source: "Outlet", source_count: 2 }] };
  const evidence = page.pageDatabaseEvidence(db, plan, window, { region: "GLOBAL" });
  return JSON.parse(JSON.stringify(page.assembleDeepSearch({ ...evidence, plan, priorityLanguages: ["en", "fr", "ar"], retrieval, corpus: { available: true, rows: [] } })));
}

// ---------------------------------------------------------------- W1: the model rotation

test("candidates()[0] then use() picks exactly the model next() picks, on any run of 429s, and offers those that answered 429 last", async () => {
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
      // Every model once: a model that answered 429 is never dropped, so the gate can still grant
      // it when the others are at their daily cap.
      assert.deepEqual([...offered].sort(), [...models].sort(), "every model once");
      const fresh = offered.filter(candidate => !spent.has(candidate));
      assert.deepEqual(offered.slice(0, fresh.length), fresh, "those that answered 429 come after the others");
      now.use(offered[0]);
      if (random() < 0.4) {
        before.spent(model);
        now.spent(model);
        spent.add(model);
      }
    }
  }
});

// ---------------------------------------------------------------- W2 to W7: Situation Reports

test("a report counts every attempt, each on the model the gate names, skipping one at its cap", async () => {
  // 3.5 Flash Lite is at its cap today: the gate grants the next model in the caller's order.
  const gate = fakeGate({ "/gemini-claim": ({ candidates }) => granted(candidates.find(model => model !== FLASH_LITE)) });
  await withGemini([busy, REPORT_ANSWER], async requests => {
    const response = await send("/report", REPORT_BODY, gate);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).title, "T");
    assert.deepEqual(gate.claims(), [
      { candidates: CHAIN, feature: "report", need: 1 },
      // 3.6 Flash answered 503: the rotation goes on after it.
      { candidates: [LITE_31, FLASH_LITE, FLASH], feature: "report", need: 1 }
    ], "two claims, carrying no account");
    assert.deepEqual(requests.map(body => body.model), [FLASH, LITE_31], "each request on the model granted");
    assert.ok(gate.routes().includes("/commit-report"));
  });
});

test("a model that answered Google's 429 keeps its allowance: with the other models at their cap, the call sends to it again instead of refusing", async () => {
  const { ReportGate } = await entry;
  // Google's 429 here is its per-minute limit (the map's collection may be calling the same model),
  // not the allowance: a request a little later goes through.
  const limited = () => new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
  // The real gate decides every claim, from the day's counts as given.
  async function allowance(env, used) {
    const real = await realGate(env);
    const day = ReportGate.geminiBudget.pacificDayKey(Date.now());
    await real.storage.put("gemini-budget:" + day, { pacific_day: day, models: used, features: {}, refused: {}, capped_at: {}, uncapped: [] });
    const view = async () => (await (await real.call("/usage-stats", { period: "today" })).json()).gemini_budget;
    return { gate: fakeGate({ "/gemini-claim": payload => real.call("/gemini-claim", payload) }), view };
  }
  const usedOf = (view, model) => view.models.find(row => row.model === model).used;

  // A busy day used both fallbacks up; 3.5 Flash Lite still has 40 requests left.
  const busyDay = { [FLASH_LITE]: 10, [FLASH]: 18, [LITE_31]: 45 };
  const report = await allowance(BASE_ENV, busyDay);
  await withGemini([limited, REPORT_ANSWER], async requests => {
    const response = await send("/report", REPORT_BODY, report.gate);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).title, "T");
    assert.deepEqual(report.gate.claims().map(claim => claim.candidates), [CHAIN, [FLASH, LITE_31, FLASH_LITE]],
      "the model that answered 429 is offered after the others, not dropped");
    assert.deepEqual(requests.map(body => body.model), [FLASH_LITE, FLASH_LITE]);
  });
  const reportView = await report.view();
  assert.equal(usedOf(reportView, FLASH_LITE), 12);
  assert.deepEqual(reportView.refused, {}, "no refusal the allowance did not make");

  // The owner switched off 3.1 Flash Lite, the attribution's only fallback.
  const switchedOff = { ...BASE_ENV, GEMINI_INTERACTIVE_DAILY_CAPS: JSON.stringify({ [LITE_31]: 0 }) };
  const attribution = await allowance(switchedOff, {});
  await withGemini([limited, ATTRIBUTION_ANSWER], async requests => {
    const response = await send("/crypto-exchange-attribution", WALLETS, attribution.gate, { env: switchedOff });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).attributions[0].address, WALLET);
    assert.deepEqual(attribution.gate.claims().map(claim => claim.candidates), [[FLASH_LITE, LITE_31], [LITE_31, FLASH_LITE]]);
    assert.deepEqual(requests.map(body => body.model), [FLASH_LITE, FLASH_LITE]);
  });
  assert.deepEqual((await attribution.view()).refused, {});

  // Google keeps answering 429: the call ends with Google's own error, not "AI switched off" or
  // "used up", and the history row reads failed.
  const stuck = await allowance(BASE_ENV, busyDay);
  await withGemini([limited], async requests => {
    const { result: response } = await logged(() => send("/report", REPORT_BODY, stuck.gate));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: `Gemini temporary error 429 on ${FLASH_LITE}` });
    assert.deepEqual(requests.map(body => body.model), Array(5).fill(FLASH_LITE), "every attempt on the one model with room");
    assert.deepEqual(stuck.gate.logUpdate(), { id: "log-1", outcome: "failed" });
  });
  const stuckView = await stuck.view();
  assert.equal(usedOf(stuckView, FLASH_LITE), 15, "each attempt counted");
  assert.deepEqual(stuckView.refused, {});
});

test("a refused report answers 429 with when AI comes back, frees its permit and sends nothing", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const gate = fakeGate({ "/gemini-claim": () => refusal("used_up") });
  await withGemini([REPORT_ANSWER], async requests => {
    const { result: response, lines } = await logged(() => send("/report", REPORT_BODY, gate));
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), {
      error: "Today's AI allowance is used up. Situation Reports will work again at 09:00 Paris time, in about 12 h. The map keeps updating as usual.",
      code: "ai_daily_cap",
      resets_at: "2026-11-28T08:00:00.000Z"
    });
    assert.equal(response.headers.get("Retry-After"), "43200");
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.ok(gate.routes().includes("/release"), "the permit is freed");
    assert.ok(!gate.routes().includes("/commit-report"), "the analyst's daily counters do not move");
    assert.deepEqual(gate.logUpdate(), { id: "log-1", outcome: "capped" });
    assert.deepEqual(requests, [], "no model request");
    assert.deepEqual(lines, [["Interactive Gemini request refused", "report", "used_up", "2026-11-27"]]);
  });
});

test("a cached report is served without a claim, even with every model at its cap", async () => {
  const gate = fakeGate({ "/cache-get": { hit: true, report: { title: "Cached" } }, "/gemini-claim": () => refusal("used_up") });
  await withGemini([REPORT_ANSWER], async requests => {
    const response = await send("/report", REPORT_BODY, gate);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { title: "Cached", cached: true });
    assert.deepEqual(gate.claims(), []);
    assert.deepEqual(requests, []);
    // The same day without that cached answer: refused.
    const uncached = fakeGate({ "/gemini-claim": () => refusal("used_up") });
    const { result: refused } = await logged(() => send("/report", REPORT_BODY, uncached));
    assert.equal(refused.status, 429);
    assert.deepEqual(requests, []);
  });
});

// What the gate can do instead of answering a claim, and the one line the Worker logs for it.
const FAILURES = [
  { name: "a claim that throws", log: ["Gemini allowance unreachable", "Error"],
    answer: () => { throw new Error("Durable Object reset because its code was updated."); } },
  { name: "a claim answered 500", log: ["Gemini allowance gave no usable answer", "500"],
    answer: () => Response.json({ error: "Internal error" }, { status: 500 }) },
  { name: "a claim an old gate answers 404", log: ["Gemini allowance gave no usable answer", "404"],
    answer: () => new Response("Not found", { status: 404 }) },
  { name: "a claim answered 200 without a model", log: ["Gemini allowance gave no usable answer", "200"],
    answer: () => Response.json({ ok: true }) },
  { name: "a claim answered 200 with a model it was not offered", log: ["Gemini allowance gave no usable answer", "200"],
    answer: () => Response.json({ ok: true, model: "gemini-9-pro" }) },
  { name: "a claim answered after 5 s", late: true, log: ["Gemini allowance unreachable", "TimeoutError"],
    answer: ({ candidates }) => new Promise(resolve => setTimeout(() => resolve(granted(candidates[0])), 6000)) }
];
const SECRETS = [TOKEN, "Durable Object reset", "Invented event", "Internal error"];

for (const failure of FAILURES) {
  test(`fail closed: ${failure.name} sends nothing and answers 503`, async t => {
    if (failure.late) t.mock.timers.enable({ apis: ["setTimeout"] });
    const gate = fakeGate({ "/gemini-claim": failure.answer });
    await withGemini([REPORT_ANSWER], async requests => {
      const run = () => send("/report", REPORT_BODY, gate);
      const { result: response, lines } = await logged(() => (failure.late ? ticking(t, run()) : run()));
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: UNAVAILABLE, code: "ai_budget_unavailable", retryable: true });
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
      assert.equal(response.headers.get("Retry-After"), null);
      assert.deepEqual(requests, [], "no model request");
      assert.equal(gate.claims().length, 1);
      assert.ok(gate.routes().includes("/release"), "the permit is freed");
      assert.ok(!gate.routes().includes("/commit-report"));
      assert.deepEqual(gate.logUpdate(), { id: "log-1", outcome: "failed" });
      assert.deepEqual(lines, [failure.log], "the log holds the error's name or the gate's status, nothing else");
      for (const secret of SECRETS) assert.ok(!JSON.stringify(lines).includes(secret));
    });
  });

  test(`counting only: ${failure.name} still sends the request, on the first model`, async t => {
    if (failure.late) t.mock.timers.enable({ apis: ["setTimeout"] });
    const gate = fakeGate({ "/gemini-claim": failure.answer });
    await withGemini([REPORT_ANSWER], async requests => {
      const run = () => send("/report", REPORT_BODY, gate, { env: { GEMINI_INTERACTIVE_CAP_MODE: "count" } });
      const { result: response, lines } = await logged(() => (failure.late ? ticking(t, run()) : run()));
      assert.equal(response.status, 200);
      assert.deepEqual(requests.map(body => body.model), [FLASH_LITE]);
      assert.deepEqual(lines, [failure.log, ["Gemini request sent uncounted: GEMINI_INTERACTIVE_CAP_MODE is count"]]);
      for (const secret of SECRETS) assert.ok(!JSON.stringify(lines).includes(secret));
    });
  });
}

test("AI switched off, or a model without a cap: 503 with its own text, no Retry-After and no reset", async () => {
  // The real gate decides: every cap at 0 switches AI off.
  const off = { ...BASE_ENV, GEMINI_INTERACTIVE_DAILY_CAPS: JSON.stringify({ [FLASH_LITE]: 0, [FLASH]: 0, [LITE_31]: 0 }) };
  const offGate = await realGate(off);
  const switchedOff = fakeGate({ "/gemini-claim": payload => offGate.call("/gemini-claim", payload) });
  await withGemini([REPORT_ANSWER], async requests => {
    const { result: response, lines } = await logged(() => send("/report", REPORT_BODY, switchedOff, { env: off }));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "Situation Reports cannot run: the administrator has switched AI off for now. The map keeps updating as usual.",
      code: "ai_switched_off"
    });
    assert.equal(response.headers.get("Retry-After"), null);
    assert.deepEqual(switchedOff.logUpdate(), { id: "log-1", outcome: "capped" });
    assert.deepEqual(requests, []);
    assert.deepEqual(lines.map(line => line.slice(0, 3)), [["Interactive Gemini request refused", "report", "switched_off"]]);
  });

  // A primary model set in the dashboard that has no cap in the code, the two others at 0.
  const uncapped = { ...BASE_ENV, GEMINI_MODEL: "gemini-9-pro", GEMINI_INTERACTIVE_DAILY_CAPS: JSON.stringify({ [FLASH]: 0, [LITE_31]: 0 }) };
  const uncappedGate = await realGate(uncapped);
  const notConfigured = fakeGate({ "/gemini-claim": payload => uncappedGate.call("/gemini-claim", payload) });
  await withGemini([REPORT_ANSWER], async requests => {
    const { result: response, lines } = await logged(() => send("/report", REPORT_BODY, notConfigured, { env: uncapped }));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "Situation Reports cannot run: the daily AI allowance has no cap for the model it uses. Please tell the administrator. The map keeps updating as usual.",
      code: "ai_model_not_configured"
    });
    assert.equal(response.headers.get("Retry-After"), null);
    assert.deepEqual(notConfigured.claims()[0].candidates, ["gemini-9-pro", FLASH, LITE_31]);
    assert.deepEqual(notConfigured.logUpdate(), { id: "log-1", outcome: "failed" });
    assert.deepEqual(requests, []);
    assert.deepEqual(lines, [["Interactive Gemini allowance has no cap for", "gemini-9-pro"]]);
  });
});

// ---------------------------------------------------------------- W8: Custom Intelligence

test("Custom Intelligence: the plan claims room for its assessment, its retry and the assessment one request each", async () => {
  const page = await sandbox("deep-search.js");
  const plan = planFixture(vm.runInContext("DEEP_SEARCH_LANGUAGE_CODES", page));
  const assessment = { title: "Assessment", analysis: "KEY JUDGEMENTS\nA documented attack in Mogadishu is confirmed by the database [S01]." };
  const gate = fakeGate();
  await withGemini([busy, answer(plan), answer(assessment)], async requests => {
    const planned = await send("/deep-search", { user_id: "analyst", question: QUESTION, step: "plan" }, gate);
    assert.equal(planned.status, 200);
    const step = await planned.json();
    assert.ok(!gate.routes().includes("/release"), "the permit stays open for the searches");
    const reported = await send("/deep-search", {
      user_id: "analyst", question: QUESTION, step: "report", permit_id: step.permit_id, log_id: step.log_id,
      interpreted_request: step.plan.interpreted_request, detected_period: step.detected_period, assembly: await assemblyFor(step.plan)
    }, gate);
    assert.equal(reported.status, 200);
    assert.equal((await reported.json()).title, "Assessment");
    assert.deepEqual(gate.claims(), [
      { candidates: CHAIN, feature: "deep_search_plan", need: 2 },
      { candidates: [FLASH, LITE_31, FLASH_LITE], feature: "deep_search_plan", need: 1 },
      { candidates: CHAIN, feature: "deep_search_report", need: 1 }
    ]);
    assert.deepEqual(requests.map(body => body.model), [FLASH_LITE, FLASH, FLASH_LITE]);
  });
});

test("Custom Intelligence refused at the plan or at the assessment: 429 naming it, permit freed, outcome capped", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const expected = {
    error: "Today's AI allowance is used up. Custom Intelligence will work again at 09:00 Paris time, in about 12 h. The map keeps updating as usual.",
    code: "ai_daily_cap",
    resets_at: "2026-11-28T08:00:00.000Z"
  };
  const steps = [
    ["plan", { step: "plan" }, { candidates: CHAIN, feature: "deep_search_plan", need: 2 }],
    ["report", { step: "report", permit_id: "permit-1", log_id: "log-1", assembly: { evidence: [] } }, { candidates: CHAIN, feature: "deep_search_report", need: 1 }]
  ];
  for (const [name, body, claim] of steps) {
    const gate = fakeGate({ "/gemini-claim": () => refusal("used_up") });
    await withGemini([REPORT_ANSWER], async requests => {
      const { result: response } = await logged(() => send("/deep-search", { user_id: "analyst", question: QUESTION, ...body }, gate));
      assert.equal(response.status, 429, name);
      // No retry_after_seconds: the page would add "Retry in approximately 720 minute(s)."
      assert.deepEqual(await response.json(), expected, name);
      assert.equal(response.headers.get("Retry-After"), "43200");
      assert.deepEqual(gate.claims(), [claim], name);
      assert.deepEqual(requests, [], `${name}: no model request`);
      assert.ok(gate.routes().includes("/release"), `${name}: the permit is freed`);
      assert.ok(!gate.routes().includes("/commit-report"), name);
      assert.deepEqual(gate.logUpdate(), { id: "log-1", outcome: "capped" }, name);
    });
  }
});

test("Custom Intelligence: a cached search makes no claim", async () => {
  const gate = fakeGate({
    "/cache-get": { hit: true, report: { title: "Earlier", detected_period: { label: "Last 30 days" } } },
    "/gemini-claim": () => refusal("used_up")
  });
  await withGemini([REPORT_ANSWER], async requests => {
    const response = await send("/deep-search", { user_id: "analyst", question: QUESTION, step: "plan" }, gate);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).cached, true);
    assert.deepEqual(gate.claims(), []);
    assert.deepEqual(requests, []);
    // The same day without that cached search: refused.
    const uncached = fakeGate({ "/gemini-claim": () => refusal("used_up") });
    const { result: refused } = await logged(() => send("/deep-search", { user_id: "analyst", question: QUESTION, step: "plan" }, uncached));
    assert.equal(refused.status, 429);
    assert.deepEqual(requests, []);
  });
});

// ---------------------------------------------------------------- W9: the AI exchange attribution

test("the exchange attribution claims every attempt, sends nothing when refused, and claims nothing for a cached answer", async t => {
  const gate = fakeGate();
  await withGemini([busy, ATTRIBUTION_ANSWER], async requests => {
    const response = await send("/crypto-exchange-attribution", WALLETS, gate);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).attributions[0].address, WALLET);
    assert.deepEqual(gate.claims(), [
      { candidates: [FLASH_LITE, LITE_31], feature: "crypto_attribution", need: 1 },
      { candidates: [LITE_31, FLASH_LITE], feature: "crypto_attribution", need: 1 }
    ]);
    assert.deepEqual(requests.map(body => body.model), [FLASH_LITE, LITE_31]);
  });

  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const refused = fakeGate({ "/gemini-claim": () => refusal("used_up") });
  await withGemini([ATTRIBUTION_ANSWER], async requests => {
    const { result: response } = await logged(() => send("/crypto-exchange-attribution", WALLETS, refused));
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), {
      error: "Today's AI allowance is used up. The AI exchange attribution will work again at 09:00 Paris time, in about 12 h. The map keeps updating as usual.",
      code: "ai_daily_cap",
      resets_at: "2026-11-28T08:00:00.000Z"
    });
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.deepEqual(requests, [], "no model request");
  });

  const cached = fakeGate({ "/cache-get": { hit: true, report: { version: "cached", attributions: [] } }, "/gemini-claim": () => refusal("used_up") });
  await withGemini([ATTRIBUTION_ANSWER], async requests => {
    const response = await send("/crypto-exchange-attribution", WALLETS, cached);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).cached, true);
    assert.deepEqual(cached.claims(), []);
    assert.deepEqual(requests, []);
  });
});

// ---------------------------------------------------------------- W10: no allowance, no request

test("without an allowance on env, none of the three model functions sends anything", async () => {
  const fetched = [];
  const recording = async url => {
    fetched.push(String(url));
    throw new TypeError("no network in this test");
  };
  const refused = { message: "The daily AI allowance could not be checked, so no AI request was sent." };
  const { callGemini } = await sharedModule;
  const realFetch = globalThis.fetch;
  globalThis.fetch = recording;
  try {
    await assert.rejects(callGemini({ GEMINI_API_KEY: "invented-key" }, {}), refused);
  } finally {
    globalThis.fetch = realFetch;
  }
  const deepSearch = await sandbox("deep-search.js", { fetch: recording });
  await assert.rejects(() => deepSearch.callGeminiJson({ GEMINI_API_KEY: "invented-key" }, "Plan the search.", "question", {}, 6000), refused);
  const attribution = await sandbox("exchange-attribution.js", { fetch: recording, retiredChainError: () => "" });
  await assert.rejects(() => attribution.callAttributionModel({ GEMINI_API_KEY: "invented-key" }, "Wallets"), refused);
  assert.deepEqual(fetched, []);
});

// ---------------------------------------------------------------- W11: end to end

test("end to end: an attribution through the Worker entry is counted once by the real gate, its cached repeat not at all", async () => {
  const gate = await realGate(BASE_ENV);
  const { session_token: token } = await (await gate.call("/session-create", { username: "analyst", ttl_ms: 3600000 })).json();
  await withGemini([ATTRIBUTION_ANSWER], async requests => {
    const first = await send("/crypto-exchange-attribution", WALLETS, gate, { token });
    assert.equal(first.status, 200);
    const assessed = await first.json();
    assert.equal(assessed.attributions[0].address, WALLET);
    assert.ok(!assessed.cached);
    const again = await send("/crypto-exchange-attribution", WALLETS, gate, { token });
    assert.equal((await again.json()).cached, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, FLASH_LITE);
  });
  assert.equal(gate.routes.filter(route => route === "/gemini-claim").length, 1);
  const { gemini_budget: budget } = await (await gate.call("/usage-stats", { period: "today" })).json();
  assert.equal(budget.mode, "enforce");
  assert.deepEqual(budget.models.find(row => row.model === FLASH_LITE), { model: FLASH_LITE, used: 1, cap: 50, left: 49, capped_at: null });
  assert.deepEqual(budget.features, { crypto_attribution: 1 });
  assert.deepEqual(budget.refused, {});
  const records = JSON.stringify([...gate.storage.values].filter(([key]) => key.startsWith("gemini-budget:")));
  assert.ok(records.includes(FLASH_LITE));
  for (const secret of ["analyst", token, WALLET]) assert.ok(!records.includes(secret), "the day's record holds no account and no question");
});

// ---------------------------------------------------------------- W12 to W14: static guards

// A function's text, from its declaration to its closing brace in column 0.
function functionText(source, name) {
  const start = source.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf("\n}\n", start) + 2);
}
const MODEL_FUNCTIONS = [["shared.js", "callGemini"], ["deep-search.js", "callGeminiJson"], ["exchange-attribution.js", "callAttributionModel"]];
const WORKER_FILES = fs.readdirSync("cloudflare-worker").filter(file => /\.m?js$/.test(file));
const relativeImports = file => [...read(file).matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']\.\/([^"']+)["']/g)].map(match => match[1]);

test("every model request is claimed first: only the three model functions call Gemini, each behind the allowance", () => {
  const callers = {};
  for (const file of WORKER_FILES) {
    const source = read(file);
    const mentions = source.split("\n").filter(line => line.includes("generativelanguage"));
    assert.deepEqual(mentions, file === "shared.js" ? [`const GEMINI_URL = "${GEMINI_URL}";`] : [], file);
    for (const match of source.matchAll(/fetch\(GEMINI_URL/g)) {
      const name = [...source.slice(0, match.index).matchAll(/^async function (\w+)\(/gm)].pop()?.[1];
      (callers[file] ||= []).push(name);
    }
  }
  assert.deepEqual(callers, Object.fromEntries(MODEL_FUNCTIONS.map(([file, name]) => [file, [name]])));
  for (const [file, name] of MODEL_FUNCTIONS) {
    const text = functionText(read(file), name);
    const loop = text.indexOf("for (let attempt = 0;");
    const check = text.indexOf("const budget = env.__geminiBudget;");
    assert.ok(check > 0 && check < loop, `${name} reads the allowance before its loop`);
    assert.match(text.slice(check, loop),
      /if \(typeof budget\?\.claim !== "function"\) \{\s*throw new Error\("The daily AI allowance could not be checked, so no AI request was sent\."\);\s*\}/,
      `${name} throws when the allowance is missing`);
    const attempt = text.slice(loop);
    const claim = attempt.indexOf("await budget.claim(rotation.candidates(), ");
    const use = attempt.indexOf("rotation.use(model);");
    const guarded = attempt.indexOf("try {");
    const request = attempt.indexOf("fetch(GEMINI_URL");
    assert.ok(claim > 0 && claim < use && use < request, `${name} claims and uses the granted model before each request`);
    assert.ok(claim < guarded && guarded < request, `${name} claims outside the try: a refusal is never retried`);
    assert.doesNotMatch(text, /rotation\.next\(\)/, `${name} takes its model from the allowance`);
  }

  // fetch(): the allowance is put on the per-request env copy, before any route runs.
  const index = read("index.js");
  assert.match(index, /^import \{ interactiveGeminiBudget \} from "\.\/gemini-budget\.js";$/m);
  const start = index.indexOf("async fetch(request, env, ctx) {");
  const copy = index.indexOf('env = { ...env, __requestOrigin: request.headers.get("Origin") || "" };', start);
  const allowance = index.indexOf("env.__geminiBudget = interactiveGeminiBudget(env);", start);
  const route = index.indexOf("const route = async () => {", start);
  assert.ok(start >= 0 && copy > start && allowance > copy && route > allowance);
  assert.deepEqual(index.slice(copy, allowance).split("\n").slice(1).filter(line => !line.startsWith("//")), [""],
    "nothing but comments between the copy and the allowance");

  // scheduled(): its jobs get Cloudflare's env as it is, without an allowance, so none may reach a
  // model function (and one that did would be refused before sending anything).
  const scheduledAt = index.indexOf("async scheduled(controller, env, ctx) {");
  const scheduled = index.slice(scheduledAt, index.indexOf("\n};", scheduledAt));
  const jobs = [...new Set([...scheduled.matchAll(/\b(run\w+)\(/g)].map(match => match[1]))];
  assert.ok(jobs.length >= 3, jobs.join());
  const reached = new Set();
  const visit = file => {
    if (reached.has(file)) return;
    reached.add(file);
    relativeImports(file).forEach(visit);
  };
  for (const job of jobs) visit(index.match(new RegExp(`^import \\{[^}]*\\b${job}\\b[^}]*\\} from "\\./([^"]+)";$`, "m"))[1]);
  for (const file of reached) {
    if (file === "shared.js") continue;
    assert.doesNotMatch(read(file), /\bcallGemini\w*|GEMINI_URL|generativelanguage|handleDeepSearch|handleExchangeAttribution/,
      `${file} runs in a scheduled job, which has no allowance`);
  }
  for (const file of ["deep-search.js", "exchange-attribution.js", "gemini-budget.js"]) assert.ok(!reached.has(file), file);
});

// shared.js's exports at 204ff1a, unchanged since: a tab opened before a deploy keeps the shared.js
// it loaded for up to 12 hours, so a module it imports must find every one of them.
const SHARED_EXPORTS = ["GEMINI_URL", "GEMINI_SECOND_FALLBACK_MODEL", "geminiModelRotation", "fetchEventsDatabase", "ALLOWED_PERIODS",
  "REPORT_GENERATOR_VERSION", "MAX_EVENTS_CURRENT", "MAX_EVENTS_PREVIOUS", "CACHE_TTL_MS", "REPORT_COOLDOWN_MS", "SESSION_TTL_MS",
  "FEEDBACK_COOLDOWN_MS", "FEEDBACK_DAILY_LIMIT", "FEEDBACK_GLOBAL_DAILY_LIMIT", "getAllowedUsers", "passwordHashForUser", "authMode",
  "REPORT_SCHEMA", "SYSTEM_INSTRUCTION", "corsHeaders", "jsonResponse", "jsonStreamResponse", "cleanText", "normalizeUsername",
  "isAllowedUser", "parisDayKey", "usageTemplate", "parseEventDate", "isRetiredJudicialEvent", "eventCategories", "matchesTopic",
  "matchesGroup", "eventActorGroup", "eventUniqueKey", "normalizeTitle", "titleTokens", "tokenSimilarity", "dateDistanceDays",
  "isSameStory", "UNSPECIFIED_GROUP_LABEL", "parseDatabaseFilters", "hasActiveDatabaseFilters", "matchesDatabaseFilters",
  "databaseFiltersLabel", "matchesRegion", "compactEvent", "COVERAGE_NOTE", "citationMetrics", "stats", "priority", "sha256",
  "gateCall", "gateRead", "extractGeminiText", "callGemini", "waitBeforeGeminiRetry"];

test("tabs opened before the deploy keep working: shared.js keeps its exports, and the mirror serves every import", async () => {
  assert.equal(SHARED_EXPORTS.length, 56);
  const exported = read("shared.js").match(/^export \{([\s\S]*?)\};/m)[1].split(",").map(name => name.trim()).filter(Boolean);
  assert.deepEqual(exported, SHARED_EXPORTS);
  const { geminiModelRotation } = await sharedModule;
  const rotation = geminiModelRotation(CHAIN);
  assert.equal(typeof rotation.candidates, "function");
  assert.equal(typeof rotation.use, "function");

  const mirror = fs.readFileSync("tools/deploy_mirror.sh", "utf8");
  const staged = mirror.match(/^cp (cloudflare-worker\/[^"]+) "\$STAGING\/cloudflare-worker\/"$/m)[1].split(/\s+/)
    .map(file => file.replace(/^cloudflare-worker\//, ""));
  assert.ok(staged.includes("deep-search.js") && staged.includes("shared.js"));
  for (const file of staged) {
    for (const imported of relativeImports(file)) assert.ok(staged.includes(imported), `the mirror stages ${file} but not its import ${imported}`);
  }
  assert.ok(!staged.includes("gemini-budget.js"), "the allowance is Worker only");
  assert.deepEqual(WORKER_FILES.filter(file => relativeImports(file).includes("gemini-budget.js")), ["index.js"]);
});

test("every model the three chains reach by default has a positive default cap", async () => {
  const { ReportGate } = await entry;
  const caps = ReportGate.geminiBudget.DEFAULT_INTERACTIVE_GEMINI_CAPS;
  const constant = (file, name) => read(file).match(new RegExp(`^const ${name} = "([^"]+)";$`, "m"))[1];
  const reached = new Set([fs.readFileSync("cloudflare-worker/wrangler.toml", "utf8").match(/^GEMINI_MODEL\s*=\s*"([^"]+)"/m)[1]]);
  for (const [file, name] of MODEL_FUNCTIONS) {
    const text = functionText(read(file), name);
    // The defaults written in the function (callGemini's fallbacks) and the constants of its rotation.
    for (const match of text.matchAll(/"(gemini-[^"]+)"/g)) reached.add(match[1]);
    const rotation = text.match(/geminiModelRotation\(\[([\s\S]*?)\]\)/)[1];
    for (const [identifier] of rotation.matchAll(/\b[A-Z][A-Z0-9_]*_MODEL\b/g)) {
      reached.add(read(file).match(new RegExp(`^const ${identifier} = `, "m")) ? constant(file, identifier) : constant("shared.js", identifier));
    }
  }
  assert.deepEqual([...reached].sort(), [...CHAIN].sort(), "the chains reach these three models");
  for (const model of reached) assert.ok(caps[model] > 0, `${model} has no positive cap: its every request would be refused`);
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
