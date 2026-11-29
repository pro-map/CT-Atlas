// The attacks-only map and the Database panel: the map loads events-map.json
// (falling back to events-lite.json filtered with the same rule), keeps the
// header and Key Developments working from recent_events, and the Database
// panel lists every category: the page runs the Worker's database-query.js on
// events-lite.json and asks /database-events only for RadNuc background articles.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const html=fs.readFileSync('index.html','utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
const strip=source=>source.replace(/^import[\s\S]*?from "\.\/[^"]+";\s*/gm,'').replace(/export\s*\{[\s\S]*?\};?\s*$/,'');

function extract(name){
  const start=html.indexOf(`function ${name}(`);
  assert.ok(start>=0,`${name} not found`);
  let depth=0,i=html.indexOf('{',start);
  for(;i<html.length;i++){
    if(html[i]==='{')depth++;
    else if(html[i]==='}'&&--depth===0)break;
  }
  return html.slice(start,i+1);
}

// The page's code from start to the end of its first {} block, for handlers
// that are not named functions.
function block(start){
  assert.ok(start>=0,'code not found');
  let depth=0,i=html.indexOf('{',start);
  for(;i<html.length;i++){
    if(html[i]==='{')depth++;
    else if(html[i]==='}'&&--depth===0)break;
  }
  return html.slice(start,i+1);
}

const retirementRuleSource=extract('isJudicialCategory')+extract('isRetiredJudicialEvent');
const categoryRuleSource=retirementRuleSource+
  html.slice(html.indexOf('const CATEGORY_ALIASES'),html.indexOf('function normalizeCategoryName('))+
  extract('normalizeCategoryName')+extract('eventLooksLikeMaritimePiracy')+extract('eventCategories');
const retirementDataSource=categoryRuleSource+extract('normalizeActiveEvent')+
  extract('eventMatchKey')+extract('removeRetiredJudicialData');

const attackRule=vm.createContext({});
vm.runInContext(retirementRuleSource+extract('isMapAttackEvent'),attackRule);

test('the map and attack_points.py use the same attack rule',()=>{
  const cases=[
    [{primary_event_type:'ATTACK',is_attack:true},true],
    [{primary_event_type:'ATTACK',is_attack:true,attack_update:true},false],
    [{primary_event_type:'DISRUPTED_PLOT',attack_update:true},false],
    [{categories:['Attacks'],attack_update:true},false],
    [{primary_event_type:'ATTACK',is_attack:true,attack_update:false},true],
    [{primary_event_type:'ATTACK',is_attack:true,reported_status:'HOAX'},false],
    [{primary_event_type:'DISRUPTED_PLOT',reported_status:' hoax '},false],
    [{primary_event_type:'ATTEMPTED_ATTACK',reported_status:'THREAT'},true],
    [{primary_event_type:'ATTACK',is_attack:false},false],
    [{primary_event_type:'attack',is_attack:true},true],
    [{primary_event_type:'ATTEMPTED_ATTACK'},true],
    [{primary_event_type:'DISRUPTED_PLOT',category:'Counter Terrorism Action'},true],
    [{primary_event_type:'ARREST',category:'Attacks'},false],
    [{primary_event_type:'PIRACY',category:'Maritime Piracy'},false],
    [{categories:['Attacks','Weapons']},true],
    [{category:'Arrests'},false],
  ];
  for(const [event,expected] of cases){
    assert.equal(attackRule.isMapAttackEvent(event),expected,JSON.stringify(event));
  }
  const python=fs.readFileSync('attack_points.py','utf8');
  assert.match(python,/MAP_TYPES = \("ATTACK", "ATTEMPTED_ATTACK", "DISRUPTED_PLOT"\)/);
  assert.match(python,/return event\.get\("is_attack"\) is True/);
  assert.match(python,/return "Attacks" in event_categories\(event\)/);
  assert.match(python,/return event\.get\("attack_update"\) is not True and is_attack_record\(event\)/);
});

async function runLoader(responses){
  const c=vm.createContext({
    window:{},Date,Number,Array,AbortController,setTimeout,clearTimeout,
    fetch:async url=>{
      const body=responses[url];
      if(body===undefined)return {ok:false,status:404,json:async()=>{throw new Error('404');}};
      return {ok:true,status:200,json:async()=>body};
    }
  });
  vm.runInContext(retirementDataSource+extract('isMapAttackEvent')+'const MAP_DOWNLOAD_STALL_MS = 30000;'+extract('guardMapDownload')+extract('loadEventsDatabase')+'const MAP_RECENT_EVENT_DAYS = 181;'+extract('readMapSnapshotResponse')+extract('loadMapDatabase'),c);
  const data=await vm.runInContext('loadMapDatabase()',c);
  return {data:plain(data),source:c.window.eventsDataSource};
}

test('the map reads events-map.json when it is published',async()=>{
  const mapFile={events:[{id:'a'}],recent_events:[],map:{recent_events_days:181},database_summary:{total_events:9},trend_summary:{overview:'x'}};
  const {data,source}=await runLoader({'events-map.json':mapFile});
  assert.equal(source,'events-map.json');
  assert.deepEqual(data,mapFile);
});

test('without events-map.json the map filters events-lite.json with the same rule',async()=>{
  const now=new Date().toISOString();
  const lite={
    trend_summary:{overview:'whole database',developments:[{event_id:'cited-old-operation'}]},
    events:[
      {id:'attack',primary_event_type:'ATTACK',is_attack:true,published:now,category:'Attacks'},
      {id:'unlocated-attack',primary_event_type:'ATTACK',is_attack:true,published:now,excluded_from_map:true},
      {id:'arrest',primary_event_type:'ARREST',published:now,category:'Arrests'},
      {id:'arrest20',primary_event_type:'ARREST',published:new Date(Date.now()-20*86400000).toISOString(),category:'Arrests'},
      {id:'old-arrest',primary_event_type:'ARREST',published:'2020-01-01T00:00:00Z',category:'Arrests'},
      {id:'cited-old-operation',primary_event_type:'CT_OPERATION',published:'2020-01-01T00:00:00Z',category:'Counter Terrorism Action'},
    ]
  };
  const {data,source}=await runLoader({'events-map.json':{events:[],recent_events:[],map:{recent_events_days:8}},'events-lite.json':lite});
  assert.equal(source,'events-lite.json');
  // Unlocated attacks stay (never drawn, but in the header counts),
  // like tools/build_events_map.py.
  assert.deepEqual(data.events.map(e=>e.id),['attack','unlocated-attack']);
  assert.deepEqual(data.recent_events.map(e=>e.id),['arrest','arrest20','cited-old-operation']);
  assert.equal(data.database_summary.total_events,5);
  assert.equal(data.trend_summary.overview,'whole database');
});

test('the lite fallback honours the stamped follow-ups; the full events.json fallback keeps every record',async()=>{
  const now=new Date().toISOString();
  const attack={primary_event_type:'ATTACK',is_attack:true,published:now,category:'Attacks',incident_id:'inc-1'};
  const records=[{id:'point',...attack,update_type:'INITIAL'},{id:'follow-up',...attack,update_type:'FOLLOW_UP',attack_update:true}];
  const {data,source}=await runLoader({'events-lite.json':{events:records}});
  assert.equal(source,'events-lite.json');
  assert.deepEqual(data.events.map(e=>e.id),['point']);
  assert.deepEqual(data.recent_events.map(e=>e.id),['follow-up']);
  assert.equal(data.database_summary.total_events,2,'the Database totals stay record-based');
  const full=await runLoader({'events.json':{events:records.map(({attack_update,...record})=>record)}});
  assert.equal(full.source,'events.json');
  assert.deepEqual(full.data.events.map(e=>e.id),['point','follow-up']);
});

test('the start-up chain uses the map loader and gives every event a unique key',()=>{
  assert.match(html,/loadMapDatabase\(\)\s*\.then\(/);
  assert.equal((html.match(/fetch\("events-map\.json",/g)||[]).length,1);
  assert.match(html,/usedKeys\.has\(base\)\s*\?\s*base \+ "#" \+ index/);
});

test('with no category or group checkboxes on the page, no map event is filtered out',()=>{
  const c=vm.createContext({document:{querySelectorAll:()=>[],querySelector:()=>null}});
  vm.runInContext(
    html.slice(html.indexOf('const MAP_ALL_CATEGORIES'),html.indexOf('function selectedCategories('))+
    retirementRuleSource+extract('selectedCategories')+extract('categoryMatches')+
    'const UNSPECIFIED_GROUP_LABEL = "Unspecified / no named group";'+
    extract('eventActorGroup')+extract('selectedGroups')+extract('groupMatches')+
    'function eventCategories(e){ return e.categories || []; }',c);
  const oddEvent={categories:['Something new'],actor_group:''};
  assert.equal(vm.runInContext('categoryMatches',c)(oddEvent),true);
  assert.equal(vm.runInContext('groupMatches',c)(oddEvent),true);
  assert.equal(vm.runInContext('groupMatches',c)(oddEvent,null),true);
});

test('the removed map controls are gone and nothing references them any more',()=>{
  for(const id of ['searchInput','heatToggle','officesToggle','selectAll','clearAll','selectAllGroups','clearAllGroups','groupFilterList',
    'keyDevelopmentsButton','trendSummaryPanel','trendSummaryClose','mapScopeNote','mapScopeDatabase']){
    assert.ok(!html.includes(`id="${id}"`),`${id} markup is still there`);
    assert.ok(!new RegExp(`getElementById\\(\\s*"${id}"`).test(html),`${id} is still looked up`);
  }
  assert.ok(!html.includes('class="category-filter"'));
  for(const name of ['openTrendSummary','closeTrendSummary','renderTrendSummaryPanel','openTrendDevelopmentEvent','renderDatabaseScopeNote']){
    assert.ok(!new RegExp(`\\b${name}\\b`).test(html),`${name} is still referenced`);
  }
  assert.ok(!html.includes('VIEW KEY DEVELOPMENTS'));
  assert.ok(!html.includes('map-scope-note'));
});

// A constant of the page, evaluated from its source.
const pageConstant=name=>{
  const declaration=new RegExp(`const ${name} = ([^;]+);`).exec(html);
  assert.ok(declaration,`${name} not found`);
  return vm.runInNewContext(declaration[1]);
};
const ARCHIVE_REFRESH_MS=pageConstant('DATABASE_ARCHIVE_REFRESH_MS');
const ARCHIVE_RETRY_MS=pageConstant('DATABASE_ARCHIVE_RETRY_MS');
const ARCHIVE_EARLY_MS=pageConstant('DATABASE_ARCHIVE_EARLY_MS');

// requestMs: how long each request takes on the test clock. tick(): the page's minute
// tick, which makes the non-forced calls, on the whole minute however long the
// requests took.
function archiveCounter(fetch,{requestMs=0}={}){
  const node={textContent:'',hidden:true};
  let now=100000,ticked=now;
  const c=vm.createContext({
    document:{getElementById:id=>id==='databaseTotalCount'?node:null},
    Date:{now:()=>now},
    REPORT_GENERATOR_API_BASE:'https://worker',
    databaseEventTotal:4388,databaseArchiveTotal:null,databaseArchiveByKind:{},
    databaseArchiveLoadedAt:0,databaseArchiveFailures:0,databaseArchivePromise:null,
    DATABASE_ARCHIVE_REFRESH_MS:ARCHIVE_REFRESH_MS,DATABASE_ARCHIVE_RETRY_MS:ARCHIVE_RETRY_MS,
    DATABASE_ARCHIVE_EARLY_MS:ARCHIVE_EARLY_MS,
    fetch:(...args)=>{now+=requestMs;return fetch(...args);}
  });
  vm.runInContext(extract('databaseArchiveHoldMs')+extract('refreshDatabaseArchiveTotal')+extract('renderDatabaseTotal'),c);
  const tick=()=>{ticked+=60*1000;now=ticked;return c.refreshDatabaseArchiveTotal();};
  return {c,node,advance:ms=>{now+=ms;},tick};
}

const archiveResponse=(total,radnuc=0)=>({ok:true,json:async()=>({background_corpus:{available:true,total,by_kind:{radnuc_background:radnuc}}})});

test('the DATABASE total includes the archive and explains RadNuc background without adding incidents',async()=>{
  assert.match(html,/Database <span id="databaseTotalCount" class="database-total" hidden><\/span>/);
  const {c,node}=archiveCounter(async()=>archiveResponse(8958,17));
  c.renderDatabaseTotal();
  assert.equal(node.hidden,true,'nothing shown before the archive size is known');
  await c.databaseArchivePromise;
  assert.equal(node.textContent,(4388+8958).toLocaleString('en-GB'));
  assert.equal(node.hidden,false);
  assert.match(node.title,/including 17 RadNuc background articles/);
  assert.match(node.title,/excluded from map incident counts/);
  assert.equal(c.databaseEventTotal,4388);
  assert.match(html,/databaseEventTotal =\s*Number\(data\.map\?\.source_event_count\)/);
});

test('an open page refreshes an independent archive addition after the freshness interval',async()=>{
  let total=8941,calls=0;
  const {c,node,advance}=archiveCounter(async(url,options)=>{
    calls++;
    assert.equal(url,'https://worker/database-stats');
    assert.equal(options.cache,'no-store');
    return archiveResponse(total,total===8958?17:0);
  });
  await c.refreshDatabaseArchiveTotal();
  const before=node.textContent;
  total+=17;
  // Half a minute early, for the minute tick nearest to the end (databaseArchiveHoldMs).
  advance(ARCHIVE_REFRESH_MS-ARCHIVE_EARLY_MS-1);
  await c.refreshDatabaseArchiveTotal();
  assert.equal(node.textContent,before);
  assert.equal(calls,1,'recent stats reused');
  advance(1);
  await c.refreshDatabaseArchiveTotal();
  assert.equal(calls,2);
  assert.equal(node.textContent,(4388+8958).toLocaleString('en-GB'));
  assert.equal(c.databaseEventTotal,4388,'archive update leaves incident count unchanged');
});

test('an open tab asks for the archive total every 30 minutes, not on each minute tick',async()=>{
  // It changes a few times a day; asked every minute, each visible tab sent about 360 requests a day.
  assert.equal(ARCHIVE_REFRESH_MS,30*60*1000);
  const tick=/setInterval\(refreshVisibleArchive, ([^)]+)\);/.exec(html);
  assert.ok(tick,'the minute tick');
  assert.equal(vm.runInNewContext(tick[1]),60*1000,'the publication check and the clock still run every minute');
  // Review, 29 Nov: each request takes time, and a hold counted in full from its end
  // let the tick at 30 minutes pass: one request every 31 minutes.
  let calls=0;
  const {c,tick:minuteTick}=archiveCounter(async()=>{calls++;return archiveResponse(8958,17);},{requestMs:2000});
  await c.refreshDatabaseArchiveTotal();
  for(let minute=1;minute<=120;minute++)await minuteTick();
  assert.equal(calls,5,'two hours: at load, then every half-hour');
  assert.ok(ARCHIVE_EARLY_MS>0&&ARCHIVE_EARLY_MS<ARCHIVE_RETRY_MS[0],'every hold still holds');
});

test('initial stats failure is throttled and recovers, while later failure keeps the last good count',async()=>{
  let mode='network-error',calls=0;
  const {c,node,advance}=archiveCounter(async()=>{
    calls++;
    if(mode==='network-error')throw new Error('offline');
    if(mode==='unavailable')return {ok:true,json:async()=>({background_corpus:{available:false}})};
    if(mode==='http-error')return {ok:false};
    return archiveResponse(8958,17);
  });
  await c.refreshDatabaseArchiveTotal();
  assert.equal(node.textContent,(4388).toLocaleString('en-GB'));
  await c.refreshDatabaseArchiveTotal();
  assert.equal(calls,1,'failed initial request does not loop');
  mode='ok';advance(ARCHIVE_REFRESH_MS);
  await c.refreshDatabaseArchiveTotal();
  const lastGood=node.textContent;
  for(const failure of ['network-error','http-error','unavailable']){
    mode=failure;advance(ARCHIVE_REFRESH_MS);
    await c.refreshDatabaseArchiveTotal();
    assert.equal(node.textContent,lastGood);
    assert.match(node.title,/including 17 RadNuc/);
  }
});

test('a failed archive count is asked again after 1, 2, 4, 8 and 16 minutes, then every 30, and an answer ends the backoff',async()=>{
  // Review, 29 Nov: a failure held like an answer, so one failed /database-stats (the
  // Worker's CPU limit, a 5xx, offline) left the total without the archived articles
  // for the whole half-hour, where it had been a minute.
  // Each request takes 2 s. With requests that took no time, holds counted in full
  // from the end of the request (2, 3, 5, 9, 17, then 31 minutes apart) passed too.
  let mode='offline',minute=0;
  const asked=[];
  const {c,node,advance,tick}=archiveCounter(async()=>{
    asked.push(minute);
    if(mode==='offline')throw new Error('offline');
    if(mode==='http-error')return {ok:false,status:503};
    if(mode==='unavailable')return {ok:true,json:async()=>({background_corpus:{available:false}})};
    return archiveResponse(8958,17);
  },{requestMs:2000});
  const ticks=async(count=1)=>{for(let i=0;i<count;i++){minute++;await tick();}};
  const waits=()=>asked.slice(1).map((at,i)=>at-asked[i]);
  await c.refreshDatabaseArchiveTotal();
  assert.equal(node.textContent,(4388).toLocaleString('en-GB'),'the events alone meanwhile');
  advance(20*1000);await c.refreshDatabaseArchiveTotal();advance(-20*1000);
  assert.deepEqual(asked,[0],'a focus or a click soon after asks nothing');
  await ticks();
  assert.deepEqual(asked,[0,1],'the next minute tick asks again');
  mode='http-error';await ticks(30);
  mode='unavailable';await ticks(60);
  assert.deepEqual(waits(),[1,2,4,8,16,30,30],'every kind of failure backs off, up to the refresh');
  mode='ok';await ticks(30);
  assert.equal(asked.at(-1),121);
  assert.equal(node.textContent,(4388+8958).toLocaleString('en-GB'));
  await ticks(29);
  assert.equal(asked.at(-1),121,'an answer holds for the whole refresh');
  await ticks();
  assert.equal(asked.at(-1),151);
  mode='offline';await ticks(30);
  assert.equal(asked.at(-1),181);
  assert.equal(node.textContent,(4388+8958).toLocaleString('en-GB'),'an outage keeps the last good count');
  await ticks();
  assert.equal(asked.at(-1),182,'the answer reset the backoff: one minute again');
  await c.refreshDatabaseArchiveTotal(true);
  assert.deepEqual(asked.slice(-2),[182,182],'a publication still asks at once');
  assert.equal(c.databaseArchiveFailures,3);
});

test('simultaneous archive refreshes share one request',async()=>{
  let resolve,calls=0;
  const {c,node}=archiveCounter(()=>{calls++;return new Promise(done=>{resolve=done;});});
  const first=c.refreshDatabaseArchiveTotal();
  assert.equal(c.refreshDatabaseArchiveTotal(true),first);
  c.renderDatabaseTotal();
  assert.equal(calls,1);
  resolve(archiveResponse(8958,17));
  await first;
  assert.equal(node.textContent,(4388+8958).toLocaleString('en-GB'));
  assert.equal(c.databaseArchivePromise,null);
});

test('one set of Database filters drives the list, both exports, the Report Generator and Atlas AI',()=>{
  for(const id of ['reportPeriod','reportRegion','reportTopic','reportGroup']){
    const markup=html.indexOf(`id="${id}"`);
    assert.ok(markup>html.indexOf('id="databasePanel"')&&markup<html.indexOf('id="reportGeneratorPanel"'),`${id} must live in the Database panel`);
  }
  assert.match(html,/<option value="1">Last 24 hours<\/option>/);
  assert.match(extract('queryDatabase'),/const promise = fetchDatabaseAnswer\(filters\)/);
  assert.match(extract('fetchDatabaseAnswer'),/loadDatabaseBackground\(module, filters, new Date\(\)\)[\s\S]*return module\.databaseAnswer\(db, filters, new Date\(\), background\);/);
  assert.match(extract('loadDatabaseBackground'),/REPORT_GENERATOR_API_BASE \+ "\/database-events"[\s\S]*\{ \.\.\.filters, user_id: reportGeneratorUserId\(\), background_only: true \}/);
  assert.match(extract('chronologyBaseEvents'),/return databaseResultsCurrent\(\) \? databaseResults : \[\];/);
  assert.match(extract('exportChronologyExcel'),/selectedDatabaseEvents\(\)/);
  assert.match(html,/exportDatabaseMapJpeg\(\s*selectedDatabaseEvents\(\),/);
  assert.match(extract('generateCustomReport'),/actor_group:\s*actorGroup/);
  assert.match(html,/window\.CTAtlasDatabase = \{\s*filters: databaseFilters,/);
  assert.match(fs.readFileSync('deep-search.js','utf8'),/const scope=databaseScope\(\)\.filters;\s*const base=\{\.\.\.scope,user_id:username,question\};/);
});

// Audit, 27 Nov: the report read every answer as JSON before its status, so an error
// page from Cloudflare (HTML, as when the Worker runs out of CPU) showed up as
// "Unexpected token '<'" instead of what went wrong.
function reportRequest(answer){
  const nodes={};
  const values={reportRegion:'GLOBAL',reportTopic:'ALL',reportPeriod:'7',reportGroup:'ALL'};
  const node=id=>nodes[id]??={textContent:'',className:'',innerHTML:'',hidden:true,disabled:false,checked:false,value:values[id]};
  const c=vm.createContext({document:{getElementById:node},window:{},Number,JSON,Error,
    REPORT_GENERATOR_API_URL:'https://worker.test/report',REPORT_GENERATOR_API_BASE:'https://worker.test',
    reportGeneratorConfigured:()=>true,reportGeneratorUserId:()=>'analyst',buildReportSelection:async()=>({current_events:[]}),
    reportSectionHtml:()=>'',reportSourcesHtml:()=>'',fetch:async()=>answer()});
  vm.runInContext(extract('reportFailureText')+'async '+extract('generateCustomReport'),c);
  return {run:()=>c.generateCustomReport(),status:node('reportGeneratorStatus'),button:node('reportGenerateButton')};
}

test('a report that fails on an error page says what failed, from the HTTP status',async()=>{
  for(const [answer,text] of [
    [()=>new Response('<html>Worker exceeded resource limits</html>',{status:503}),'The report service is unavailable (HTTP 503). Please retry in a few minutes.'],
    [()=>new Response('<html>Bad gateway</html>',{status:502}),'The report service is unavailable (HTTP 502). Please retry in a few minutes.'],
    [()=>Response.json({error:'Choose a shorter period.'},{status:400}),'Choose a shorter period.'],
    [()=>new Response('not found',{status:404}),'Report generation failed (HTTP 404).'],
    [()=>new Response('<html>proxy page</html>',{status:200}),'The report service sent an unreadable answer (HTTP 200). Please retry.'],
  ]){
    const h=reportRequest(answer);
    await h.run();
    assert.equal(h.status.textContent,text);
    assert.equal(h.status.className,'report-status error');
    assert.equal(h.button.disabled,false,'the button comes back');
  }
});

test('the region list is filled once so opening the Report Generator never resets the analyst choice',()=>{
  assert.match(extract('populateReportRegions'),/if \(!select \|\| select\.dataset\.populated\)/);
});

// The panel's own activation code, with its listeners kept by event type.
function panelActivation(){
  const listeners={};
  let queries=0;
  const panel={addEventListener:(type,listener)=>{(listeners[type]??=[]).push(listener);}};
  const c=vm.createContext({databaseActivated:false,refreshDatabaseArchiveTotal(){},
    document:{getElementById:id=>id==='databasePanel'?panel:null},
    queryDatabase(){queries++;c.databaseActivated=true;return Promise.resolve();}});
  const start=html.indexOf('const panel = document.getElementById("databasePanel");');
  const last='panel?.addEventListener("focusin", activate);';
  assert.ok(start>=0&&html.indexOf(last,start)>start,'the panel activation');
  vm.runInContext(html.slice(start,html.indexOf(last,start)+last.length),c);
  return {fire:type=>(listeners[type]||[]).forEach(listener=>listener({type})),queries:()=>queries};
}

test('the page never queries the database on load, only on the first use of the Database panel',()=>{
  // A finger that only starts scrolling the phone's sidebar fires pointerdown,
  // never click: it downloaded the 5.8 MB database for nothing.
  const scroll=panelActivation();
  scroll.fire('pointerdown');scroll.fire('touchstart');
  assert.equal(scroll.queries(),0);
  scroll.fire('click');
  assert.equal(scroll.queries(),1);
  scroll.fire('click');scroll.fire('focusin');
  assert.equal(scroll.queries(),1,'only the first use');
  const keyboard=panelActivation();
  keyboard.fire('focusin');
  assert.equal(keyboard.queries(),1,'focus on one of its controls counts');
  assert.match(extract('onDatabaseFiltersChanged'),/if \(!databaseActivated && !chronologyOpen\) return;/);
});

// ---- The Database list built in the browser ------------------------------
// On the Workers Free plan (10 ms of CPU a request) the Worker cannot parse the
// database: Cloudflare cut /database-events after a few requests ("Failed to fetch").
function pageLoaderContext(overrides={},backgroundTimeoutMs=pageConstant('DATABASE_BACKGROUND_TIMEOUT_MS')){
  const c=vm.createContext({Date,Number,String,Array,JSON,Promise,URL,AbortController,AbortSignal,setTimeout,
    location:{href:'https://ct-atlas.test/index.html?workspace=map'},
    console:{warn(){}},mapDatabaseVersion:'2026-11-15T22:23:01Z',REPORT_GENERATOR_API_BASE:'https://worker',
    reportGeneratorUserId:()=>'analyst',databaseQueryModulePromise:null,databaseEventsSource:null,databaseEventsPromise:null,
    ...overrides});
  vm.runInContext(`const DATABASE_BACKGROUND_TIMEOUT_MS = ${backgroundTimeoutMs};`+
    extract('databaseRadnucBackgroundScope')+extract('databaseEventsCover')+extract('loadDatabaseEvents')+extract('databaseBackgroundSignal')+
    'async '+extract('loadDatabaseBackground')+'async '+extract('fetchDatabaseAnswer'),c);
  return c;
}

test('the page imports the Worker list code, and the site and the mirror both serve it',()=>{
  const specifier=html.match(/const DATABASE_QUERY_MODULE = "\.\/([^"?]+)\?v=\d{8}";/);
  assert.ok(specifier,'the module is imported under a cache version');
  assert.equal(specifier[1],'cloudflare-worker/database-query.js');
  assert.match(extract('loadDatabaseQueryModule'),/import\(DATABASE_QUERY_MODULE\)/);
  const module=fs.readFileSync('cloudflare-worker/database-query.js','utf8');
  assert.match(module,/^import \{[\s\S]*?\} from "\.\/shared\.js";/m,'its one import resolves next to it');
  assert.match(module,/export \{[^}]*\bdatabaseAnswer\b[^}]*\bfetchEventsDatabase\b[^}]*\bparseDatabaseFilters\b/);
  const mirror=fs.readFileSync('tools/deploy_mirror.sh','utf8');
  assert.match(mirror,/cp cloudflare-worker\/database-query\.js [^\n]*cloudflare-worker\/shared\.js "\$STAGING\/cloudflare-worker\/"/);
  const ui=fs.readFileSync('.github/workflows/deploy-current-ct-atlas-ui.yml','utf8');
  for(const file of ['cloudflare-worker/database-query.js','cloudflare-worker/shared.js']){
    assert.ok(ui.includes(`- "${file}"`),`a change to ${file} must redeploy the site`);
  }
});

test('the events database is loaded once and again only for a newer map snapshot',async()=>{
  const calls=[];
  const module={fetchEventsDatabase:async(env,options)=>{
    calls.push({env:plain(env),options:plain(options)});
    return {ok:true,db:{last_updated:options.minVersion,events:[{id:'e'}]}};
  }};
  const c=pageLoaderContext();
  const [first,shared]=await Promise.all([c.loadDatabaseEvents(module),c.loadDatabaseEvents(module)]);
  assert.equal(first,shared,'simultaneous queries share one download');
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0],{env:{EVENTS_LITE_URL:'https://ct-atlas.test/events-lite.json',EVENTS_URL:'https://ct-atlas.test/events.json'},
    options:{minVersion:'2026-11-15T22:23:01Z'}});
  await c.loadDatabaseEvents(module);
  assert.equal(calls.length,1,'a covered version is reused');
  c.mapDatabaseVersion='2026-11-16T10:00:00Z';
  await c.loadDatabaseEvents(module);
  assert.equal(calls.length,2,'a newer map snapshot loads the database again');
  assert.equal(calls[1].options.minVersion,'2026-11-16T10:00:00Z');
  const failing=pageLoaderContext();
  await assert.rejects(failing.loadDatabaseEvents({fetchEventsDatabase:async()=>({ok:false,db:null})}),/could not be loaded/);
  assert.equal(failing.databaseEventsSource,null);
});

test('only RadNuc-scope lists ask the Worker, for background articles alone, and an archive failure keeps the list',async()=>{
  const worker=workerContext([]);
  const api={parseDatabaseFilters:worker.parseDatabaseFilters,fetchRadnucBackground:worker.fetchRadnucBackground};
  const requests=[];
  const archive={available:true,included:true,total:1,truncated:false,added_today_count:0,today_date:'2026-11-16',items:[{key:'bg-0',title:'Policy'}]};
  const c=pageLoaderContext({fetch:async(url,init)=>{requests.push({url,body:JSON.parse(init.body)});return {ok:true,json:async()=>({background_articles:archive})};}});
  const scope={region:'GLOBAL',topic:'ALL',actor_group:'ALL',period_days:1};
  assert.deepEqual(plain(await c.loadDatabaseBackground(api,scope,new Date())),archive);
  assert.deepEqual(requests.map(r=>[r.url,r.body.background_only,r.body.user_id]),[['https://worker/database-events',true,'analyst']]);
  const outside=plain(await c.loadDatabaseBackground(api,{...scope,topic:'Arrests'},new Date()));
  assert.equal(requests.length,1,'a category outside RadNuc makes no request');
  assert.equal(outside.included,false);
  c.fetch=async()=>{throw new TypeError('Failed to fetch');};
  const down=plain(await c.loadDatabaseBackground(api,scope,new Date()));
  assert.deepEqual([down.included,down.available,down.reason],[true,false,'unavailable'],'listed as incomplete, not as an error');
});

test('a Worker that never answers the background request no longer holds the list',{timeout:5000},async()=>{
  // It waited with no limit: the list stayed on "Querying the database…" and its exports blocked.
  assert.equal(pageConstant('DATABASE_BACKGROUND_TIMEOUT_MS'),8000);
  const worker=workerContext([]);
  const api={parseDatabaseFilters:worker.parseDatabaseFilters,fetchRadnucBackground:worker.fetchRadnucBackground,
    databaseAnswer:worker.databaseAnswer,
    fetchEventsDatabase:async()=>({ok:true,db:{last_updated:'2026-11-27T06:09:00Z',
      events:[{id:'a',title:'Attack',category:'Attacks',published:new Date().toISOString()}]}})};
  const scope={region:'GLOBAL',topic:'ALL',actor_group:'ALL',period_days:7};
  // Like a fetch to a stuck Worker: it never settles by itself, and fails once its signal aborts.
  const stuck=(url,init)=>new Promise((resolve,reject)=>{
    init.signal?.addEventListener('abort',()=>reject(init.signal.reason),{once:true});
  });
  // Browsers with AbortSignal.timeout, and Safari before 16 without it.
  const timeouts=[];
  const withTimeout={timeout:ms=>{
    timeouts.push(ms);
    const controller=new AbortController();
    setTimeout(()=>controller.abort(new DOMException('The operation timed out.','TimeoutError')),ms);
    return controller.signal;
  }};
  for(const browserAbortSignal of [withTimeout,{}]){
    const c=pageLoaderContext({fetch:stuck,AbortSignal:browserAbortSignal},20);
    const background=plain(await c.loadDatabaseBackground(api,scope,new Date()));
    assert.deepEqual([background.included,background.available,background.reason],[true,false,'unavailable']);
    c.databaseQueryModulePromise=Promise.resolve(api);
    vm.runInContext(extract('loadDatabaseQueryModule'),c);
    const answer=plain(await c.fetchDatabaseAnswer(scope));
    assert.equal(answer.events.length,1,'the events are listed');
    assert.equal(answer.incomplete,true,'and the count says the background is missing');
  }
  assert.deepEqual(timeouts,[20,20]);
});

test('a failed database download reads as a connection problem, never "Failed to fetch"',async()=>{
  const c=pageLoaderContext();
  c.databaseQueryModulePromise=Promise.resolve({fetchEventsDatabase:async()=>{throw new TypeError('Failed to fetch');},
    parseDatabaseFilters:()=>({}),fetchRadnucBackground:async()=>({items:[]})});
  vm.runInContext(extract('loadDatabaseQueryModule'),c);
  await assert.rejects(c.fetchDatabaseAnswer({region:'GLOBAL',topic:'Arrests',actor_group:'ALL',period_days:1}),
    error=>error.message==='The events database could not be loaded. Check the connection, then retry.');
});

test('database rows only link to the map when they are attacks themselves, by the unique key',()=>{
  const c=vm.createContext({
    allEvents:[
      {id:'dup',published:'2026-09-30T08:00:00Z',title:'Attack in Kabul',category:'Attacks',_mapKey:'dup'},
      {id:'dup',published:'2026-09-30T08:00:00Z',title:'Other attack',category:'Attacks',_mapKey:'dup#1'},
    ],
    recentContextEvents:[],
    databaseResults:[
      {id:'dup',published:'2026-09-30T08:00:00Z',title:'Other attack',primary_event_type:'ATTACK',is_attack:true},
      {id:'dup',published:'2026-09-30T08:00:00Z',title:'Attack in Kabul',primary_event_type:'ARREST'},
      {id:'dup',published:'2026-09-30T08:00:00Z',title:'Not in the map file',primary_event_type:'ATTACK',is_attack:true},
    ]
  });
  vm.runInContext(retirementRuleSource+extract('isMapAttackEvent')+extract('eventMatchKey')+extract('linkDatabaseRowsToMap'),c);
  vm.runInContext('linkDatabaseRowsToMap()',c);
  assert.deepEqual(c.databaseResults.map(r=>r._mapEventKey),['dup#1','','']);
  assert.match(extract('queryDatabase'),/linkDatabaseRowsToMap\(\);/);
  assert.ok(!/mapKeyById/.test(html),'ids are shared by unrelated events');
  // Rows that arrive before the map's file are linked again once it loads.
  const chain=html.slice(html.indexOf('usedKeys.add(event._mapKey);'),html.indexOf('renderDatabaseScopeNote();',html.indexOf('usedKeys.add(event._mapKey);')));
  assert.match(chain,/linkDatabaseRowsToMap\(\);/);
});

test('a late answer never undoes the group the analyst just picked, and a stale error clears',()=>{
  const query=extract('queryDatabase');
  assert.match(query,/const liveGroup = document\.getElementById\("reportGroup"\)\?\.value \|\| filters\.actor_group;\s*renderDatabaseGroups\([^;]*liveGroup\);/);
  assert.match(query,/if \(databaseCacheReusable\(key, force\)\) \{[\s\S]*?databaseLastError = "";[\s\S]*?setDatabaseStatus\(databaseLastStatus, "ready"\);[\s\S]*?return Promise\.resolve\(databaseResults\);/);
});

test('Escape closes the event card alone, not the list underneath',()=>{
  const init=html.slice(html.indexOf('Capture phase + stop: Escape closes only the card'),html.indexOf('let dashboardRefreshTimer'));
  assert.match(init,/closeDatabaseEventCard\(\);\s*keyEvent\.stopImmediatePropagation\(\);\s*\}, true\);/);
});

test('the page and the Worker build the same unique event key',()=>{
  const page=vm.createContext({});
  vm.runInContext(extract('eventMatchKey'),page);
  const worker=vm.createContext({crypto:globalThis.crypto,TextEncoder,Intl,console});
  vm.runInContext(strip(fs.readFileSync('cloudflare-worker/shared.js','utf8')),worker);
  const cases=[
    {id:'2026-09-30-',published:'2026-09-30T08:15:00Z',title:'هجوم  في\nكابول'},
    {id:'2026-09-30-',published:'2026-09-30T08:15:00+02:00',title:'Another   title'},
    {id:'x',published:'not a date',title:'  padded  '},
    {id:null,title:'x'.repeat(300)},
  ];
  for(const event of cases){
    assert.equal(page.eventMatchKey(event),vm.runInContext('eventUniqueKey',worker)(event),JSON.stringify(event));
  }
  assert.notEqual(page.eventMatchKey(cases[0]),page.eventMatchKey({...cases[0],title:'Other'}));
});

test('a list that no longer matches the filters is never shown or exported',()=>{
  const c=vm.createContext({
    databaseQueryPromise:null,databaseResultsKey:'',databaseLastError:'',
    databaseResults:[{_mapKey:'db-0'},{_mapKey:'db-1'}],
    chronologySelectedKeys:new Set(['db-0','db-1']),
    mapDatabaseVersion:'',databaseSourceVersion:'',
    currentFilters:{region:'GLOBAL',topic:'ALL',actor_group:'ALL',period_days:7}
  });
  vm.runInContext(categoryRuleSource+extract('normalizeActiveEvent')+'function databaseFilters(){ return currentFilters; }'+extract('databaseSnapshotCompatible')+extract('databaseResultsCurrent')+extract('chronologyBaseEvents')+extract('selectedDatabaseEvents')+extract('databaseExportBlockedText'),c);
  vm.runInContext('databaseResultsKey = JSON.stringify(currentFilters);',c);
  assert.equal(vm.runInContext('selectedDatabaseEvents().length',c),2);
  vm.runInContext('currentFilters = {...currentFilters, topic: "Arrests"};',c);
  assert.equal(vm.runInContext('selectedDatabaseEvents().length',c),0);
  assert.equal(vm.runInContext('chronologyBaseEvents().length',c),0);
  assert.match(vm.runInContext('databaseExportBlockedText()',c),/does not match the current filters/);
  vm.runInContext('databaseQueryPromise = {};',c);
  assert.match(vm.runInContext('databaseExportBlockedText()',c),/still loading/);
  assert.match(extract('queryDatabase'),/const seq = \+\+databaseQuerySeq;[\s\S]*?chronologySelectedKeys\.clear\(\);[\s\S]*?const promise = fetchDatabaseAnswer/);
});

test('list clicks only zoom to events the map shows; the rest open their card',()=>{
  assert.match(extract('openDatabaseEvent'),/if \(isOnMapNow\(event\._mapEventKey\)\)[\s\S]*showDatabaseEventCard\(event\)/);
  const c=vm.createContext({selectedDays:1,mapCategoryScope:'ATTACKS'});
  vm.runInContext(retirementRuleSource+extract('isMapAttackEvent')+extract('inPeriod')+extract('databaseEventCardNote'),c);
  assert.match(c.databaseEventCardNote({primary_event_type:'ARREST'}),/attacks only/);
  assert.match(c.databaseEventCardNote({primary_event_type:'ATTACK',is_attack:true,latitude:1,longitude:2,published:'2020-01-01T00:00:00Z'}),/last 24 hours/);
  assert.match(c.databaseEventCardNote({primary_event_type:'ATTACK',is_attack:true,latitude:1,longitude:2,published:new Date().toISOString()}),/after the map was loaded/);
  assert.match(c.databaseEventCardNote({primary_event_type:'ATTACK',is_attack:true,location_precision:'unlocated'}),/not precise enough/);
  for(const scope of ['ATTACKS','ALL']){
    c.mapCategoryScope=scope;
    const note=c.databaseEventCardNote({primary_event_type:'ATTACK',is_attack:true,attack_update:true,latitude:1,longitude:2,published:new Date().toISOString()});
    assert.match(note,/Follow-up report of an attack: the map shows one point per incident/);
    assert.doesNotMatch(note,/reload the page|attacks only/);
  }
  const attack={primary_event_type:'ATTACK',is_attack:true,attack_update:true,latitude:1,longitude:2};
  assert.match(c.databaseEventCardNote({...attack,held_for_corroboration:true}),/until a second outlet reports it/);
  assert.match(c.databaseEventCardNote({...attack,reported_status:'HOAX'}),/Reported as a hoax/);
});

test('a follow-up row and its map record link, stay off the map and open their card',()=>{
  const key='follow-up#0';
  const mapped={id:'follow-up',published:'2026-09-30T08:00:00Z',title:'Funeral',primary_event_type:'ATTACK',is_attack:true,attack_update:true,_mapKey:key};
  const c=vm.createContext({allEvents:[],recentContextEvents:[mapped],databaseResults:[{...mapped,_mapKey:'db-0'}]});
  vm.runInContext(retirementRuleSource+extract('isMapAttackEvent')+extract('eventMatchKey')+extract('linkDatabaseRowsToMap'),c);
  c.linkDatabaseRowsToMap();
  assert.equal(c.databaseResults[0]._mapEventKey,key);
});

test('a non-attack record on the map can be focused from its Database row',()=>{
  assert.match(extract('focusChronologyEvent'),/\[\.\.\.allEvents, \.\.\.recentContextEvents\]\.find\(/);
});

test('red markers and heat are for attacks: a record merely filed under Attacks takes its next category',()=>{
  const c=vm.createContext({
    categoryStyle:{Attacks:{code:'AT',className:'attacks'},Arrests:{code:'AR',className:'arrests'},'Counter Terrorism Action':{code:'CT',className:'ct'}},
    L:{divIcon:icon=>icon,marker:(position,options)=>({options,bindPopup(){return this;},on(){return this;}})},
    escapeHtml:String,POPUP_DATE_FORMAT:new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Paris'}),safeHttpUrl:()=>'',
  });
  vm.runInContext(categoryRuleSource+extract('isMapAttackEvent')+extract('addedLateText')+extract('createMarker')+extract('isHeatEligibleEvent'),c);
  const marker=event=>{
    const {options}=c.createMarker({latitude:1,longitude:2,title:'x',...event});
    return [/ct-marker (\w+)/.exec(options.icon.html)[1],options.ctAttack];
  };
  assert.deepEqual(marker({primary_event_type:'ATTACK',is_attack:true,categories:['Attacks']}),['attacks',true]);
  assert.deepEqual(marker({categories:['Attacks','Weapons']}),['attacks',true],'legacy attack');
  assert.deepEqual(marker({primary_event_type:'CT_OPERATION',categories:['Attacks','Counter Terrorism Action']}),['ct',false]);
  assert.deepEqual(marker({primary_event_type:'ARREST',categories:['Attacks','Arrests']}),['arrests',false]);
  assert.deepEqual(marker({primary_event_type:'ATTACK',is_attack:false,categories:['Attacks']}),['neutral',false]);
  assert.deepEqual(marker({primary_event_type:'ATTACK',is_attack:false,category:'Attacks'}),['neutral',false]);
  assert.equal(c.isHeatEligibleEvent({primary_event_type:'ATTACK',is_attack:true,categories:['Attacks']}),true);
  assert.equal(c.isHeatEligibleEvent({primary_event_type:'DISRUPTED_PLOT',categories:['Counter Terrorism Action']}),true);
  assert.equal(c.isHeatEligibleEvent({primary_event_type:'ARREST',categories:['Attacks'],title:'Arrest after the attack'}),false);
  assert.equal(c.isHeatEligibleEvent({primary_event_type:'CT_OPERATION',categories:['Attacks'],title:'Armed clashes in Kidal'}),true);
});

test('chronology and Excel links only accept http(s) URLs',()=>{
  assert.match(html,/sourceLink\.href =\s*safeHttpUrl\(event\.url\);/);
  assert.match(extract('exportChronologyExcel'),/Target:\s*safeHttpUrl\(event\.url\),/);
});

test('the event card only links http(s) URLs and escapes every field',()=>{
  const card=extract('showDatabaseEventCard');
  assert.match(card,/const url = safeHttpUrl\(event\.url\);/);
  assert.ok(!/\$\{event\.(title|summary|source|actor_group)\}/.test(card),'unescaped field in the card');
  const c=vm.createContext({});
  vm.runInContext(extract('safeHttpUrl'),c);
  assert.equal(c.safeHttpUrl('javascript:alert(1)'),'');
  assert.equal(c.safeHttpUrl('https://example.com/a'),'https://example.com/a');
});

test('the attack list beside the map is gone at every width and the map keeps the whole stage',()=>{
  assert.doesNotMatch(html,/ticker/i);
  assert.ok(!/openMapEventOrCard/.test(html),'only that list opened events this way');
  assert.match(html,/<div id="map"><\/div>\s*<div id="timelineDock">/);
  const css=html.replace(/\r\n/g,'\n');
  assert.match(css,/#mapStage \{\n    position: relative;\n    min-width: 0;\n    height: 100%;/);
  assert.match(css,/#map \{\n    width: 100%;\n    height: 100%;/);
});

test('the Database route is protected by the session wrapper and scripts are cache-busted',()=>{
  const auth=fs.readFileSync('usage-auth-fix.js','utf8');
  assert.match(auth,/deep-search\|database-events\|/);
  assert.ok(Number(auth.match(/deep-search\.js\?v=(\d+)/)?.[1]) >= 7, "Custom Intelligence keeps a current cache version");
  assert.ok(!/quick-ask/.test(auth),'the retired quick Q&A is not loaded');
  assert.ok(Number(html.match(/usage-auth-fix\.js\?v=(\d+)/)?.[1]) >= 20261003, "session wrapper keeps a current cache version");
});

// ---- Worker /database-events --------------------------------------------
function workerContext(events,sessionUser='analyst'){
  const shared=vm.createContext({crypto:globalThis.crypto,TextEncoder,Intl,console});
  vm.runInContext(strip(fs.readFileSync('cloudflare-worker/shared.js','utf8')),shared);
  const pick=names=>Object.fromEntries(names.map(n=>[n,vm.runInContext(n,shared)]));
  const c=vm.createContext({
    ...pick(['cleanText','normalizeUsername','parseEventDate','eventCategories','eventActorGroup','eventUniqueKey','matchesGroup','parseDatabaseFilters','matchesDatabaseFilters','databaseFiltersLabel']),
    isAllowedUser:()=>true,
    gateCall:async()=>({ok:true,json:async()=>({username:sessionUser})}),
    fetchEventsDatabase:async()=>({ok:true,db:{last_updated:'2026-09-30T10:00:00Z',events}}),
    jsonResponse:(body,status)=>({status,body}),
    jsonStreamResponse:(pieces,status)=>({status,body:JSON.parse([...pieces].join(''))}),
    Response,console
  });
  vm.runInContext(strip(fs.readFileSync('cloudflare-worker/database-query.js','utf8')),c);
  return c;
}

test('a global list over 8,000 rows comes back whole, so its export loses nothing',async()=>{
  // The database reaches 8,000 events around 18 Nov 2026 and the oldest rows were cut.
  const start=Date.now()-86400000;
  const events=Array.from({length:9000},(_,index)=>({id:'e'+index,title:'Event '+index,category:'Attacks',
    published:new Date(start+index).toISOString()}));
  const c=workerContext(events);
  const result=plain(await c.handleDatabaseEvents({json:async()=>({user_id:'analyst',period_days:7}),headers:{get:()=>'token'}},{}));
  assert.equal(result.body.total,9000);
  assert.equal(result.body.events.length,9000);
  assert.equal(result.body.truncated,false);
  assert.ok(vm.runInContext('MAX_DATABASE_RESULTS',c)>=22500+8000,'180 days at 125 events a day, plus every background row');
});

test('/database-events filters every category and lists the groups of the scope',async()=>{
  const now=new Date().toISOString();
  const events=[
    {id:'1',title:'Al-Shabaab attack',country:'Somalia',category:'Attacks',actor_group:'Al-Shabaab',published:now,related_articles:['never sent']},
    {id:'2',title:'Arrest in Mogadishu',country:'Somalia',category:'Arrests',actor_group:'Al-Shabaab',published:now},
    {id:'3',title:'Unattributed blast',country:'Somalia',category:'Attacks',published:now},
    {id:'4',title:'Kenya raid',country:'Kenya',category:'Attacks',actor_group:'Al-Shabaab',published:now},
  ];
  const c=workerContext(events);
  const request=body=>({json:async()=>body,headers:{get:()=>'token'}});
  const result=plain(await c.handleDatabaseEvents(request({user_id:'analyst',region:'Somalia',topic:'Attacks',actor_group:'Al-Shabaab',period_days:7}),{}));
  assert.equal(result.status,200);
  assert.equal(result.body.total,1);
  assert.deepEqual(result.body.events.map(e=>e.id),['1']);
  assert.deepEqual(result.body.groups,[{name:'Al-Shabaab',count:1},{name:'Unspecified / no named group',count:1}]);
  assert.equal(result.body.events[0].key,'db-0');
  assert.ok(!('related_articles' in result.body.events[0]),'rows carry explicit fields only');

  const unauthenticated=plain(await c.handleDatabaseEvents({json:async()=>({user_id:'analyst'}),headers:{get:()=>''}},{}));
  assert.equal(unauthenticated.status,401);
});

test('/database-events with no category filter returns every category, newest first',async()=>{
  const recent=new Date(Date.now()-3600e3).toISOString();
  const older=new Date(Date.now()-2*86400e3).toISOString();
  const events=[
    {id:'a',title:'Attack',country:'Mali',primary_event_type:'ATTACK',is_attack:true,category:'Attacks',published:older,url:'https://example.com/a'},
    {id:'b',title:'Arrest',country:'Mali',primary_event_type:'ARREST',category:'Arrests',published:recent,url:'javascript:alert(1)'},
    {id:'c',title:'Piracy',country:'Mali',primary_event_type:'PIRACY',category:'Maritime Piracy',published:recent},
  ];
  const c=workerContext(events);
  const result=plain(await c.handleDatabaseEvents({json:async()=>({user_id:'analyst',topic:'ALL',period_days:7}),headers:{get:()=>'token'}},{}));
  assert.equal(result.status,200);
  assert.equal(result.body.total,3);
  assert.deepEqual(result.body.events.map(e=>e.id).slice(-1),['a']);
  assert.deepEqual(new Set(result.body.events.map(e=>e.id)),new Set(['a','b','c']));
  const byId=Object.fromEntries(result.body.events.map(e=>[e.id,e]));
  assert.equal(byId.a.url,'https://example.com/a');
  assert.equal(byId.b.url,'','non-http(s) URLs are dropped');
  assert.equal(byId.a.match_key,vm.runInContext('eventUniqueKey',c)(events[0]));
});

test('/database-events keeps follow-ups in the list and tells the page which they are',async()=>{
  const now=new Date().toISOString();
  const attack={country:'Mali',primary_event_type:'ATTACK',is_attack:true,category:'Attacks',published:now,incident_id:'inc-1'};
  const c=workerContext([{id:'point',title:'Attack',...attack},{id:'update',title:'Funeral',...attack,attack_update:true}]);
  const result=plain(await c.handleDatabaseEvents({json:async()=>({user_id:'analyst',topic:'Attacks',period_days:7}),headers:{get:()=>'token'}},{}));
  assert.equal(result.body.total,2);
  const byId=Object.fromEntries(result.body.events.map(e=>[e.id,e]));
  assert.equal(byId.point.attack_update,false);
  assert.equal(byId.update.attack_update,true);
  assert.equal(byId.update.incident_id,'inc-1');
});

test('/database-events refuses a session that belongs to another user',async()=>{
  const c=workerContext([{id:'a',title:'x',published:new Date().toISOString()}],'someone-else');
  const result=plain(await c.handleDatabaseEvents({json:async()=>({user_id:'analyst'}),headers:{get:()=>'token'}},{}));
  assert.equal(result.status,401);
});

test('a background-only request never reads the events database and still needs the session',async()=>{
  const c=workerContext([{id:'a',title:'x',published:new Date().toISOString()}]);
  let reads=0;
  c.fetchEventsDatabase=async()=>{reads++;throw new Error('the events database must not be read');};
  const archive={prepare:sql=>({bind:()=>({
    first:async()=>({total:1,added_today_count:1}),
    all:async()=>({success:true,results:[{title:'Nuclear regulator update',url:'https://example.test/u',published:new Date().toISOString(),collected_at:new Date().toISOString()}]})
  })})};
  const request=body=>({json:async()=>body,headers:{get:()=>'token'}});
  const result=plain(await c.handleDatabaseEvents(request({user_id:'analyst',topic:'ALL',period_days:1,background_only:true}),{BACKGROUND_DB:archive}));
  assert.equal(reads,0);
  assert.equal(result.status,200);
  assert.deepEqual(Object.keys(result.body).sort(),['background_articles','version']);
  assert.equal(result.body.background_articles.available,true);
  assert.equal(result.body.background_articles.items[0].title,'Nuclear regulator update');
  const refused=workerContext([], 'someone-else');
  refused.fetchEventsDatabase=c.fetchEventsDatabase;
  assert.equal(plain(await refused.handleDatabaseEvents(request({user_id:'analyst',background_only:true}),{})).status,401);
  assert.equal(reads,0);
});

test('the page builds exactly the list the Worker route sends for the same database',async()=>{
  const day=86400000,now=Date.now();
  const events=[
    {id:'a1',title:'Attack in Mogadishu',category:'Attacks',categories:['Attacks'],is_attack:true,primary_event_type:'ATTACK',
      country:'Somalia',actor_group:'Al-Shabaab',published:new Date(now-2*3600000).toISOString(),url:'https://example.test/a1',latitude:2,longitude:45},
    {id:'r1',title:'Arrest in Paris',category:'Arrests',categories:['Arrests'],primary_event_type:'ARREST',
      country:'France',published:new Date(now-3*day).toISOString(),url:'javascript:alert(1)'},
    {id:'n1',title:'Seized source',category:'CBRN',categories:['CBRN'],cbrn_subgroups:['RADNUC'],actor_scope:'NON_STATE',
      primary_event_type:'CBRN',country:'Georgia',published:new Date(now-20*day).toISOString()},
    {id:'old',title:'Too old',category:'Attacks',published:new Date(now-200*day).toISOString()},
  ];
  const c=workerContext(events);
  const request=body=>({json:async()=>body,headers:{get:()=>'token'}});
  for(const body of [
    {user_id:'analyst',region:'GLOBAL',topic:'ALL',actor_group:'ALL',period_days:1},
    {user_id:'analyst',region:'GLOBAL',topic:'ALL',actor_group:'ALL',period_days:30},
    {user_id:'analyst',region:'GLOBAL',topic:'Attacks',actor_group:'Al-Shabaab',period_days:7},
    {user_id:'analyst',region:'GLOBAL',topic:'RADNUC',actor_group:'ALL',period_days:90},
  ]){
    const routed=plain(await c.handleDatabaseEvents(request(body),{}));
    assert.equal(routed.status,200);
    const background=await c.fetchRadnucBackground({},c.parseDatabaseFilters(body),new Date());
    const built=plain(c.databaseAnswer({last_updated:'2026-09-30T10:00:00Z',events},body,new Date(),background));
    assert.deepEqual(built,routed.body,JSON.stringify(body));
  }
});

// ---- "Show on map": attacks by default, every category or one on demand ----
function mapScopeHarness(){
  const day=86400000, now=Date.now();
  const iso=ms=>new Date(now-ms).toISOString();
  const c=vm.createContext({document:{getElementById:()=>null},Date,Number,Array,Object,String,Set,Map});
  vm.runInContext(`
    const MAP_ALL_CATEGORIES = Object.freeze(["Attacks","Counter Terrorism Action","Arrests",
      "Terrorist Financing","Weapons","Maritime Security","Radiological/Nuclear","Chemicals and Explosives","Biological Terrorism","Online / Cyber / AI"]);
    let selectedDays = 1;
    let recentContextEvents = [];
    let attacks = [];
    let allEvents = [];
    function withinDays(published, days){ return Date.now()-Date.parse(published) <= days*86400000; }
    function filteredAllEvents(){ return attacks.filter(e => withinDays(e.published, selectedDays)); }
    function normalizeCategoryName(c){ return c === "RADNUC" ? "Radiological/Nuclear" : c; }
    function eventLooksLikeMaritimePiracy(){ return false; }
    function categoryMatches(event, list){ return eventCategories(event).some(category => list.includes(category)); }
    function groupMatches(){ return true; }
    function searchMatches(){ return true; }
  `,c);
  vm.runInContext(retirementRuleSource+extract('eventCategories')+extract('inPeriod'),c);
  const src=html.slice(html.indexOf('let _filteredAllEventsCache = null;'),html.indexOf('function filteredAllEvents()'));
  vm.runInContext(src,c);
  vm.runInContext(extract('filteredMappedEvents'),c);
  c.attacksData={
    attacks:[{id:'a1',category:'Attacks',published:iso(3600e3),latitude:1,longitude:1},
             {id:'a7',category:'Attacks',published:iso(5*day),latitude:1,longitude:1}],
    others:[{id:'r1',category:'Arrests',published:iso(7200e3),latitude:2,longitude:2},
            {id:'l1',category:'Legal / Judicial',published:iso(2*day),latitude:3,longitude:3},
            {id:'r20',category:'Arrests',published:iso(20*day),latitude:4,longitude:4},
            {id:'r31',category:'Arrests',published:iso(31*day),latitude:5,longitude:5},
            {id:'u1',category:'Arrests',published:iso(7200e3),location_precision:'unlocated'}]
  };
  vm.runInContext('attacks = attacksData.attacks; allEvents=attacks; recentContextEvents = attacksData.others;',c);
  return {
    context:c,
    ids:(scope,days)=>vm.runInContext(`selectedDays=${days}; setMapCategoryScope(${JSON.stringify(scope)}); invalidateFilterCache();
      ({scope: mapScopeEvents().map(e=>e.id), mapped: filteredMappedEvents().map(e=>e.id), state: mapCategoryScope})`,c),
  };
}

test('the map shows all events by default and filters every category over 1, 7, 30, 90 or 180 days',()=>{
  const h=mapScopeHarness();
  assert.deepEqual(plain(h.ids('ATTACKS',1)).mapped,['a1']);
  assert.deepEqual(plain(h.ids('ATTACKS',7)).mapped,['a1','a7']);
  assert.deepEqual(plain(h.ids('ALL',1)).mapped,['a1','r1']);
  assert.deepEqual(plain(h.ids('ALL',7)).mapped,['a1','a7','r1']);
  assert.deepEqual(plain(h.ids('ALL',30)).mapped,['a1','a7','r1','r20']);
  assert.deepEqual(plain(h.ids('Arrests',30)).mapped,['r1','r20']);
  assert.deepEqual(plain(h.ids('Arrests',90)).mapped,['r1','r20','r31']);
  const arrests=plain(h.ids('Arrests',7));
  assert.deepEqual(arrests.mapped,['r1'],'one category: no attacks');
  assert.deepEqual(arrests.scope,['r1','u1'],'the counter also counts events without a location');
  assert.equal(plain(h.ids('anything else',1)).state,'ATTACKS','an unknown value falls back to attacks');
});

test('a follow-up in recent_events is never drawn or counted, in any scope, and adds no period to an old attack',()=>{
  const h=mapScopeHarness();
  const now=new Date().toISOString();
  h.context.followUps=[
    {id:'update',category:'Attacks',categories:['Attacks','Weapons'],attack_update:true,published:now,latitude:1,longitude:1},
    {id:'plot-update',category:'Arrests',attack_update:true,published:now,latitude:1,longitude:1},
    {id:'plain-arrest',category:'Arrests',attack_update:false,published:now,latitude:2,longitude:2},
  ];
  vm.runInContext('recentContextEvents.push(...followUps);',h.context);
  // a7 is five days old: its fresh follow-up does not bring it back into the 24h view.
  assert.deepEqual(plain(h.ids('ALL',1)).mapped,['a1','r1','plain-arrest']);
  assert.deepEqual(plain(h.ids('ALL',1)).scope,['a1','r1','u1','plain-arrest']);
  assert.deepEqual(plain(h.ids('ATTACKS',1)).mapped,['a1']);
  assert.ok(!plain(h.ids('Weapons',7)).scope.includes('update'));
  assert.ok(!plain(h.ids('Arrests',7)).scope.includes('plot-update'));
  h.ids('ALL',1);
  const candidates=plain(vm.runInContext('mapScopeCandidates().map(e=>e.id)',h.context));
  assert.ok(candidates.includes('plain-arrest'));
  assert.ok(!candidates.includes('update')&&!candidates.includes('plot-update'));
});

test('the "Show on map" selector defaults to all events and the map file covers 180 days of other categories',()=>{
  const select=html.slice(html.indexOf('<select id="mapCategory">'),html.indexOf('</select>',html.indexOf('<select id="mapCategory">')));
  assert.match(select,/<option value="ATTACKS">Attacks only<\/option>/);
  assert.match(select,/<option value="ALL" selected>All events<\/option>/);
  assert.match(html,/let mapCategoryScope = "ALL";/);
  assert.match(html,/_filteredMappedEventsCache = mapScopeEvents\(\)\.filter\(/);
  assert.match(html,/const MAP_RECENT_EVENT_DAYS = 181;/);
  assert.match(fs.readFileSync('tools/build_events_map.py','utf8'),/^RECENT_DAYS = 181$/m);
});

test('attacks pulse in red on the map, clusters holding one too; the offices are small and static',()=>{
  const css=html.replace(/\r\n/g,'\n');
  assert.match(css,/\.ct-marker\.attacks \{\n    position: relative;\n    background: #e3191f !important;\n    animation: attackMarkerGlow/);
  assert.match(css,/\.ct-marker\.attacks::after \{[\s\S]*?animation: attackMarkerRing/);
  assert.match(css,/\.marker-cluster\.attack-cluster div::after \{[\s\S]*?animation: attackMarkerRing/);
  assert.match(css,/className: "marker-cluster marker-cluster-" \+ size \+ \(attack \? " attack-cluster" : ""\)/);
  assert.match(css,/ctAttack:\s*style\.className === "attacks"/);
  const office=css.slice(css.indexOf('.office-marker {'),css.indexOf('.office-popup-title {'));
  assert.ok(!/animation/.test(office),'offices do not pulse');
  assert.ok(!/OfficePulse/i.test(css));
  assert.match(office,/\.office-marker \{\n    width: 22px;\n    height: 22px;/);
});

test('every office shows the same bold white office icon, with no letters on the map',()=>{
  const css=html.replace(/\r\n/g,'\n');
  const office=css.slice(css.indexOf('.office-marker {'),css.indexOf('.office-popup-title {'));
  assert.match(office,/\.office-marker path \{\n    fill: #ffffff;/);
  assert.match(office,/stroke: #0b1620;/,'a dark outline keeps the white icon readable over labels');
  assert.ok(!/#d71920|#e3191f/.test(office),'offices are no longer red like the attacks');
  // One icon for all: no per-type class, no letter code in the data or the marker.
  assert.ok(!/-office-(hq|igci|regional|representative|liaison)\b/.test(css));
  const offices=css.slice(css.indexOf('const officeLocations = ['),css.indexOf('const officeLocationsLayer'));
  assert.equal((offices.match(/^ {8}name: /gm)||[]).length,14);
  assert.ok(!/\bcode:|markerClass:/.test(offices));
  const marker=extract('createOfficeMarker');
  assert.match(marker,/\$\{OFFICE_ICON_SVG\}/);
  assert.ok(!/office\.code|markerClass/.test(marker));
  // The name stays reachable: in the popup and for screen readers, not drawn on the map.
  assert.match(marker,/aria-label="\$\{escapeHtml\(office\.name\)\}"/);
  assert.match(marker,/bindPopup\(/);
  assert.match(css,/const OFFICE_ICON_SVG =\n    `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 2h16v20H4z /);
});



test('RADNUC subgroup includes attacks and contextual CBRN events, excludes other CBRN and state actors',()=>{
  const h=mapScopeHarness();
  vm.runInContext(`
    const now=new Date().toISOString();
    attacks=[{id:'rad-attack',category:'Attacks',categories:['Attacks','CBRN'],cbrn_subgroups:['RADNUC'],
      published:now,latitude:1,longitude:2}];
    allEvents=attacks;
    recentContextEvents=[
      {id:'rad-arrest',category:'CBRN',cbrn_subgroups:['RADNUC'],published:now,latitude:1,longitude:2},
      {id:'chemical',category:'CBRN',cbrn_subgroups:[],published:now,latitude:1,longitude:2},
      {id:'state-strike',category:'CBRN',cbrn_subgroups:['RADNUC'],actor_scope:'STATE_ONLY',published:now,latitude:1,longitude:2},
      {id:'unlocated-rad',category:'CBRN',cbrn_subgroups:['RADNUC'],published:now,excluded_from_map:true}
    ];
  `,h.context);
  assert.deepEqual(plain(h.ids('RADNUC',7)).mapped,['rad-attack','rad-arrest']);
  assert.equal(plain(h.ids('RADNUC',7)).state,'RADNUC');
  assert.deepEqual(plain(vm.runInContext("mapScopeCandidates().map(e=>e.id)",h.context)),['rad-attack','rad-arrest','unlocated-rad']);
  assert.ok(plain(h.ids('Radiological/Nuclear',7)).mapped.includes('rad-attack'),'standalone category includes its radiological attack');
  assert.equal(plain(h.ids('CBRN',7)).state,'ATTACKS','removed parent is not a selectable scope');
});



test('RADNUC Database queries preserve subgroup metadata and return the same events as the map',async()=>{
  const now=new Date().toISOString();
  const hit={id:'rad',title:'Dirty bomb plot foiled',published:now,category:'CBRN',categories:['CBRN','Arrests'],
    cbrn_subgroups:['RADNUC'],actor_scope:'NON_STATE',primary_event_type:'ARREST',latitude:1,longitude:2};
  const c=workerContext([hit,{...hit,id:'chemical',cbrn_subgroups:[]},{...hit,id:'state',actor_scope:'STATE_ONLY'}]);
  const result=plain(await c.handleDatabaseEvents({json:async()=>({user_id:'analyst',topic:'RADNUC',period_days:90}),headers:{get:()=>'token'}},{}));
  assert.equal(result.status,200);
  assert.deepEqual(result.body.events.map(e=>e.id),['rad']);
  assert.deepEqual(result.body.events[0].cbrn_subgroups,['RADNUC']);
  assert.equal(result.body.events[0].actor_scope,'NON_STATE');
  const h=mapScopeHarness();
  h.context.radHit=hit;
  vm.runInContext('attacks=[]; allEvents=[]; recentContextEvents=[radHit];',h.context);
  assert.deepEqual(plain(h.ids('RADNUC',90)).mapped,result.body.events.map(e=>e.id));
});

test('Database results cannot be reused after the map publishes a newer snapshot or the cache expires',()=>{
  const c=vm.createContext({Date,Number,databaseResultsKey:'same',databaseQueryPromise:null,
    databaseSourceVersion:'2026-10-07T10:00:00Z',mapDatabaseVersion:'2026-10-07T10:00:00Z',
    databaseResultsLoadedAt:Date.now(),DATABASE_RESULTS_CACHE_MS:60000});
  vm.runInContext(extract('databaseSnapshotCompatible')+extract('databaseCacheReusable'),c);
  assert.equal(c.databaseCacheReusable('same'),true);
  assert.equal(c.databaseCacheReusable('same',true),false,'opening the list can force a new query');
  c.mapDatabaseVersion='2026-10-07T11:00:00Z';
  assert.equal(c.databaseCacheReusable('same'),false,'new map events invalidate an older database list');
  c.databaseSourceVersion=c.mapDatabaseVersion;
  c.databaseResultsLoadedAt=Date.now()-61000;
  assert.equal(c.databaseCacheReusable('same'),false,'unchanged filters do not cache the list forever');
  assert.match(extract('loadDatabaseEvents'),/const required = mapDatabaseVersion;[\s\S]*\{ minVersion: required \}/);
});

test('a new publication re-queries the Database list only while it is open',()=>{
  // Every tab that had once used the panel downloaded the 5.8 MB database
  // again at each publication, three times a day, list open or not.
  const queries=[];
  const nodes={};
  const c=vm.createContext({Number,String,Array,Set,
    document:{getElementById:id=>nodes[id]??={textContent:'',innerText:''}},
    allEvents:[],recentContextEvents:[],databaseSummary:null,databaseEventTotal:0,trendSummaryData:null,mapDataFacts:null,
    mapDatabaseVersion:'2026-11-27T06:09:00Z',databaseSourceVersion:'2026-11-27T06:09:00Z',
    mapSnapshotStatusFinalizedAt:'',mapSnapshotBytesHash:'',chronologyOpen:false,databaseActivated:true,
    queryDatabase:force=>{queries.push(force);return Promise.resolve();},
    linkDatabaseRowsToMap(){},renderDatabaseTotal(){},refreshDashboard(){},
    dataPublishedTime:()=>null,collectionStatusDate:()=>''});
  vm.runInContext(extract('databaseSnapshotCompatible')+extract('mapFactsOf')+extract('applyMapDatabase'),c);
  const snapshot=version=>({last_updated:version,events:[],recent_events:[],collection_status:{finalized_at:version}});
  c.applyMapDatabase(snapshot('2026-11-27T12:17:00Z'));
  assert.deepEqual(queries,[],'a closed list waits for its next use');
  assert.equal(c.databaseSnapshotCompatible(),false,'its old answer no longer counts as current');
  c.chronologyOpen=true;
  c.applyMapDatabase(snapshot('2026-11-27T18:17:00Z'));
  assert.deepEqual(queries,[true],'an open list follows the new snapshot at once');
});

test('CBRN contextual Database rows link to their actual map markers',()=>{
  const event={id:'new-cbrn',title:'Radioactive trafficking investigation',published:'2026-10-07T10:00:00Z',
    primary_event_type:'CBRN',categories:['CBRN'],_mapKey:'new-cbrn'};
  const c=vm.createContext({allEvents:[],recentContextEvents:[event],databaseResults:[{...event,_mapKey:'db-0'}]});
  vm.runInContext(retirementRuleSource+extract('isMapAttackEvent')+extract('eventMatchKey')+extract('linkDatabaseRowsToMap'),c);
  c.linkDatabaseRowsToMap();
  assert.equal(c.databaseResults[0]._mapEventKey,'new-cbrn');
});


test('six-month map filtering includes every category and excludes events older than 180 days',()=>{
  const h=mapScopeHarness();
  const day=86400000;
  const categories=['Counter Terrorism Action','Arrests','Terrorist Financing',
    'Weapons','Maritime Security','Radiological/Nuclear','Chemicals and Explosives','Biological Terrorism','Online / Cyber / AI'];
  h.context.sixMonthOthers=categories.map((category,i)=>({id:'six-'+i,category,
    published:new Date(Date.now()-179*day).toISOString(),latitude:1,longitude:1}));
  h.context.sixMonthOthers.push({id:'expired',category:'Arrests',
    published:new Date(Date.now()-181*day).toISOString(),latitude:1,longitude:1});
  h.context.sixMonthAttack={id:'six-attack',category:'Attacks',categories:['Attacks','Weapons'],
    published:new Date(Date.now()-179*day).toISOString(),latitude:1,longitude:1};
  vm.runInContext('recentContextEvents.push(...sixMonthOthers); attacks.push(sixMonthAttack);',h.context);
  const all=plain(h.ids('ALL',180)).mapped;
  assert.ok(all.includes('six-attack'));
  assert.ok(!all.includes('expired'));
  for(const [i,category] of categories.entries()){
    assert.ok(all.includes('six-'+i),category+' missing from all events');
    assert.ok(plain(h.ids(category,180)).mapped.includes('six-'+i),category+' filter lost historical event');
    assert.ok(!plain(h.ids(category,90)).mapped.includes('six-'+i),category+' ignored the 90-day cutoff');
  }
  assert.ok(plain(h.ids('Weapons',180)).mapped.includes('six-attack'),
    'A multi-category attack must remain visible in its relevant thematic filter');
  assert.equal(all.length,new Set(all).size,'No duplicate records in the all-events map');
});

test('the browser rejects an outdated 91-day payload and loads the full six-month data',async()=>{
  const old={id:'older-arrest',title:'Historical arrest',category:'Arrests',primary_event_type:'ARREST',
    published:new Date(Date.now()-150*86400000).toISOString()};
  const stale={events:[],recent_events:[],map:{recent_events_days:91}};
  const {data:loaded,source}=await runLoader({'events-map.json':stale,'events-lite.json':{events:[old]}});
  assert.equal(source,'events-lite.json');
  assert.ok(loaded.recent_events.some(e=>e.id==='older-arrest'));
  assert.equal(loaded.map.recent_events_days,181);
});

test('RadNuc context is selectable and exported on the same Excel sheet as operational records',()=>{
  const records=[
    {_mapKey:'db-0',title:'Suspect arrested',categories:['Arrests'],published:'2026-10-13T09:00:00Z',url:'https://example.test/incident'},
    {_mapKey:'bg-0',title:'Nuclear regulation update',categories:['Radiological/Nuclear'],published:'2026-10-13T08:00:00Z',url:'https://example.test/update',archive_only:true,excluded_from_map:true,primary_event_type:'BACKGROUND_INFO',ai_relevance_score:null,latitude:null,longitude:null},
  ];
  let exported;
  const c=vm.createContext({Date,Number,Array,JSON,databaseResults:records,
    chronologySelectedKeys:new Set(['db-0','bg-0']),databaseResultsCurrent:()=>true,
    eventCategories:row=>row.categories||[],databaseFiltersText:()=> 'Global · all categories · 7 days',
    chronologyCountry:'',chronologySearchText:'',alert:message=>{throw new Error(message);},
    XLSX:{utils:{
      json_to_sheet:rows=>({rows,...Object.fromEntries(rows.map((row,i)=>['R'+(i+2),{v:row['Source URL']}]))}),
      book_new:()=>({sheets:[]}),book_append_sheet:(book,sheet,name)=>book.sheets.push({name,sheet}),
    },writeFile:book=>{exported=book;}}
  });
  vm.runInContext(categoryRuleSource+extract('normalizeActiveEvent')+extract('selectedDatabaseEvents')+extract('excelRowsFromEvents')+extract('safeHttpUrl')+extract('exportChronologyExcel'),c);
  c.exportChronologyExcel();
  const sheet=exported.sheets.find(s=>s.name==='Events').sheet;
  assert.equal(sheet.rows.length,2);
  assert.equal(sheet.rows[1]['English Title'],'Nuclear regulation update');
  assert.equal(sheet.rows[1]['Event type'],'BACKGROUND_INFO');
  assert.equal(sheet.rows[1]['AI relevance score'],'','no invented CT score');
  assert.equal(sheet.rows[1]['Country'],'','no invented incident location');
  assert.equal(sheet.R3.l.Target,'https://example.test/update');
  assert.doesNotMatch(html,/id="databaseBackgroundSection"/);
  assert.match(extract('linkDatabaseRowsToMap'),/row\.archive_only === true/);
});

function unifiedQueryHarness(){
  const c=vm.createContext({Date,Number,Array,JSON,
    document:{getElementById:()=>null},
    currentFilters:{region:'GLOBAL',topic:'ALL',actor_group:'ALL',period_days:7},
    REPORT_GENERATOR_API_BASE:'https://worker',databaseResults:[],databaseResultsKey:'',
    databaseResultsLoadedAt:0,databaseSourceVersion:'',mapDatabaseVersion:'',databaseQuerySeq:0,
    databaseActivated:false,chronologySelectedKeys:new Set(),chronologyOpen:false,
    databaseQueryPromise:null,databaseLastError:'',databaseLastStatus:'',
    databaseCacheReusable:()=>false,reportGeneratorUserId:()=> 'analyst',
    setDatabaseStatus:()=>{},linkDatabaseRowsToMap:()=>{},renderDatabaseGroups:()=>{},
  });
  vm.runInContext(categoryRuleSource+extract('normalizeActiveEvent')+'function databaseFilters(){ return currentFilters; }'+extract('queryDatabase'),c);
  return c;
}

test('a late mixed response cannot populate the list after the filters change',async()=>{
  const c=unifiedQueryHarness();
  let finish;
  c.fetchDatabaseAnswer=()=>new Promise(resolve=>{finish=resolve;});
  const pending=c.queryDatabase();
  c.currentFilters={...c.currentFilters,topic:'Arrests'};
  finish({events:[{key:'db-0',title:'Incident'},{key:'bg-0',title:'Nuclear policy',archive_only:true}],total:2});
  await pending;
  assert.equal(c.databaseResults.length,0);
});

test('the normal match counter includes context and reports incomplete archive access explicitly',async()=>{
  const c=unifiedQueryHarness();
  let status;
  c.setDatabaseStatus=text=>{status=text;};
  c.fetchDatabaseAnswer=async()=>({events:[{key:'db-0'},{key:'bg-0',archive_only:true}],total:2,incomplete:false});
  await c.queryDatabase();
  assert.equal(c.databaseResults.length,2);
  assert.equal(status,'2 records match');
  c.fetchDatabaseAnswer=async()=>({events:[{key:'db-0'}],total:1,incomplete:true});
  await c.queryDatabase(true);
  assert.match(status,/results incomplete/);
});

test('a failed list shows its error and the next filters can retry',async()=>{
  const c=unifiedQueryHarness();
  let status,state;
  c.setDatabaseStatus=(text,kind)=>{status=text;state=kind;};
  c.fetchDatabaseAnswer=async()=>{throw new Error('The events database could not be loaded. Check the connection, then retry.');};
  await assert.rejects(c.queryDatabase());
  assert.equal(state,'error');
  assert.match(status,/Check the connection/);
  assert.equal(c.databaseQueryPromise,null);
  c.fetchDatabaseAnswer=async()=>({events:[{key:'db-0'}],total:1});
  await c.queryDatabase(true);
  assert.equal(status,'1 record matches');
});

// ---- The event list on screen ---------------------------------------------
// A fake DOM just big enough for renderChronology. Its list scrolls like a
// browser's (an emptied list is back at the top) and its country select, like
// a real one, holds only the values it lists.
function fakeElement(tag){
  return {tag,children:[],style:{},className:'',textContent:'',innerHTML:'',
    setAttribute(){},addEventListener(){},appendChild(child){this.children.push(child);return child;}};
}

function listHarness(){
  const list={rows:[],message:'',top:0,
    set innerHTML(markup){this.rows=[];this.message=markup.trim();this.top=0;},
    appendChild(fragment){this.rows.push(...fragment.children);},
    get scrollTop(){return this.top;},
    set scrollTop(value){this.top=Math.max(0,Math.min(value,40*this.rows.length));}};
  const country={options:[],selected:'',
    set innerHTML(markup){this.options=[...markup.matchAll(/<option value="([^"]*)"/g)].map(match=>({value:match[1]}));this.selected='';},
    appendChild(option){this.options.push(option);return option;},
    get value(){return this.selected;},
    set value(value){this.selected=this.options.some(option=>option.value===value)?value:'';}};
  const nodes={chronologyList:list,chronologyCountry:country,chronologyCount:fakeElement('div'),chronologySelectionCount:fakeElement('div')};
  let now=Date.parse('2026-11-27T09:00:00Z');
  const pending=[];
  const c=vm.createContext({Date:class extends Date{static now(){return now;}},JSON,Array,Set,Number,String,Promise,
    document:{visibilityState:'visible',getElementById:id=>nodes[id]||null,createElement:fakeElement,createDocumentFragment:()=>fakeElement('fragment')},
    currentFilters:{region:'GLOBAL',topic:'ALL',actor_group:'ALL',period_days:7},
    databaseResults:[],databaseResultsKey:'',databaseResultsLoadedAt:0,databaseSourceVersion:'',mapDatabaseVersion:'',
    databaseQuerySeq:0,databaseActivated:false,databaseQueryPromise:null,databaseLastError:'',databaseLastStatus:'',
    DATABASE_RESULTS_CACHE_MS:60000,chronologySelectedKeys:new Set(),chronologyOpen:true,
    chronologySearchText:'',chronologyCountry:'',chronologySort:'newest',
    chronologyRowsKey:'',chronologyPlaceKey:'',chronologyPlaceTop:0,
    EVENT_TIME_FORMAT:{format:()=>'27 Nov 2026, 10:00'},categoryStyle:{},escapeHtml:String,
    addedLateText:()=>'',isOnMapNow:()=>false,openDatabaseEvent(){},databaseFiltersText:()=>'Global',
    setDatabaseStatus(){},linkDatabaseRowsToMap(){},renderDatabaseGroups(){},
    fetchDatabaseAnswer:()=>new Promise(resolve=>pending.push(resolve)),
  });
  vm.runInContext(categoryRuleSource+extract('normalizeActiveEvent')+'function databaseFilters(){ return currentFilters; }'+
    ['databaseRadnucBackgroundScope','databaseSnapshotCompatible','databaseCacheReusable','databaseResultsCurrent','databaseListEmptyText',
      'chronologyBaseEvents','chronologyLocationText','chronologyMatches','chronologyFilteredEvents','updateChronologyCountryOptions',
      'updateChronologySelectionCount','safeHttpUrl','rememberChronologyPlace','renderChronology','queryDatabase'].map(extract).join('\n'),c);
  return {c,list,country,
    waiting:()=>pending.length,
    advance(ms){now+=ms;},
    // The answer to the query waiting longest: rows newest first.
    answer(rows,version='2026-11-27T06:09:00Z'){
      const start=Date.parse('2026-11-27T08:00:00Z');
      pending.shift()({total:rows.length,database_version:version,events:rows.map((row,index)=>({
        key:'db-'+index,categories:['Attacks'],published:new Date(start-index*60000).toISOString(),...row}))});
    },
    titles:()=>list.rows.map(row=>/chronology-title">\s*([^<]*?)\s*</.exec(row.children[2].innerHTML)[1]),
    // The list's country select, as its change handler applies it.
    pickCountry(value){country.value=value;c.chronologyCountry=country.value;c.renderChronology();},
    // The analyst scrolls; the browser then runs the list's scroll handler.
    scroll(top){list.scrollTop=top;c.rememberChronologyPlace();}
  };
}

// Measured on 27 Nov 2026: a list filtered on Colombia came back on all
// countries, scrolled to the top, every two minutes.
const answerA=[{title:'Paris',country:'France'},{title:'Gao',country:'Mali'},{title:'Lyon',country:'France'}];

test("re-querying the same filters keeps the list's country, and an answer without it shows every country",async()=>{
  const h=listHarness();
  let query=h.c.queryDatabase(true);
  h.answer(answerA);await query;
  h.pickCountry('France');
  assert.deepEqual(h.titles(),['Paris','Lyon']);
  // Opening the list and a new publication query the same filters again.
  query=h.c.queryDatabase(true);
  assert.match(h.list.message,/Querying the database/);
  assert.equal(h.c.chronologyCountry,'France');
  assert.equal(h.country.value,'France');
  h.answer([{title:'Marseille',country:'France'},...answerA]);await query;
  assert.deepEqual(h.titles(),['Marseille','Paris','Lyon']);
  assert.equal(h.country.value,'France');
  // A newer map snapshot outdates the answer: until the list is queried again,
  // a render keeps the country.
  h.c.mapDatabaseVersion='2026-11-27T12:17:00Z';
  h.c.renderChronology();
  assert.equal(h.list.rows.length,0);
  assert.equal(h.country.value,'France');
  query=h.c.queryDatabase(true);
  h.answer([{title:'Bamako',country:'Mali'}],'2026-11-27T12:17:00Z');await query;
  assert.equal(h.c.chronologyCountry,'');
  assert.equal(h.country.value,'');
  assert.deepEqual(h.titles(),['Bamako']);
});

test('re-querying the same filters comes back to the same place in the list; new filters start at the top',async()=>{
  const h=listHarness();
  const rows=Array.from({length:60},(_,index)=>({title:'Event '+index,country:'France'}));
  let query=h.c.queryDatabase(true);
  h.answer(rows);await query;
  h.scroll(900);
  query=h.c.queryDatabase(true);
  assert.equal(h.list.scrollTop,0,'the emptied list is back at the top');
  // The browser reports that jump to the list's scroll handler too.
  h.c.rememberChronologyPlace();
  h.answer(rows);await query;
  assert.equal(h.list.scrollTop,900);
  h.c.renderChronology();
  assert.equal(h.list.scrollTop,900,'a re-render of the same answer stays put');
  h.scroll(0);
  query=h.c.queryDatabase(true);h.answer(rows);await query;
  assert.equal(h.list.scrollTop,0,'the top is a place too');
  h.scroll(400);
  h.c.currentFilters={...h.c.currentFilters,period_days:30};
  query=h.c.queryDatabase();h.answer(rows);await query;
  assert.equal(h.list.scrollTop,0);
  h.c.currentFilters={...h.c.currentFilters,period_days:7};
  query=h.c.queryDatabase();h.answer(rows);await query;
  assert.equal(h.list.scrollTop,0,'back on earlier filters is a new answer too');
});

test('the minute refresh never re-queries the Database: an open list keeps its rows, country and place',async()=>{
  const h=listHarness();
  const query=h.c.queryDatabase(true);
  h.answer(answerA);await query;
  h.pickCountry('France');
  h.scroll(40);
  // The page's own tick: every minute, on focus and on return to the tab. The
  // publication check, the archive total and the periods' clock are tested
  // elsewhere; anything else it calls runs here for real.
  const tick=block(html.indexOf('const refreshVisibleArchive = () => {'));
  const elsewhere=['refreshDatabaseArchiveTotal','refreshMapPublication','refreshTimeSensitiveDashboard'];
  let polls=0;
  for(const name of elsewhere)h.c[name]=()=>{polls++;};
  const callees=[...new Set([...tick.matchAll(/\b([A-Za-z_$][\w$]*)\(\);/g)].map(match=>match[1]))];
  vm.runInContext(callees.filter(name=>!elsewhere.includes(name)).map(extract).join('\n')+tick+';',h.c);
  for(let minute=1;minute<=30;minute++){
    h.advance(60000);
    vm.runInContext('refreshVisibleArchive()',h.c);
    await Promise.resolve();
    assert.deepEqual(h.titles(),['Paris','Lyon'],'minute '+minute);
  }
  assert.equal(polls,90,'the tick still checks the publication every minute');
  assert.equal(h.waiting(),0,'no new Database query');
  assert.equal(h.country.value,'France');
  assert.equal(h.list.scrollTop,40);
});

test('opening the list starts its query first, so it never builds the old rows only to replace them',()=>{
  const button=/"chronologyToggle"\s*\)\.addEventListener\(/.exec(html);
  assert.ok(button,'the EVENT LIST button');
  const calls=[];
  const c=vm.createContext({chronologyOpen:false,setPhoneSidebarOpen(){},
    queryDatabase:force=>{calls.push('query '+force);return Promise.resolve();},
    setChronologyOpen:open=>{calls.push('open '+open);}});
  vm.runInContext('var openList = '+block(html.indexOf('function',button.index)),c);
  c.openList();
  assert.deepEqual(calls,['query true','open true']);
});

test('an open map ages a RadNuc item out of the 24h badge and marker cache without needless redraws',()=>{
  const h=mapScopeHarness(),c=h.context;
  let now=Date.now(),draws=0,facets=0;
  class Clock extends Date { static now(){return now;} }
  c.Date=Clock;
  c.clockEvents=[
    {id:'expires',_mapKey:'expires',category:'Radiological/Nuclear',published:new Date(now-86400000+30000).toISOString(),latitude:1,longitude:1},
    {id:'stays',_mapKey:'stays',category:'Radiological/Nuclear',published:new Date(now-3600000).toISOString(),latitude:2,longitude:2},
  ];
  Object.assign(c,{
    updateFacetCounts:()=>{facets=vm.runInContext('mapScopeCandidates().filter(e=>withinDays(e.published,1)).length',c);},
    renderEvents:()=>{draws++;},applyPendingMapPublication:()=>false,
    updateCommandCenterPanels:()=>{},updateHealthStatusPanel:()=>{},renderHeaderSituationBrief:()=>{},
    renderDataStateBadge:()=>{},
  });
  vm.runInContext('let dashboardClockMinute = -1; let mapPopupOpen = false; const markerCluster = {_spiderfied: null}; let mapRebuildDeferred = false; attacks=[];allEvents=[];recentContextEvents=clockEvents;selectedDays=1;setMapCategoryScope("Radiological/Nuclear");invalidateFilterCache();'+extract('mapStackOpen')+extract('rebuildAgedMap')+extract('refreshTimeSensitiveDashboard'),c);
  assert.equal(vm.runInContext('filteredMappedEvents().length',c),2);
  c.refreshTimeSensitiveDashboard(); assert.equal(facets,2);assert.equal(draws,0);
  now+=61000;
  assert.equal(vm.runInContext('filteredMappedEvents().length',c),2,'the old memo stays stale until the clock refresh');
  c.refreshTimeSensitiveDashboard();
  assert.equal(facets,1);
  assert.deepEqual(plain(vm.runInContext('filteredMappedEvents().map(e=>e.id)',c)),['stays']);
  assert.equal(draws,1);
  c.refreshTimeSensitiveDashboard();assert.equal(draws,1,'same minute does not redraw markers');
  now+=61000;c.refreshTimeSensitiveDashboard();assert.equal(draws,1,'unchanged membership preserves marker state');
  assert.match(html,/refreshDatabaseArchiveTotal\(\);\s*refreshMapPublication\(\);\s*refreshTimeSensitiveDashboard\(\);/);
});



test('retired Judicial reporting is absent from every selector and category display',()=>{
  for(const id of ['mapCategory','reportTopic']){
    const start=html.indexOf(`<select id="${id}">`);
    const select=html.slice(start,html.indexOf('</select>',start));
    assert.doesNotMatch(select,/Legal \/ Judicial|JUDICIAL/);
  }
  assert.doesNotMatch(html,/"Legal \/ Judicial"|summaryJudicial|className:\s*"legal"|\.chronology-item\.legal/);
});

test('the browser retires court records and preserves real operations, including judicial update phases',()=>{
  const c=vm.createContext({});
  vm.runInContext(categoryRuleSource+extract('normalizeActiveEvent'),c);
  const cases=[
    [{primary_event_type:'JUDICIAL',categories:['Weapons']},true,[]],
    [{primary_event_type:'JUDICIAL'},true,[]],
    [{primary_event_type:'OTHER_CT',categories:['Legal / Judicial']},true,[]],
    [{category:'Legal / Judicial'},true,[]],
    [{primary_event_type:'ARREST',categories:['Legal / Judicial'],event_update_phase:'JUDICIAL_UPDATE'},false,['Arrests']],
    [{primary_event_type:'FINANCING',categories:['Legal / Judicial']},false,['Terrorist Financing']],
    [{primary_event_type:'ATTACK',categories:['Legal / Judicial','Attacks'],is_attack:true},false,['Attacks']],
    [{primary_event_type:'OTHER_CT',categories:['Legal / Judicial','Weapons']},false,['Weapons']],
    [{primary_event_type:'CBRN',categories:['Legal / Judicial'],cbrn_subgroups:['RADNUC'],actor_scope:'NON_STATE'},false,['Radiological/Nuclear']],
  ];
  for(const [event,retired,categories] of cases){
    assert.equal(c.isRetiredJudicialEvent(event),retired,JSON.stringify(event));
    assert.deepEqual(plain(c.eventCategories(event)),categories);
    if(!retired) assert.deepEqual(plain(c.normalizeActiveEvent(event).categories),categories);
  }
});

test('old map files discard retired Judicial rows and remove their counts and development links',async()=>{
  const now=new Date().toISOString();
  const mapFile={
    events:[{id:'attack',title:'Attack',primary_event_type:'ATTACK',is_attack:true,category:'Attacks',published:now}],
    recent_events:[
      {id:'court',title:'Verdict',primary_event_type:'JUDICIAL',categories:['Weapons'],published:now},
      {id:'legacy',title:'Trial',category:'Legal / Judicial',published:now},
      {id:'arrest',title:'Arrest',primary_event_type:'ARREST',categories:['Legal / Judicial'],published:now},
    ],
    map:{source_event_count:4,recent_events_days:181},
    database_summary:{total_events:4,by_category:{Attacks:1,Weapons:1,'Legal / Judicial':2}},
    trend_summary:{developments:[{event_id:'court'},{event_id:'attack'}]},
  };
  const {data,source}=await runLoader({'events-map.json':mapFile});
  assert.equal(source,'events-map.json');
  assert.deepEqual(data.events.map(e=>e.id),['attack']);
  assert.deepEqual(data.recent_events.map(e=>e.id),['arrest']);
  assert.deepEqual(data.recent_events[0].categories,['Arrests']);
  assert.equal(data.map.source_event_count,2);
  assert.equal(data.database_summary.total_events,2);
  assert.ok(!('Legal / Judicial' in data.database_summary.by_category));
  assert.equal(data.database_summary.by_category.Weapons,0);
  assert.deepEqual(data.trend_summary.developments,[{event_id:'attack'}]);
});

test('both lite and full fallbacks reject retired Judicial events and keep operational category matches',async()=>{
  const now=new Date().toISOString();
  const database={events:[
    {id:'court',title:'Verdict',primary_event_type:'JUDICIAL',categories:['Weapons'],published:now},
    {id:'only-court',title:'Sentence',primary_event_type:'OTHER_CT',category:'Legal / Judicial',published:now},
    {id:'arrest',title:'Fresh arrest',primary_event_type:'ARREST',category:'Legal / Judicial',published:now},
    {id:'weapons',title:'Seizure',primary_event_type:'OTHER_CT',categories:['Legal / Judicial','Weapons'],published:now},
  ]};
  for(const file of ['events-lite.json','events.json']){
    const {data,source}=await runLoader({[file]:database});
    assert.equal(source,file);
    assert.deepEqual(data.recent_events.map(e=>e.id),['arrest','weapons']);
    assert.deepEqual(data.recent_events.map(e=>e.categories),[['Arrests'],['Weapons']]);
    assert.equal(data.database_summary.total_events,2);
    assert.deepEqual(data.database_summary.by_category,{Arrests:1,Weapons:1});
  }
});

test('the old all-events map scope cannot show or count judicial records',()=>{
  const h=mapScopeHarness();
  assert.ok(!plain(h.ids('ALL',180)).scope.includes('l1'));
  assert.ok(!plain(vm.runInContext('mapScopeCandidates().map(e=>e.id)',h.context)).includes('l1'));
  assert.equal(plain(h.ids('Legal / Judicial',7)).state,'ATTACKS');
});

test('a stale Worker answer excludes court rows from the list, match counter and export selection',async()=>{
  const c=unifiedQueryHarness();
  let status;
  c.setDatabaseStatus=text=>{status=text;};
  c.fetchDatabaseAnswer=async()=>({events:[
    {key:'db-court',title:'Verdict',primary_event_type:'JUDICIAL',categories:['Weapons']},
    {key:'db-arrest',title:'Arrest',primary_event_type:'ARREST',categories:['Legal / Judicial']},
    {key:'bg-rad',title:'Nuclear regulation',categories:['Radiological/Nuclear'],archive_only:true},
  ],total:3});
  await c.queryDatabase();
  assert.deepEqual(plain(c.databaseResults.map(e=>e._mapKey)),['db-arrest','bg-rad']);
  assert.deepEqual(plain(c.databaseResults[0].categories),['Arrests']);
  assert.equal(status,'2 records match');
  c.databaseResultsCurrent=()=>true;
  c.chronologySelectedKeys=new Set(['db-court','db-arrest','bg-rad']);
  // Guard a selection made before the Worker update as well.
  c.databaseResults.push({_mapKey:'db-court',primary_event_type:'JUDICIAL'});
  vm.runInContext(extract('selectedDatabaseEvents'),c);
  assert.deepEqual(plain(c.selectedDatabaseEvents().map(e=>e._mapKey)),['db-arrest','bg-rad']);
});
