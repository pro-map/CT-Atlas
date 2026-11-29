// The silent failure of 5 Nov: the run left 2,616 of 4,194 recent candidates
// unreviewed, published 7 records against about 140, and the page said nothing. Its
// only trace was a 7.2 px date; the status card is hidden. After 3.5 days without
// data the 24H view read 'No attack reported in this period' and 0/0/0/0 under
// FULL DAY.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

const html=fs.readFileSync("index.html","utf8");

function extract(name){
  const start=html.indexOf(`function ${name}(`);
  assert.ok(start>=0,name);
  let depth=0,i=html.indexOf("{",start);
  for(;i<html.length;i++){
    if(html[i]==="{")depth++;
    else if(html[i]==="}"&&--depth===0)break;
  }
  return html.slice(start,i+1);
}

const statusBlock=html.slice(html.indexOf("// Update completeness is collection metadata"),html.indexOf("// Written in the header, which every width shows."));

// The live collection status of 5 Nov 23:10 UTC, trimmed to the fields in play.
const fiveNovember={
  status:"partial",run_started_at:"2026-11-05T22:40:38.730513+00:00",last_attempt_at:"2026-11-05T22:40:38.730513+00:00",
  published_at:"2026-11-05T23:10:25.362007+00:00",finalized_at:"2026-11-05T23:11:04.833230+00:00",
  recent:{candidates:4194,reviewed:1578,new_reviews:0,pending:2616},backlog:{pending:1612},maintenance:{pending:0},
  source:{errors:0,status:"complete"},geolocation:{status:"complete",pending:0,completed_unlocated:199,review_required:125},
  reasons:["transient_error","historical_budget","recent_pending","backlog_pending","category_pending","geolocation_review_required"],
  collect_outcome:"success"
};
// A normal run of the same shape: 800 reviewed, a queue left over.
const goodRun={...fiveNovember,recent:{candidates:2000,reviewed:1500,new_reviews:800,pending:500}};
const published=Date.parse(fiveNovember.published_at);
const hours=count=>published+count*3600000;

function statusContext(document={getElementById:()=>null}){
  const c=vm.createContext({document,Date,Number,Array,Set,Math,selectedDays:7});
  vm.runInContext(statusBlock+extract("formatTrendGeneratedAt"),c);
  return c;
}
const facts=status=>({collection_status:status,last_updated:status?.published_at});

test("the 5 Nov run reads as stalled even in a file with no health field",()=>{
  const c=statusContext();
  assert.equal(c.collectionHealth(fiveNovember),"stalled");
  const view=c.dataStateView(facts(fiveNovember),hours(0.5));
  assert.equal(view.level,"bad");
  assert.equal(view.text,"UPDATE STALLED");
  assert.match(view.detail,/Latest update partial/);
  assert.match(view.detail,/AI service temporarily unavailable/);
});

test("a normal run is not flagged: partial is the everyday state, and the backlog does not count",()=>{
  const c=statusContext();
  assert.equal(c.collectionHealth(goodRun),"ok");
  const view=c.dataStateView(facts(goodRun),hours(0.5));
  assert.equal(view.level,"ok");
  assert.equal(view.text,"UPDATE OK");
});

// As tools/finalize_daily_status.py writes it: state is healthy, degraded or starved.
const health=state=>({state,reasons:[],events_published_last_24h:140,events_published_median_14d:130,new_reviews:800,recent_pending:500,review_share:0.615});

test("the pipeline's health state wins, and a value it adds later is ignored",()=>{
  const c=statusContext();
  assert.equal(c.collectionHealth({...fiveNovember,health:health("healthy")}),"ok");
  assert.equal(c.collectionHealth({...goodRun,health:health("degraded")}),"behind");
  assert.equal(c.collectionHealth({...goodRun,health:health("starved")}),"stalled");
  assert.equal(c.collectionHealth({...goodRun,health:health("unheard-of")}),"ok","falls back to the counters");
  assert.equal(c.collectionHealth({...goodRun,health:{}}),"ok");
  assert.equal(c.dataStateView(facts({...goodRun,health:health("degraded")}),hours(0.5)).text,"UPDATE BEHIND");
  assert.equal(c.dataStateView(facts({...goodRun,health:health("starved")}),hours(0.5)).text,"UPDATE STALLED");
  assert.equal(c.dataStateView(facts({...fiveNovember,health:health("healthy")}),hours(0.5)).text,"UPDATE OK");
});

test("a failed collection says so, although the pipeline calls it starved too",()=>{
  const c=statusContext();
  assert.equal(c.dataStateView(facts({...goodRun,status:"failed",health:health("starved")}),hours(0.5)).text,"UPDATE FAILED");
});

test("a file without health or counters stays neutral, never green",()=>{
  const c=statusContext();
  assert.equal(c.collectionHealth(undefined),"");
  assert.equal(c.collectionHealth({status:"partial",recent:{candidates:50,reviewed:30,pending:20}}),"");
  assert.equal(c.collectionHealth({status:"failed"}),"failed");
  const partial=c.dataStateView(facts({status:"partial",published_at:fiveNovember.published_at,recent:{candidates:50,reviewed:30,pending:20},backlog:{pending:0}}),hours(0.5));
  assert.deepEqual([partial.level,partial.text],["neutral","UPDATE PARTIAL"]);
  const none=c.dataStateView({last_updated:fiveNovember.published_at},hours(0.5));
  assert.deepEqual([none.level,none.text],["neutral","STATUS NOT REPORTED"]);
  const nothing=c.dataStateView(null,hours(0.5));
  assert.deepEqual([nothing.level,nothing.text],["neutral","STATUS NOT REPORTED"]);
});

// The dispatcher's runs start at 06:17, 12:17 and 18:17 Paris and publish 42 to 126
// minutes later. Audit, 27 Nov: a missed 06:17 run read "UPDATE OK · 16 H OLD" all
// morning on the previous evening's data, and one missed run never left green. The late
// text leaves out the age: measured in Chrome, with it the badge took three lines at
// 1250 px and below, and the header grew by 9 px at 900 px.
const evening=Date.parse("2026-11-26T18:58:00+01:00");
const eveningRun={...goodRun,published_at:new Date(evening).toISOString()};
const shownAt=(status,time,updateTimes)=>(({level,text})=>[level,text])(
  statusContext().dataStateView(facts(status),Date.parse(time),7,updateTimes));
const eveningEnd=" · DATA TO 26 NOV, 18:58 PARIS";

test("a run that has published nothing 2.5 h after its slot is named, and two missed runs read as no update",()=>{
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T07:00:00+01:00"),["ok","UPDATE OK · 12 H OLD"+eveningEnd],"the night is a normal gap");
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T08:46:00+01:00"),["ok","UPDATE OK · 13 H OLD"+eveningEnd],"a slow 06:17 run is not late yet");
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T08:47:00+01:00"),["warn","UPDATE LATE · 06:17 RUN MISSING"+eveningEnd]);
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T13:30:00+01:00"),["warn","UPDATE LATE · 06:17 RUN MISSING"+eveningEnd],
    "no green spell while the 12:17 run is still running");
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T14:47:00+01:00"),["warn","UPDATE LATE · 12:17 RUN MISSING"+eveningEnd]);
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T14:58:00+01:00"),["warn","NO UPDATE FOR 20 H"+eveningEnd]);
  assert.deepEqual(shownAt(eveningRun,"2026-11-29T18:58:00+01:00"),["bad","NO UPDATE FOR 3 DAYS"+eveningEnd]);
  const slowMorning={...goodRun,published_at:"2026-11-27T08:20:00+01:00"};
  assert.deepEqual(shownAt(slowMorning,"2026-11-27T08:50:00+01:00"),["ok","UPDATE OK"],"published 2 h after its slot");
});

test("a failed, stalled or behind run still says so instead of naming the missing one",()=>{
  const at="2026-11-27T08:50:00+01:00";
  assert.deepEqual(shownAt({...eveningRun,status:"failed",health:health("starved")},at),["bad","UPDATE FAILED · 13 H OLD"+eveningEnd]);
  assert.deepEqual(shownAt({...fiveNovember,published_at:eveningRun.published_at},at),["bad","UPDATE STALLED · 13 H OLD"+eveningEnd]);
  assert.deepEqual(shownAt({...eveningRun,health:health("degraded")},at),["warn","UPDATE BEHIND · 13 H OLD"+eveningEnd]);
  assert.equal(statusContext().dataStateView(facts(fiveNovember),hours(84),7).text,"UPDATE STALLED · 3 DAYS OLD · DATA TO 06 NOV, 00:10 PARIS");
});

test("the slots come from ct-atlas-runtime.json once the page has read it, else the dispatcher's own",()=>{
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T08:47:00+01:00",["07:30","13:30"]),["ok","UPDATE OK · 13 H OLD"+eveningEnd]);
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T10:00:00+01:00",["13:30","07:30"]),["warn","UPDATE LATE · 07:30 RUN MISSING"+eveningEnd]);
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T08:47:00+01:00",["soon"]),["warn","UPDATE LATE · 06:17 RUN MISSING"+eveningEnd],"unusable: the fallback");
  const nodes=new Map([["dataStateBadge",{hidden:true,dataset:{}}]]);
  const c=statusContext({getElementById:id=>nodes.get(id)||null});
  c.Date=class extends Date { static now(){return Date.parse("2026-11-27T10:00:00+01:00");} };
  vm.runInContext("mapDataFacts = "+JSON.stringify(facts(eveningRun))+"; var ctAtlasRuntimeConfig = {update_times:['07:30','13:30']};",c);
  c.renderDataStateBadge();
  assert.match(nodes.get("dataStateBadge").textContent,/^UPDATE LATE · 07:30 RUN MISSING/);
});

test("a slot keeps its own day's offset, so the night the clocks go back reads no false alarm",()=>{
  // 25 Oct 2026: 03:00 summer time became 02:00. The 18:17 run of the 24th started at
  // 16:17 UTC; read on the next day's offset it would have started an hour later.
  const run={...goodRun,published_at:"2026-10-24T18:58:00+02:00"};
  assert.deepEqual(shownAt(run,"2026-10-25T05:00:00+01:00"),["ok","UPDATE OK · 11 H OLD · DATA TO 24 OCT, 18:58 PARIS"]);
  assert.deepEqual(shownAt(run,"2026-10-25T08:47:00+01:00"),["warn","UPDATE LATE · 06:17 RUN MISSING · DATA TO 24 OCT, 18:58 PARIS"]);
  const summer={...goodRun,published_at:"2026-07-14T18:58:00+02:00"};
  assert.deepEqual(shownAt(summer,"2026-07-15T08:46:00+02:00")[0],"ok");
  assert.deepEqual(shownAt(summer,"2026-07-15T08:47:00+02:00")[1],"UPDATE LATE · 06:17 RUN MISSING · DATA TO 14 JUL, 18:58 PARIS");
});

// Review, 28 Nov: a publication downloaded while a popup is open waits for it to close
// (applyPendingMapPublication). The badge read only the data on screen, so it named
// the run behind the waiting publication as missing, then "NO UPDATE FOR 20 H".
const morningRun={...goodRun,published_at:"2026-11-27T08:20:00+01:00"};
const waitingAt=(shown,newest,time,days=7)=>(({level,text,detail})=>({level,text,detail}))(
  statusContext().dataStateView(facts(shown),Date.parse(time),days,undefined,facts(newest)));

test("a run whose publication waits for a popup to close is neither late nor missing",()=>{
  assert.deepEqual(shownAt(eveningRun,"2026-11-27T08:50:00+01:00"),["warn","UPDATE LATE · 06:17 RUN MISSING"+eveningEnd],
    "nothing newer held: the run is missing");
  const waiting=waitingAt(eveningRun,morningRun,"2026-11-27T08:50:00+01:00");
  assert.deepEqual([waiting.level,waiting.text],["ok","UPDATE OK · 13 H OLD"+eveningEnd],"the age and the date are the screen's");
  assert.match(waiting.detail,/Published data: 27 Nov 2026, 08:20 Paris/);
  assert.match(waiting.detail,/The map shows this publication once the open popup, stack or selection is closed$/);
  const afternoonRun={...goodRun,published_at:"2026-11-27T13:30:00+01:00"};
  assert.deepEqual((({level,text})=>[level,text])(waitingAt(eveningRun,afternoonRun,"2026-11-27T15:00:00+01:00")),
    ["ok","UPDATE OK · 20 H OLD"+eveningEnd],"not NO UPDATE FOR 20 H: the 12:17 run published");
  const eveningAfter={...goodRun,published_at:"2026-11-27T19:00:00+01:00"};
  assert.equal(waitingAt(eveningRun,eveningAfter,"2026-11-27T20:00:00+01:00",1).text,
    "UPDATE OK · 25 H OLD · NO DATA SINCE 26 NOV, 18:58 PARIS","a period the screen no longer reaches still says so");
  const failed=waitingAt(eveningRun,{...morningRun,status:"failed",health:health("starved")},"2026-11-27T08:50:00+01:00");
  assert.deepEqual([failed.level,failed.text],["bad","UPDATE FAILED · 13 H OLD"+eveningEnd],"the waiting run's own state");
  assert.doesNotMatch(statusContext().dataStateView(facts(eveningRun),Date.parse("2026-11-27T08:50:00+01:00"),7).detail,/open popup/);
});

test("the badge counts the publication the page holds for an open popup",()=>{
  const nodes=new Map([["dataStateBadge",{hidden:true,dataset:{}}],["healthDataState",{textContent:""}]]);
  const c=statusContext({getElementById:id=>nodes.get(id)||null});
  c.Date=class extends Date { static now(){return Date.parse("2026-11-27T08:50:00+01:00");} };
  vm.runInContext("mapDataFacts = "+JSON.stringify(facts(eveningRun))+";",c);
  vm.runInContext("mapPublicationPending = "+JSON.stringify({collection_status:morningRun,last_updated:morningRun.published_at,events:[],recent_events:[]})+";",c);
  c.renderDataStateBadge();
  assert.equal(nodes.get("dataStateBadge").textContent,"UPDATE OK · 13 H OLD"+eveningEnd);
  assert.equal(nodes.get("dataStateBadge").dataset.state,"ok");
  assert.equal(nodes.get("healthDataState").textContent,"UPDATE OK · 13 H OLD"+eveningEnd);
  vm.runInContext("mapPublicationPending = null;",c);
  c.renderDataStateBadge();
  assert.equal(nodes.get("dataStateBadge").textContent,"UPDATE LATE · 06:17 RUN MISSING"+eveningEnd);
});

test("the badge says where the data ends as soon as it stops being current, on every period",()=>{
  const c=statusContext();
  assert.equal(c.dataStateView(facts(goodRun),hours(0.5),1).text,"UPDATE OK");
  for(const days of [1,7,30])assert.equal(c.dataStateView(facts(goodRun),hours(8),days).text,"UPDATE OK · 8 H OLD · DATA TO 06 NOV, 00:10 PARIS");
  const partial=c.dataStateView({collection_status:{status:"partial",published_at:fiveNovember.published_at,recent:{candidates:50,reviewed:30,pending:20},backlog:{pending:0}}},hours(8),7);
  assert.equal(partial.text,"UPDATE PARTIAL · 8 H OLD · DATA TO 06 NOV, 00:10 PARIS");
  assert.equal(c.dataStateView(null,hours(8),7).text,"STATUS NOT REPORTED","no date, nothing to say about it");
});

test("a period the data no longer reaches reads as no data, not as a quiet world",()=>{
  // Measured: 3.5 days after publication the 24H view read as a quiet world.
  const c=statusContext();
  assert.equal(c.dataStateView(facts(goodRun),hours(84),1).text,"NO UPDATE FOR 3 DAYS · NO DATA SINCE 06 NOV, 00:10 PARIS");
  assert.equal(c.dataStateView(facts(goodRun),hours(84),7).text,"NO UPDATE FOR 3 DAYS · DATA TO 06 NOV, 00:10 PARIS","the data still reaches into 7 days");
  assert.equal(c.dataStateView(facts(goodRun),hours(23.9),1).text,"NO UPDATE FOR 23 H · DATA TO 06 NOV, 00:10 PARIS");
  assert.equal(c.dataStateView(facts(goodRun),hours(24.1),1).text,"NO UPDATE FOR 24 H · NO DATA SINCE 06 NOV, 00:10 PARIS");
  assert.equal(c.dataStateView(facts(fiveNovember),hours(84),1).text,"UPDATE STALLED · 3 DAYS OLD · NO DATA SINCE 06 NOV, 00:10 PARIS");
});

test("the badge reads the period the map is showing",()=>{
  const nodes=new Map([["dataStateBadge",{hidden:true,dataset:{}}]]);
  const c=statusContext({getElementById:id=>nodes.get(id)||null});
  c.Date=class extends Date { static now(){return hours(84);} };
  vm.runInContext("mapDataFacts = "+JSON.stringify(facts(goodRun))+"; selectedDays = 1;",c);
  c.renderDataStateBadge();
  assert.match(nodes.get("dataStateBadge").textContent,/NO DATA SINCE/);
  vm.runInContext("selectedDays = 7;",c);
  c.renderDataStateBadge();
  assert.match(nodes.get("dataStateBadge").textContent,/ DATA TO /);
});

test("age is taken from the collection, not from a repair that moved last_updated",()=>{
  const c=statusContext();
  assert.equal(c.dataPublishedTime({collection_status:{published_at:fiveNovember.published_at},last_updated:"2026-11-07T00:00:00Z"}),published);
  assert.equal(c.dataPublishedTime({last_updated:fiveNovember.published_at}),published);
  assert.equal(c.dataPublishedTime({}),null);
  assert.equal(c.dataPublishedTime(null),null);
});

test("a repair moves neither the badge nor the age: 6 Nov read DATA TO 20:42 for a collection of 18:39",()=>{
  const collection=Date.parse("2026-11-06T17:39:56Z"),repair="2026-11-06T19:42:31.840026+00:00";
  const collected={collection_status:{...goodRun,published_at:new Date(collection).toISOString()},last_updated:new Date(collection).toISOString()};
  // As tools/repair_map_evidence.py writes it: a new version, the collection's date untouched.
  const repaired={last_updated:repair,collection_status:{...collected.collection_status,
    data_maintenance:{kind:"reviewed_map_evidence_repair",applied_at:repair,changed_records:7,removed_records:0,new_records:0,ai_calls:0}}};
  const c=statusContext();
  const shown=(document,now)=>(({level,text,detail})=>({level,text,detail}))(c.dataStateView(document,now,1));
  // On the 06:17, 12:17 and 18:17 Paris schedule.
  for(const [time,text] of [["2026-11-06T21:39:56+01:00","UPDATE OK · 3 H OLD · DATA TO 06 NOV, 18:39 PARIS"],
    ["2026-11-07T08:46:00+01:00","UPDATE OK · 14 H OLD · DATA TO 06 NOV, 18:39 PARIS"],
    ["2026-11-07T08:47:00+01:00","UPDATE LATE · 06:17 RUN MISSING · DATA TO 06 NOV, 18:39 PARIS"],
    ["2026-11-07T14:39:56+01:00","NO UPDATE FOR 20 H · DATA TO 06 NOV, 18:39 PARIS"],
    ["2026-11-07T19:39:56+01:00","NO UPDATE FOR 25 H · NO DATA SINCE 06 NOV, 18:39 PARIS"]]){
    const now=Date.parse(time);
    assert.equal(shown(repaired,now).text,text);
    assert.deepEqual(shown(repaired,now),shown(collected,now));
  }
  assert.equal(c.dataPublishedTime(repaired),collection,"the header date, the 24H window and the period dashes all read this");
  assert.equal(c.collectionStatusView(repaired).published,"06 Nov 2026, 18:39 Paris");
});

test("the badge is real text on the page, next to the Published date, and reaches the Health panel",()=>{
  const nodes=new Map([["dataStateBadge",{hidden:true,dataset:{}}],["healthDataState",{textContent:""}]]);
  const c=statusContext({getElementById:id=>nodes.get(id)||null});
  vm.runInContext("mapDataFacts = "+JSON.stringify(facts(fiveNovember)),c);
  c.renderDataStateBadge();
  const badge=nodes.get("dataStateBadge");
  assert.equal(badge.hidden,false);
  assert.equal(badge.dataset.state,"bad");
  assert.match(badge.textContent,/^UPDATE STALLED/);
  assert.equal(nodes.get("healthDataState").textContent,badge.textContent);
  assert.ok(html.indexOf('id="lastUpdated"')<html.indexOf('id="dataStateBadge"'));
  assert.ok(html.indexOf('id="dataStateBadge"')<html.indexOf('id="sessionCheckNote"'));
  assert.doesNotMatch(html.slice(html.indexOf("#dataStateBadge {"),html.indexOf("#dataStateBadge[hidden]")),/display: none/);
});

test("the Health panel names the models the map runs use, as update-map.yml sets them",()=>{
  // Audit, 27 Nov: it said Gemini 3.6 Flash for the geolocation rescue, which is set to
  // 3.8 Flash and paused until the project's billing is checked.
  const workflow=fs.readFileSync(".github/workflows/update-map.yml","utf8");
  const env=name=>{const found=workflow.match(new RegExp("^\\s+"+name+': "([^"]+)"',"m"));assert.ok(found,name);return found[1];};
  const model=name=>env(name).replace(/^gemini-([\d.]+)-flash-lite$/,"$1 Flash-Lite").replace(/^gemini-([\d.]+)-flash$/,"$1 Flash");
  const row=label=>{const found=html.match(new RegExp("<span>"+label+"</span><strong[^>]*>([^<]+)</strong>"));assert.ok(found,label);return found[1];};
  assert.equal(row("Article selection"),"Gemini "+model("AI_SELECTION_MODEL")+" · overflow "+model("AI_SELECTION_OVERFLOW_MODEL"));
  assert.equal(row("Geolocation primary"),"Gemini "+model("GEMINI_GEO_MODEL")+" · fallback "+model("GEMINI_GEO_FALLBACK_MODEL"));
  assert.equal(row("Geolocation rescue"),"Gemini "+model("GEMINI_RESCUE_MODELS")+(env("GEMINI_RESCUE_BILLING_VERIFIED")==="true"?"":" · paused"));
});

test("the badge's two lines fit the header, so its text costs the map no height",()=>{
  // Measured at 1000-1920 px: at 118 px wide it took three lines and the header grew by 16.
  const css=html.replace(/\r\n/g,"\n");
  assert.match(css,/#updated \{\n    order: 3 !important;\n    flex-basis: 172px !important;/);
  assert.match(css,/@media \(max-width: 1250px\) \{[\s\S]{0,400}#updated \{\n        flex-basis: 160px !important;/);
});

test("the header casualty counter stays removed",()=>{
  // Removed on 17 Nov at the owner's request: read from article text, it gave
  // 3 killed for 15 Nov while that day's records described dozens of deaths.
  assert.doesNotMatch(html,/headerCasualties24|updateHeaderCasualties24|extractStrict24h/);
});

test("the 24h button says where the data ends, and a period it no longer reaches shows a dash",()=>{
  assert.match(extract("updateFacetCounts"),/Rolling 24 hours from now; the data ends/);
  assert.match(extract("updateFacetCounts"),/count === 0 && mapDataOlderThan\(days\)\s*\?\s*"—"/);
});

test("the badge follows the data age on the minute tick and the period on every redraw",()=>{
  assert.match(extract("refreshTimeSensitiveDashboard"),/renderDataStateBadge\(\);/);
  assert.match(extract("refreshDashboard"),/renderDataStateBadge\(\);/);
});

function briefContext(brief){
  const nodes=new Map();
  const node=id=>{if(!nodes.has(id))nodes.set(id,{textContent:""});return nodes.get(id);};
  const c=vm.createContext({document:{getElementById:node},Date,Number,trendSummaryData:brief,SITUATION_BRIEF_LOW_EVENTS:30});
  vm.runInContext(extract("formatTrendGeneratedAt")+extract("situationBriefTitle")+extract("renderHeaderSituationBrief"),c);
  c.renderHeaderSituationBrief();
  return {title:node("headerSituationTitle").textContent,text:node("headerSituationText").textContent};
}

test("the brief carries its date, and says when it rests on few events (8 instead of about 80 on 5 Nov)",()=>{
  const ok=briefContext({status:"ok",overview:"Recent developments include...",generated_at:"2026-11-05T23:09:58Z",candidate_events:80});
  assert.equal(ok.title,"SITUATION 24H · AS OF 06 NOV, 00:09 PARIS");
  assert.equal(ok.text,"Recent developments include...");
  const thin=briefContext({status:"ok",overview:"Recent developments include...",generated_at:"2026-11-05T23:09:58Z",candidate_events:8});
  assert.equal(thin.title,"SITUATION 24H · AS OF 06 NOV, 00:09 PARIS · ONLY 8 EVENTS REVIEWED");
});

test("a failed brief promises nothing the page cannot show, and an empty one is no all-clear",()=>{
  const fallback=briefContext({status:"fallback",overview:"AI trend synthesis was unavailable for this update. The highest-relevance CT events reported or updated in the last 24 hours are shown below without additional analytical synthesis.",
    generated_at:"2026-11-05T18:00:00Z",candidate_events:40});
  assert.doesNotMatch(fallback.text,/shown below/);
  assert.match(fallback.text,/AI brief was unavailable/);
  const empty=briefContext({status:"ok",overview:"No significant CT developments were available for the 24-hour trend brief at the time of this update.",
    generated_at:"2026-11-05T18:00:00Z",candidate_events:0});
  assert.doesNotMatch(empty.text,/No significant/);
  assert.match(empty.text,/does not mean that nothing happened/);
  assert.equal(briefContext(null).title,"SITUATION 24H");
});
