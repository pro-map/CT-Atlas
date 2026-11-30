// A Situation Report counts the records the Database list shows for the same filters, held
// reports aside. An incident that reaches CT Atlas after its article is a day old is in the
// periods of the day it arrived (added_at), in a report as on the map and in the list, and
// the model reads when it arrived. On 27 Nov 2026 at 12:07 UTC the list showed 138 records
// for the last 24 hours, 2 of them held, and the report counted 93: it left out 43, 15 of
// them attacks, and counted 33 of those in the previous period instead. See
// tests/late-additions.test.cjs for the map and the list.

// The page's source list dates a card in the reader's time zone: this file reads it in UTC,
// as CI does, so that its days hold on any machine (Node applies a TZ set at run time, on
// Windows too).
process.env.TZ='UTC';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {pathToFileURL}=require('node:url');
const {realDatabasePath}=require('./helpers/real-database.cjs');

const load=name=>import(pathToFileURL(path.resolve('cloudflare-worker',name)).href);
const HOUR=3600000, DAY=24*HOUR;
const NOW=new Date('2026-11-27T12:07:00Z');
const ago=ms=>new Date(NOW.getTime()-ms).toISOString();
const ids=events=>events.map(event=>event.id).sort();

function record(id,dates,extra={}){
  return {id,title:`Record ${id}`,summary:'Summary.',category:'Attacks',categories:['Attacks'],
    primary_event_type:'ATTACK',is_attack:true,country:'Somalia',country_code:'SO',region:'Africa',
    actor_group:'Northern Front',incident_id:`inc-${id}`,url:`https://example.test/${id}`,source:'Outlet',
    source_count:1,ai_relevance_score:50,...dates,...extra};
}
const raid={category:'Counter Terrorism Action',categories:['Counter Terrorism Action'],primary_event_type:'CT_OPERATION',
  is_attack:false,country:'France',country_code:'FR',region:'Europe',actor_group:'Coastal Cell'};
const arrest={category:'Arrests',categories:['Arrests'],primary_event_type:'ARREST',is_attack:false,
  country:'Germany',country_code:'DE',region:'Europe',actor_group:''};
const EVENTS=[
  record('fresh',{published:ago(3*HOUR)}),
  record('late',{published:ago(2*DAY),added_at:ago(3*HOUR)}),
  record('late-week',{published:ago(9*DAY),added_at:ago(2*HOUR)}),
  record('arrived-yesterday',{published:ago(5*DAY),added_at:ago(30*HOUR)}),
  record('yesterday',{published:ago(36*HOUR)}),
  record('yesterday-late',{published:ago(40*HOUR),added_at:ago(26*HOUR)}),
  record('day-before',{published:ago(2*DAY)}),
  record('undated',{published:'not a date',added_at:ago(HOUR)}),
  record('no-article-date',{added_at:ago(HOUR)}),
  record('future-arrival',{published:ago(3*DAY),added_at:ago(-2*HOUR)}),
  record('unreadable-arrival',{published:ago(3*DAY),added_at:'garbage'}),
  record('future-article',{published:ago(-3*HOUR),added_at:ago(HOUR)}),
  record('future-only',{published:ago(-3*HOUR)}),
  record('edge-article',{published:ago(DAY)}),
  record('edge-arrival',{published:ago(4*DAY),added_at:ago(DAY)}),
  record('arrived-now',{published:ago(3*DAY),added_at:NOW.toISOString()}),
  record('event-dated',{event_date:ago(5*HOUR)}),
  record('held-late',{published:ago(2*DAY),added_at:ago(HOUR)},{held_for_corroboration:true}),
  record('held-fresh',{published:ago(2*HOUR)},{held_for_corroboration:true}),
  record('raid-late',{published:ago(3*DAY),added_at:ago(5*HOUR)},raid),
  record('raid-week',{published:ago(12*DAY),added_at:ago(8*DAY)},raid),
  record('arrest-late',{published:ago(20*DAY),added_at:ago(18*DAY)},arrest),
  record('old-late',{published:ago(100*DAY),added_at:ago(60*DAY)}),
  record('ancient',{published:ago(400*DAY)}),
];
const DATABASE={last_updated:NOW.toISOString(),events:EVENTS};
const SCOPES=[
  {region:'GLOBAL',topic:'ALL',actorGroup:'ALL'},
  {region:'REGION:AFRICA',topic:'ALL',actorGroup:'ALL'},
  {region:'REGION:EUROPE',topic:'Counter Terrorism Action',actorGroup:'ALL'},
  {region:'GLOBAL',topic:'ALL',actorGroup:'Coastal Cell'},
  {region:'Germany',topic:'Arrests',actorGroup:'Unspecified / no named group'},
];

// The Database panel's list as the page builds it (fetchDatabaseAnswer in index.html).
async function databaseList(db,{region,topic,actorGroup},periodDays,now){
  const {databaseAnswer,fetchRadnucBackground,parseDatabaseFilters}=await load('database-query.js');
  const body={region,topic,actor_group:actorGroup,period_days:periodDays};
  const background=await fetchRadnucBackground({},parseDatabaseFilters(body),now);
  return databaseAnswer(db,body,now,background).events;
}

test('a report counts exactly the records the Database list shows on the same filters, held reports aside',async()=>{
  const {reportSelection}=await load('report-selection.js');
  const {ALLOWED_PERIODS}=await load('shared.js');
  for(const periodDays of ALLOWED_PERIODS){
    for(const scope of SCOPES){
      const label=`${JSON.stringify(scope)}, ${periodDays} days`;
      const listed=await databaseList(DATABASE,scope,periodDays,NOW);
      const expected=ids(listed.filter(row=>!row.held_for_corroboration));
      const selection=reportSelection(DATABASE,{...scope,periodDays,compare:true},NOW);
      assert.deepEqual(ids(selection.current_events),expected,label);
      assert.equal(selection.current_stats.record_count,expected.length,label);
    }
  }
  const day=await databaseList(DATABASE,SCOPES[0],1,NOW);
  assert.ok(day.some(row=>row.id==='held-late'&&row.held_for_corroboration),'the list shows a held report with its flag');
});

test('the Database list says so: a report counts the same records, by the same period rule',()=>{
  // Its header comment said that a report chose its events by a rule of its own, and so could
  // cover fewer events than the list on the same filters.
  const source=fs.readFileSync('cloudflare-worker/database-query.js','utf8');
  const header=source.slice(0,source.indexOf('\nimport')).replace(/^\/\/ ?/gm,'').replace(/\s+/g,' ');
  assert.doesNotMatch(header,/own rule|fewer events than the list/);
  assert.match(header,/a record is in a period when its article date or its added_at, the time CT Atlas added it, falls in it\./);
  assert.match(header,/A report on the same filters leaves them out, and otherwise counts the same records of the events database: report-selection\.js writes out the same rule\./);
});

test('report-selection.js says so too: a report is written from the records of the Database list',()=>{
  // Its header comment said that the selection followed the Report Generator's own rules.
  const source=fs.readFileSync('cloudflare-worker/report-selection.js','utf8');
  const header=source.slice(0,source.indexOf('\nimport')).replace(/^\/\/ ?/gm,'').replace(/\s+/g,' ');
  assert.doesNotMatch(header,/own rules/);
  assert.match(header,/^The events a Report Generator report is written from: the records the Database list shows for the same place, category, group and period \(by article date or added_at\), held reports aside, /);
});

test('a late arrival is current in the period it reached CT Atlas, and counted once',async()=>{
  const {reportSelection}=await load('report-selection.js');
  const params={...SCOPES[0],periodDays:1,compare:true};
  const selection=reportSelection(DATABASE,params,NOW);
  const current=ids(selection.current_events), previous=ids(selection.previous_events);
  assert.ok(current.includes('late'),'an article of two days ago, added three hours ago');
  assert.ok(!previous.includes('late'),'not also in the previous period by its article');
  assert.ok(current.includes('late-week')&&current.includes('raid-late'));
  assert.ok(current.includes('undated')&&current.includes('no-article-date'),'without a readable article date, its arrival decides');
  assert.ok(current.includes('future-article'),'an article dated ahead of now, added an hour ago');
  assert.ok(current.includes('edge-article')&&current.includes('edge-arrival'),'the start of the period is in it');
  assert.ok(current.includes('arrived-now'),'and so is its end');
  assert.ok(current.includes('event-dated'),'an article date in another field than published');
  assert.ok(previous.includes('arrived-yesterday'),'an older article added yesterday is in the previous period');
  assert.ok(previous.includes('yesterday')&&previous.includes('yesterday-late')&&previous.includes('day-before'));
  for(const id of ['future-arrival','unreadable-arrival','future-only','held-late','held-fresh','ancient']){
    assert.ok(!current.includes(id)&&!previous.includes(id),id);
  }
  assert.deepEqual(current.filter(id=>previous.includes(id)),[]);
  const alone=reportSelection(DATABASE,{...params,compare:false},NOW);
  assert.deepEqual(ids(alone.current_events),current,'the comparison does not change the current period');
  assert.deepEqual(alone.previous_events,[]);
  assert.equal(alone.previous_stats.record_count,0);
});

// The model reads each record's article date against the period it is listed in. A record
// that only its arrival places there carries its added_at: the model can then tell an older
// incident that reached CT Atlas in the period from one that happened in it.
function assertArrivalsSent(selection,periodDays,now,source,label){
  const end=now.getTime(), start=end-periodDays*DAY;
  for(const [events,from,to] of [[selection.current_events,start,end],[selection.previous_events,start-periodDays*DAY,start]]){
    for(const event of events){
      const date=Date.parse(event.date);
      if(date>=from&&date<=to) assert.ok(!('added_at' in event),`${event.id}, ${label}: placed by its article date`);
      else assert.equal(event.added_at,new Date(source.get(event.id).added_at).toISOString(),`${event.id}, ${label}`);
    }
  }
}

test('a record that only its arrival places in its period goes to the model with its added_at',async()=>{
  const {reportSelection}=await load('report-selection.js');
  const {ALLOWED_PERIODS}=await load('shared.js');
  const source=new Map(EVENTS.map(event=>[event.id,event]));
  for(const periodDays of ALLOWED_PERIODS){
    for(const scope of SCOPES){
      const selection=reportSelection(DATABASE,{...scope,periodDays,compare:true},NOW);
      assertArrivalsSent(selection,periodDays,NOW,source,`${JSON.stringify(scope)}, ${periodDays} days`);
    }
  }
  const day=reportSelection(DATABASE,{...SCOPES[0],periodDays:1,compare:true},NOW);
  const sent=id=>[...day.current_events,...day.previous_events].find(event=>event.id===id);
  assert.equal(sent('late').added_at,ago(3*HOUR),'an article of two days ago, added three hours ago');
  assert.equal(sent('arrived-yesterday').added_at,ago(30*HOUR),'in the previous period by its arrival');
  assert.equal(sent('undated').date,'');
  assert.equal(sent('undated').added_at,ago(HOUR),'no readable article date');
  assert.equal(sent('future-article').added_at,ago(HOUR),'an article dated ahead of now');
  for(const id of ['fresh','event-dated','edge-article','yesterday','yesterday-late','day-before']){
    assert.ok(!('added_at' in sent(id)),`${id}: its article date places it`);
  }
  const week=reportSelection(DATABASE,{...SCOPES[0],periodDays:7,compare:true},NOW);
  assert.ok(!('added_at' in week.current_events.find(event=>event.id==='late')),'a late arrival its article date places');
});

// The prompt says what that added_at means, in one sentence of its body: such a record is an
// older event that reached CT Atlas in its period, and a report never presents it as new. Nor
// the counts that include it: its period's stats count it (stats(current) in
// report-selection.js), and the model reads only some of the records they count.
test('the model is told that a record with added_at is an older event that reached CT Atlas late',async()=>{
  const {SYSTEM_INSTRUCTION}=await load('shared.js');
  const told=SYSTEM_INSTRUCTION.split(/\n\s*\n/).map(text=>text.replace(/\s+/g,' ').trim())
    .filter(text=>text.includes('added_at'));
  assert.equal(told.length,1,'one paragraph names added_at');
  assert.match(told[0],/^A record that carries added_at was added to CT Atlas during its period although its article date is older, /);
  assert.match(told[0],/, and its period's stats count it: /);
  assert.match(told[0],/: write it as an earlier event that reached CT Atlas late, with its own date, /);
  assert.match(told[0],/, and never present it, or the counts that include it, as new activity in the period\.$/);
  assert.equal(told[0].split(/[.?!] /).length,1,'one sentence');
});

test('a late arrival is counted in the stats of the period it is listed in, as the prompt says',async()=>{
  const {reportSelection}=await load('report-selection.js');
  const params={...SCOPES[0],periodDays:1,compare:true};
  const counted=reportSelection(DATABASE,params,NOW).current_stats;
  const without=reportSelection({...DATABASE,events:EVENTS.filter(event=>event.id!=='late')},params,NOW).current_stats;
  const attacks=stats=>stats.top_countries_by_incident_activity.find(row=>row.name==='Somalia').unique_attacks;
  assert.equal(counted.record_count,without.record_count+1,'its record');
  assert.equal(attacks(counted),attacks(without)+1,'and its attack');
});

// A report through the Worker entry (index.js), with a fake gate and a fake Gemini as in
// tests/gemini-daily-cap-worker.test.cjs: what the model got, and the report the page and the
// cache got back.
async function generatedReport(params,selection){
  const {default:worker}=await load('index.js');
  const gate=[],requests=[],elsewhere=[],pending=[];
  const answers={'/session-get':{username:'analyst'},'/acquire':{permit_id:'permit'},'/cache-get':{hit:false}};
  const stub={fetch:async(url,init)=>{
    const route=new URL(url).pathname, payload=JSON.parse(init.body);
    gate.push({route,payload});
    return Response.json(route==='/gemini-claim'?{ok:true,model:payload.candidates[0]}:answers[route]||{ok:true});
  }};
  const realFetch=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{
    if(!String(url).startsWith('https://generativelanguage.googleapis.com/')){
      elsewhere.push(String(url));
      throw new TypeError('no network in this test');
    }
    requests.push(JSON.parse(init.body));
    return Response.json({output_text:JSON.stringify({title:'Report',analysis:'An older attack reached CT Atlas in the period [S01].'})});
  };
  try{
    const body={user_id:'analyst',region:params.region,topic:params.topic,actor_group:params.actorGroup,
      period_days:params.periodDays,compare:params.compare,selection};
    const env={AUTH_USERS_JSON:JSON.stringify({analyst:'a'.repeat(64)}),ALLOWED_ORIGIN:'https://x.test',
      GEMINI_API_KEY:'invented-key',REPORT_GATE:{idFromName:name=>name,get:()=>stub}};
    const response=await worker.fetch(new Request('https://worker.test/report',{method:'POST',
      headers:{'Content-Type':'application/json','X-Session-Token':'invented-token'},body:JSON.stringify(body)}),
      env,{waitUntil:promise=>pending.push(promise)});
    await Promise.allSettled(pending);
    assert.deepEqual(elsewhere,[],'nothing but Gemini is fetched');
    return {status:response.status,report:await response.json(),requests,
      cacheKey:gate.find(call=>call.route==='/cache-get')?.payload.cacheKey,
      cached:gate.find(call=>call.route==='/cache-put')?.payload.report};
  }finally{
    globalThis.fetch=realFetch;
  }
}

test('a report lists when each late arrival reached CT Atlas, as the model read it',async()=>{
  const {reportSelection}=await load('report-selection.js');
  const params={...SCOPES[0],periodDays:1,compare:true};
  const selection=JSON.parse(JSON.stringify(reportSelection(DATABASE,params,NOW)));
  const sent=[...selection.current_events,...selection.previous_events];
  assert.ok(selection.current_events.some(event=>event.added_at)&&selection.previous_events.some(event=>event.added_at),
    'late arrivals in both periods');
  const {status,report,requests,cached}=await generatedReport(params,selection);
  assert.equal(status,200);
  assert.equal(requests.length,1);
  assert.match(requests[0].system_instruction,/A record that carries added_at was added to CT Atlas/);
  const dataset=JSON.parse(requests[0].input.slice(requests[0].input.indexOf('{')));
  const read=[...dataset.current_period.priority_events,...dataset.comparison_period.priority_events];
  assert.deepEqual(read.map(event=>event.added_at),sent.map(event=>event.added_at),'the model reads each added_at');
  assert.equal(report.sources.length,sent.length);
  sent.forEach((event,index)=>{
    const listed=report.sources[index];
    assert.equal(listed.title,event.title);
    assert.equal(listed.date,event.date,`${event.id} keeps its article date`);
    if(event.added_at) assert.equal(listed.added_at,event.added_at,`${event.id}: only its arrival places it`);
    else assert.ok(!('added_at' in listed),`${event.id}: its article date places it`);
  });
  assert.deepEqual(cached.sources,report.sources,'and so does the report served from the cache');
});

// A report cached before these changes was written without that sentence and lists no added_at,
// under the key of the same selection: the version in the key makes it a miss for the 8 hours
// (CACHE_TTL_MS) it would otherwise still be served.
test('a report cached before late arrivals were explained is a cache miss',async()=>{
  const {sha256,COVERAGE_NOTE,REPORT_GENERATOR_VERSION}=await load('shared.js');
  const {reportSelection,acceptReportSelection}=await load('report-selection.js');
  const params={...SCOPES[0],periodDays:1,compare:true};
  const selection=JSON.parse(JSON.stringify(reportSelection(DATABASE,params,NOW)));
  const {cacheKey}=await generatedReport(params,selection);
  const input=acceptReportSelection(selection,{...params,coverageNote:COVERAGE_NOTE},NOW);
  const selectionHash=await sha256(JSON.stringify([input.currentSourced,input.previousSourced,input.currentStats,
    input.previousStats,input.storyEvents.map(event=>event.original_title)]));
  const key=version=>sha256(JSON.stringify({...params,databaseVersion:input.databaseVersion,selection:selectionHash,version}));
  // tests/background-corpus.test.cjs pins the version itself.
  assert.equal(cacheKey,await key(REPORT_GENERATOR_VERSION));
  assert.notEqual(cacheKey,await key('report-v13-no-judicial'));
});

// The page's source list (reportSourcesHtml in index.html), run on its own.
function sourceCards(sources){
  const html=fs.readFileSync('index.html','utf8');
  const extract=name=>{
    const start=html.indexOf(`function ${name}(`);
    assert.ok(start>=0,name);
    let depth=0,i=html.indexOf('{',start);
    for(;i<html.length;i++){
      if(html[i]==='{')depth++;
      else if(html[i]==='}'&&--depth===0)break;
    }
    return html.slice(start,i+1);
  };
  const context=vm.createContext({document:{getElementById:()=>null}});
  vm.runInContext(['escapeHtml','safeHttpUrl','reportSourcesHtml'].map(extract).join('\n'),context);
  return context.reportSourcesHtml(sources,{cited_source_ids:[]}).split('<article').slice(1)
    .map(card=>card.match(/class="deep-evidence-meta">([^<]*)</)[1]);
}

test('the source list says when a late arrival reached CT Atlas, dated like its article',()=>{
  // Read in UTC (process.env.TZ at the top of this file): noon UTC is another day from UTC+12.
  assert.deepEqual(sourceCards([
    {id:'S01',title:'Older attack',source:'Outlet',date:'2026-11-25T12:00:00.000Z',added_at:'2026-11-27T12:00:00.000Z',country:'Somalia'},
    {id:'S02',title:'Attack of the day',source:'Outlet',date:'2026-11-27T12:00:00.000Z',country:'Somalia'},
    {id:'S03',title:'No article date',source:'Outlet',date:'',added_at:'2026-11-27T12:00:00.000Z',country:'Mali'},
    {id:'S04',title:'Unreadable arrival',source:'Outlet',date:'2026-11-25T12:00:00.000Z',added_at:'garbage'},
    {id:'C01',title:'Context',source:'Paper',date:'2026-11-25T12:00:00.000Z',kind:'context',context_kind:'related_article'},
  ]),[
    '25 Nov 2026 · Added to CT Atlas 27 Nov 2026 · Somalia',
    '27 Nov 2026 · Somalia',
    'Date unavailable · Added to CT Atlas 27 Nov 2026 · Mali',
    '25 Nov 2026',
    '25 Nov 2026',
  ]);
});

test('the current and previous periods together hold what the Database lists for twice the period',async()=>{
  const {reportSelection}=await load('report-selection.js');
  const {matchesDatabaseFilters}=await load('shared.js');
  for(const periodDays of [1,7,30,90]){
    for(const scope of SCOPES){
      const label=`${JSON.stringify(scope)}, ${periodDays} days`;
      const selection=reportSelection(DATABASE,{...scope,periodDays,compare:true},NOW);
      const twice=EVENTS.filter(event=>event.held_for_corroboration!==true
        &&matchesDatabaseFilters(event,{...scope,periodDays:2*periodDays},NOW));
      assert.deepEqual([...ids(selection.current_events),...ids(selection.previous_events)].sort(),ids(twice),label);
      assert.equal(selection.current_stats.record_count+selection.previous_stats.record_count,twice.length,label);
    }
  }
});

test('on the real database, a report counts what the Database list shows for 24 hours and 7 days',async()=>{
  // The periods late arrivals reach: an article is collected at most a few days late.
  const {reportSelection}=await load('report-selection.js');
  const db=JSON.parse(fs.readFileSync(realDatabasePath(),'utf8'));
  const now=new Date(db.last_updated);
  assert.ok(!Number.isNaN(now.getTime()),'the database says when it was last updated');
  const source=new Map(db.events.map(event=>[String(event.id),event]));
  for(const periodDays of [1,7]){
    const listed=(await databaseList(db,SCOPES[0],periodDays,now)).filter(row=>!row.held_for_corroboration);
    const selection=reportSelection(db,{...SCOPES[0],periodDays,compare:true},now);
    assert.equal(selection.current_stats.record_count,listed.length,`${periodDays} days`);
    const listedIds=new Set(listed.map(row=>row.id));
    assert.deepEqual(selection.current_events.filter(event=>!listedIds.has(event.id)),[],`${periodDays} days`);
    assertArrivalsSent(selection,periodDays,now,source,`real database, ${periodDays} days`);
  }
});

// The note that a period's counts are not comparable, for it reaches back before collection
// expanded on 13 Oct 2026 (coverage_note), goes by when CT Atlas collected each record. On the
// database of 30 Nov 05:59 UTC, two late arrivals with articles of 15 Jun and 20 Jul, added on
// 28 and 29 Nov, put it on the current period of Global 7- and 30-day reports and on the
// previous one of a Global 24-hour report, and the prompt has the model call such a period
// collected more narrowly.
test('a late arrival never marks its period as collected before the 13 Oct expansion',async()=>{
  const {stats}=await load('shared.js');
  const {reportSelection}=await load('report-selection.js');
  const noted=events=>'coverage_note' in stats(events);
  const june=record('june',{published:'2026-06-15T07:00:00Z',added_at:ago(5*HOUR)});
  const october=record('october',{published:'2026-10-05T10:00:00Z'});
  assert.equal(noted([june]),false,'an old article found by today\'s queries');
  assert.equal(noted([october]),true,'an article from before the expansion, without added_at');
  assert.equal(noted([{...june,added_at:'garbage'}]),true,'an unreadable added_at: its article date');
  assert.equal(noted([record('early',{published:'2026-10-01T10:00:00Z',added_at:'2026-10-02T10:00:00Z'})]),true,
    'added before the expansion');
  assert.equal(noted([record('edge',{published:'2026-06-15T07:00:00Z',added_at:'2026-10-13T00:00:00Z'})]),false,
    'added as it began');
  const db={last_updated:NOW.toISOString(),events:[june,october,record('fresh',{published:ago(HOUR)})]};
  for(const periodDays of [7,30]){
    const selection=reportSelection(db,{...SCOPES[0],periodDays,compare:true},NOW);
    assert.ok(selection.current_events.some(event=>event.id==='june'),`${periodDays} days`);
    assert.ok(!('coverage_note' in selection.current_stats),`${periodDays} days`);
  }
  const month=reportSelection(db,{...SCOPES[0],periodDays:30,compare:true},NOW);
  assert.ok(month.previous_events.some(event=>event.id==='october'),'28 Sep to 28 Oct');
  assert.ok('coverage_note' in month.previous_stats,'reaches back before the expansion');
});

test('on the real database, the current 7 and 30 days are never marked as collected before the expansion',async()=>{
  // Both start after 13 Oct 2026, and CT Atlas collected all they count since.
  const {reportSelection}=await load('report-selection.js');
  const db=JSON.parse(fs.readFileSync(realDatabasePath(),'utf8'));
  const now=new Date(db.last_updated);
  for(const periodDays of [7,30]){
    assert.ok(now.getTime()-periodDays*DAY>Date.parse('2026-10-13T00:00:00Z'),`${periodDays} days`);
    const selection=reportSelection(db,{...SCOPES[0],periodDays,compare:false},now);
    assert.ok(!('coverage_note' in selection.current_stats),`${periodDays} days`);
  }
});

test('the selection imports only names that the shared.js of an open tab already has',()=>{
  // shared.js exported these before the page began to build the selection (16 Nov 2026). A tab
  // keeps the shared.js it loaded first until it is reloaded, and a name added since would fail
  // the import there: the report would stop at "The events database could not be loaded."
  const longExported=new Set(['cleanText','matchesRegion','matchesTopic','matchesGroup','parseEventDate',
    'priority','stats','compactEvent','MAX_EVENTS_CURRENT','MAX_EVENTS_PREVIOUS']);
  const source=fs.readFileSync('cloudflare-worker/report-selection.js','utf8');
  assert.deepEqual(source.match(/from "\.\/[^"]+";/g),['from "./shared.js";'],'one module, shared.js');
  const names=source.match(/^import \{([^}]*)\} from "\.\/shared\.js";/m)[1].split(',').map(name=>name.trim()).filter(Boolean);
  assert.deepEqual(names.filter(name=>!longExported.has(name)),[]);
});
