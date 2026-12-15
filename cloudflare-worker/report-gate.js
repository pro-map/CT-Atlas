import{getAllowedUsers,REPORT_COOLDOWN_MS,SESSION_TTL_MS,FEEDBACK_COOLDOWN_MS,FEEDBACK_DAILY_LIMIT,FEEDBACK_GLOBAL_DAILY_LIMIT,normalizeUsername,isAllowedUser,parisDayKey,usageTemplate,cleanText}from"./shared.js";

const ADMIN_DISPLAY_NAMES=Object.freeze({
  "group-i-1":"Ed",
  "group-i-2":"Stephen",
  "group-i-3":"Kayla",
  "group-i-4":"Bridget",
  "group-i-5":"Alexandru",
  "group-i-6":"Oskaras",
  "group-i-7":"Elodie",
  "group-i-8":"Marius",
  "group-i-9":"Kiara",
  "group-i-10":"Sebastien",
  "group-i-11":"Kitty",
  "group-i-12":"Camille",
  "group-i-13":"Tarun",
  "group-i-14":"Samantha Chemical",
  "group-i-15":"Camilla",
  "group-i-16":"Marius",
  "group-i-17":"Maghen IS",
  "group-i-18":"Laurie IS",
  "group-i-19":"Agueda CHMX",
  "group-p-1":"Dritan",
  "group-p-2":"Allyson",
  "group-p-3":"Roberto",
  "group-p-4":"Daniele",
  "group-p-5":"Simon",
  "group-p-6":"Zaydoun",
  "group-p-7":"Saleh",
  "group-p-8":"Lasha",
  "group-p-9":"MTS",
  "group-p-10":"Alexandre",
  "group-p-11":"Cheong Ju Bio",
  "group-p-12":"Yasar",
  "group-p-13":"hamza",
  "group-p-14":"Josiane",
  "group-s-1":"Maddy",
  "group-s-2":"Sebastien Breuil",
  "group-s-3":"Andreas",
  "group-s-4":"William Hippert",
  "group-s-5":"Carlos Leniart",
  "group-s-6":"Juan",
  "group-s-7":"Thierry",
  "group-s-8":"Bigdan",
  "group-s-9":"Nadim",
  "group-s-10":"Abdelraoouf",
  "group-s-11":"Adrien CBRN",
  "group-s-12":"Vincent Danjean",
  "group-s-13":"QFIU",
  "group-s-14":"CT Doha"
});

function withAdminDisplayName(row){
  const displayName=ADMIN_DISPLAY_NAMES[normalizeUsername(row?.username)]||"";
  return displayName?{...row,display_name:displayName}:row;
}
// Social Intelligence is retired, but its saved reports still age out: see purgeExpired.
// Report and Deep Search permits (/acquire). A permit is stale after three idle minutes, or
// ten in all: a Deep Search run from the page touches it at every relayed search
// (/permit-use), and relays at most DEEP_SEARCH_MAX_RELAYS (deep-search.js relays no more).
const PERMIT_IDLE_MS = 3 * 60 * 1000;
const PERMIT_MAX_MS = 10 * 60 * 1000;
const DEEP_SEARCH_MAX_RELAYS = 48;
function permitStale(permit, now) {
  if (!permit?.started_at) return true;
  return now - (permit.last_seen || permit.started_at) > PERMIT_IDLE_MS || now - permit.started_at > PERMIT_MAX_MS;
}
const SOCIAL_REPORT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
// Stored totals keep the counters of retired tools. They are history, not current activity,
// so the admin statistics leave them out; nothing removes them from storage.
const RETIRED_USAGE_COUNTERS = Object.freeze(["social_intel_requests", "facial_extractions", "facial_searches", "darkweb_searches", "ip_lookups"]);
const TAB_ACCESS_FIELDS = Object.freeze({ map: true, crypto: true });
function tabAccessTemplate(username = "") {
  return { username, map: 0, crypto: 0 };
}

// Per-user search history behind the admin counters. One small value per search,
// written in the same storage put as the counter it explains, under
// usage-log:<Paris day>:<username>:<feature>:<epoch ms>:<random>, so a clicked
// count lists its own rows and old days are removed with one range delete. Rows of a retired
// feature are simply no longer listed; that delete still removes them on time.
const USAGE_LOG_PREFIX = "usage-log:";
const USAGE_LOG_RETENTION_DAYS = 90;
const USAGE_LOG_STARTED = "2026-10-06";
const USAGE_HISTORY_LIMIT = 500;
const USAGE_LOG_MAX_PER_MINUTE = 120;
const USAGE_LOG_FIELDS = Object.freeze({
  report_generator: { region: ["text", 100], topic: ["text", 120], actor_group: ["text", 100], period_days: ["num"], compare: ["bool"], outcome: ["text", 20], title: ["text", 200] },
  deep_search: { question: ["text", 1200], region: ["text", 100], topic: ["text", 120], actor_group: ["text", 100], scope: ["text", 200], outcome: ["text", 20], title: ["text", 200], period: ["text", 120] },
  blockchain: { query: ["text", 180], kind: ["text", 20], chain: ["text", 40], chain_hint: ["text", 40], origin: ["text", 16], limit: ["num"] },
  event_list: { text: ["text", 200], region: ["text", 100], topic: ["text", 120], actor_group: ["text", 100], period_days: ["num"], scope: ["text", 200], country: ["text", 120], sort: ["text", 10], results: ["num"] },
  ...Object.fromEntries(Object.keys(TAB_ACCESS_FIELDS).map(tab => ["tab_" + tab, {}]))
});
// Only these fields of a logged request can change afterwards (the report outcome).
const USAGE_LOG_UPDATES = Object.freeze({
  report_generator: ["outcome", "title"],
  deep_search: ["outcome", "title", "period"]
});
// "capped": refused by the shared daily AI allowance (/gemini-claim) before any model request.
const USAGE_LOG_OUTCOMES = new Set(["cached", "generated", "no_events", "failed", "capped"]);
// Admin counter (or workspace tab) -> the logged features that explain it.
const USAGE_HISTORY_METRICS = Object.freeze({
  report_requests: ["report_generator", "deep_search"],
  report_generator_requests: ["report_generator"],
  deep_search_requests: ["deep_search"],
  searches: ["event_list"],
  event_list_searches: ["event_list"],
  map_searches: [],
  quick_ask_requests: [],
  blockchain_searches: ["blockchain"],
  ...Object.fromEntries(Object.keys(TAB_ACCESS_FIELDS).map(tab => ["tab:" + tab, ["tab_" + tab]])),
  all: Object.keys(USAGE_LOG_FIELDS)
});

function sanitizeUsageDetails(feature, details) {
  const fields = USAGE_LOG_FIELDS[feature];
  const out = {};
  if (!fields || !details || typeof details !== "object" || Array.isArray(details)) return out;
  const text = (value, max) => typeof value === "string" || typeof value === "number" ? cleanText(value, max) : "";
  for (const [name, [type, first, second]] of Object.entries(fields)) {
    const value = details[name];
    if (value === undefined || value === null || value === "") continue;
    if (type === "text") {
      const clean = text(value, first);
      if (clean) out[name] = clean;
    } else if (type === "num") {
      const number = Number(value);
      if (typeof value !== "boolean" && Number.isFinite(number)) out[name] = Math.round(number);
    } else if (type === "bool") {
      if (typeof value === "boolean") out[name] = value;
    } else if (type === "list" && Array.isArray(value)) {
      const items = value.slice(0, first).map(item => text(item, second)).filter(Boolean);
      if (items.length) out[name] = items;
    }
  }
  return out;
}

function usageLogKeyParts(key) {
  const parts = String(key || "").split(":");
  if (parts.length !== 6 || parts[0] + ":" !== USAGE_LOG_PREFIX) return null;
  const [, day, username, feature, at] = parts;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{13}$/.test(at) || !Object.hasOwn(USAGE_LOG_FIELDS, feature)) return null;
  return { day, username, feature, at: Number(at) };
}
const MIGRATION_PAGE_SIZE = 250;
const EXCHANGE_CHAINS = new Set(["bitcoin", "ethereum", "bsc", "polygon", "arbitrum", "base", "tron"]);
const EXCHANGE_EVM_CHAINS = new Set(["ethereum", "bsc", "polygon", "arbitrum", "base"]);
function exchangeAddressKey(chainValue, addressValue) {
  const chain = cleanText(chainValue, 24).toLowerCase();
  let address = cleanText(addressValue, 180);
  if (!EXCHANGE_CHAINS.has(chain) || !address) return "";
  if (EXCHANGE_EVM_CHAINS.has(chain)) address = address.toLowerCase();
  const valid = EXCHANGE_EVM_CHAINS.has(chain)
    ? /^0x[a-f0-9]{40}$/i.test(address)
    : chain === "tron"
      ? /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)
      : /^(?:bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{24,33})$/i.test(address);
  return valid ? `${chain}:${address}` : "";
}

// Blank monitor fields used to be saved as velocity 1 and dormant 1 (and 0 for the
// amounts), which alerted on every transaction. A deliberate 1 looks the same, but
// is far rarer and easily set again. thresholds_version 2 marks values saved since.
function repairCryptoWatch(watch) {
  if (!watch?.thresholds || Number(watch.thresholds_version) >= 2) return watch;
  const { min_amount, aggregate_24h, velocity_24h, dormant_days } = watch.thresholds;
  return {
    ...watch,
    thresholds: {
      ...watch.thresholds,
      min_amount: min_amount || null,
      aggregate_24h: aggregate_24h || null,
      velocity_24h: velocity_24h === 1 ? null : velocity_24h,
      dormant_days: dormant_days === 1 ? null : dormant_days
    }
  };
}

// The hourly provider probe (crypto-provider-health.js) keeps one small record here, overwritten.
// The key matches no prefix purgeExpired walks and the record has no expires_at, so retention
// leaves it alone, and it arms no alarm.
const CRYPTO_PROVIDER_STATUS_KEY = "crypto-provider-status";
const CRYPTO_PROVIDER_PROBE_INTERVAL_MS = 60 * 60 * 1000;
const CRYPTO_PROVIDER_MAX_ENTRIES = 12;
const CRYPTO_PROVIDER_STATUSES = new Set(["ok", "rate_limited", "plan_restricted", "auth_failed", "unavailable", "not_configured"]);
// RETIRED_CHAINS in crypto.js. This file only imports shared.js, and a test keeps the two equal.
const RETIRED_CRYPTO_CHAINS = new Set(["bsc", "base"]);

function cryptoProviderStatusView(record) {
  const providers = {};
  for (const [id, entry] of Object.entries(record?.providers || {}).slice(0, CRYPTO_PROVIDER_MAX_ENTRIES)) {
    if (!/^[a-z_]{1,32}$/.test(id) || !CRYPTO_PROVIDER_STATUSES.has(entry?.status)) continue;
    // A record stored before a chain was retired must not bring it back on /health.
    if (RETIRED_CRYPTO_CHAINS.has(id.replace(/^etherscan_/, ""))) continue;
    providers[id] = { status: entry.status, checked_at: cleanText(entry.checked_at, 40), message: cleanText(entry.message, 120) };
  }
  return { checked_at: cleanText(record?.checked_at, 40), providers };
}

// The 6-hour monitor's last run: its start, written with the rotation's cursor, then its outcome,
// written with the run's results. The key matches no prefix purgeExpired walks. /health/status
// publishes it, so it holds counts and times, never a wallet.
const CRYPTO_MONITOR_RUN_KEY = "crypto-monitor-run";
const CRYPTO_MONITOR_RUN_COUNTS = ["selected", "checked", "partial", "failed"];
// The wallets a scheduled run selected, kept here (never published) until its results are saved. A run
// that never saves them leaves each a failed check when the next run starts, so they read CHECK FAILING
// and count toward CHECK_FAILING instead of looking checked. The key matches no prefix purgeExpired walks.
const CRYPTO_MONITOR_PENDING_KEY = "crypto-monitor-pending";
// Past two missed 6-hour runs the last result no longer describes the monitor.
const CRYPTO_MONITOR_STALE_MS = 12.5 * 60 * 60 * 1000;
// Even with every provider call running to its 12-second timeout, 8 Bitcoin wallets are read in
// about 6 minutes: a run that has not reported after 15 never will.
const CRYPTO_MONITOR_REPORT_MS = 15 * 60 * 1000;
// A run of failed checks on one wallet raises one alert, when it reaches this length.
const CHECK_FAILING_ALERT_AFTER = 3;

function monitorCount(value) {
  return Math.max(0, Math.min(1000, Math.trunc(Number(value) || 0)));
}

const utcMinute = time => new Date(time).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function cryptoMonitorRunView(record, now) {
  const finished = Date.parse(record?.finished_at || "");
  const started = Date.parse(record?.started_at || "");
  if (!Number.isFinite(finished) && !Number.isFinite(started)) return null;
  const [selected, checked, partial, failed] = CRYPTO_MONITOR_RUN_COUNTS.map(key => monitorCount(record[key]));
  // Results the gate could not write: a wallet read in full but not saved is not a wallet checked.
  const unsaved = monitorCount(record.unsaved);
  const savedReads = checked - Math.min(checked, monitorCount(record.unsaved_read));
  let status;
  let parts;
  if (Number.isFinite(finished)) {
    status = savedReads === selected && !unsaved ? "ok" : savedReads ? "degraded" : "failed";
    const unchecked = Math.max(0, selected - checked - partial - failed);
    parts = [utcMinute(finished), (status === "failed" ? "FAILED: " : "") + checked + " of " + selected + " wallets read"];
    if (partial) parts.push(partial + " partial");
    if (failed) parts.push(failed + " failed");
    if (unchecked) parts.push(unchecked + " not checked");
    if (unsaved) parts.push(unsaved + " not saved");
  } else {
    status = now - started <= CRYPTO_MONITOR_REPORT_MS ? "running" : "failed";
    parts = [utcMinute(started), status === "running"
      ? "Running: " + selected + " wallets to read"
      : "FAILED: the run never reported a result for its " + selected + " wallets"];
  }
  const stale = now - (Number.isFinite(finished) ? finished : started) > CRYPTO_MONITOR_STALE_MS;
  if (stale) parts.push("OVERDUE: no later run has reported");
  return {
    finished_at: Number.isFinite(finished) ? new Date(finished).toISOString() : "",
    status, stale, selected, checked, partial, failed, summary: parts.join(" · ")
  };
}

// What each check did to the watch: last tried, last read in full, why it last failed and how many
// checks in a row failed. A watch saved before these fields existed reads as never failed.
function recordMonitorCheck(watch, check, at) {
  const before = watch.monitor || {};
  if (check.ok === true) {
    watch.monitor = { last_attempt_at: at, last_success_at: at, last_error: "", failures: 0, failing_since: "" };
    return null;
  }
  const failures = monitorCount(before.failures) + 1;
  const reason = cleanText(check.error, 200) || "The check failed.";
  const since = cleanText(before.failing_since, 64) || at;
  watch.monitor = {
    last_attempt_at: at,
    last_success_at: cleanText(before.last_success_at || watch.last_snapshot?.checked_at, 64),
    last_error: reason,
    failures,
    failing_since: since
  };
  if (failures !== CHECK_FAILING_ALERT_AFTER) return null;
  return {
    type: "CHECK_FAILING",
    severity: "MEDIUM",
    title: "Automatic check failing",
    detail: "The last " + failures + " checks of this wallet failed (since " + since.slice(0, 16).replace("T", " ") +
      " UTC), so new activity on it may be missed. Latest reason: " + reason,
    tx_id: "",
    day_bucket: at.slice(0, 10)
  };
}

// One wallet's result from a run or a CHECK NOW: its baseline, its check record and its alerts.
function applyCryptoMonitorUpdate(workspace, watch, update, now) {
  const at = new Date(now).toISOString();
  const snapshot = update.snapshot && typeof update.snapshot === "object" ? update.snapshot : null;
  if (snapshot) {
    const newestTime = cleanText(snapshot.newest_tx_time, 64);
    watch.last_snapshot = {
      checked_at: cleanText(snapshot.checked_at, 64),
      newest_tx_id: cleanText(snapshot.newest_tx_id, 180),
      newest_tx_time: newestTime,
      tx_count: Number(snapshot.tx_count || 0),
      aggregate_value: Number(snapshot.aggregate_value || 0),
      risk_label: cleanText(snapshot.risk_label, 24),
      // A baseline with no dated activity, empty or only unconfirmed, keeps the time the wallet was first
      // found so (crypto-monitor.js): activity from after that time is new, however many reads came since.
      ...(Number.isFinite(Date.parse(newestTime)) ? {} : { empty_since: cleanText(snapshot.empty_since, 64) || cleanText(snapshot.checked_at, 64) })
    };
    watch.updated_at = at;
  }
  const failing = update.check && typeof update.check === "object" ? recordMonitorCheck(watch, update.check, at) : null;

  workspace.alerts = Array.isArray(workspace.alerts) ? workspace.alerts : [];
  // day_bucket lets a windowed alert fire again on a later day: without it the
  // first crossing of a 24h threshold silenced that alert for good.
  const signatures = new Set(workspace.alerts.map(item =>
    [item?.watch_id, item?.type, item?.tx_id || "", item?.title, item?.day_bucket || ""].join("|")
  ));
  let added = 0;
  for (const raw of [...(Array.isArray(update.alerts) ? update.alerts.slice(0, 40) : []), ...(failing ? [failing] : [])]) {
    const alert = {
      id: cleanText(raw?.id || crypto.randomUUID(), 80),
      watch_id: watch.id,
      chain: cleanText(raw?.chain || watch.chain, 24).toLowerCase(),
      address: cleanText(raw?.address || watch.address, 180),
      type: cleanText(raw?.type, 64).toUpperCase(),
      severity: ["HIGH","MEDIUM","LOW"].includes(cleanText(raw?.severity, 16).toUpperCase())
        ? cleanText(raw.severity, 16).toUpperCase()
        : "LOW",
      title: cleanText(raw?.title, 180),
      detail: cleanText(raw?.detail, 1200),
      tx_id: cleanText(raw?.tx_id, 180),
      day_bucket: cleanText(raw?.day_bucket, 10),
      created_at: cleanText(raw?.created_at, 64) || at,
      acknowledged: false
    };
    const signature = [alert.watch_id, alert.type, alert.tx_id || "", alert.title, alert.day_bucket].join("|");
    // The check-failing alert comes once per run of failures, when it reaches the threshold, so a
    // second run of failures alerts again, even on the same day.
    if (!alert.type || !alert.title || (raw !== failing && signatures.has(signature))) continue;
    signatures.add(signature);
    workspace.alerts.unshift(alert);
    added++;
  }
  workspace.alerts = workspace.alerts.slice(0, 1000);
  workspace.updated_at = at;
  return added;
}

function cryptoWorkspaceView(stored, username, now) {
  const workspace = stored || {
    version: "crypto-workspace-v1",
    username,
    labels: [],
    watchlist: [],
    cases: [],
    alerts: [],
    updated_at: new Date(now).toISOString()
  };
  return {
    ...workspace,
    watchlist: (Array.isArray(workspace.watchlist) ? workspace.watchlist : []).map(repairCryptoWatch),
    revision: Number(workspace.revision) || 0
  };
}

// The gate owns monitor output. A page holds a copy that can predate the last
// scheduled run, so it may edit a watch or acknowledge an alert, but it never
// replaces a baseline, a check record or the alert list.
function mergeCryptoWorkspace(stored, incoming) {
  const saved = new Map((Array.isArray(stored?.watchlist) ? stored.watchlist : []).map(watch => [watch?.id, watch]));
  const acknowledged = new Map((Array.isArray(incoming.alerts) ? incoming.alerts : []).map(alert => [alert?.id, alert?.acknowledged === true]));
  return {
    ...incoming,
    watchlist: (Array.isArray(incoming.watchlist) ? incoming.watchlist : []).map(watch => {
      const { monitor: _page, ...edited } = watch || {};
      const monitor = saved.get(edited.id)?.monitor;
      return { ...edited, last_snapshot: saved.get(edited.id)?.last_snapshot || null, ...(monitor ? { monitor } : {}) };
    }),
    alerts: (Array.isArray(stored?.alerts) ? stored.alerts : []).map(alert =>
      acknowledged.has(alert?.id) ? { ...alert, acknowledged: acknowledged.get(alert.id) } : alert
    )
  };
}

// The wallets of a run that never saved its results each get a failed check, unless something has
// checked them since that run started: its own save, a CHECK NOW, or an earlier pass of this. Strictly
// since: this pass stamps its checks with the same time as the start of the run it precedes, and a
// wallet that run loses too must be marked again. Each analyst's workspace is written on its own, so one
// that cannot be written holds up no other, nor the next run. A run younger than its report window may
// still be running, so it is left alone.
async function recordUnreportedRun(storage, env, pending, now) {
  const started = Date.parse(pending?.started_at || "");
  const owed = Array.isArray(pending?.watches) ? pending.watches.slice(0, 8) : [];
  if (!Number.isFinite(started) || !owed.length || now - started <= CRYPTO_MONITOR_REPORT_MS) return 0;
  const error = "The automatic run that selected this wallet at " + utcMinute(started) + " never reported a result.";
  const byUser = new Map();
  for (const item of owed) {
    const username = normalizeUsername(item?.username);
    const watchId = cleanText(item?.watch_id, 80);
    if (!username || !watchId || !isAllowedUser(username, env)) continue;
    byUser.set(username, [...(byUser.get(username) || []), watchId]);
  }
  let recorded = 0;
  for (const [username, ids] of byUser) {
    const key = `crypto-workspace:${username}`;
    try {
      const workspace = await storage.get(key);
      let changed = 0;
      for (const watch of Array.isArray(workspace?.watchlist) ? workspace.watchlist : []) {
        if (!ids.includes(watch?.id) || Date.parse(watch.monitor?.last_attempt_at || "") > started) continue;
        applyCryptoMonitorUpdate(workspace, watch, { snapshot: null, alerts: [], check: { ok: false, error } }, now);
        changed++;
      }
      if (!changed) continue;
      await storage.put(key, workspace);
      recorded += changed;
    } catch (failure) {
      console.error("Crypto monitor: the wallets of a run that never reported could not be marked", username, cleanText(failure?.message, 200));
    }
  }
  return recorded;
}

// ---- The interactive features' shared daily Gemini allowance -----------------------------
// Every model request the Worker sends for a Situation Report, Custom Intelligence or the AI
// exchange attribution is counted here first (/gemini-claim), for every account, admin included.
// One record per Pacific day: Google's free quota resets at midnight in Los Angeles (09:00
// Paris, 08:00 in the weeks between the two clock changes). The record holds no account and no
// question. The defaults leave the map's collection its share of each model's free quota
// (tests/workflow_hygiene_test.py checks the sums); GEMINI_INTERACTIVE_DAILY_CAPS can only lower them.
const GEMINI_BUDGET_PREFIX = "gemini-budget:";
const GEMINI_BUDGET_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_INTERACTIVE_GEMINI_CAPS = Object.freeze({ "gemini-3.5-flash-lite": 50, "gemini-3.6-flash": 18, "gemini-3.1-flash-lite": 45 });
const GEMINI_BUDGET_FEATURES = new Set(["report", "deep_search_plan", "deep_search_report", "crypto_attribution"]);
const GEMINI_BUDGET_MAX_UNCAPPED = 8;
let pacificDateFormat, parisClockFormat;

function pacificDayKey(ms) {
  pacificDateFormat ||= new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = Object.fromEntries(pacificDateFormat.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// The next midnight in Los Angeles: 07:00 UTC under PDT, 08:00 UTC under PST, on the calendar
// date after the Pacific one, whichever of the two already falls on the next Pacific date.
function nextPacificMidnight(ms) {
  const day = pacificDayKey(ms);
  const [year, month, date] = day.split("-").map(Number);
  for (const hour of [7, 8]) {
    const candidate = Date.UTC(year, month - 1, date + 1, hour);
    if (pacificDayKey(candidate) !== day) return candidate;
  }
  return Date.UTC(year, month - 1, date + 1, 8);
}

// The caps in force: the code's defaults, each lowered (never raised) by the Worker variable
// GEMINI_INTERACTIVE_DAILY_CAPS, a JSON object {"<model>": <requests>} as a string or a JSON variable.
function interactiveGeminiCaps(env) {
  const caps = { ...DEFAULT_INTERACTIVE_GEMINI_CAPS };
  const raw = env?.GEMINI_INTERACTIVE_DAILY_CAPS;
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return { caps, source: "default", ignored: [] };
  }
  let overrides = raw;
  if (typeof raw === "string") {
    try { overrides = JSON.parse(raw); } catch { overrides = null; }
  }
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    return { caps, source: "default (GEMINI_INTERACTIVE_DAILY_CAPS unreadable)", ignored: [] };
  }
  const ignored = [];
  for (const [name, value] of Object.entries(overrides).slice(0, 16)) {
    const model = cleanText(name, 64);
    const ceiling = DEFAULT_INTERACTIVE_GEMINI_CAPS[model];
    const requests = typeof value === "number" || (typeof value === "string" && value.trim())
      ? Math.floor(Number(value)) : NaN;
    if (!Object.hasOwn(DEFAULT_INTERACTIVE_GEMINI_CAPS, model)) ignored.push(`${model}: no cap in the code`);
    else if (!Number.isFinite(requests) || requests < 0) ignored.push(`${model}: not a number of requests`);
    else {
      if (requests > ceiling) ignored.push(`${model}: ${requests} is above the code's ${ceiling}`);
      caps[model] = Math.min(requests, ceiling);
    }
  }
  return { caps, source: "GEMINI_INTERACTIVE_DAILY_CAPS", ignored };
}

// "count" (trimmed, any case) counts without refusing; any other value, "off" included, enforces.
function interactiveGeminiCapMode(env) {
  return String(env?.GEMINI_INTERACTIVE_CAP_MODE ?? "").trim().toLowerCase() === "count" ? "count" : "enforce";
}

export class ReportGate {
  // The allowance's pure helpers, for the tests: this file keeps its single export.
  static geminiBudget = Object.freeze({ DEFAULT_INTERACTIVE_GEMINI_CAPS, pacificDayKey, nextPacificMidnight, interactiveGeminiCaps, interactiveGeminiCapMode });

  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async scheduleExpiry(expiresAt) {
    const when = Number(expiresAt || 0);
    if (!Number.isFinite(when) || when <= 0) return;
    const current = await this.state.storage.getAlarm();
    if (current == null || when < current) {
      await this.state.storage.setAlarm(when);
    }
  }

  async readSocialWorkspace(key, value) {
    const stored = value === undefined ? await this.state.storage.get(key) : value;
    if (stored?.format !== "social-chunks-v1") return stored;
    const chunks = [];
    for (let i=0; i<stored.chunks; i++) {
      const chunk = await this.state.storage.get(`social-chunk:${key}:${i}`);
      if (typeof chunk !== "string") throw new Error("Saved Social report data is incomplete.");
      chunks.push(chunk);
    }
    return JSON.parse(chunks.join(""));
  }

  async writeSocialWorkspace(key, workspace) {
    const serialized = JSON.stringify(workspace);
    const previous = await this.state.storage.get(key);
    if (serialized.length <= 32000 && previous?.format !== "social-chunks-v1") {
      await this.state.storage.put(key, workspace);
      return;
    }
    // Evidence-rich histories exceed the per-value storage limit. Atomic chunks
    // preserve all reports and the existing expiry/delete semantics.
    await this.state.storage.transaction(async storage => {
      const count = Math.ceil(serialized.length / 32000);
      for (let i=0; i<count; i++) await storage.put(`social-chunk:${key}:${i}`, serialized.slice(i*32000,(i+1)*32000));
      for (let i=count; i<(previous?.chunks||0); i++) await storage.delete(`social-chunk:${key}:${i}`);
      await storage.put(key, {format:"social-chunks-v1",chunks:count});
    });
  }

  async pruneSocialWorkspace(workspace, now = Date.now()) {
    if (!workspace || typeof workspace !== "object") return { workspace, changed: false, nextExpiry: null };
    const reports = Array.isArray(workspace.reports) ? workspace.reports : [];
    let changed = false;
    let nextExpiry = null;
    const kept = [];
    for (const report of reports) {
      const generated = Date.parse(String(report?.generated_at || ""));
      if (Number.isFinite(generated)) {
        const expiresAt = generated + SOCIAL_REPORT_RETENTION_MS;
        if (expiresAt <= now) {
          changed = true;
          continue;
        }
        if (nextExpiry == null || expiresAt < nextExpiry) nextExpiry = expiresAt;
      }
      kept.push(report);
    }
    if (changed) {
      workspace = { ...workspace, reports: kept, updated_at: new Date(now).toISOString() };
    }
    return { workspace, changed, nextExpiry };
  }

  async purgeExpired(now = Date.now()) {
    let nextExpiry = null;
    const track = value => {
      const when = Number(value || 0);
      if (Number.isFinite(when) && when > now && (nextExpiry == null || when < nextExpiry)) nextExpiry = when;
    };

    // Search history: delete whole Paris days past the retention window, and keep the
    // alarm armed while rows remain (daily, or within a minute when a purge stopped
    // at its page cap), so rows are removed on time even if nobody logs in.
    try {
      const purge = await this.purgeUsageLogs(now);
      if (purge.more) track(now + 60000);
      else if ((await this.state.storage.list({ prefix: USAGE_LOG_PREFIX, limit: 1 }))?.size) track(now + 86400000);
    } catch (error) {
      console.error("Usage history purge failed.", error);
      track(now + 3600000);
    }

    for (const prefix of ["cache:", "source-image-token:", "session:", "crypto-provider-label:", GEMINI_BUDGET_PREFIX]) {
      let startAfter = "";
      for (let page = 0; page < 100; page++) {
        const options = { prefix, limit: 500 };
        if (startAfter) options.startAfter = startAfter;
        const batch = await this.state.storage.list(options);
        if (!batch || !batch.size) break;
        const expired = [];
        for (const [key, value] of batch.entries()) {
          const expiresAt = Number(value?.expires_at || 0);
          if (expiresAt && expiresAt <= now) expired.push(key);
          else track(expiresAt);
        }
        if (expired.length) await this.state.storage.delete(expired);
        const keys = Array.from(batch.keys());
        const lastKey = keys[keys.length - 1];
        if (batch.size < 500 || !lastKey || lastKey === startAfter) break;
        startAfter = lastKey;
      }
    }

    // Social Intelligence is retired and nothing writes these any more. Reports already saved
    // keep ageing out on the schedule the privacy notice promises.
    let socialStartAfter = "";
    for (let page = 0; page < 100; page++) {
      const options = { prefix: "social-workspace:", limit: 250 };
      if (socialStartAfter) options.startAfter = socialStartAfter;
      const batch = await this.state.storage.list(options);
      if (!batch || !batch.size) break;
      for (const [key, workspace] of batch.entries()) {
        const pruned = await this.pruneSocialWorkspace(await this.readSocialWorkspace(key, workspace), now);
        if (pruned.changed) await this.writeSocialWorkspace(key, pruned.workspace);
        track(pruned.nextExpiry);
      }
      const keys = Array.from(batch.keys());
      const lastKey = keys[keys.length - 1];
      if (batch.size < 250 || !lastKey || lastKey === socialStartAfter) break;
      socialStartAfter = lastKey;
    }

    return nextExpiry;
  }

  async alarm() {
    const nextExpiry = await this.purgeExpired(Date.now());
    if (nextExpiry != null) await this.state.storage.setAlarm(nextExpiry);
    else await this.state.storage.deleteAlarm();
  }

  // A history row for one search; incrementUsage/recordTabAccess store it with the counter.
  usageLogEntry(username, feature, details, now = Date.now()) {
    username = normalizeUsername(username);
    if (!username || !Object.hasOwn(USAGE_LOG_FIELDS, feature)) return null;
    const minute = Math.floor(now / 60000);
    this.usageLogBudget ||= new Map();
    const budget = this.usageLogBudget.get(username);
    if (!budget || budget.minute !== minute) this.usageLogBudget.set(username, { minute, count: 1 });
    else if (budget.count >= USAGE_LOG_MAX_PER_MINUTE) return null;
    else budget.count++;
    const random = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
    return {
      key: `${USAGE_LOG_PREFIX}${parisDayKey(now)}:${username}:${feature}:${String(now).padStart(13, "0")}:${random}`,
      value: { at: new Date(now).toISOString(), feature, ...sanitizeUsageDetails(feature, details) }
    };
  }

  // Adds the outcome of a logged request (e.g. a report served from cache) to its row.
  async updateUsageLog(username, update) {
    username = normalizeUsername(username);
    const id = String(update?.id || "");
    const parts = usageLogKeyParts(id);
    const allowed = parts && USAGE_LOG_UPDATES[parts.feature];
    if (!allowed || parts.username !== username) return false;
    const patch = sanitizeUsageDetails(parts.feature, update);
    for (const name of Object.keys(patch)) if (!allowed.includes(name)) delete patch[name];
    if (patch.outcome && !USAGE_LOG_OUTCOMES.has(patch.outcome)) delete patch.outcome;
    if (!Object.keys(patch).length) return false;
    const current = await this.state.storage.get(id);
    if (!current) return false;
    await this.state.storage.put(id, { ...current, ...patch });
    return true;
  }

  async usageHistory(targetUsername, metric, period, now = Date.now()) {
    const username = normalizeUsername(targetUsername);
    const features = USAGE_HISTORY_METRICS[metric];
    const days = period === "today" ? 1 : period === "all" ? USAGE_LOG_RETENTION_DAYS : Number(period);
    const dayKeys = [...new Set(Array.from({ length: days }, (_, offset) => parisDayKey(now - offset * 86400000)))];
    const wanted = new Set(features);
    const rows = [];
    // Newest day first; within a day each feature's newest rows, merged by time. Every row of a
    // day is newer than any row of the previous day, so a full day of rows ends the scan.
    for (const day of dayKeys) {
      for (const prefix of features.map(feature => `${USAGE_LOG_PREFIX}${day}:${username}:${feature}:`)) {
        const batch = await this.state.storage.list({ prefix, reverse: true, limit: USAGE_HISTORY_LIMIT + 1 });
        for (const [key, value] of batch.entries()) {
          const parts = usageLogKeyParts(key);
          if (!parts || parts.username !== username || !wanted.has(parts.feature)) continue;
          rows.push({ id: key, ...value, feature: parts.feature, at: value?.at || new Date(parts.at).toISOString(), _ms: parts.at });
        }
      }
      if (rows.length > USAGE_HISTORY_LIMIT) break;
    }
    rows.sort((a, b) => b._ms - a._ms || (a.id < b.id ? 1 : -1));
    const periodLabel =
      period === "today" ? "Today · Europe/Paris" :
      period === "7" ? "Last 7 days · Europe/Paris" :
      period === "30" ? "Last 30 days · Europe/Paris" :
      `Last ${USAGE_LOG_RETENTION_DAYS} days (history retention) · Europe/Paris`;
    return {
      ...withAdminDisplayName({ username }),
      metric,
      period,
      period_label: periodLabel,
      retention_days: USAGE_LOG_RETENTION_DAYS,
      recorded_since: USAGE_LOG_STARTED,
      truncated: rows.length > USAGE_HISTORY_LIMIT,
      rows: rows.slice(0, USAGE_HISTORY_LIMIT).map(({ _ms, ...row }) => row)
    };
  }

  // Deletes history rows older than the retention window (whole Paris days).
  async purgeUsageLogs(now = Date.now()) {
    const end = USAGE_LOG_PREFIX + parisDayKey(now - (USAGE_LOG_RETENTION_DAYS - 1) * 86400000);
    let removed = 0;
    for (let page = 0; page < 200; page++) {
      const batch = await this.state.storage.list({ prefix: USAGE_LOG_PREFIX, end, limit: 128 });
      const keys = Array.from(batch?.keys?.() || []).filter(key => key < end);
      if (!keys.length) return { removed, more: false };
      await this.state.storage.delete(keys);
      removed += keys.length;
      if (keys.length < 128) return { removed, more: false };
    }
    return { removed, more: true };
  }

  async incrementUsage(username, metrics = {}, now = Date.now(), log = null) {
    username = normalizeUsername(username);
    if (!isAllowedUser(username, this.env)) return null;

    const totalKey = `usage-total:${username}`;
    const dayKey = `usage-day:${parisDayKey(now)}:${username}`;

    const [currentTotal, currentDay] = await Promise.all([
      this.state.storage.get(totalKey),
      this.state.storage.get(dayKey)
    ]);

    const template = usageTemplate(username);
    const total = {
      ...template,
      ...(currentTotal || {})
    };
    const day = {
      ...template,
      ...(currentDay || {})
    };

    let changed = false;
    for (const [metric, raw] of Object.entries(metrics || {})) {
      const value = Number(raw || 0);
      if (
        !Number.isFinite(value) ||
        value === 0 ||
        !Object.hasOwn(template, metric) ||
        metric === "username" ||
        metric === "last_activity"
      ) continue;

      total[metric] = Number(total[metric] || 0) + value;
      day[metric] = Number(day[metric] || 0) + value;
      changed = true;
    }

    if (!changed && !log?.key) return total;
    const iso = new Date(now).toISOString();
    total.last_activity = iso;
    day.last_activity = iso;

    await this.state.storage.put({
      [totalKey]: total,
      [dayKey]: day,
      ...(log?.key ? { [log.key]: log.value } : {})
    });

    return total;
  }

  async recordTabAccess(username, tab, now = Date.now()) {
    username = normalizeUsername(username);
    tab = String(tab || "").trim().toLowerCase();
    if (!isAllowedUser(username, this.env) || !Object.prototype.hasOwnProperty.call(TAB_ACCESS_FIELDS, tab)) return false;

    const totalKey = "tab-access-total:" + username;
    const dayKey = "tab-access-day:" + parisDayKey(now) + ":" + username;
    await this.state.storage.transaction(async txn => {
      const [storedTotal, storedDay] = await Promise.all([
        txn.get(totalKey),
        txn.get(dayKey)
      ]);
      const total = { ...tabAccessTemplate(username), ...(storedTotal || {}) };
      const day = { ...tabAccessTemplate(username), ...(storedDay || {}) };
      total[tab] = Number(total[tab] || 0) + 1;
      day[tab] = Number(day[tab] || 0) + 1;
      const log = this.usageLogEntry(username, "tab_" + tab, null, now);
      await txn.put({ [totalKey]: total, [dayKey]: day, ...(log ? { [log.key]: log.value } : {}) });
    });
    return true;
  }

  async tabAccessStats(period, now = Date.now()) {
    if (!["today", "7", "30", "all"].includes(String(period))) {
      throw new Error("Unsupported statistics period.");
    }

    const readKeys = async keys => {
      const result = new Map();
      for (let i = 0; i < keys.length; i += 128) {
        for (const [key, value] of await this.state.storage.get(keys.slice(i, i + 128))) result.set(key, value);
      }
      return result;
    };
    const users = Array.from(getAllowedUsers(this.env));
    const rows = new Map(users.map(username => [username, tabAccessTemplate(username)]));
    const tabs = Object.keys(TAB_ACCESS_FIELDS);

    if (period === "all") {
      const stored = await readKeys(users.map(username => "tab-access-total:" + username));
      for (const username of users) {
        const value = stored.get("tab-access-total:" + username);
        if (!value) continue;
        const row = rows.get(username);
        for (const tab of tabs) row[tab] = Number(value[tab] || 0);
      }
    } else {
      const days = period === "today" ? 1 : Number(period);
      const keys = [];
      for (let offset = 0; offset < days; offset++) {
        const day = parisDayKey(now - offset * 86400000);
        for (const username of users) keys.push("tab-access-day:" + day + ":" + username);
      }

      for (const [key, value] of (await readKeys(keys)).entries()) {
        if (!value) continue;
        const username = normalizeUsername(String(key).split(":").pop());
        const row = rows.get(username);
        if (!row) continue;
        for (const tab of tabs) row[tab] += Number(value[tab] || 0);
      }
    }

    const periodLabel =
      period === "today" ? "Today · Europe/Paris" :
      period === "7" ? "Last 7 days · Europe/Paris" :
      period === "30" ? "Last 30 days · Europe/Paris" :
      "All time";

    return {
      period,
      period_label: periodLabel,
      users: users.map(username => withAdminDisplayName(rows.get(username)))
    };
  }

  async usageStats(period) {
    const readKeys = async keys => {
      const result = new Map();
      for (let i=0; i<keys.length; i+=128) {
        for (const [k,v] of await this.state.storage.get(keys.slice(i,i+128))) result.set(k,v);
      }
      return result;
    };
    const users = Array.from(getAllowedUsers(this.env));
    const rowsByUser = new Map(
      users.map(username => [username, usageTemplate(username)])
    );

    if (period === "all") {
      const keys = users.map(username => `usage-total:${username}`);
      const stored = await readKeys(keys);

      for (const username of users) {
        const value = stored.get(`usage-total:${username}`);
        if (value) {
          rowsByUser.set(username, {
            ...usageTemplate(username),
            ...value,
            username
          });
        }
      }
    } else {
      const days = period === "today" ? 1 : Number(period);
      const keys = [];

      for (let offset = 0; offset < days; offset++) {
        const day = parisDayKey(Date.now() - offset * 86400000);
        for (const username of users) {
          keys.push(`usage-day:${day}:${username}`);
        }
      }

      const stored = await readKeys(keys);

      for (const [key, value] of stored.entries()) {
        if (!value) continue;

        const username = normalizeUsername(String(key).split(":").pop());
        if (!rowsByUser.has(username)) continue;

        const row = rowsByUser.get(username);

        for (const metric of [
          "logins",
          "searches",
          "map_searches",
          "event_list_searches",
          "report_requests",
          "report_generator_requests",
          "deep_search_requests",
          "reports_generated",
          "cached_reports",
          "blocked_report_requests",
          "quick_ask_requests",
          "blockchain_searches",
          "feedback_submissions"
        ]) {
          row[metric] =
            Number(row[metric] || 0) +
            Number(value[metric] || 0);
        }

        const candidate = String(value.last_activity || "");
        if (candidate && (!row.last_activity || candidate > row.last_activity)) {
          row.last_activity = candidate;
        }
      }
    }

    const rows = users.map(username => rowsByUser.get(username));
    for (const row of rows) for (const counter of RETIRED_USAGE_COUNTERS) delete row[counter];

    const summary = {
      active_users: rows.filter(row =>
        ["logins", "searches", "report_requests", "report_generator_requests", "deep_search_requests", "reports_generated", "cached_reports", "quick_ask_requests", "blockchain_searches", "feedback_submissions"]
          .some(metric => Number(row[metric] || 0) > 0)
      ).length,
      logins: 0,
      searches: 0,
      map_searches: 0,
      event_list_searches: 0,
      report_requests: 0,
      report_generator_requests: 0,
      deep_search_requests: 0,
      reports_generated: 0,
      cached_reports: 0,
      blocked_report_requests: 0,
      quick_ask_requests: 0,
      blockchain_searches: 0,
      feedback_submissions: 0
    };

    for (const row of rows) {
      for (const metric of [
        "logins",
        "searches",
        "map_searches",
        "event_list_searches",
        "report_requests",
        "report_generator_requests",
        "deep_search_requests",
        "reports_generated",
        "cached_reports",
        "blocked_report_requests",
        "quick_ask_requests",
        "blockchain_searches",
        "feedback_submissions"
      ]) {
        summary[metric] += Number(row[metric] || 0);
      }
    }

    const periodLabel =
      period === "today" ? "Today · Europe/Paris" :
      period === "7" ? "Last 7 days · Europe/Paris" :
      period === "30" ? "Last 30 days · Europe/Paris" :
      "All time";

    return {
      period,
      period_label: periodLabel,
      generated_at: new Date().toISOString(),
      summary,
      users: rows.map(withAdminDisplayName)
    };
  }

  // POST /gemini-claim {candidates, feature, need}: one model request of an interactive feature,
  // counted before the Worker sends it. Read, decide, write: nothing but storage is awaited in
  // between, so the input gate keeps two claims from interleaving.
  async geminiClaim(body, now) {
    const candidates = [...new Set((Array.isArray(body?.candidates) ? body.candidates : []).map(model => cleanText(model, 64)))]
      .filter(model => /^[a-z0-9][a-z0-9.-]*$/.test(model)).slice(0, 4);
    if (!candidates.length) return Response.json({ error: "No model to count." }, { status: 400 });
    const feature = GEMINI_BUDGET_FEATURES.has(body?.feature) ? body.feature : "other";
    const need = Math.min(4, Math.max(1, Math.trunc(Number(body?.need)) || 1));
    const { caps } = interactiveGeminiCaps(this.env);
    const enforce = interactiveGeminiCapMode(this.env) === "enforce";
    const day = pacificDayKey(now);
    const resetsAt = nextPacificMidnight(now);
    const key = GEMINI_BUDGET_PREFIX + day;
    const stored = await this.state.storage.get(key);
    const record = { pacific_day: day, models: {}, features: {}, refused: {}, capped_at: {}, uncapped: [], ...(stored || {}) };
    const capOf = model => (Object.hasOwn(caps, model) ? caps[model] : null);
    const left = model => Math.max(0, (capOf(model) ?? 0) - (record.models[model] || 0));
    for (const model of candidates) {
      if (capOf(model) === null && !record.uncapped.includes(model) && record.uncapped.length < GEMINI_BUDGET_MAX_UNCAPPED) {
        record.uncapped.push(model);
      }
    }
    const headroom = candidates.reduce((sum, model) => sum + left(model), 0);
    let model = headroom >= need ? candidates.find(candidate => left(candidate) > 0) : null;
    // Counting only (GEMINI_INTERACTIVE_CAP_MODE=count): nothing is refused, everything is counted.
    if (!model && !enforce) model = candidates.find(candidate => left(candidate) > 0) || candidates[0];
    record.updated_at = new Date(now).toISOString();
    record.expires_at = resetsAt + GEMINI_BUDGET_KEEP_MS;
    if (model) {
      record.models[model] = (record.models[model] || 0) + 1;
      record.features[feature] = (record.features[feature] || 0) + 1;
      if (record.models[model] === capOf(model)) {
        record.capped_at[model] = record.updated_at;
        console.log("Interactive Gemini cap reached", model, day);
      }
    } else {
      record.refused[feature] = (record.refused[feature] || 0) + 1;
    }
    await this.state.storage.put(key, record);
    if (!stored) await this.scheduleExpiry(record.expires_at);
    if (model) return Response.json({ ok: true, model, used: record.models[model], cap: capOf(model), pacific_day: day });
    const reason = candidates.some(candidate => (capOf(candidate) ?? 0) > 0) ? "used_up"
      : candidates.some(candidate => capOf(candidate) === null) ? "not_configured" : "switched_off";
    return Response.json({
      capped: true, reason, pacific_day: day, resets_at: new Date(resetsAt).toISOString(),
      ...(reason === "not_configured" ? { models: candidates.filter(candidate => capOf(candidate) === null) } : {})
    }, { status: 429 });
  }

  // The admin panel's AI ALLOWANCE block, through /usage-stats: today and the six days before.
  async geminiBudgetView(now) {
    const { caps, source, ignored } = interactiveGeminiCaps(this.env);
    const day = pacificDayKey(now);
    const resetsAt = nextPacificMidnight(now);
    const [year, month, date] = day.split("-").map(Number);
    // Calendar dates, not 24-hour steps: a Pacific day lasts 23 or 25 hours twice a year.
    const days = Array.from({ length: 7 }, (_, back) => new Date(Date.UTC(year, month - 1, date - back)).toISOString().slice(0, 10));
    const stored = await this.state.storage.get(days.map(value => GEMINI_BUDGET_PREFIX + value));
    const recordOf = value => stored.get(GEMINI_BUDGET_PREFIX + value) || {};
    const today = recordOf(day);
    const capOf = model => (Object.hasOwn(caps, model) ? caps[model] : null);
    parisClockFormat ||= new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    return {
      version: 1,
      mode: interactiveGeminiCapMode(this.env),
      caps_source: source,
      caps_ignored: ignored,
      day_basis: "America/Los_Angeles",
      pacific_day: day,
      resets_at: new Date(resetsAt).toISOString(),
      resets_paris: parisClockFormat.format(new Date(resetsAt)),
      switched_off: Object.values(caps).every(cap => cap === 0),
      models: [...new Set([...Object.keys(caps), ...Object.keys(today.models || {})])].map(model => {
        const used = today.models?.[model] || 0;
        const cap = capOf(model);
        return { model, used, cap, left: cap === null ? 0 : Math.max(0, cap - used), capped_at: today.capped_at?.[model] || null };
      }),
      features: today.features || {},
      refused: today.refused || {},
      uncapped: today.uncapped || [],
      history: days.slice(1).map(value => ({ pacific_day: value, used: recordOf(value).models || {}, refused: recordOf(value).refused || {} }))
    };
  }


  async fetch(request) {
    const url = new URL(request.url);
    const body = await request.json().catch(()=>({}));
    const now = Date.now();


    if (url.pathname === "/migration-status") {
      return Response.json({
        ok: true,
        migrated: Boolean(await this.state.storage.get("__eu_migration_complete")),
        jurisdiction: this.state?.id?.jurisdiction || null
      });
    }

    if (url.pathname === "/migration-export") {
      const startAfter = cleanText(body.start_after, 1000);
      const options = { limit: MIGRATION_PAGE_SIZE };
      if (startAfter) options.startAfter = startAfter;
      const batch = await this.state.storage.list(options);
      const entries = Array.from(batch.entries())
        .filter(([key]) => key !== "__eu_migration_complete")
        .map(([key, value]) => [key, value]);
      const lastKey = entries.length ? entries[entries.length - 1][0] : "";
      return Response.json({
        ok: true,
        entries,
        last_key: lastKey,
        has_more: batch.size >= MIGRATION_PAGE_SIZE
      });
    }

    if (url.pathname === "/migration-import") {
      // A pass that lags behind holds old data, and users may have changed these records since.
      if (await this.state.storage.get("__eu_migration_complete")) return Response.json({ ok: true, imported: 0 });
      const entries = Array.isArray(body.entries) ? body.entries.slice(0, MIGRATION_PAGE_SIZE) : [];
      const writes = {};
      for (const item of entries) {
        if (!Array.isArray(item) || item.length !== 2) continue;
        const key = cleanText(item[0], 1200);
        if (!key || key === "__eu_migration_complete") continue;
        writes[key] = item[1];
      }
      if (Object.keys(writes).length) await this.state.storage.put(writes);
      return Response.json({ ok: true, imported: Object.keys(writes).length });
    }

    if (url.pathname === "/migration-finalize") {
      await this.state.storage.put("__eu_migration_complete", {
        completed_at: new Date(now).toISOString(),
        source: "legacy-global",
        jurisdiction: this.state?.id?.jurisdiction || "eu"
      });
      const nextExpiry = await this.purgeExpired(now);
      if (nextExpiry != null) await this.state.storage.setAlarm(nextExpiry);
      return Response.json({ ok: true, migrated: true });
    }

    if (url.pathname === "/migration-retire") {
      await this.state.storage.deleteAll();
      return Response.json({ ok: true, retired: true });
    }

    if (url.pathname === "/source-image-token-put") {
      const imageUrl = cleanText(body.image_url, 1500);
      if (!imageUrl) return Response.json({ error: "Missing image URL." }, { status: 400 });
      const token = crypto.randomUUID();
      const expiresAt = Math.min(
        Number(body.expires_at || (now + 86400000)),
        now + 86400000
      );
      await this.state.storage.put("source-image-token:" + token, {
        image_url: imageUrl,
        source_id: cleanText(body.source_id, 40),
        title: cleanText(body.title, 300),
        source: cleanText(body.source, 160),
        article_url: cleanText(body.article_url, 1500),
        expires_at: expiresAt
      });
      await this.scheduleExpiry(expiresAt);
      return Response.json({ ok: true, token, expires_at: expiresAt });
    }

    if (url.pathname === "/source-image-token-get") {
      const token = cleanText(body.token, 100);
      const key = "source-image-token:" + token;
      const value = token ? await this.state.storage.get(key) : null;
      if (!value || Number(value.expires_at || 0) < now) {
        if (value) await this.state.storage.delete(key);
        return Response.json({ error: "Preview token expired or not found." }, { status: 404 });
      }
      return Response.json({ ok: true, ...value });
    }

    if (url.pathname === "/crypto-monitor-targets") {
      const limit = Math.max(1, Math.min(8, Number(body.limit || 8)));
      const stored = await this.state.storage.list({ prefix: "crypto-workspace:" });
      const targets = [];
      const sensitive = new Set(["CT WATCHLIST","SANCTIONS","DARKNET","MIXER"]);

      for (const [key, workspace] of stored.entries()) {
        const username = normalizeUsername(workspace?.username || String(key).slice("crypto-workspace:".length));
        if (!isAllowedUser(username, this.env)) continue;
        const labels = Array.isArray(workspace?.labels) ? workspace.labels : [];
        for (const watch of (Array.isArray(workspace?.watchlist) ? workspace.watchlist : []).map(repairCryptoWatch)) {
          if (watch?.enabled === false || !watch?.chain || !watch?.address || !watch?.id) continue;
          const sensitiveLabels = labels
            .filter(label => label?.chain === watch.chain && sensitive.has(String(label?.category || "").toUpperCase()))
            .slice(0, 500)
            .map(label => ({
              address: cleanText(label.address, 180),
              name: cleanText(label.name, 120),
              category: cleanText(label.category, 48).toUpperCase(),
              confidence: cleanText(label.confidence, 16).toUpperCase(),
              source_title: cleanText(label.source_title, 240)
            }));
          targets.push({
            username,
            watch: {
              id: cleanText(watch.id, 80),
              chain: cleanText(watch.chain, 24).toLowerCase(),
              address: cleanText(watch.address, 180),
              label: cleanText(watch.label, 120),
              thresholds: watch.thresholds || {},
              last_snapshot: watch.last_snapshot || null
            },
            sensitive_labels: sensitiveLabels
          });
        }
      }

      targets.sort((a,b) => (a.username + ":" + a.watch.id).localeCompare(b.username + ":" + b.watch.id));
      // One wallet on request: this must not move the scheduled rotation.
      if (body.watch_id) {
        const username = normalizeUsername(body.username);
        const watchId = cleanText(body.watch_id, 80);
        return Response.json({ ok: true, targets: targets.filter(item => item.username === username && item.watch.id === watchId) });
      }
      // A batch is 8 wallets: a watch nobody can read would take a live wallet's turn on every run.
      const rotation = targets.filter(item => !RETIRED_CRYPTO_CHAINS.has(item.watch.chain));
      const retired = targets.length - rotation.length;
      if (!rotation.length) return Response.json({ ok: true, targets: [], total: 0, retired });
      // A run inside its report window may still be reading (the schedule fired twice). A second run would
      // count the same wallets' failures twice, or replace what the first owes and hide its loss if it
      // never reports, so it is given nothing to read.
      const current = await this.state.storage.get(CRYPTO_MONITOR_RUN_KEY);
      const runningSince = Date.parse(current?.started_at || "");
      if (!current?.finished_at && Number.isFinite(runningSince) && now - runningSince <= CRYPTO_MONITOR_REPORT_MS) {
        return Response.json({ ok: true, targets: [], total: rotation.length, retired, running_since: current.started_at });
      }

      const cursorRaw = Number((await this.state.storage.get("crypto-monitor-cursor")) || 0);
      const cursor = ((cursorRaw % rotation.length) + rotation.length) % rotation.length;
      const selected = [];
      for (let i = 0; i < Math.min(limit, rotation.length); i++) {
        selected.push(rotation[(cursor + i) % rotation.length]);
      }
      // The last run's wallets, if it never saved them, are marked before this run replaces its record.
      await recordUnreportedRun(this.state.storage, this.env, await this.state.storage.get(CRYPTO_MONITOR_PENDING_KEY), now);
      // The run's start goes with the cursor, so a run that never reports reads as failed instead of
      // leaving the previous result on screen, and with the wallets it owes a result for.
      const runId = crypto.randomUUID();
      const startedAt = new Date(now).toISOString();
      const readable = Array.isArray(body.readable_chains)
        ? new Set(body.readable_chains.map(chain => cleanText(chain, 24).toLowerCase()))
        : null;
      await this.state.storage.put({
        "crypto-monitor-cursor": (cursor + selected.length) % rotation.length,
        [CRYPTO_MONITOR_RUN_KEY]: { started_at: startedAt, selected: selected.length, run_id: runId },
        [CRYPTO_MONITOR_PENDING_KEY]: {
          run_id: runId,
          started_at: startedAt,
          watches: selected
            .filter(item => !readable || readable.has(item.watch.chain))
            .map(item => ({ username: item.username, watch_id: item.watch.id }))
        }
      });
      return Response.json({ ok: true, targets: selected, total: rotation.length, retired, cursor, run_id: runId });
    }

    if (url.pathname === "/crypto-monitor-update") {
      // A run sends its batch of at most 8 wallets in one update, with its outcome; a CHECK NOW sends one wallet.
      const updates = Array.isArray(body.updates) ? body.updates : null;
      const run = body.run && typeof body.run === "object" ? body.run : null;
      if (!updates || updates.length > 8 || (!updates.length && !run)) {
        return Response.json({ error: "Invalid monitoring update." }, { status: 400 });
      }
      // A retry carries the id of the attempt it repeats. A wallet that attempt saved keeps the id in its
      // check record and is not saved again, so its failures and alerts count once. It keeps the last two
      // ids, so a CHECK NOW saved in between does not make the retry put the run's older read back.
      const updateId = cleanText(body.update_id, 80);
      const byAnalyst = new Map();
      let added = 0;
      let missing = 0;
      for (const update of updates) {
        const username = normalizeUsername(update?.username);
        const watchId = cleanText(update?.watch_id, 80);
        if (!isAllowedUser(username, this.env) || !watchId) {
          missing++;
          continue;
        }
        if (!byAnalyst.has(username)) byAnalyst.set(username, []);
        byAnalyst.get(username).push({ watchId, update });
      }
      // Each analyst's workspace is written once per run, however many of their wallets it read, and on
      // its own: one that cannot be written loses that analyst's results alone, and the answer says so.
      const unsaved = [];
      for (const [username, items] of byAnalyst) {
        const key = `crypto-workspace:${username}`;
        const workspace = await this.state.storage.get(key);
        const applied = [];
        let analystAdded = 0;
        for (const { watchId, update } of items) {
          const watch = Array.isArray(workspace?.watchlist) ? workspace.watchlist.find(item => item?.id === watchId) : null;
          // A wallet deleted during the run is left out; the rest of the run is still saved.
          if (!watch) {
            missing++;
            continue;
          }
          const done = Array.isArray(watch.monitor?.updates) ? watch.monitor.updates : [];
          const earlier = updateId ? done.find(item => item?.id === updateId) : null;
          if (earlier) {
            added += monitorCount(earlier.alerts);
            continue;
          }
          const count = applyCryptoMonitorUpdate(workspace, watch, update, now);
          if (updateId) watch.monitor = { ...(watch.monitor || {}), updates: [{ id: updateId, alerts: count }, ...done].slice(0, 2) };
          analystAdded += count;
          applied.push({ username, watch_id: watchId, read: update?.check?.ok === true });
        }
        if (!applied.length) continue;
        try {
          await this.state.storage.put(key, workspace);
          added += analystAdded;
        } catch (error) {
          console.error("Crypto monitor results could not be saved", username, cleanText(error?.message, 200));
          unsaved.push(...applied);
        }
      }
      if (run) {
        const writes = {};
        const stored = await this.state.storage.get(CRYPTO_MONITOR_RUN_KEY);
        // A run that a later one has replaced reports into nothing: the record belongs to the later run.
        if (!updateId || !stored?.run_id || stored.run_id === updateId) {
          writes[CRYPTO_MONITOR_RUN_KEY] = {
            finished_at: new Date(now).toISOString(),
            ...(updateId ? { run_id: updateId } : {}),
            ...Object.fromEntries(CRYPTO_MONITOR_RUN_COUNTS.map(name => [name, monitorCount(run[name])])),
            unsaved: unsaved.length,
            unsaved_read: unsaved.filter(item => item.read).length
          };
        }
        // The run has reported: it owes a result only for the wallets it could not save.
        const pending = await this.state.storage.get(CRYPTO_MONITOR_PENDING_KEY);
        if (updateId && pending?.run_id === updateId) {
          writes[CRYPTO_MONITOR_PENDING_KEY] = { ...pending, watches: unsaved.map(({ username, watch_id }) => ({ username, watch_id })) };
        }
        if (Object.keys(writes).length) await this.state.storage.put(writes);
      }
      if (unsaved.length) {
        return Response.json({ error: unsaved.length + " monitoring result(s) could not be saved.", alerts_added: added, missing, unsaved: unsaved.length }, { status: 503 });
      }
      return Response.json({ ok: true, alerts_added: added, missing });
    }

    if (url.pathname === "/crypto-exchange-labels-lookup") {
      const entries = Array.isArray(body.entries) ? body.entries.slice(0, 100) : [];
      const labels = [];
      const cachedLabels = [];
      for (const entry of entries) {
        const addressKey = exchangeAddressKey(entry?.chain, entry?.address);
        if (!addressKey) continue;
        const approved = await this.state.storage.get(`crypto-exchange-label:${addressKey}`);
        if (approved) labels.push(approved);
        const cacheKey = `crypto-provider-label:${addressKey}`;
        const cached = await this.state.storage.get(cacheKey);
        if (cached && Number(cached.expires_at || 0) > now && cached.label) cachedLabels.push(cached.label);
        else if (cached) await this.state.storage.delete(cacheKey);
      }
      return Response.json({ ok: true, labels, cached_labels: cachedLabels });
    }

    if (url.pathname === "/crypto-exchange-provider-put") {
      const writes = {};
      let nextExpiry = null;
      for (const item of Array.isArray(body.entries) ? body.entries.slice(0, 100) : []) {
        const addressKey = exchangeAddressKey(item?.entry?.chain, item?.entry?.address);
        if (!addressKey || !item?.label || item.label.category !== "EXCHANGE") continue;
        const expiresAt = Math.min(Number(item.expires_at || 0), now + 30 * 24 * 60 * 60 * 1000);
        if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
        writes[`crypto-provider-label:${addressKey}`] = { label: item.label, expires_at: expiresAt };
        if (nextExpiry == null || expiresAt < nextExpiry) nextExpiry = expiresAt;
      }
      if (Object.keys(writes).length) await this.state.storage.put(writes);
      if (nextExpiry != null) await this.scheduleExpiry(nextExpiry);
      return Response.json({ ok: true, cached: Object.keys(writes).length });
    }

    if (url.pathname === "/crypto-exchange-proposal-create") {
      const proposal = body.proposal && typeof body.proposal === "object" ? body.proposal : null;
      const addressKey = exchangeAddressKey(proposal?.chain, proposal?.address);
      if (!addressKey || !cleanText(proposal?.name, 120) || proposal?.category !== "EXCHANGE") {
        return Response.json({ error: "Invalid exchange label proposal." }, { status: 400 });
      }
      const approved = await this.state.storage.get(`crypto-exchange-label:${addressKey}`);
      if (approved) return Response.json({ ok: true, already_approved: true, label: approved });
      const key = `crypto-exchange-proposal:${addressKey}`;
      const existing = await this.state.storage.get(key);
      if (existing?.status === "PENDING") return Response.json({ ok: true, already_pending: true, proposal: existing });
      const safeProposal = {
        ...proposal,
        id: cleanText(proposal.id || crypto.randomUUID(), 80),
        address: addressKey.slice(addressKey.indexOf(":") + 1),
        category: "EXCHANGE",
        status: "PENDING",
        created_by: cleanText(proposal.created_by, 80),
        created_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString(),
        reviewed_by: "",
        reviewed_at: ""
      };
      await this.state.storage.put(key, safeProposal);
      return Response.json({ ok: true, proposal: safeProposal });
    }

    if (url.pathname === "/crypto-exchange-proposals-list") {
      const batch = await this.state.storage.list({ prefix: "crypto-exchange-proposal:", limit: 1000 });
      const proposals = Array.from(batch.values())
        .filter(item => item?.status === "PENDING")
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
        .slice(0, 300);
      return Response.json({ ok: true, proposals });
    }

    if (url.pathname === "/crypto-exchange-proposal-review") {
      const proposalId = cleanText(body.proposal_id, 240);
      const decision = cleanText(body.decision, 16).toLowerCase();
      if (!proposalId || !["approve", "reject"].includes(decision)) {
        return Response.json({ error: "Invalid exchange proposal decision." }, { status: 400 });
      }
      const batch = await this.state.storage.list({ prefix: "crypto-exchange-proposal:", limit: 1000 });
      const match = Array.from(batch.entries()).find(([, item]) => item?.id === proposalId);
      if (!match || match[1]?.status !== "PENDING") return Response.json({ error: "Pending proposal not found." }, { status: 404 });
      const [key, proposal] = match;
      const reviewed = {
        ...proposal,
        status: decision === "approve" ? "APPROVED" : "REJECTED",
        reviewed_by: cleanText(body.reviewed_by, 80),
        reviewed_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString()
      };
      await this.state.storage.put(key, reviewed);
      if (decision === "approve") {
        const addressKey = exchangeAddressKey(reviewed.chain, reviewed.address);
        const approved = { ...reviewed, status: "APPROVED" };
        delete approved.id;
        await this.state.storage.put(`crypto-exchange-label:${addressKey}`, approved);
      }
      return Response.json({ ok: true, proposal: reviewed });
    }

    if (url.pathname === "/crypto-exchange-labels-import") {
      const writes = {};
      const importedBy = cleanText(body.imported_by, 80);
      let importedCount = 0;
      let skippedCount = 0;
      for (const label of Array.isArray(body.labels) ? body.labels.slice(0, 100) : []) {
        const addressKey = exchangeAddressKey(label?.chain, label?.address);
        if (!addressKey || label?.category !== "EXCHANGE" || !cleanText(label?.name, 120)) continue;
        const sourceUrl = cleanText(label?.source_url, 1200);
        const sourceTitle = cleanText(label?.source_title, 240);
        const sourceType = cleanText(label?.source_type, 60);
        if (!sourceUrl && !sourceTitle && !sourceType) continue;
        if (body.skip_existing === true && await this.state.storage.get(`crypto-exchange-label:${addressKey}`)) {
          skippedCount++;
          continue;
        }
        writes[`crypto-exchange-label:${addressKey}`] = {
          ...label,
          address: addressKey.slice(addressKey.indexOf(":") + 1),
          category: "EXCHANGE",
          status: "APPROVED",
          reviewed_by: importedBy,
          reviewed_at: new Date(now).toISOString(),
          updated_at: new Date(now).toISOString()
        };
        importedCount++;
        const proposalKey = `crypto-exchange-proposal:${addressKey}`;
        const pending = await this.state.storage.get(proposalKey);
        if (pending?.status === "PENDING") {
          writes[proposalKey] = {
            ...pending,
            status: "APPROVED",
            reviewed_by: importedBy,
            reviewed_at: new Date(now).toISOString(),
            updated_at: new Date(now).toISOString(),
            resolved_by_import: true
          };
        }
      }
      if (Object.keys(writes).length) await this.state.storage.put(writes);
      return Response.json({ ok: true, imported: importedCount, skipped: skippedCount });
    }

    if (url.pathname === "/crypto-exchange-proposals-migrate") {
      let startAfter = "";
      let reviewed = 0;
      let skipped = 0;
      for (let page = 0; page < 100; page++) {
        const options = { prefix: "crypto-workspace:", limit: 250 };
        if (startAfter) options.startAfter = startAfter;
        const batch = await this.state.storage.list(options);
        if (!batch?.size) break;
        for (const [key, workspace] of batch.entries()) {
          const username = normalizeUsername(workspace?.username || key.slice("crypto-workspace:".length));
          if (!isAllowedUser(username, this.env)) continue;
          for (const label of Array.isArray(workspace?.labels) ? workspace.labels : []) {
            if (String(label?.category || "").toUpperCase() !== "EXCHANGE") continue;
            const addressKey = exchangeAddressKey(label?.chain, label?.address);
            if (!addressKey || !cleanText(label?.name, 120)) { skipped++; continue; }
            const proposalKey = `crypto-exchange-proposal:${addressKey}`;
            const [approved, pending] = await Promise.all([
              this.state.storage.get(`crypto-exchange-label:${addressKey}`),
              this.state.storage.get(proposalKey)
            ]);
            if (approved || pending?.status === "PENDING") { skipped++; continue; }
            const sourceTitle = cleanText(label?.source_title, 240);
            const sourceType = cleanText(label?.source_type, 60);
            const sourceUrl = cleanText(label?.source_url, 1200);
            if (!sourceTitle && !sourceType && !/^https:\/\//i.test(sourceUrl)) { skipped++; continue; }
            await this.state.storage.put(proposalKey, {
              ...label,
              id: crypto.randomUUID(),
              address: addressKey.slice(addressKey.indexOf(":") + 1),
              category: "EXCHANGE",
              status: "PENDING",
              created_by: username,
              created_at: new Date(now).toISOString(),
              updated_at: new Date(now).toISOString(),
              reviewed_by: "",
              reviewed_at: "",
              migration_source: "private-workspace"
            });
            reviewed++;
          }
        }
        const keys = Array.from(batch.keys());
        const lastKey = keys[keys.length - 1];
        if (batch.size < 250 || !lastKey || lastKey === startAfter) break;
        startAfter = lastKey;
      }
      return Response.json({ ok: true, proposals_added: reviewed, skipped });
    }

    // A claim is taken before the first upstream call, so a run that dies still counts: the hour
    // holds across isolates and crashes. `slot` is the cron's own minute, which keeps a 60-minute
    // gap from reading as 59:59 and slipping a tick. The six-hour monitor spends the same keys on
    // its tick, so only a first run, with nothing to show yet, may share it.
    if (url.pathname === "/crypto-provider-status-claim") {
      const slot = Number(body.slot);
      const stored = await this.state.storage.get(CRYPTO_PROVIDER_STATUS_KEY);
      const claimedAt = Number(stored?.claimed_at || 0);
      if (!Number.isFinite(slot) || slot <= 0 || (claimedAt && (body.monitor_tick === true || slot - claimedAt < CRYPTO_PROVIDER_PROBE_INTERVAL_MS))) {
        return Response.json({ ok: true, claimed: false });
      }
      const previous = cryptoProviderStatusView(stored);
      await this.state.storage.put(CRYPTO_PROVIDER_STATUS_KEY, { ...previous, claimed_at: slot });
      return Response.json({ ok: true, claimed: true, previous });
    }

    if (url.pathname === "/crypto-provider-status-put") {
      const stored = await this.state.storage.get(CRYPTO_PROVIDER_STATUS_KEY);
      await this.state.storage.put(CRYPTO_PROVIDER_STATUS_KEY, { ...cryptoProviderStatusView(body), claimed_at: Number(stored?.claimed_at || 0) });
      return Response.json({ ok: true });
    }

    if (url.pathname === "/crypto-provider-status-get") {
      return Response.json({ ok: true, ...cryptoProviderStatusView(await this.state.storage.get(CRYPTO_PROVIDER_STATUS_KEY)) });
    }

    if (url.pathname === "/crypto-workspace-get") {
      const username = normalizeUsername(body.username);
      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }
      const workspace = cryptoWorkspaceView(await this.state.storage.get(`crypto-workspace:${username}`), username, now);
      const monitorRun = cryptoMonitorRunView(await this.state.storage.get(CRYPTO_MONITOR_RUN_KEY), now);
      return Response.json({ ok: true, workspace, revision: workspace.revision, monitor_run: monitorRun });
    }

    if (url.pathname === "/crypto-monitor-run-get") {
      return Response.json({ ok: true, run: cryptoMonitorRunView(await this.state.storage.get(CRYPTO_MONITOR_RUN_KEY), now) });
    }

    if (url.pathname === "/crypto-workspace-put") {
      const username = normalizeUsername(body.username);
      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }
      const workspace = body.workspace && typeof body.workspace === "object" ? body.workspace : null;
      if (!workspace) {
        return Response.json({ error: "Missing crypto workspace." }, { status: 400 });
      }
      const key = `crypto-workspace:${username}`;
      const stored = await this.state.storage.get(key);
      const current = cryptoWorkspaceView(stored, username, now);
      // A missing revision is stale too: a page whose load failed holds a blank
      // default, and accepting it replaced every label, watch and case.
      if (body.revision === null || body.revision === undefined || Number(body.revision) !== current.revision) {
        return Response.json({
          error: "This Crypto workspace changed elsewhere. Reload it before saving.",
          code: "stale_revision",
          revision: current.revision,
          workspace: current
        }, { status: 409 });
      }
      const saved = {
        ...mergeCryptoWorkspace(stored, workspace),
        username,
        revision: current.revision + 1,
        updated_at: new Date(now).toISOString()
      };
      await this.state.storage.put(key, saved);
      return Response.json({ ok: true, workspace: saved, revision: saved.revision });
    }

    if (url.pathname === "/cache-get") {
      const entry = await this.state.storage.get("cache:" + body.cacheKey);

      if (!entry || entry.expires_at < now) {
        if (entry) {
          await this.state.storage.delete("cache:" + body.cacheKey);
        }
        return Response.json({ hit: false });
      }

      return Response.json({
        hit: true,
        report: entry.report
      });
    }

    if (url.pathname === "/cache-put") {
      const expiresAt = Number(body.expires_at || 0);
      await this.state.storage.put("cache:" + body.cacheKey, {
        report: body.report,
        expires_at: expiresAt
      });
      await this.scheduleExpiry(expiresAt);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/commit-report") {
      const permitId = String(body.permitId || "");
      const username = normalizeUsername(body.username);
      const active = (await this.state.storage.get("active")) || {};
      const permit = active[permitId];

      if (!permit || normalizeUsername(permit.user_id) !== username) {
        return Response.json({
          error: "Report permit expired before completion."
        }, { status: 409 });
      }

      if (permit.counted === true) {
        return Response.json({ ok: true, already_counted: true });
      }

      const dayBucket = parisDayKey(now);
      const globalDayKey = `global-day:${dayBucket}`;
      const globalDay = Number((await this.state.storage.get(globalDayKey)) || 0);
      const writes = {
        [globalDayKey]: globalDay + 1
      };

      let dailyUsed = null;
      if (username !== "admin") {
        const userDayKey = `report-day:${dayBucket}:${username}`;
        const userDay = Number((await this.state.storage.get(userDayKey)) || 0);
        dailyUsed = userDay + 1;
        writes[userDayKey] = dailyUsed;
        writes[`report-last:${username}`] = now;
      }

      permit.counted = true;
      permit.completed_at = now;
      active[permitId] = permit;
      writes.active = active;

      await this.state.storage.put(writes);

      return Response.json({
        ok: true,
        daily_used: dailyUsed,
        daily_limit: username === "admin" ? null : 5
      });
    }

    // A Deep Search runs in steps from the page (deep-search.js): each relayed search and the
    // report step check that its permit is still open and belongs to that analyst, and keep it
    // alive. Relays are counted, so a permit can never drive an open-ended stream of fetches.
    if (url.pathname === "/permit-use") {
      const permitId = String(body.permitId || "");
      const username = normalizeUsername(body.username);
      const active = (await this.state.storage.get("active")) || {};
      const permit = active[permitId];
      if (!permit || normalizeUsername(permit.user_id) !== username || permit.kind !== "deep_search"
          || permit.counted === true || permitStale(permit, now)) {
        return Response.json({ error: "This Deep Search has expired. Run it again." }, { status: 409 });
      }
      if (body.relay === true) {
        if ((permit.relays || 0) >= DEEP_SEARCH_MAX_RELAYS) {
          return Response.json({ error: "This Deep Search has used all its searches." }, { status: 429 });
        }
        permit.relays = (permit.relays || 0) + 1;
      }
      permit.last_seen = now;
      active[permitId] = permit;
      await this.state.storage.put("active", active);
      return Response.json({ ok: true, relays: permit.relays || 0 });
    }

    if (url.pathname === "/release") {
      const active = (await this.state.storage.get("active")) || {};

      if (body.permitId && active[body.permitId]) {
        delete active[body.permitId];
        await this.state.storage.put("active", active);
      }

      return Response.json({ ok: true });
    }

    if (url.pathname === "/session-create") {
      const username = normalizeUsername(body.username);

      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }

      const ttl = Math.min(
        SESSION_TTL_MS,
        Math.max(5 * 60 * 1000, Number(body.ttl_ms || SESSION_TTL_MS))
      );

      const sessionToken =
        crypto.randomUUID() +
        crypto.randomUUID().replace(/-/g, "");

      const expiresAt = now + ttl;

      await this.state.storage.put(`session:${sessionToken}`, {
        username,
        created_at: new Date(now).toISOString(),
        expires_at: expiresAt
      });
      await this.scheduleExpiry(expiresAt);

      return Response.json({
        session_token: sessionToken,
        username,
        expires_at: new Date(expiresAt).toISOString()
      });
    }

    if (url.pathname === "/session-get") {
      const token = String(body.session_token || "");

      if (!token) {
        return Response.json({ error: "Missing session." }, { status: 401 });
      }

      const key = `session:${token}`;
      const session = await this.state.storage.get(key);

      if (!session || Number(session.expires_at || 0) <= now) {
        if (session) await this.state.storage.delete(key);
        return Response.json({ error: "Session expired." }, { status: 401 });
      }

      return Response.json({
        ok: true,
        username: normalizeUsername(session.username),
        expires_at: new Date(Number(session.expires_at)).toISOString()
      });
    }

    if (url.pathname === "/session-revoke") {
      const token = cleanText(body.session_token, 160);
      if (token) await this.state.storage.delete("session:" + token);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/login-record") {
      const username = normalizeUsername(body.username);

      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }

      const logs = (await this.state.storage.get("login-logs")) || [];
      logs.unshift({
        username,
        server_time: new Date(now).toISOString(),
        client_time: String(body.client_time || ""),
        user_agent: String(body.user_agent || "").slice(0, 320),
        country: String(body.country || "").slice(0, 16),
        ip_hash: String(body.ip_hash || "").slice(0, 64)
      });

      await this.state.storage.put("login-logs", logs.slice(0, 500));

      const counts = (await this.state.storage.get("login-counts")) || {};
      counts[username] = Number(counts[username] || 0) + 1;
      await this.state.storage.put("login-counts", counts);

      await this.incrementUsage(username, { logins: 1 }, now);

      return Response.json({ ok: true });
    }

    if (url.pathname === "/login-stats") {
      const logs = (await this.state.storage.get("login-logs")) || [];
      const counts = (await this.state.storage.get("login-counts")) || {};

      return Response.json({
        counts,
        recent_logins: logs.slice(0, 100)
      });
    }

    if (url.pathname === "/usage-record") {
      const username = normalizeUsername(body.username);
      const action = String(body.action || "");

      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }

      if (action === "tab_access") {
        const recorded = await this.recordTabAccess(username, body.tab, now);
        if (!recorded) return Response.json({ error: "Unsupported workspace tab." }, { status: 400 });
      } else if (action === "map_search") {
        await this.incrementUsage(username, {
          searches: 1,
          map_searches: 1
        }, now);
      } else if (action === "event_list_search") {
        await this.incrementUsage(username, {
          searches: 1,
          event_list_searches: 1
        }, now, body.details ? this.usageLogEntry(username, "event_list", body.details, now) : null);
      } else {
        return Response.json({ error: "Unsupported action." }, { status: 400 });
      }

      return Response.json({ ok: true });
    }

    if (url.pathname === "/usage-increment") {
      const username = normalizeUsername(body.username);

      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }

      // Worker modules may attach the request behind the counter (log) and the
      // outcome of an earlier logged request (log_update).
      const feature = String(body.log?.feature || "");
      const log = feature && !feature.startsWith("tab_") ? this.usageLogEntry(username, feature, body.log.details, now) : null;
      await this.incrementUsage(username, body.metrics || {}, now, log);
      if (body.log_update) await this.updateUsageLog(username, body.log_update);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/usage-log-update") {
      const username = normalizeUsername(body.username);
      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }
      return Response.json({ ok: true, updated: await this.updateUsageLog(username, body.log_update) });
    }

    if (url.pathname === "/usage-history") {
      if (normalizeUsername(body.username) !== "admin") {
        return Response.json({ error: "Admin access required." }, { status: 403 });
      }
      const period = String(body.period || "today");
      if (!["today", "7", "30", "all"].includes(period)) {
        return Response.json({ error: "Unsupported history period." }, { status: 400 });
      }
      const metric = String(body.metric || "");
      if (!Object.hasOwn(USAGE_HISTORY_METRICS, metric)) {
        return Response.json({ error: "Unsupported history metric." }, { status: 400 });
      }
      const target = normalizeUsername(body.target_username);
      if (!isAllowedUser(target, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }
      return Response.json(await this.usageHistory(target, metric, period, now));
    }

    if (url.pathname === "/tab-access-stats") {
      const username = normalizeUsername(body.username);
      if (username !== "admin") return Response.json({ error: "Admin access required." }, { status: 403 });
      const period = String(body.period || "today");
      if (!["today", "7", "30", "all"].includes(period)) return Response.json({ error: "Unsupported statistics period." }, { status: 400 });
      return Response.json(await this.tabAccessStats(period, now));
    }

    if (url.pathname === "/usage-stats") {
      const period = String(body.period || "today");

      if (!["today", "7", "30", "all"].includes(period)) {
        return Response.json({ error: "Unsupported period." }, { status: 400 });
      }

      // The daily AI allowance comes along, the same for every period (it runs on the Pacific day).
      return Response.json({ ...(await this.usageStats(period)), gemini_budget: await this.geminiBudgetView(now) });
    }


    if (url.pathname === "/quota-commit" || url.pathname === "/quota-release") {
      const username = normalizeUsername(body.username);
      const reservationId = cleanText(body.reservation_id, 100);
      const kind = cleanText(body.kind, 40);
      const metricByKind = {
        feedback: "feedback_submissions"
      };
      const metric = metricByKind[kind];
      const reservationKey = `quota-reservation:${reservationId}`;
      const reservation = reservationId ? await this.state.storage.get(reservationKey) : null;

      if (!metric || !reservation || reservation.username !== username || reservation.kind !== kind) {
        return Response.json({ error: "Invalid or expired quota reservation." }, { status: 409 });
      }

      if (url.pathname === "/quota-release") {
        const restore = reservation.restore || {};
        if (Object.keys(restore).length) await this.state.storage.put(restore);
        await this.state.storage.delete(reservationKey);
        return Response.json({ ok: true, released: true });
      }

      await this.incrementUsage(username, { [metric]: 1 }, now);
      await this.state.storage.delete(reservationKey);
      return Response.json({ ok: true, committed: true });
    }

    if (url.pathname === "/feedback-acquire") {
      const username = normalizeUsername(body.username);
      const reservationId = crypto.randomUUID();

      if (!isAllowedUser(username, this.env)) {
        return Response.json({ error: "Unknown user." }, { status: 400 });
      }

      const restore = {};
      if (username !== "admin") {
        const dayBucket = parisDayKey(now);
        const lastKey = `feedback-last:${username}`;
        const userDayKey = `feedback-day:${dayBucket}:${username}`;
        const globalDayKey = `feedback-global-day:${dayBucket}`;
        const [last, userDay, globalDay] = await Promise.all([
          this.state.storage.get(lastKey),
          this.state.storage.get(userDayKey),
          this.state.storage.get(globalDayKey)
        ]);
        const lastValue = Number(last || 0);
        const userDayValue = Number(userDay || 0);
        const globalDayValue = Number(globalDay || 0);
        const elapsed = now - lastValue;

        if (lastValue && elapsed < FEEDBACK_COOLDOWN_MS) {
          return Response.json({
            error: "Please wait a moment before sending more feedback.",
            retry_after_seconds: Math.ceil((FEEDBACK_COOLDOWN_MS - elapsed) / 1000)
          }, { status: 429 });
        }
        if (userDayValue >= FEEDBACK_DAILY_LIMIT) {
          return Response.json({
            error: `Maximum ${FEEDBACK_DAILY_LIMIT} feedback submissions per user per day. Admin is exempt.`,
            daily_limit: FEEDBACK_DAILY_LIMIT
          }, { status: 429 });
        }
        if (globalDayValue >= FEEDBACK_GLOBAL_DAILY_LIMIT) {
          return Response.json({
            error: "Daily feedback limit reached for all users.",
            retry_after_seconds: 3600
          }, { status: 429 });
        }

        restore[lastKey] = lastValue;
        restore[userDayKey] = userDayValue;
        restore[globalDayKey] = globalDayValue;
        await this.state.storage.put({
          [lastKey]: now,
          [userDayKey]: userDayValue + 1,
          [globalDayKey]: globalDayValue + 1
        });
      }

      await this.state.storage.put(`quota-reservation:${reservationId}`, {
        kind: "feedback",
        username,
        created_at: now,
        restore
      });
      return Response.json({ ok: true, reservation_id: reservationId });
    }

    if (url.pathname === "/gemini-claim") return this.geminiClaim(body, now);

    if (url.pathname !== "/acquire") {
      return new Response("Not found", { status: 404 });
    }

    const username = normalizeUsername(body.username);
    // Both Report Generator and Deep Search use this shared gate. The kind
    // selects the dedicated usage counter while report_requests remains the
    // backwards-compatible aggregate total.
    const requestKind = cleanText(body.kind, 40) === "deep_search"
      ? "deep_search"
      : "report_generator";
    const requestMetric = requestKind === "deep_search"
      ? "deep_search_requests"
      : "report_generator_requests";

    if (!isAllowedUser(username, this.env)) {
      return Response.json({ error: "Unknown user." }, { status: 400 });
    }

    const active = (await this.state.storage.get("active")) || {};

    // Remove stale generation permits: three idle minutes (a stepped Deep Search stays alive
    // while the page relays its searches), ten at most.
    for (const [id, item] of Object.entries(active)) {
      if (permitStale(item, now)) {
        delete active[id];
      }
    }

    if (Object.keys(active).length >= 4) {
      await this.state.storage.put("active", active);
      return Response.json({
        error: "Four reports are already being generated. Please retry shortly.",
        retry_after_seconds: 20
      }, { status: 429 });
    }

    if (Object.values(active).some(item => item.user_id === username)) {
      await this.state.storage.put("active", active);
      return Response.json({
        error: "You already have one report being generated.",
        retry_after_seconds: 15
      }, { status: 429 });
    }

    const dayBucket = parisDayKey(now);
    const globalDayKey = `global-day:${dayBucket}`;
    const globalDay = Number(
      (await this.state.storage.get(globalDayKey)) || 0
    );

    let userDay = 0;

    if (username !== "admin") {
      const userDayKey = `report-day:${dayBucket}:${username}`;
      userDay = Number(
        (await this.state.storage.get(userDayKey)) || 0
      );

      if (userDay >= 5) {
        await this.incrementUsage(username, {
          blocked_report_requests: 1
        }, now);

        return Response.json({
          error: "Temporary test-phase limit: maximum 5 reports per user per day. Admin is exempt.",
          limit_type: "daily",
          daily_limit: 5
        }, { status: 429 });
      }

      const lastKey = `report-last:${username}`;
      const last = Number((await this.state.storage.get(lastKey)) || 0);
      const elapsed = now - last;

      if (last && elapsed < REPORT_COOLDOWN_MS) {
        const remaining = Math.ceil(
          (REPORT_COOLDOWN_MS - elapsed) / 1000
        );

        await this.incrementUsage(username, {
          blocked_report_requests: 1
        }, now);

        return Response.json({
          error: "Temporary test-phase limit: one report every 20 minutes per user, maximum 5 reports per day. Admin is exempt.",
          limit_type: "cooldown",
          retry_after_seconds: remaining,
          daily_limit: 5
        }, { status: 429 });
      }
    }

    if (globalDay + Object.keys(active).length >= 100) {
      return Response.json({
        error: "Daily report generation limit reached (100/day).",
        retry_after_seconds: 3600
      }, { status: 429 });
    }

    const permitId = crypto.randomUUID();
    active[permitId] = {
      user_id: username,
      kind: requestKind,
      started_at: now,
      counted: false
    };

    await this.state.storage.put("active", active);

    const log = this.usageLogEntry(username, requestKind, body.details, now);
    await this.incrementUsage(username, {
      report_requests: 1,
      [requestMetric]: 1
    }, now, log);

    return Response.json({
      permit_id: permitId,
      log_id: log?.key || ""
    });
  }
}

