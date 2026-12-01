const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");

const html=fs.readFileSync("index.html","utf8");

function timeButtons(){
  return [...html.matchAll(/<button\s+class="time-button( active)?"\s+data-days="(\d+)"\s*>/g)]
    .map(match=>({days:Number(match[2]),active:Boolean(match[1])}));
}

test("the map offers 24 hours, 7 days (default), 30 days and 4 months",()=>{
  const buttons=timeButtons();
  assert.deepEqual(buttons.map(button=>button.days),[1,7,30,120],"the map period buttons changed");
  const active=buttons.filter(button=>button.active);
  assert.equal(active.length,1,"exactly one period button must be active");
  assert.equal(active[0].days,7);
  // The Database period list offers the same four, and the Worker accepts them.
  const select=html.slice(html.indexOf('<select id="reportPeriod">'),html.indexOf("</select>",html.indexOf('<select id="reportPeriod">')));
  assert.deepEqual([...select.matchAll(/value="(\d+)"/g)].map(match=>Number(match[1])),[1,7,30,120]);
  const shared=fs.readFileSync("cloudflare-worker/shared.js","utf8");
  const allowed=shared.match(/const ALLOWED_PERIODS = new Set\(\[([^\]]*)\]\)/)[1].split(",").map(Number);
  for(const days of [1,7,30,120])assert.ok(allowed.includes(days),days+" days must be accepted by the Worker");
});

test("the initial selectedDays matches the active button, so the first render and the highlighted button agree",()=>{
  const match=html.match(/let selectedDays\s*=\s*(\d+);/);
  assert.ok(match,"selectedDays initialisation not found");
  const active=timeButtons().find(button=>button.active);
  assert.equal(Number(match[1]),active.days);
  assert.equal(Number(match[1]),7);
});

test("the fixed 30-day widgets (KPI, timeline) are untouched by the map period; the timeline counts attacks",()=>{
  assert.ok(html.includes("Attacks over time · 30 days"));
  assert.ok(!html.includes("Events over time"));
  assert.ok(html.includes('id="kpi30"'));
  assert.match(html,/for\s*\(\s*let offset = 29;\s*offset >= 0;/);
});

test("the CI pins agree with the new default so the deploy and smoke checks do not fail on it",()=>{
  const ui=fs.readFileSync(".github/workflows/deploy-current-ct-atlas-ui.yml","utf8");
  const smoke=fs.readFileSync(".github/workflows/live-smoke.yml","utf8");
  assert.ok(ui.includes("grep -q 'data-days=\"7\"' index.html"));
  assert.ok(ui.includes("grep -q 'let selectedDays = 7;' index.html"));
  assert.ok(ui.includes("grep -q '<option value=\"ALL\" selected>All events</option>' index.html"));
  assert.ok(!ui.includes("grep -q '    7;' index.html"));
  assert.ok(!ui.includes("OUR OFFICES"),"the offices button no longer exists");
  assert.ok(smoke.includes("MAP default is not 7 days"));
  assert.ok(html.includes("let selectedDays = 7;"),"the deploy grep needs this exact line");
});

test("the 120-day rolling retention: the collector prunes events older than RETENTION_DAYS at every save",()=>{
  const collector=fs.readFileSync("collector.py","utf8");
  assert.match(collector,/^RETENTION_DAYS = 120$/m);
  assert.match(collector,/def prune_old\(events, aged_out=None\):[\s\S]{0,700}timedelta\(\s*days=RETENTION_DAYS/);
  assert.match(collector,/events = prune_old\(\s*events,\s*aged_out,\s*\)/);
  // Aged-out events leave the map, not CT Atlas: they go to the background archive.
  assert.match(collector,/archive_aged_out_events\(aged_out\)/);
  const runtime=JSON.parse(fs.readFileSync("ct-atlas-runtime.json","utf8"));
  assert.equal(runtime.retention_days,120);
  // The stored database must respect the retention it was last pruned with (a stale file
  // would show accumulation): its own retention_days, which the collector writes at every
  // save. Until the first collection after the cut from 180 days that is still 180, and the
  // pull request's checks and the deploys of its merge run this test on that database.
  const db=JSON.parse(fs.readFileSync(require("./helpers/real-database.cjs").realDatabasePath(),"utf8"));
  assert.ok([120,180].includes(db.retention_days),"events.json says it keeps "+db.retention_days+" days");
  const oldest=db.events.map(event=>Date.parse(event.published)).filter(Number.isFinite).sort((a,b)=>a-b)[0];
  const slackDays=3; // updates run twice a day; allow for a missed run or two
  assert.ok(Date.now()-oldest<=(db.retention_days+slackDays)*86400000,"events.json holds data older than its retention window");
});

test("heat zones and the offices layer are always on (no toggles), and a missing heat plugin cannot break the map",()=>{
  assert.match(html,/let showHeat\s*=\s*true;/);
  assert.ok(!html.includes('id="heatToggle"'),"the heat toggle was removed: heat is always on");
  assert.ok(!html.includes('id="officesToggle"'),"the offices toggle was removed: offices are always shown");
  assert.match(html,/let showOfficeLocations\s*=\s*true;/);
  // Both the render guard and the start-up fallback must tolerate the CDN plugin not loading.
  assert.match(html,/showHeat\s*&&\s*typeof L\.heatLayer === "function"/);
  assert.match(html,/typeof L\.heatLayer !== "function"[\s\S]{0,200}showHeat\s*=\s*false;/);
  // The redundant EVENTS/markersToggle button was intentionally removed.
  // Marker rendering is still enabled with no user-facing switch.
  assert.ok(!html.includes('id="markersToggle"'));
  assert.match(html,/const showMarkers\s*=\s*true;/);
});

test("the live smoke test waits for GitHub Pages to publish the new map before validating it",()=>{
  // Pages and the smoke test start at the same push. Without this wait the strict node checks
  // below could read the OLD index.html and fail a perfectly good deploy.
  const smoke=fs.readFileSync(".github/workflows/live-smoke.yml","utf8");
  const loop=smoke.slice(smoke.indexOf("for attempt in {1..18}"),smoke.indexOf("Updated PDF assets did not become available"));
  assert.match(loop,/time-button active.*data-days="7"/,"the retry loop must wait for the 7-day default");
  assert.ok(loop.includes(`grep -q 'id="dataStateBadge"'`),"the retry loop must wait for the Published badge");
  assert.ok(loop.includes(`! grep -q 'id="attackTicker"`),"and until the old page with the attack list is gone");
});
