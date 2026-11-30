// A Situation Report counts the records the Database list shows for the same filters, held
// reports aside. An incident that reaches CT Atlas after its article is a day old is in the
// periods of the day it arrived (added_at), in a report as on the map and in the list, and
// the model reads when it arrived. On 27 Nov 2026 at 12:07 UTC the list showed 138 records
// for the last 24 hours, 2 of them held, and the report counted 93: it left out 43, 15 of
// them attacks, and counted 33 of those in the previous period instead. See
// tests/late-additions.test.cjs for the map and the list.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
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
// older event that reached CT Atlas in its period, and a report never presents it as new.
test('the model is told that a record with added_at is an older event that reached CT Atlas late',async()=>{
  const {SYSTEM_INSTRUCTION}=await load('shared.js');
  const told=SYSTEM_INSTRUCTION.split(/\n\s*\n/).map(text=>text.replace(/\s+/g,' ').trim())
    .filter(text=>text.includes('added_at'));
  assert.equal(told.length,1,'one paragraph names added_at');
  assert.match(told[0],/^A record that carries added_at was added to CT Atlas during its period although its article date is older: /);
  assert.match(told[0],/: write it as an earlier event that reached CT Atlas late, with its own date, /);
  assert.match(told[0],/, and never present it as new activity in the period\.$/);
  assert.equal(told[0].split(/[.?!] /).length,1,'one sentence');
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
