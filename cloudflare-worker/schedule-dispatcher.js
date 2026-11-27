import { sendOwnerEmail } from "./feedback.js";

// Starts CT Atlas's timed workflows on time through the GitHub API. GitHub's own
// `schedule` trigger started them 4-10 hours late in November 2026 and skipped the
// 23 Nov morning map update; Cloudflare's cron does not.
//
// SCHEDULE_SLOTS is the only timetable: the workflows below have no `schedule:`
// trigger of their own, or every slot would run twice. Inert unless BOTH are
// present: the secret GITHUB_DISPATCH_TOKEN (a fine-grained token limited to
// Actions: read and write on this repository) and the variable
// SCHEDULE_DISPATCH_ENABLED="true". Without them no timed run starts at all; the
// live smoke test then fails once the map is 26 hours old. Stateless: GitHub's run
// list is the record of what has started, read before each dispatch.
const GITHUB_REPOSITORY = "pro-map/CT-Atlas";
const SCHEDULE_TIME_ZONE = "Europe/Paris";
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
// A GitHub outage of up to 80 minutes no longer costs the 12:17 or 18:17 update. The
// 06:17 slot keeps the usual window: a run started any later could still be spending
// its third when the quota day ends (08:00 Paris for a few weeks around the clock
// changes), and the next day's 06:17 run would find that third gone.
// RadNuc runs at 10:27 and 16:27, so both spend its 40 calls in one quota day. The
// 16:27 run, even from its last attempt and with its 30-minute limit, has committed
// before the 18:17 map run checks out main: the map then publishes RadNuc's new row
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
    return [{ ...slot, startedAt: minuteStart - elapsed * 60000, lastTick: elapsed + TICK_MINUTES > windowMinutes }];
  });
}

// The status goes with the error, for the owner's alert.
function githubError(call, status) {
  return Object.assign(new Error(`${call} answered ${status}`), { status });
}

async function slotAlreadyStarted(slot, headers, fetcher) {
  const since = new Date(slot.startedAt).toISOString().replace(".000Z", "Z");
  const query = new URLSearchParams({ event: "workflow_dispatch", per_page: "100", created: `>=${since}` });
  const url = `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/${slot.workflow}/runs?${query}`;
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw githubError("run list", response.status);
  const payload = await response.json();
  return (payload.workflow_runs || []).some(run => run.display_title === slotTitle(slot) && run.conclusion !== "cancelled");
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
    "User-Agent": "CT-Atlas-Schedule-Dispatcher/1.0",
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

// Never logs the token, and a GitHub failure is retried on the next tick.
async function runScheduleDispatcher(env, scheduledTime, fetcher = fetch) {
  const { results, lost } = await dispatchDueSlots(env, scheduledTime, fetcher);
  // Only once every dispatch of this tick is done, so that no email can hold one up.
  for (const { slot, reason } of lost) await emailOwner(env, lostSlotEmail(slot, reason, scheduledTime), fetcher);
  return results;
}

export { DISPATCH_CRON, SCHEDULE_SLOTS, dueSlots, parisMinuteOfDay, runScheduleDispatcher, slotExpression, slotTitle };
