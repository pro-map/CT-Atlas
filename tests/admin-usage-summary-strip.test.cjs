// Completes a feature that was clearly designed but never wired up: usage-admin.css already
// shipped a #adminUsageSummary grid (4 .admin-usage-metric boxes) with no HTML using it, and an
// old local build of usage-admin.js (_pages_mirror/, not in git) shows how it was meant to be
// populated. This restores it at the top of the admin usage panel -- above the tables, right
// under the TODAY/7 DAYS/30 DAYS/ALL TIME period bar -- so the admin can see active-user and
// activity counts for whichever period is selected without scrolling to the tables.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");

const client=fs.readFileSync("usage-admin.js","utf8");
const css=fs.readFileSync("usage-admin.css","utf8");

test("the summary strip sits between the period bar and the status line, with the 4 designed metrics",()=>{
  const periodsEnd=client.indexOf('data-period="all">ALL TIME</button>');
  const summaryStart=client.indexOf('id="adminUsageSummary"');
  const statusStart=client.indexOf('id="adminUsageStatus"');
  assert.ok(periodsEnd!==-1&&summaryStart!==-1&&statusStart!==-1,"missing one of the three anchor elements");
  assert.ok(periodsEnd<summaryStart,"the summary strip must come after the period buttons");
  assert.ok(summaryStart<statusStart,"the summary strip must come before the status line (i.e. above the tables)");

  const block=client.slice(summaryStart,statusStart);
  for(const [id,label] of [
    ["adminActiveUsers","ACTIVE USERS"],
    ["adminSearches","SEARCHES"],
    ["adminReportRequests","REPORT REQUESTS"],
    ["adminAiReports","AI REPORTS"]
  ]){
    assert.ok(block.includes('<span>'+label+'</span>'),"missing label "+label);
    assert.ok(block.includes('id="'+id+'"'),"missing metric element "+id);
  }
});

test("loadAdmin populates all 4 metrics from usagePayload.summary for the currently selected period",()=>{
  const fnStart=client.indexOf("async function loadAdmin");
  assert.ok(fnStart!==-1);
  const fnBody=client.slice(fnStart,client.indexOf("\ndocument.addEventListener",fnStart));
  assert.ok(fnBody.includes("usagePayload.summary"));
  for(const [id,field] of [
    ["adminActiveUsers","active_users"],
    ["adminSearches","searches"],
    ["adminReportRequests","report_requests"],
    ["adminAiReports","reports_generated"]
  ]){
    assert.ok(fnBody.includes('setMetric("'+id+'",summary.'+field+')'),"missing wiring for "+id+" <- summary."+field);
  }
  // Regression guard: on a failed fetch, stale numbers from a previous period must not linger.
  assert.ok(/catch\(error\)\{[\s\S]*adminActiveUsers[\s\S]*\}/.test(fnBody),"the error path must reset the summary metrics, not leave a previous period's numbers on screen");
});

// The AI ALLOWANCE block (the shared daily Gemini cap, admin included) comes right under the strip.
// tests/admin-ai-allowance.test.cjs checks what it shows.
test("the AI ALLOWANCE block follows the summary strip, outside it, right before the status line",()=>{
  const element='<div id="adminAiAllowance" hidden></div>';
  const summary=client.indexOf('<div id="adminUsageSummary"');
  const allowance=client.indexOf(element);
  const status=client.indexOf('<div id="adminUsageStatus"');
  assert.ok(summary!==-1&&allowance!==-1&&status!==-1,"missing one of the three elements");
  assert.ok(summary<allowance&&allowance<status,"the block sits between the summary strip and the status line");
  // Every div the strip opens is closed before the block starts: it follows the strip, not inside it.
  const strip=client.slice(summary,allowance);
  assert.equal((strip.match(/<div\b/g)||[]).length,(strip.match(/<\/div>/g)||[]).length);
  assert.doesNotMatch(client.slice(allowance+element.length,status),/</,"nothing between the block and the status line");
  assert.ok(css.includes("#adminAiAllowance[hidden]{display:none}"),"hidden until there is something to show");
});

test("loadAdmin renders usagePayload.gemini_budget with the summary and clears it when a load fails",()=>{
  const fnStart=client.indexOf("async function loadAdmin");
  const fnBody=client.slice(fnStart,client.indexOf("\ndocument.addEventListener",fnStart));
  const success=fnBody.slice(fnBody.indexOf("const summary=usagePayload.summary"),fnBody.indexOf("}catch(error){"));
  assert.ok(success.includes("renderAiAllowance(usagePayload.gemini_budget);"),"the block is rendered from /usage-stats");
  const failure=fnBody.slice(fnBody.indexOf("}catch(error){"));
  assert.ok(failure.includes("renderAiAllowance(null);"),"a failed load must not leave an earlier day's allowance on screen");
  const signedOut=fnBody.slice(0,fnBody.indexOf("const request=++adminLoadRequest;"));
  assert.ok(signedOut.includes("renderAiAllowance(null);"),"nor does a signed-out panel");
});

test("usage-admin.css already ships the 4-column summary grid this strip relies on",()=>{
  assert.ok(css.includes("#adminUsageSummary{display:grid"));
  assert.ok(css.includes(".admin-usage-metric{"));
});
