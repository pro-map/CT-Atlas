import { sendOwnerEmail } from "./feedback.js";

// Starts CT Atlas's timed workflows on time through the GitHub API. GitHub's own
// `schedule` trigger started them 4-10 hours late in November 2026 and skipped the
// 23 Nov morning map update; Cloudflare's cron does not.
//
// SCHEDULE_SLOTS is the only timetable: the workflows below have no `schedule:`
// trigger of their own, or every slot would run twice. Inert unless BOTH are
// present: the secret GITHUB_DISPATCH_TOKEN and the variable
// SCHEDULE_DISPATCH_ENABLED="true". The token in use is a classic personal access
// token with the repo scope and no expiry; a fine-grained one limited to Actions:
// read and write on this repository is all it needs. Without them no timed run
// starts at all. Stateless: GitHub's run list is the record of what has started,
// read before each dispatch, with no filter (see slotAlreadyStarted).
//
// The owner gets an email (RESEND_API_KEY and FEEDBACK_TO_EMAIL, as for feedback)
// when a slot's last attempt fails, and when a map slot has published nothing three
// hours on, whatever the cause. Both come after the tick's dispatches and can neither
// delay nor stop one. The live smoke test's map-age check stays as a slower backstop.
const GITHUB_REPOSITORY = "pro-map/CT-Atlas";
const SCHEDULE_TIME_ZONE = "Europe/Paris";
const USER_AGENT = "CT-Atlas-Schedule-Dispatcher/1.0";
const SITE = "https://ct-atlas.com";
// A map run publishes 45 to 130 minutes after its slot, and stops collecting at 150.
const MAP_PUBLISH_GRACE_MINUTES = 180;
// Cloudflare cron is UTC only, so the Worker wakes every ten minutes on the slots'
// own minute and compares Paris wall-clock time: that follows daylight saving. Every
// tick inside a slot's window tries again until the slot has started: three attempts
// in the usual 29 minutes, nine in the 89 minutes of the 12:17 and 18:17 map slots.
const DISPATCH_CRON = "7,17,27,37,47,57 * * * *";
const TICK_MINUTES = 10;
const DISPATCH_WINDOW_MINUTES = 29;
const DAYTIME_MAP_WINDOW_MINUTES = 89;
const REQUEST_TIMEOUT_MS = 10000;
// The map updates at 06:17, 12:17 and 18:17 Paris since 24 Nov 2026: analysts use it
// from 08:00 to 20:00, so the night's news is on the map before 8:00 and no daytime
// update is more than six hours old. All three fall in one Gemini quota day (it
// resets at 09:00 Paris), which is why each run may spend a third of it.
//
// The 12:17 and 18:17 slots are retried for 80 minutes, so a GitHub outage of an hour
// no longer costs the update. The 06:17 slot is not: a run started later could still
// be spending its third when the quota day ends (08:00 Paris for a few weeks around
// the clock changes), and the next day's 06:17 run would find that third gone.
//
// RadNuc runs at 10:27 and 16:27, so both spend its 40 calls in one quota day. Even
// from its last attempt and with its 30-minute limit, the 16:27 run has committed
// before the 18:17 map run checks out main: the map publishes RadNuc's new row
// itself, and no second commit and deploy follows the map's.
const retriedLonger = slot => ({ ...slot, windowMinutes: DAYTIME_MAP_WINDOW_MINUTES });
const SCHEDULE_SLOTS = Object.freeze([
  { workflow: "consolidate-incidents.yml", hour: 7, minute: 37 },
  { workflow: "update-map.yml", hour: 6, minute: 17, inputs: { mode: "daily" } },
  { workflow: "daily-radnuc-background.yml", hour: 10, minute: 27 },
  retriedLonger({ workflow: "update-map.yml", hour: 12, minute: 17, inputs: { mode: "daily" } }),
  retriedLonger({ workflow: "update-map.yml", hour: 18, minute: 17, inputs: { mode: "daily" } }),
  { workflow: "daily-radnuc-background.yml", hour: 16, minute: 27 },
  { workflow: "sync-background-corpus.yml", hour: 20, minute: 47 },
  { workflow: "refresh-sanctions.yml", hour: 4, minute: 47 },
  { workflow: "refresh-sanctions.yml", hour: 9, minute: 47 },
  { workflow: "refresh-sanctions.yml", hour: 15, minute: 47 },
  { workflow: "refresh-sanctions.yml", hour: 17, minute: 47 },
  { workflow: "refresh-sanctions.yml", hour: 20, minute: 47 },
  { workflow: "refresh-sanctions.yml", hour: 22, minute: 47 }
]);

const slotExpression = slot => `${slot.minute} ${slot.hour} * * *`;
// The run list does not expose a dispatch's inputs; a workflow's run-name does.
const slotTitle = slot => `Slot ${slotExpression(slot)}`;
const slotClock = slot => `${String(slot.hour).padStart(2, "0")}:${String(slot.minute).padStart(2, "0")}`;

// Built on first use: this module loads on every cold start of a Worker that mostly
// answers requests, and an inert dispatcher never needs it.
let parisClock;
let parisDateClock;

function parisMinuteOfDay(ms) {
  parisClock ||= new Intl.DateTimeFormat("en-GB", {
    timeZone: SCHEDULE_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  const parts = Object.fromEntries(parisClock.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
}

// "2026-11-27 19:37", in the owner's emails only.
function parisDateTime(ms) {
  parisDateClock ||= new Intl.DateTimeFormat("en-CA", {
    timeZone: SCHEDULE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  const parts = Object.fromEntries(parisDateClock.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function dueSlots(ms) {
  const now = parisMinuteOfDay(ms);
  const minuteStart = Math.floor(ms / 60000) * 60000;
  return SCHEDULE_SLOTS.flatMap(slot => {
    const windowMinutes = slot.windowMinutes ?? DISPATCH_WINDOW_MINUTES;
    const elapsed = now - (slot.hour * 60 + slot.minute);
    if (elapsed < 0 || elapsed > windowMinutes) return [];
    // On the last tick no later one falls inside the window: a failure now loses the slot.
    return [{
      ...slot, startedAt: minuteStart - elapsed * 60000,
      late: elapsed > DISPATCH_WINDOW_MINUTES, lastTick: elapsed + TICK_MINUTES > windowMinutes
    }];
  });
}

// The status goes with the error, for the owner's alert.
function githubError(call, status) {
  return Object.assign(new Error(`${call} answered ${status}`), { status });
}

// The workflow's run list is read with no filter. During GitHub's Actions incident of
// 2 Dec 2026 the filtered list (event=workflow_dispatch, created>=) missed new runs for
// about an hour, while the plain list showed each one, pending ones included, within
// seconds. Reading the filtered list, the dispatcher started the 18:17 map slot 7 times
// and the 17:47 sanctions slot 3 times; queue: max would have run every copy. The plain
// list is newest first and each run weighs about 12 KB, so it is read 10 runs at a time
// and only back to the slot's start. Only per_page and page are sent: GitHub serves any of
// actor, branch, check_suite_id, created, event, head_sha or status from its search index.
const RUN_PAGE_SIZE = 10;
const RUN_PAGES = 3;
// GitHub stamps a dispatched run 35-37 s after the slot's minute (every slot since 26 Nov
// 2026); the margin absorbs a GitHub clock up to about 95 s behind Cloudflare's. The
// nearest earlier run of the same workflow is its previous slot, at least two hours
// before (refresh-sanctions 15:47 and 17:47), so the margin cannot reach it: slots of
// one workflow must stay more than a minute plus their window apart.
const CLOCK_MARGIN_MS = 60000;

async function slotAlreadyStarted(slot, headers, fetcher) {
  const since = slot.startedAt - CLOCK_MARGIN_MS;
  for (let page = 1; page <= RUN_PAGES; page++) {
    const query = new URLSearchParams({ per_page: String(RUN_PAGE_SIZE), page: String(page) });
    const url = `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/${slot.workflow}/runs?${query}`;
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw githubError("run list", response.status);
    const runs = (await response.json())?.workflow_runs;
    // An answer with no list says nothing about the slot: fail, never dispatch blind.
    if (!Array.isArray(runs)) throw new Error("the run list gave no workflow_runs");
    for (const run of runs) {
      const created = Date.parse(run?.created_at || "");
      if (!Number.isFinite(created)) continue;
      // Newest first: this run and every one after it came before the slot.
      if (created < since) return false;
      // In the first 29 minutes a cancelled run does not count, as it never did. The later
      // ticks of a long window are only for a dispatch that never reached GitHub: there any
      // run of the slot counts, so a run someone cancelled is not started again.
      if (run.event === "workflow_dispatch" && run.display_title === slotTitle(slot)
          && (slot.late || run.conclusion !== "cancelled")) return true;
    }
    if (runs.length < RUN_PAGE_SIZE) return false;
  }
  // More runs since the slot's minute than three pages hold, and none of them the slot's.
  return false;
}

async function dispatchSlot(slot, headers, fetcher) {
  const url = `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/${slot.workflow}/dispatches`;
  const response = await fetcher(url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: { ...slot.inputs, slot: slotExpression(slot) } }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw githubError("dispatch", response.status);
}

const errorName = error => /^\w{1,40}$/.test(String(error?.name)) ? error.name : "Error";

// Built from the call and its status, never from an error's message: no URL, header or
// token can reach the owner's mailbox through it.
function failureReason(call, error) {
  if (Number(error?.status)) return `${call} answered HTTP ${Number(error.status)}`;
  if (error?.name === "TimeoutError") return `${call} had no answer within ${REQUEST_TIMEOUT_MS / 1000} s`;
  return `${call} failed (${errorName(error)})`;
}

function lostSlotEmail(slot, reason, scheduledTime) {
  const time = slotClock(slot);
  return {
    subject: `CT Atlas alert: the ${time} Paris run of ${slot.workflow} may not have started`,
    text: [
      `The schedule dispatcher's last attempt at the ${time} Paris slot of ${slot.workflow} failed: ${reason}.`,
      "It will not try this slot again.",
      "",
      `Last attempt: ${parisDateTime(scheduledTime)} Paris.`,
      "",
      `A run titled "${slotTitle(slot)}" in GitHub Actions since ${time} means that an earlier attempt started it after all.`,
      "HTTP 401 or 403: the Worker secret GITHUB_DISPATCH_TOKEN no longer works.",
      "HTTP 404 or 422: the workflow file or its inputs changed.",
      "Any other answer, or none: GitHub is having trouble."
    ].join("\n")
  };
}

// Best effort: sendOwnerEmail gives up after 10 s, and a failure here is only logged.
async function emailOwner(env, { subject, text }, fetcher) {
  try {
    await sendOwnerEmail(env, subject, text, fetcher);
  } catch (error) {
    console.error(`Schedule dispatcher could not email the owner: ${errorName(error)}`);
  }
}

async function dispatchDueSlots(env, scheduledTime, fetcher) {
  const results = [];
  const lost = [];
  const token = String(env?.GITHUB_DISPATCH_TOKEN || "").trim();
  if (!token || env?.SCHEDULE_DISPATCH_ENABLED !== "true") return { results, lost };
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28"
  };
  for (const slot of dueSlots(scheduledTime)) {
    const name = `${slot.workflow} ${slotExpression(slot)}`;
    let call = "the run list";
    try {
      if (await slotAlreadyStarted(slot, headers, fetcher)) {
        results.push({ slot: name, outcome: "already_started" });
        continue;
      }
      call = "the dispatch";
      await dispatchSlot(slot, headers, fetcher);
      results.push({ slot: name, outcome: "dispatched" });
      console.log(`Schedule dispatcher started ${name}`);
    } catch (error) {
      const reason = failureReason(call, error);
      results.push({ slot: name, outcome: "failed", http_status: Number(error?.status) || null });
      console.error(`Schedule dispatcher could not start ${name}: ${reason}`);
      if (slot.lastTick) lost.push({ slot, reason });
    }
  }
  return { results, lost };
}

// The map slot whose publication this tick checks, or null. Only ticks at minute 7
// check, once an hour, and only the first of them once a slot is three hours old: each
// missed slot is reported once, and nothing is stored.
function mapSlotToCheck(ms) {
  if (new Date(ms).getUTCMinutes() !== 7) return null;
  const now = parisMinuteOfDay(ms);
  let newest = null;
  for (const slot of SCHEDULE_SLOTS) {
    if (slot.workflow !== "update-map.yml") continue;
    // Before 09:17 the newest slot three hours old is yesterday's 18:17.
    const since = (now - (slot.hour * 60 + slot.minute) + 1440) % 1440;
    if (since >= MAP_PUBLISH_GRACE_MINUTES && (!newest || since < newest.since)) newest = { slot, since };
  }
  if (!newest || newest.since >= MAP_PUBLISH_GRACE_MINUTES + 60) return null;
  return { ...newest.slot, startedAt: Math.floor(ms / 60000) * 60000 - newest.since * 60000 };
}

function missedMapEmail(slot, published, scheduledTime) {
  const time = slotClock(slot);
  return {
    subject: `CT Atlas alert: no map update since the ${time} Paris slot`,
    text: [
      `${SITE} has published no map update since the ${time} Paris slot, over ${MAP_PUBLISH_GRACE_MINUTES / 60} hours ago.`,
      "A normal run publishes within about two hours.",
      "",
      `Newest publication: ${parisDateTime(published)} Paris.`,
      `Checked: ${parisDateTime(scheduledTime)} Paris.`,
      "",
      `No run titled "${slotTitle(slot)}" in GitHub Actions: it never started. Look for an alert from the dispatcher, at the Worker secret GITHUB_DISPATCH_TOKEN, or at GitHub's status.`,
      "A red or still running one: the run itself failed or is stuck."
    ].join("\n")
  };
}

// It reads the site, not the dispatcher, so it also speaks up when the dispatcher is
// switched off or has lost its token, and when a run started but published nothing.
// Best effort: whatever fails here is only logged.
async function watchMapFreshness(env, scheduledTime, fetcher) {
  try {
    const slot = mapSlotToCheck(scheduledTime);
    if (!slot) return;
    // A URL of its own for the slot. Pages' CDN ignores the query, though, and can answer
    // with a copy cached before the last deploy (max-age=600), so a run that published
    // just before this check, hours after its slot, can still be reported missing.
    const response = await fetcher(`${SITE}/publication-manifest.json?watch=${slot.startedAt}`, {
      headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) throw new Error(`the manifest answered ${response.status}`);
    const map = (await response.json())?.files?.["events-map.json"] || {};
    const published = Date.parse(map.collection_status_finalized_at || map.last_updated || "");
    if (!Number.isFinite(published)) throw new Error("the manifest gives no publication time");
    if (published >= slot.startedAt) return;
    console.error(`Map freshness watch: no map update since the ${slotClock(slot)} Paris slot`);
    await emailOwner(env, missedMapEmail(slot, published, scheduledTime), fetcher);
  } catch (error) {
    console.error(`Map freshness watch failed: ${errorName(error)}: ${String(error?.message).slice(0, 120)}`);
  }
}

// Never logs the token, and a GitHub failure is retried on the next tick.
async function runScheduleDispatcher(env, scheduledTime, fetcher = fetch) {
  const { results, lost } = await dispatchDueSlots(env, scheduledTime, fetcher);
  // Only once every dispatch of this tick is done, so that neither the emails nor the
  // watch can hold one up.
  for (const { slot, reason } of lost) await emailOwner(env, lostSlotEmail(slot, reason, scheduledTime), fetcher);
  await watchMapFreshness(env, scheduledTime, fetcher);
  return results;
}

export { DISPATCH_CRON, SCHEDULE_SLOTS, dueSlots, parisMinuteOfDay, runScheduleDispatcher, slotExpression, slotTitle };
