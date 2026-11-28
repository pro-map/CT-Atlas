"use strict";
// The interactive features' shared daily Gemini allowance, in the real ReportGate over in-memory
// storage. Before every model request of a Situation Report, Custom Intelligence or the AI exchange
// attribution, the Worker claims one request at /gemini-claim. The gate counts it on the first model
// of the caller's chain still under its cap for the Pacific day and names that model, for every
// account, admin included. When nothing is left it refuses, and the Worker sends nothing, so
// interactive use can never eat the quota the map's collection needs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const GATE_PATH = path.join(__dirname, "../cloudflare-worker/report-gate.js");
const SHARED_PATH = path.join(__dirname, "../cloudflare-worker/shared.js");

let modules;
function loadGate() {
  if (!modules) {
    const sharedSource = fs.readFileSync(SHARED_PATH, "utf8");
    const gateSource = fs.readFileSync(GATE_PATH, "utf8");
    const sharedUrl = "data:text/javascript;base64," + Buffer.from(sharedSource).toString("base64");
    const anchor = 'from"./shared.js";';
    assert.ok(gateSource.includes(anchor));
    const gateUrl = "data:text/javascript;base64," + Buffer.from(gateSource.replace(anchor, 'from"' + sharedUrl + '";')).toString("base64");
    modules = Promise.all([import(sharedUrl), import(gateUrl)]);
  }
  return modules;
}

// Durable Object storage with the real API's semantics (as in tests/usage-history.test.cjs), plus a
// log of the operations each call makes.
class Storage {
  constructor() { this.values = new Map(); this.alarm = null; this.ops = []; }
  async get(key) {
    this.ops.push("get");
    if (Array.isArray(key)) {
      assert.ok(key.length <= 128);
      return new Map(key.filter(k => this.values.has(k)).map(k => [k, structuredClone(this.values.get(k))]));
    }
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    this.ops.push("put");
    if (key && typeof key === "object") {
      const entries = Object.entries(key);
      assert.ok(entries.length <= 128);
      for (const [k, v] of entries) this.values.set(k, structuredClone(v));
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    this.ops.push("delete");
    const keys = Array.isArray(key) ? key : [key];
    assert.ok(keys.length <= 128);
    let removed = 0;
    for (const k of keys) if (this.values.delete(k)) removed++;
    return Array.isArray(key) ? removed : removed > 0;
  }
  async list({ prefix = "", start, startAfter, end, reverse = false, limit = Infinity } = {}) {
    this.ops.push("list");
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
  async getAlarm() { this.ops.push("getAlarm"); return this.alarm; }
  async setAlarm(when) { this.ops.push("setAlarm"); this.alarm = when; }
  async deleteAlarm() { this.ops.push("deleteAlarm"); this.alarm = null; }
}

const FLASH_LITE = "gemini-3.5-flash-lite";
const FLASH = "gemini-3.6-flash";
const LITE_31 = "gemini-3.1-flash-lite";
// callGemini's default chain.
const CHAIN = [FLASH_LITE, FLASH, LITE_31];
const DEFAULT_CAPS = { [FLASH_LITE]: 50, [FLASH]: 18, [LITE_31]: 45 };
const DAY_MS = 86400000;
const WEEK_MS = 7 * DAY_MS;

// Friday 27 Nov 2026 at 20:00 UTC is noon in Los Angeles (PST): the Pacific day 2026-11-27, whose
// quota resets at midnight in Los Angeles, 08:00 UTC on the 28th (09:00 Paris).
const NOW = Date.parse("2026-11-27T20:00:00.000Z");
const DAY = "2026-11-27";
const RESET = "2026-11-28T08:00:00.000Z";

// The gate's routes read the time from Date.now(): this runs fn with it fixed at `time`.
async function at(time, fn) {
  const realNow = Date.now;
  Date.now = () => time;
  try { return await fn(); } finally { Date.now = realNow; }
}

async function harness(env = {}, storage = new Storage()) {
  const [, { ReportGate }] = await loadGate();
  const gate = new ReportGate({ storage }, env);
  // The gate's console.log lines, one array of arguments each.
  const logs = [];
  const call = (route, body, time = NOW) => at(time, async () => {
    const original = console.log;
    console.log = (...args) => logs.push(args);
    try {
      const response = await gate.fetch(new Request("https://gate.internal" + route, { method: "POST", body: JSON.stringify(body) }));
      return { status: response.status, body: await response.json() };
    } finally {
      console.log = original;
    }
  });
  // What the Worker sends before one model request: the chain, the feature and its need, no account.
  const claim = (body, time = NOW) => call("/gemini-claim", body, time);
  const record = day => structuredClone(storage.values.get("gemini-budget:" + day));
  return { gate, storage, call, claim, record, logs, ReportGate };
}

async function helpers() {
  const [, { ReportGate }] = await loadGate();
  return ReportGate.geminiBudget;
}

const parisClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
function calendarDays(first, last) {
  const days = [];
  for (let ms = Date.parse(first + "T00:00:00Z"); ms <= Date.parse(last + "T00:00:00Z"); ms += DAY_MS) days.push(isoDay(ms));
  return days;
}

test("each claim counts one request on the first model with room, under its feature, and stores no account or question", async () => {
  const h = await harness();
  // No account is needed: the allowance is shared by every account, admin included.
  const first = await h.claim({ candidates: CHAIN, feature: "report" });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, model: FLASH_LITE, used: 1, cap: 50, pacific_day: DAY });
  // Whatever else a caller sends is neither needed nor kept.
  const extra = { username: "invented-analyst", question: "Who attacked the invented town of Westmarch?" };
  const features = ["deep_search_plan", "deep_search_report", "crypto_attribution", "a feature nobody declared"];
  for (const [index, feature] of features.entries()) {
    const answer = await h.claim({ candidates: CHAIN, feature, need: 1, ...extra });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { ok: true, model: FLASH_LITE, used: index + 2, cap: 50, pacific_day: DAY });
  }
  const record = h.record(DAY);
  assert.deepEqual(record.models, { [FLASH_LITE]: 5 });
  assert.deepEqual(record.features, { report: 1, deep_search_plan: 1, deep_search_report: 1, crypto_attribution: 1, other: 1 });
  assert.deepEqual(record.refused, {});
  assert.deepEqual(record.capped_at, {});
  assert.deepEqual(record.uncapped, []);
  assert.equal(record.pacific_day, DAY);
  assert.equal(record.updated_at, new Date(NOW).toISOString());
  assert.deepEqual(Object.keys(record).sort(), ["capped_at", "expires_at", "features", "models", "pacific_day", "refused", "uncapped", "updated_at"]);
  assert.deepEqual([...h.storage.values.keys()], ["gemini-budget:" + DAY], "one record for the day, none per account");
  const stored = JSON.stringify([...h.storage.values]);
  assert.ok(!stored.includes("invented-analyst"), "no account name is stored");
  assert.ok(!stored.includes("Westmarch"), "no question is stored");
  assert.ok(JSON.stringify(record).length < 1024, "the day record stays under 1 KB");
});

test("a claim costs one read and one write; only the day's first write also arms the alarm", async () => {
  const h = await harness();
  await h.claim({ candidates: CHAIN, feature: "report" });
  assert.deepEqual(h.storage.ops, ["get", "put", "getAlarm", "setAlarm"]);
  h.storage.ops = [];
  await h.claim({ candidates: CHAIN, feature: "report" });
  assert.deepEqual(h.storage.ops, ["get", "put"]);
  h.storage.ops = [];
  await h.claim({ candidates: CHAIN, feature: "report" }, Date.parse(RESET));
  assert.deepEqual(h.storage.ops, ["get", "put", "getAlarm"], "the next day's first write checks the alarm, which is already earlier");
});

test("a model at its daily cap is skipped for the next model in the caller's order, and its cap is logged once", async () => {
  const h = await harness();
  for (let used = 1; used <= 50; used++) {
    const answer = await h.claim({ candidates: CHAIN, feature: "report" });
    assert.deepEqual(answer.body, { ok: true, model: FLASH_LITE, used, cap: 50, pacific_day: DAY });
  }
  // The caller's order decides what comes next: the attribution's chain goes on to 3.1 Flash Lite...
  const attribution = await h.claim({ candidates: [FLASH_LITE, LITE_31], feature: "crypto_attribution" }, NOW + 60000);
  assert.deepEqual(attribution.body, { ok: true, model: LITE_31, used: 1, cap: 45, pacific_day: DAY });
  // ...and a report's to 3.6 Flash.
  const report = await h.claim({ candidates: CHAIN, feature: "report" }, NOW + 120000);
  assert.deepEqual(report.body, { ok: true, model: FLASH, used: 1, cap: 18, pacific_day: DAY });
  const record = h.record(DAY);
  assert.deepEqual(record.models, { [FLASH_LITE]: 50, [LITE_31]: 1, [FLASH]: 1 });
  assert.deepEqual(record.capped_at, { [FLASH_LITE]: new Date(NOW).toISOString() }, "set once, when the cap was reached");
  assert.deepEqual(record.refused, {});
  assert.deepEqual(h.logs, [["Interactive Gemini cap reached", FLASH_LITE, DAY]], "one line, with the model and the day only");
});

test("with every model used up the gate refuses with used_up and the reset, and counts the refusal only", async () => {
  const h = await harness();
  let granted = 0;
  let refused;
  for (let attempt = 0; attempt < 200 && !refused; attempt++) {
    const answer = await h.claim({ candidates: CHAIN, feature: "report" });
    if (answer.status === 200) granted++;
    else refused = answer;
  }
  assert.equal(granted, 113, "50 + 18 + 45 a Pacific day, in all");
  assert.equal(refused.status, 429);
  assert.deepEqual(refused.body, { capped: true, reason: "used_up", pacific_day: DAY, resets_at: RESET });
  const before = h.record(DAY);
  assert.deepEqual(before.models, DEFAULT_CAPS);
  assert.deepEqual(before.refused, { report: 1 });

  const plan = await h.claim({ candidates: CHAIN, feature: "deep_search_plan", need: 2 });
  assert.equal(plan.status, 429);
  assert.deepEqual(plan.body, { capped: true, reason: "used_up", pacific_day: DAY, resets_at: RESET });
  const after = h.record(DAY);
  assert.deepEqual(after.models, before.models, "a refused request is not counted as sent");
  assert.deepEqual(after.features, before.features);
  assert.deepEqual(after.refused, { report: 1, deep_search_plan: 1 });
});

test("a Custom Intelligence plan needs room for its assessment: need 2 with one request left is refused and counts nothing", async () => {
  const h = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: JSON.stringify({ [FLASH_LITE]: 2, [FLASH]: 0, [LITE_31]: 0 }) });
  assert.equal((await h.claim({ candidates: CHAIN, feature: "report" })).body.model, FLASH_LITE);
  const plan = await h.claim({ candidates: CHAIN, feature: "deep_search_plan", need: 2 });
  assert.equal(plan.status, 429);
  assert.equal(plan.body.reason, "used_up");
  assert.deepEqual(h.record(DAY).models, { [FLASH_LITE]: 1 });
  assert.deepEqual(h.record(DAY).refused, { deep_search_plan: 1 });
  const assessment = await h.claim({ candidates: CHAIN, feature: "deep_search_report", need: 1 });
  assert.equal(assessment.status, 200);
  assert.equal(assessment.body.model, FLASH_LITE);
  assert.deepEqual(h.record(DAY).models, { [FLASH_LITE]: 2 });
  assert.deepEqual(h.record(DAY).features, { report: 1, deep_search_report: 1 });
});

test("need counts the room of the whole chain and is read as 1 to 4", async () => {
  const h = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: { [FLASH_LITE]: 1, [FLASH]: 1, [LITE_31]: 3 } });
  // One left on each of the first two models is room for two: granted on the first.
  const plan = await h.claim({ candidates: [FLASH_LITE, FLASH], feature: "deep_search_plan", need: 2 });
  assert.equal(plan.body.model, FLASH_LITE);
  assert.equal((await h.claim({ candidates: [FLASH_LITE, FLASH], feature: "deep_search_plan", need: 2 })).status, 429);
  // A need above 4 counts as 4: the chain has 1 + 3 left.
  assert.equal((await h.claim({ candidates: [FLASH, LITE_31], feature: "deep_search_plan", need: 9 })).body.model, FLASH);
  assert.equal((await h.claim({ candidates: [FLASH, LITE_31], feature: "deep_search_plan", need: 9 })).status, 429);
  assert.equal((await h.claim({ candidates: [FLASH, LITE_31], feature: "deep_search_plan", need: "3" })).body.model, LITE_31);
  // Anything else is read as 1: with one request left in the chain, it is granted.
  for (const need of [0, -2, "many", null, true, undefined]) {
    const one = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: { [FLASH_LITE]: 0, [FLASH]: 0, [LITE_31]: 1 } });
    const answer = await one.claim({ candidates: CHAIN, feature: "deep_search_report", need });
    assert.equal(answer.status, 200, String(need));
    assert.equal(answer.body.model, LITE_31);
  }
});

test("every cap at 0 is switched_off; a model the code has no cap for is never granted, is listed, and reads not_configured", async () => {
  const off = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: { [FLASH_LITE]: 0, [FLASH]: 0, [LITE_31]: 0 } });
  const switchedOff = await off.claim({ candidates: CHAIN, feature: "report" });
  assert.equal(switchedOff.status, 429);
  assert.deepEqual(switchedOff.body, { capped: true, reason: "switched_off", pacific_day: DAY, resets_at: RESET });
  assert.deepEqual(off.record(DAY).models, {});
  assert.deepEqual(off.record(DAY).refused, { report: 1 });

  const h = await harness();
  // First in the chain, but without a cap: skipped.
  const skipped = await h.claim({ candidates: ["gemini-9-pro", FLASH_LITE], feature: "report" });
  assert.equal(skipped.body.model, FLASH_LITE);
  const alone = await h.claim({ candidates: ["gemini-9-pro"], feature: "crypto_attribution" });
  assert.equal(alone.status, 429);
  assert.deepEqual(alone.body, { capped: true, reason: "not_configured", pacific_day: DAY, resets_at: RESET, models: ["gemini-9-pro"] });
  assert.deepEqual(h.record(DAY).models, { [FLASH_LITE]: 1 });
  assert.deepEqual(h.record(DAY).uncapped, ["gemini-9-pro"], "listed once");

  // Beside a model switched off, the one without a cap is what to fix.
  const partly = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: { [FLASH_LITE]: 0 } });
  const answer = await partly.claim({ candidates: [FLASH_LITE, "gemini-9-pro"], feature: "report" });
  assert.deepEqual(answer.body, { capped: true, reason: "not_configured", pacific_day: DAY, resets_at: RESET, models: ["gemini-9-pro"] });
  // Beside a model whose requests are spent for the day, the reset is what to wait for.
  const spent = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: { [FLASH_LITE]: 1 } });
  await spent.claim({ candidates: [FLASH_LITE], feature: "report" });
  assert.equal((await spent.claim({ candidates: [FLASH_LITE, "gemini-9-pro"], feature: "report" })).body.reason, "used_up");

  // Each claim offers at most 4 distinct models, and the day lists at most 8 without a cap.
  const many = await h.claim({ candidates: ["x-1", "x-1", "x-2", "x-3", "x-4", "x-5"], feature: "report" });
  assert.deepEqual(many.body.models, ["x-1", "x-2", "x-3", "x-4"]);
  await h.claim({ candidates: ["y-1", "y-2", "y-3", "y-4"], feature: "report" });
  assert.deepEqual(h.record(DAY).uncapped, ["gemini-9-pro", "x-1", "x-2", "x-3", "x-4", "y-1", "y-2", "y-3"]);

  // A claim without a model it could count is refused before anything is read or written.
  h.storage.ops = [];
  for (const candidates of [[], ["Gemini 3.5 Flash"], "gemini-3.5-flash-lite", null, [{}, "-dash"]]) {
    const bad = await h.claim({ candidates, feature: "report" });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { error: "No model to count." });
  }
  assert.deepEqual(h.storage.ops, []);
});

test("the allowance day is Google's Pacific quota day: 07:59:59.999 UTC on 28 Nov still counts on the 27th", async () => {
  const h = await harness();
  const last = await h.claim({ candidates: CHAIN, feature: "report" }, Date.parse("2026-11-28T07:59:59.999Z"));
  assert.equal(last.body.pacific_day, DAY);
  assert.equal(last.body.used, 1);
  const off = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: { [FLASH_LITE]: 0, [FLASH]: 0, [LITE_31]: 0 } });
  const refused = await off.claim({ candidates: CHAIN, feature: "report" }, Date.parse("2026-11-28T07:59:59.999Z"));
  assert.equal(refused.body.pacific_day, DAY);
  assert.equal(refused.body.resets_at, RESET);
  // At the reset a new record starts; the old day's stays as it was.
  const first = await h.claim({ candidates: CHAIN, feature: "report" }, Date.parse(RESET));
  assert.deepEqual(first.body, { ok: true, model: FLASH_LITE, used: 1, cap: 50, pacific_day: "2026-11-28" });
  assert.deepEqual([...h.storage.values.keys()].sort(), ["gemini-budget:2026-11-27", "gemini-budget:2026-11-28"]);
  assert.deepEqual(h.record(DAY).models, { [FLASH_LITE]: 1 });
  assert.equal(h.record("2026-11-28").expires_at, Date.parse("2026-11-29T08:00:00.000Z") + WEEK_MS);
});

test("in Paris the allowance resets at 09:00, and at 08:00 only on the days starting while one region has changed its clocks", async () => {
  const { pacificDayKey, nextPacificMidnight } = await helpers();
  const early = [];
  for (let midnight = Date.UTC(2026, 0, 1); midnight < Date.UTC(2028, 0, 1); midnight += DAY_MS) {
    const day = isoDay(midnight);
    // 20:00 UTC the day before is noon (PST) or 13:00 (PDT) of the Pacific day before.
    const start = nextPacificMidnight(midnight - 4 * 3600000);
    assert.equal(pacificDayKey(start), day, day);
    assert.equal(pacificDayKey(start - 1), isoDay(midnight - DAY_MS), "the day starts on the millisecond: " + day);
    const clock = parisClock.format(new Date(start));
    if (clock === "08:00") early.push(day);
    else assert.equal(clock, "09:00", day);
  }
  assert.deepEqual(early, [
    ...calendarDays("2026-03-09", "2026-03-28"), ...calendarDays("2026-10-25", "2026-11-01"),
    ...calendarDays("2027-03-15", "2027-03-27"), ...calendarDays("2027-10-31", "2027-11-07")
  ]);
});

test("on the 2026 clock changes (8 Mar, 1 Nov) the reset moves between 08:00 and 07:00 UTC with the Pacific day", async () => {
  const { pacificDayKey, nextPacificMidnight } = await helpers();
  const cases = [
    // [an instant, its Pacific day, that day's reset]
    ["2026-03-08T07:59:59.999Z", "2026-03-07", "2026-03-08T08:00:00.000Z"],
    ["2026-03-08T08:00:00.000Z", "2026-03-08", "2026-03-09T07:00:00.000Z"], // 00:00 PST: a 23-hour day
    ["2026-03-08T09:59:59.999Z", "2026-03-08", "2026-03-09T07:00:00.000Z"], // 01:59 PST, before the change
    ["2026-03-08T10:00:00.000Z", "2026-03-08", "2026-03-09T07:00:00.000Z"], // 03:00 PDT, after it
    ["2026-03-09T06:59:59.999Z", "2026-03-08", "2026-03-09T07:00:00.000Z"],
    ["2026-03-09T07:00:00.000Z", "2026-03-09", "2026-03-10T07:00:00.000Z"],
    ["2026-10-31T12:00:00.000Z", "2026-10-31", "2026-11-01T07:00:00.000Z"],
    ["2026-11-01T07:00:00.000Z", "2026-11-01", "2026-11-02T08:00:00.000Z"], // 00:00 PDT: a 25-hour day
    ["2026-11-01T08:30:00.000Z", "2026-11-01", "2026-11-02T08:00:00.000Z"], // 01:30 PDT
    ["2026-11-01T09:30:00.000Z", "2026-11-01", "2026-11-02T08:00:00.000Z"], // 01:30 PST, an hour later
    ["2026-11-02T07:59:59.999Z", "2026-11-01", "2026-11-02T08:00:00.000Z"],
    ["2026-11-02T08:00:00.000Z", "2026-11-02", "2026-11-03T08:00:00.000Z"]
  ];
  for (const [instant, day, reset] of cases) {
    assert.equal(pacificDayKey(Date.parse(instant)), day, instant);
    assert.equal(new Date(nextPacificMidnight(Date.parse(instant))).toISOString(), reset, instant);
  }
});

test("the caps come from the code, and GEMINI_INTERACTIVE_DAILY_CAPS can lower them or switch a model off, never raise them", async () => {
  const { DEFAULT_INTERACTIVE_GEMINI_CAPS, interactiveGeminiCaps } = await helpers();
  assert.deepEqual({ ...DEFAULT_INTERACTIVE_GEMINI_CAPS }, DEFAULT_CAPS);
  assert.ok(Object.isFrozen(DEFAULT_INTERACTIVE_GEMINI_CAPS));
  const caps = value => interactiveGeminiCaps({ GEMINI_INTERACTIVE_DAILY_CAPS: value });
  const fromVariable = (changes, ignored = []) => ({ caps: { ...DEFAULT_CAPS, ...changes }, source: "GEMINI_INTERACTIVE_DAILY_CAPS", ignored });

  for (const unset of [undefined, null, "", "   "]) assert.deepEqual(caps(unset), { caps: DEFAULT_CAPS, source: "default", ignored: [] });
  assert.deepEqual(interactiveGeminiCaps({}), { caps: DEFAULT_CAPS, source: "default", ignored: [] });
  assert.deepEqual(interactiveGeminiCaps(undefined), { caps: DEFAULT_CAPS, source: "default", ignored: [] });
  // A plain-text variable holding JSON, a JSON variable (an object), and a partial override.
  assert.deepEqual(caps(`{"${FLASH_LITE}": 20, "${FLASH}": "5"}`), fromVariable({ [FLASH_LITE]: 20, [FLASH]: 5 }));
  assert.deepEqual(caps({ [LITE_31]: 12.9 }), fromVariable({ [LITE_31]: 12 }));
  assert.deepEqual(caps({ [` ${FLASH} `]: 3 }), fromVariable({ [FLASH]: 3 }));
  // 0 switches a model off.
  assert.deepEqual(caps({ [FLASH]: 0 }), fromVariable({ [FLASH]: 0 }));
  // Above the code's cap: the code's cap applies, and the value is listed.
  assert.deepEqual(caps({ [FLASH_LITE]: 500, [FLASH]: "19" }), fromVariable({}, [
    `${FLASH_LITE}: 500 is above the code's 50`, `${FLASH}: 19 is above the code's 18`
  ]));
  // Not a number of requests: ignored and listed; the code's cap stays.
  assert.deepEqual(caps({ [FLASH_LITE]: -1, [FLASH]: NaN, [LITE_31]: true }), fromVariable({}, [
    `${FLASH_LITE}: not a number of requests`, `${FLASH}: not a number of requests`, `${LITE_31}: not a number of requests`
  ]));
  assert.deepEqual(caps({ [FLASH_LITE]: "", [FLASH]: null, [LITE_31]: "ten" }), fromVariable({}, [
    `${FLASH_LITE}: not a number of requests`, `${FLASH}: not a number of requests`, `${LITE_31}: not a number of requests`
  ]));
  // A model the code has no cap for: ignored and listed.
  assert.deepEqual(caps({ "gemini-9-pro": 10, [FLASH_LITE]: 10 }), fromVariable({ [FLASH_LITE]: 10 }, ["gemini-9-pro: no cap in the code"]));
  // Unreadable: the code's caps, and the source says so.
  for (const unreadable of ["{not json", "[10, 20]", "42", "true", "null", '"text"', [1, 2], 42, true, false]) {
    assert.deepEqual(caps(unreadable), { caps: DEFAULT_CAPS, source: "default (GEMINI_INTERACTIVE_DAILY_CAPS unreadable)", ignored: [] }, String(unreadable));
  }

  // Through the gate: a cap set above the code's does not raise it.
  const h = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: JSON.stringify({ [FLASH_LITE]: 500 }) });
  for (let used = 1; used <= 50; used++) assert.equal((await h.claim({ candidates: CHAIN, feature: "report" })).body.model, FLASH_LITE);
  assert.deepEqual((await h.claim({ candidates: CHAIN, feature: "report" })).body, { ok: true, model: FLASH, used: 1, cap: 18, pacific_day: DAY });
  // A cap lowered during the day (a dashboard change deploys a new version) applies to the requests
  // already counted: 2 sent under the code's caps, then 3.5 Flash Lite lowered to 1.
  const today = await harness();
  for (let i = 0; i < 2; i++) await today.claim({ candidates: CHAIN, feature: "report" });
  const lowered = await harness({ GEMINI_INTERACTIVE_DAILY_CAPS: `{"${FLASH_LITE}": 1}` }, today.storage);
  assert.equal((await lowered.claim({ candidates: CHAIN, feature: "report" })).body.model, FLASH);
  assert.deepEqual(lowered.record(DAY).models, { [FLASH_LITE]: 2, [FLASH]: 1 });
});

test("GEMINI_INTERACTIVE_CAP_MODE=count counts beyond the caps and refuses nothing; any other value enforces", async () => {
  const { interactiveGeminiCapMode } = await helpers();
  const capsOfOne = { [FLASH_LITE]: 1, [FLASH]: 1, [LITE_31]: 0 };
  for (const mode of ["count", " COUNT ", "Count"]) {
    assert.equal(interactiveGeminiCapMode({ GEMINI_INTERACTIVE_CAP_MODE: mode }), "count");
    const h = await harness({ GEMINI_INTERACTIVE_CAP_MODE: mode, GEMINI_INTERACTIVE_DAILY_CAPS: capsOfOne });
    // A model with room is still preferred; past every cap, the first candidate is counted and sent.
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push((await h.claim({ candidates: CHAIN, feature: "report", need: 2 })).body);
    assert.deepEqual(answers.map(answer => [answer.model, answer.used, answer.cap]), [[FLASH_LITE, 1, 1], [FLASH, 1, 1], [FLASH_LITE, 2, 1], [FLASH_LITE, 3, 1]]);
    const uncapped = await h.claim({ candidates: ["gemini-9-pro", LITE_31], feature: "crypto_attribution" });
    assert.equal(uncapped.status, 200);
    assert.deepEqual(uncapped.body, { ok: true, model: "gemini-9-pro", used: 1, cap: null, pacific_day: DAY });
    assert.deepEqual(h.record(DAY).models, { [FLASH_LITE]: 3, [FLASH]: 1, "gemini-9-pro": 1 });
    assert.deepEqual(h.record(DAY).refused, {});
    assert.deepEqual(h.record(DAY).uncapped, ["gemini-9-pro"]);
  }
  for (const mode of ["off", "enforce", "", "x", undefined]) {
    const env = mode === undefined ? {} : { GEMINI_INTERACTIVE_CAP_MODE: mode };
    assert.equal(interactiveGeminiCapMode(env), "enforce", String(mode));
    const h = await harness({ ...env, GEMINI_INTERACTIVE_DAILY_CAPS: capsOfOne });
    assert.equal((await h.claim({ candidates: CHAIN, feature: "report" })).status, 200);
    assert.equal((await h.claim({ candidates: CHAIN, feature: "report" })).status, 200);
    const refused = await h.claim({ candidates: CHAIN, feature: "report" });
    assert.equal(refused.status, 429, String(mode));
    assert.equal(refused.body.reason, "used_up");
  }
  assert.equal(interactiveGeminiCapMode(undefined), "enforce");
});

test("the first claim of a day arms the alarm by the record's expiry, and purgeExpired drops a record a week after its reset", async () => {
  const expiresAt = Date.parse(RESET) + WEEK_MS;
  const fresh = await harness();
  await fresh.claim({ candidates: CHAIN, feature: "report" });
  assert.equal(fresh.record(DAY).expires_at, expiresAt);
  assert.equal(fresh.storage.alarm, expiresAt);
  // A later alarm is brought forward; an earlier one (a session, a cached report) is kept.
  const later = await harness();
  later.storage.alarm = expiresAt + DAY_MS;
  await later.claim({ candidates: CHAIN, feature: "report" });
  assert.equal(later.storage.alarm, expiresAt);
  const earlier = await harness();
  earlier.storage.alarm = NOW + 60000;
  await earlier.claim({ candidates: CHAIN, feature: "report" });
  assert.equal(earlier.storage.alarm, NOW + 60000);

  // Ten days of claims, 18 to 27 Nov, then the purge the alarm runs.
  const h = await harness();
  for (let back = 9; back >= 0; back--) await h.claim({ candidates: CHAIN, feature: "report" }, NOW - back * DAY_MS);
  const keys = () => [...h.storage.values.keys()].sort();
  assert.equal(keys().length, 10);
  const next = await h.gate.purgeExpired(NOW);
  assert.deepEqual(keys(), calendarDays("2026-11-20", "2026-11-27").map(day => "gemini-budget:" + day), "at most 8 day records at a time");
  // The oldest record left expires a week after its own reset, and the alarm is set for it.
  assert.equal(next, Date.parse("2026-11-28T08:00:00.000Z"));
  await h.gate.purgeExpired(next - 1);
  assert.equal(keys()[0], "gemini-budget:2026-11-20", "a younger record is kept");
  await h.gate.purgeExpired(next);
  assert.equal(keys()[0], "gemini-budget:2026-11-21");
  assert.equal(keys().length, 7);
});

test("the admin's /usage-stats carries the AI allowance of today and the six calendar days before; usageStats() does not", async () => {
  // 23:30 in Los Angeles on Sunday 1 Nov 2026, the 25-hour day of the clock change: 24 hours
  // earlier is still 1 Nov, so the days before must be calendar dates.
  const now = Date.parse("2026-11-02T07:30:00.000Z");
  const env = {
    AUTH_USERS_JSON: JSON.stringify({ admin: "a".repeat(64) }),
    GEMINI_INTERACTIVE_DAILY_CAPS: JSON.stringify({ [FLASH_LITE]: 99, [FLASH]: 2, "gemini-9-pro": 4 })
  };
  const h = await harness(env);
  // One report on each of the seven days before, from 25 to 31 Oct (13:00 PDT), and a refusal on the 30th.
  for (let back = 7; back >= 1; back--) {
    await h.claim({ candidates: CHAIN, feature: "report" }, Date.parse("2026-11-01T20:00:00.000Z") - back * DAY_MS);
  }
  await h.claim({ candidates: ["gemini-9-pro"], feature: "crypto_attribution" }, Date.parse("2026-10-30T20:00:00.000Z"));
  // Today: two reports and a plan on 3.5 Flash Lite, 3.6 Flash to its cap, and a refusal.
  for (const [candidates, feature, need] of [[CHAIN, "report"], [CHAIN, "report"], [CHAIN, "deep_search_plan", 2], [[FLASH], "report"], [[FLASH], "report"], [["gemini-9-pro"], "crypto_attribution"]]) {
    await h.claim({ candidates, feature, need }, now);
  }

  const stats = await h.call("/usage-stats", { period: "today" }, now);
  assert.equal(stats.status, 200);
  const plain = await at(now, () => h.gate.usageStats("today"));
  assert.ok(!Object.hasOwn(plain, "gemini_budget"), "usageStats() itself is unchanged");
  assert.deepEqual(Object.keys(stats.body).sort(), [...Object.keys(plain), "gemini_budget"].sort());
  const cappedAt = new Date(now).toISOString();
  assert.deepEqual(stats.body.gemini_budget, {
    version: 1,
    mode: "enforce",
    caps_source: "GEMINI_INTERACTIVE_DAILY_CAPS",
    caps_ignored: [`${FLASH_LITE}: 99 is above the code's 50`, "gemini-9-pro: no cap in the code"],
    day_basis: "America/Los_Angeles",
    pacific_day: "2026-11-01",
    resets_at: "2026-11-02T08:00:00.000Z",
    resets_paris: "09:00",
    switched_off: false,
    models: [
      { model: FLASH_LITE, used: 3, cap: 50, left: 47, capped_at: null },
      { model: FLASH, used: 2, cap: 2, left: 0, capped_at: cappedAt },
      { model: LITE_31, used: 0, cap: 45, left: 45, capped_at: null }
    ],
    features: { report: 4, deep_search_plan: 1 },
    refused: { crypto_attribution: 1 },
    uncapped: ["gemini-9-pro"],
    history: [
      { pacific_day: "2026-10-31", used: { [FLASH_LITE]: 1 }, refused: {} },
      { pacific_day: "2026-10-30", used: { [FLASH_LITE]: 1 }, refused: { crypto_attribution: 1 } },
      ...["2026-10-29", "2026-10-28", "2026-10-27", "2026-10-26"].map(day => ({ pacific_day: day, used: { [FLASH_LITE]: 1 }, refused: {} }))
    ]
  });
  // The same block for every period button.
  for (const period of ["7", "30", "all"]) {
    assert.deepEqual((await h.call("/usage-stats", { period }, now)).body.gemini_budget, stats.body.gemini_budget, period);
  }
  assert.equal((await h.call("/usage-stats", { period: "365" }, now)).status, 400);

  // A day whose reset falls at 08:00 Paris, before anything was counted: every model at 0.
  const empty = await harness(env);
  const october = (await empty.call("/usage-stats", { period: "today" }, Date.parse("2026-10-31T20:00:00.000Z"))).body.gemini_budget;
  assert.equal(october.pacific_day, "2026-10-31");
  assert.equal(october.resets_at, "2026-11-01T07:00:00.000Z");
  assert.equal(october.resets_paris, "08:00");
  assert.deepEqual(october.models.map(row => [row.model, row.used, row.left]), [[FLASH_LITE, 0, 50], [FLASH, 0, 2], [LITE_31, 0, 45]]);
  assert.deepEqual(october.history.map(row => row.pacific_day), calendarDays("2026-10-25", "2026-10-30").reverse());
  assert.deepEqual(october.history[0], { pacific_day: "2026-10-30", used: {}, refused: {} });

  // Switched off, and counting only: the block says so, and lists a model counted without a cap.
  const off = await harness({ ...env, GEMINI_INTERACTIVE_DAILY_CAPS: { [FLASH_LITE]: 0, [FLASH]: 0, [LITE_31]: 0 } });
  const offView = (await off.call("/usage-stats", { period: "today" })).body.gemini_budget;
  assert.equal(offView.switched_off, true);
  assert.equal(offView.mode, "enforce");
  const counting = await harness({ ...env, GEMINI_INTERACTIVE_CAP_MODE: "count", GEMINI_INTERACTIVE_DAILY_CAPS: "{oops" });
  await counting.claim({ candidates: ["gemini-9-pro"], feature: "report" });
  const countView = (await counting.call("/usage-stats", { period: "today" })).body.gemini_budget;
  assert.equal(countView.mode, "count");
  assert.equal(countView.caps_source, "default (GEMINI_INTERACTIVE_DAILY_CAPS unreadable)");
  assert.deepEqual(countView.caps_ignored, []);
  assert.deepEqual(countView.models.at(-1), { model: "gemini-9-pro", used: 1, cap: null, left: 0, capped_at: null });
  assert.deepEqual(countView.uncapped, ["gemini-9-pro"]);
});

test("a claim reads and writes its day record with nothing but storage awaited in between", () => {
  const source = fs.readFileSync(GATE_PATH, "utf8");
  const start = source.indexOf("  async geminiClaim(body, now) {");
  assert.ok(start > 0, "geminiClaim is a method of the gate");
  const method = source.slice(start, source.indexOf("\n  }\n", start));
  const read = method.indexOf("await this.state.storage.get(");
  const write = method.indexOf("await this.state.storage.put(");
  assert.ok(read > 0 && write > read, "read, then write");
  assert.equal(method.split("this.state.storage.get(").length, 2, "one read");
  assert.equal(method.split("this.state.storage.put(").length, 2, "one write");
  assert.doesNotMatch(method.slice(read + "await ".length, write), /\bawait\b|\.then\(|\bfetch\(/);
});

test("report-gate.js keeps exactly one export and its single import line: the allowance's helpers reach the tests through the class", async () => {
  const source = fs.readFileSync(GATE_PATH, "utf8");
  assert.match(source, /^ {2}static geminiBudget = Object\.freeze\(\{/m);
  assert.deepEqual(Object.keys(await helpers()).sort(), ["DEFAULT_INTERACTIVE_GEMINI_CAPS", "interactiveGeminiCapMode", "interactiveGeminiCaps", "nextPacificMidnight", "pacificDayKey"]);
  assert.deepEqual(source.match(/^[ \t]*export\b.*$/gm), ["export class ReportGate {"]);
  const imports = source.match(/^[ \t]*import\b.*$/gm);
  assert.equal(imports.length, 1);
  assert.ok(imports[0].startsWith("import{") && imports[0].endsWith('from"./shared.js";'), "one line, ending with the anchor the tests relink");
  assert.doesNotMatch(source, /\bimport\s*\(/);
});

test("the caps stay on the one line the Python contract reads, and that line holds the caps the gate enforces", async () => {
  // tests/workflow_hygiene_test.py (SelectionCapacityTests) checks the caps against the map's own
  // Gemini budgets by reading this line with the same expression. The Worker deploy runs only this
  // suite, so a line it could no longer read must fail here.
  const source = fs.readFileSync(GATE_PATH, "utf8");
  const declarations = source.match(/^.*\bDEFAULT_INTERACTIVE_GEMINI_CAPS\s*=.*$/gm) || [];
  assert.equal(declarations.length, 1, "declared once");
  const line = declarations[0].match(/^const DEFAULT_INTERACTIVE_GEMINI_CAPS = Object\.freeze\((\{[^\n]*\})\);$/);
  assert.ok(line, "const DEFAULT_INTERACTIVE_GEMINI_CAPS = Object.freeze({...}); on one line, with nothing after it");
  const { DEFAULT_INTERACTIVE_GEMINI_CAPS } = await helpers();
  assert.deepEqual(JSON.parse(line[1]), { ...DEFAULT_INTERACTIVE_GEMINI_CAPS }, "JSON the contract can parse, equal to the caps in force");
});

test("the classic-script loader of the crypto-gate and tab-access tests still runs the file, and /gemini-claim answers through it", async () => {
  // The same stripping as tests/crypto-gate.test.cjs and tests/tab-access.test.cjs.
  const source = fs.readFileSync(GATE_PATH, "utf8")
    .replace(/^import[\s\S]*?from\s*["']\.\/shared\.js["'];\s*/, "")
    .replace("export class ReportGate", "class ReportGate") + "\nglobalThis.__ReportGate=ReportGate;";
  const values = new Map();
  const storage = {
    async get(key) { return structuredClone(values.get(key)); },
    async put(key, value) {
      const entries = key && typeof key === "object" ? Object.entries(key) : [[key, value]];
      for (const [name, item] of entries) values.set(name, structuredClone(item));
    },
    async delete(key) { return values.delete(key); },
    async list({ prefix = "" } = {}) { return new Map([...values].filter(([key]) => key.startsWith(prefix))); },
    async getAlarm() { return null; },
    async setAlarm() {}
  };
  const context = vm.createContext({
    cleanText: (value, max = 10000) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max),
    Response, Request, URL, console, crypto: globalThis.crypto,
    getAllowedUsers: env => new Set(env.users),
    normalizeUsername: value => String(value || "").trim().toLowerCase(),
    isAllowedUser: (username, env) => env.users.includes(username),
    parisDayKey: value => new Date(value).toISOString().slice(0, 10),
    usageTemplate: username => ({ username })
  });
  vm.runInContext(source, context);
  const gate = new context.__ReportGate({ storage }, { users: ["analyst"] });
  const response = await gate.fetch(new Request("https://gate.invalid/gemini-claim", { method: "POST", body: JSON.stringify({ candidates: CHAIN, feature: "report" }) }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.model, FLASH_LITE);
  assert.equal(body.used, 1);
  assert.equal(body.cap, 50);
  assert.deepEqual([...values.keys()].map(key => key.split(":")[0]), ["gemini-budget"]);
});
