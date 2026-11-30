const {test,before}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {spawnSync}=require('node:child_process');

// events-lite.json is the active events.json scope minus the collector's bookkeeping fields
// (tools/events-lite-excluded-fields.json). These tests prove that removing them changes
// nothing the map, the report generator, Quick Ask or Deep Search produce, that the Database
// panel's loader falls back to the full file when the lite one is unavailable, and that the map
// stops at the lite file instead. Judicial retirement is the shared event policy, applied
// independently by all consumers.

const read=file=>fs.readFileSync(file,'utf8');
const excluded=JSON.parse(read('tools/events-lite-excluded-fields.json'));
const {realDatabasePath}=require('./helpers/real-database.cjs');
const fullText=read(realDatabasePath());
const full=JSON.parse(fullText);

let liteDir;
let lite;
let liteBytes;
let activeEvents;

function findPython(){
 for(const name of ['python3','python','py']){
  const r=spawnSync(name,['--version'],{encoding:'utf8'});
  if(!r.error&&r.status===0)return name;
 }
 return null;
}

before(()=>{
 const python=findPython();
 assert.ok(python,'python is required to build events-lite.json');
 liteDir=fs.mkdtempSync(path.join(os.tmpdir(),'events-lite-'));
 const output=path.join(liteDir,'events-lite.json');
 const run=spawnSync(python,['tools/build_events_lite.py','--input','events.json','--output',output],{encoding:'utf8'});
 assert.equal(run.status,0,run.stderr||run.stdout);
 liteBytes=fs.statSync(output).size;
 lite=JSON.parse(read(output));
 const activePath=path.join(liteDir,'active-source.json');
 const activeRun=spawnSync(python,['-c',
  'import json,sys; from retired_categories import active_event,is_retired_judicial_event; '+
  'data=json.load(open("events.json",encoding="utf-8")); '+
  'json.dump([active_event(e) for e in data["events"] if not is_retired_judicial_event(e)],'+
  'open(sys.argv[1],"w",encoding="utf-8"),ensure_ascii=False)',activePath],{encoding:'utf8'});
 assert.equal(activeRun.status,0,activeRun.stderr||activeRun.stdout);
 activeEvents=JSON.parse(read(activePath));
});

// ---------------------------------------------------------------- the file itself

test('the lite file is materially smaller than the full database',()=>{
 assert.ok(liteBytes<Buffer.byteLength(fullText)*0.6,`lite ${liteBytes} vs full ${Buffer.byteLength(fullText)}`);
});

test('the lite file preserves every active event in order and every top-level key',()=>{
 assert.equal(lite.events.length,activeEvents.length);
 assert.deepEqual(lite.events.map(e=>e.id),activeEvents.map(e=>e.id));
 for(const key of Object.keys(full)){
  if(key==='events')continue;
  assert.deepEqual(lite[key],key==='number_of_events'?activeEvents.length:full[key],key);
 }
 assert.equal(lite.lite.source_event_count,full.events.length);
 assert.equal(lite.lite.retired_judicial_count,full.events.length-activeEvents.length);
 assert.equal(lite.last_updated,full.last_updated,'the report cache key reads last_updated');
});

test('active events lose exactly the excluded fields, gain only the derived flags, and nothing else',()=>{
 const drop=new Set(excluded);
 activeEvents.forEach((event,i)=>{
  assert.ok(!('attack_update' in event),'the flag is never stored in events.json');
  assert.ok(!('held_for_corroboration' in event),'the flag is never stored in events.json');
  const expected=Object.fromEntries(Object.entries(event).filter(([k])=>!drop.has(k)));
  const {attack_update:flag,held_for_corroboration:held,...kept}=lite.events[i];
  assert.ok(flag===undefined||flag===true,`event #${i}`);
  assert.ok(held===undefined||(held===true&&flag===true),`event #${i}`);
  assert.deepEqual(kept,expected,`event #${i}`);
 });
});

// ---------------------------------------------------------------- nobody reads an excluded field

const consumerFiles=[
 'index.html',
 ...fs.readdirSync('cloudflare-worker').filter(f=>f.endsWith('.js')).map(f=>`cloudflare-worker/${f}`),
 ...fs.readdirSync('.').filter(f=>f.endsWith('.js')||(f.endsWith('.html')&&f!=='index.html'))
];

test('no code of the map, the pages or the Worker reads an excluded field',()=>{
 const offenders=[];
 for(const file of consumerFiles){
  const source=read(file);
  for(const name of excluded){
   const pattern=new RegExp(`\\.${name}\\b|\\[\\s*["'\`]${name}["'\`]\\s*\\]|["'\`]${name}["'\`]\\s*:|\\b${name}\\s*:`);
   if(pattern.test(source))offenders.push(`${file}: ${name}`);
  }
 }
 assert.deepEqual(offenders,[],'these fields are read by code but excluded from events-lite.json');
});

test('map consumers do not enumerate or spread whole events beyond transparent scope normalization',()=>{
 const html=read('index.html').replace(/\r\n/g,'\n');
 // The ingress normalization copies a record to strip a retired secondary
 // label without changing or consuming its other evidence. Downstream UI
 // consumers still must not enumerate records or depend on bookkeeping fields.
 const normalization=extractBrowserFunction(html,'normalizeActiveEvent');
 assert.match(normalization,/const result = \{ \.\.\.event \};/);
 const source=html.replace(normalization,'');
 assert.doesNotMatch(source,/Object\.(keys|entries|values)\(\s*(event|e|item)\s*\)/);
 assert.doesNotMatch(source,/\.\.\.\s*(event|e)\s*[,})]/);
});

// ---------------------------------------------------------------- the Worker gives the same answers

const sharedSource=read('cloudflare-worker/shared.js').replace(/export /g,'');
const deepSource=read('cloudflare-worker/deep-search.js')
 .replace(/import\s*\{[\s\S]*?\}\s*from\s*["']\.\/[^"']+["'];\s*/g,'')
 .replace(/export /g,'');

function sharedContext(){
 const c=vm.createContext({crypto,fetch:async()=>({}),TextEncoder,console});
 vm.runInContext(sharedSource,c);
 return c;
}

function moduleContext(shared,source,file){
 const block=read(file).match(/^import\s*\{([\s\S]*?)\}\s*from\s*"\.\/shared.js"/m)[1];
 const names=block.split(',').map(s=>s.trim()).filter(Boolean);
 const injected=Object.fromEntries(names.map(n=>[n,vm.runInContext(`typeof ${n}==='undefined'?undefined:${n}`,shared)]));
 const c=vm.createContext({...injected,fetch:async()=>({}),URL,URLSearchParams,AbortSignal,setTimeout:fn=>fn(),console});
 vm.runInContext(source,c);
 return c;
}

const NOW='2026-09-26T12:00:00Z';

// Same steps as the /report route in cloudflare-worker/index.js, for every region x topic x period.
function reportPipeline(shared,events,regions,topics,periods){
 const run=vm.runInContext(`(function(events,regions,topics,periods,nowText){
  const out=[];
  const now=new Date(nowText);
  for(const region of regions)for(const topic of topics){
   const matching=events.filter(e=>matchesRegion(e,region)&&matchesTopic(e,topic));
   for(const periodDays of periods){
    const currentStart=new Date(now.getTime()-periodDays*86400000);
    const previousStart=new Date(currentStart.getTime()-periodDays*86400000);
    const current=[],previous=[];
    for(const event of matching){
     const dt=parseEventDate(event);
     if(!dt)continue;
     if(dt>=currentStart&&dt<=now)current.push(event);
     else if(dt>=previousStart&&dt<currentStart)previous.push(event);
    }
    current.sort((a,b)=>priority(b)-priority(a));
    previous.sort((a,b)=>priority(b)-priority(a));
    out.push(JSON.stringify({region,topic,periodDays,
     current:current.slice(0,MAX_EVENTS_CURRENT).map(compactEvent),
     previous:previous.slice(0,MAX_EVENTS_PREVIOUS).map(compactEvent),
     currentStats:stats(current),previousStats:stats(previous)}));
   }
  }
  return out;
 })`,shared);
 return run(events,regions,topics,periods,NOW);
}

function reportInputs(shared){
 const regionCodes=vm.runInContext("typeof REPORT_REGION_COUNTRY_CODES==='undefined'?{}:REPORT_REGION_COUNTRY_CODES",shared);
 const perCountry={};
 for(const event of full.events)perCountry[event.country]=(perCountry[event.country]||0)+1;
 const countries=Object.entries(perCountry).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([name])=>name);
 const categories=new Set();
 for(const event of full.events){
  if(event.category)categories.add(event.category);
  for(const c of event.categories||[])categories.add(c);
 }
 return {regions:['GLOBAL',...Object.keys(regionCodes),...countries],topics:['ALL',...categories],periods:[7,30,90]};
}

test('report generator: same selection, ranking, statistics and payload from lite as from full',()=>{
 const shared=sharedContext();
 const {regions,topics,periods}=reportInputs(shared);
 // attack_update is the lite file's one addition that reports read, and it is meant to
 // change the counts: with the flag copied over, the removed fields must change nothing.
 const key=event=>[event.id,event.published,event.title].join('|');
 const followUps=new Set(lite.events.filter(event=>event.attack_update===true).map(key));
 const stamped=full.events.map(event=>followUps.has(key(event))?{...event,attack_update:true}:event);
 const fromFull=reportPipeline(shared,stamped,regions,topics,periods);
 const fromLite=reportPipeline(shared,lite.events,regions,topics,periods);
 assert.equal(fromLite.length,fromFull.length);
 assert.ok(fromFull.length>100);
 const nonEmpty=fromFull.filter(s=>JSON.parse(s).current.length).length;
 assert.ok(nonEmpty>20,'the comparison must exercise real matches');
 for(let i=0;i<fromFull.length;i++)assert.equal(fromLite[i],fromFull[i],`report combination #${i}`);
});

test('the Worker never reads an excluded field, never enumerates a whole event',()=>{
 const shared=sharedContext();
 const accessed=new Set();
 const spy=event=>new Proxy(event,{
  get(target,key){if(typeof key==='string')accessed.add(key);return target[key];},
  has(target,key){if(typeof key==='string')accessed.add(key);return key in target;},
  ownKeys(target){accessed.add('<enumerated>');return Reflect.ownKeys(target);}
 });
 const spied=full.events.map(spy);
 const {regions,topics,periods}=reportInputs(shared);
 reportPipeline(shared,spied,regions,topics,periods);

 const deep=moduleContext(shared,deepSource,'cloudflare-worker/deep-search.js');
 vm.runInContext("(function(db){return candidateMapEvents(db,{startDt:new Date('2026-09-01T00:00:00Z')})})",deep)({events:spied});

 assert.ok(accessed.has('title')&&accessed.has('country'),'the spy must observe real reads');
 assert.ok(!accessed.has('<enumerated>'),'a whole event is enumerated (spread / Object.keys / JSON.stringify)');
 const read=[...accessed].filter(name=>excluded.includes(name));
 assert.deepEqual(read,[],'the Worker reads these fields, so they must not be excluded');
});

test('Deep Search: same Atlas records to compare against from lite as from full',()=>{
 const shared=sharedContext();
 const deep=moduleContext(shared,deepSource,'cloudflare-worker/deep-search.js');
 const candidates=vm.runInContext("(function(db){return JSON.stringify(candidateMapEvents(db,{startDt:new Date('2026-09-01T00:00:00Z')}))})",deep);
 // The hold is derived at publication, so the full file needs it stamped to compare.
 const held=new Set(lite.events.filter(event=>event.held_for_corroboration).map(event=>event.id));
 const fromFull=candidates({events:full.events.map(event=>held.has(event.id)?{...event,held_for_corroboration:true}:event)});
 assert.ok(JSON.parse(fromFull).length>500);
 assert.equal(candidates(lite),fromFull);
});

// ---------------------------------------- Database panel loading and fallback (no Worker route)

function fetchHarness(routes){
 const calls=[];
 const c=vm.createContext({crypto,TextEncoder,TextDecoder,console,URL,
  fetch:async(url,options)=>{
   calls.push({url,options:JSON.parse(JSON.stringify(options||null))});
   const route=routes[url];
   if(!route)throw new Error('network down');
   if(route instanceof Error)throw route;
   return route;
  }});
 vm.runInContext(sharedSource,c);
 // Results are built inside the vm realm: normalise them so deepEqual compares plain data.
 return {call:async (env,options)=>JSON.parse(JSON.stringify(await vm.runInContext('fetchEventsDatabase',c)(env,options))),calls};
}
// fetchEventsDatabase reads the byte stream; a loader that calls json() gets the same body.
const jsonResponse=(body,ok=true,status=200)=>({ok,status,json:async()=>body,get body(){return new Response(JSON.stringify(body)).body;}});
const brokenJson={ok:true,status:200,json:async()=>{throw new SyntaxError('Unexpected token');},get body(){return new Response('<!doctype html>').body;}};
const ENV={EVENTS_URL:'https://x.test/events.json',EVENTS_LITE_URL:'https://x.test/events-lite.json'};
const FULL={events:[{id:'f1',title:'full'}],last_updated:'full'};
const LITE={events:[{id:'l1',title:'lite'}],last_updated:'lite'};

test('fetchEventsDatabase reads the lite file and never touches the full one when it is good',async()=>{
 const h=fetchHarness({[ENV.EVENTS_LITE_URL]:jsonResponse(LITE),[ENV.EVENTS_URL]:jsonResponse(FULL)});
 const result=await h.call(ENV);
 assert.deepEqual(result,{ok:true,status:200,db:LITE,source:'lite'});
 assert.deepEqual(h.calls.map(c=>c.url),[ENV.EVENTS_LITE_URL]);
 assert.deepEqual(h.calls[0].options,{cf:{cacheTtl:60,cacheEverything:true}});
});

test('fetchEventsDatabase falls back to the full file when the lite one is missing or unusable',async()=>{
 const unusable={
  'lite is a 404':jsonResponse({},false,404),
  'lite is a 503':jsonResponse({},false,503),
  'lite is not JSON':brokenJson,
  'lite has no events array':jsonResponse({events:'nope'}),
  'lite has zero events':jsonResponse({events:[]}),
  'lite is null':jsonResponse(null),
  'lite is unreachable':new Error('boom')
 };
 for(const [label,liteRoute] of Object.entries(unusable)){
  const h=fetchHarness({[ENV.EVENTS_LITE_URL]:liteRoute,[ENV.EVENTS_URL]:jsonResponse(FULL)});
  const result=await h.call(ENV);
  assert.deepEqual(result,{ok:true,status:200,db:FULL,source:'full'},label);
  assert.deepEqual(h.calls.map(c=>c.url),[ENV.EVENTS_LITE_URL,ENV.EVENTS_URL],label);
 }
});

test('fetchEventsDatabase uses the full file alone when no lite URL is configured',async()=>{
 const h=fetchHarness({[ENV.EVENTS_URL]:jsonResponse(FULL)});
 const result=await h.call({EVENTS_URL:ENV.EVENTS_URL});
 assert.equal(result.source,'full');
 assert.deepEqual(h.calls.map(c=>c.url),[ENV.EVENTS_URL]);
});

test('fetchEventsDatabase reports failure when the full file is unavailable too',async()=>{
 const h=fetchHarness({[ENV.EVENTS_LITE_URL]:jsonResponse({},false,404),[ENV.EVENTS_URL]:jsonResponse({},false,503)});
 const result=await h.call(ENV);
 assert.deepEqual(result,{ok:false,status:503,db:null,source:'full'});
});

// fetchEventsDatabase is the page's loader (database-query.js passes it on), and no Worker module
// reads the events database: one parse costs 300-600 ms of CPU on a plan that allows 10 ms a
// request. The page builds the Database list, a report's selection and Deep Search's evidence
// from its own copy, and the routes tell a page too old for that to reload (409).
test('no Worker module reads the events database, and only database-query.js names the loader',()=>{
 const naming=[];
 for(const file of fs.readdirSync('cloudflare-worker').filter(f=>/\.m?js$/.test(f)&&f!=='shared.js')){
  const source=read(`cloudflare-worker/${file}`);
  assert.doesNotMatch(source,/\bfetchEventsDatabase\s*\(|\bEVENTS_(?:LITE_)?URL\b/,file);
  if(/\bfetchEventsDatabase\b/.test(source))naming.push(file);
 }
 assert.deepEqual(naming,['database-query.js']);
});

// A report is written from the selection the page sends (report-selection.js), and a page
// that sends none is told to reload: the report route has no database to read.
test('the report route never reads the events database',()=>{
 const source=read('cloudflare-worker/index.js');
 assert.doesNotMatch(source,/\bfetchEventsDatabase\b|\breportSelection\b|env\.EVENTS_(?:LITE_)?URL/);
});

test('wrangler.toml points EVENTS_LITE_URL next to EVENTS_URL',()=>{
 const toml=read('cloudflare-worker/wrangler.toml');
 const full=toml.match(/^EVENTS_URL\s*=\s*"([^"]+)"/m)[1];
 const lite=toml.match(/^EVENTS_LITE_URL\s*=\s*"([^"]+)"/m)[1];
 assert.equal(lite,full.replace(/events\.json$/,'events-lite.json'));
});

// ---------------------------------------------------------------- the map

function loaderHarness(routes){
 const html=read('index.html').replace(/\r\n/g,'\n');
 const calls=[];
 const window={};
 const c=vm.createContext({window,CATEGORY_ALIASES:new Map(),eventLooksLikeMaritimePiracy:()=>false,
  AbortController,setTimeout,clearTimeout,MAP_DOWNLOAD_STALL_MS:30000,
  fetch:async url=>{
   calls.push(url);
   const route=routes[url];
   if(!route)throw new Error('network down');
   if(route instanceof Error)throw route;
   return route;
  }});
 for(const name of ['isJudicialCategory','isRetiredJudicialEvent','normalizeCategoryName','eventCategories',
                    'normalizeActiveEvent','eventMatchKey','removeRetiredJudicialData','guardMapDownload','loadEventsDatabase']){
  vm.runInContext(extractBrowserFunction(html,name),c);
 }
 return {load:async()=>JSON.parse(JSON.stringify(await vm.runInContext('loadEventsDatabase',c)())),calls,window};
}

function extractBrowserFunction(html,name){
 const start=html.indexOf(`function ${name}(`);
 assert.ok(start>=0,`${name}() not found in index.html`);
 const finish=html.indexOf('\n}',start);
 assert.ok(finish>start,`${name}() has no closing brace`);
 return html.slice(start,finish+2);
}

test('the map loads events-lite.json first and records which file it used',async()=>{
 const h=loaderHarness({'events-lite.json':jsonResponse(LITE),'events.json':jsonResponse(FULL)});
 assert.deepEqual(await h.load(),LITE);
 assert.deepEqual(h.calls,['events-lite.json']);
 assert.equal(h.window.eventsDataSource,'events-lite.json');
});

// Audit, 27 Nov: after the lite file, the map went on to events.json, 20.7 MB compressed
// and another map. The publication gate needs all three files, so only a bad link gets
// there: the page now stops at the lite file and shows RETRY.
test('the map stops at events-lite.json: a missing or unusable lite file fails the load, and events.json is never fetched',async()=>{
 const unusable={
  '404':jsonResponse({},false,404),
  'not JSON':brokenJson,
  'no events':jsonResponse({events:[]}),
  'events is not an array':jsonResponse({events:{}}),
  'null':jsonResponse(null),
  'unreachable':new Error('boom')
 };
 for(const [label,liteRoute] of Object.entries(unusable)){
  const h=loaderHarness({'events-lite.json':liteRoute,'events.json':jsonResponse(FULL)});
  await assert.rejects(h.load(),undefined,label);
  assert.deepEqual(h.calls,['events-lite.json'],label);
  assert.equal(h.window.eventsDataSource,undefined,label);
 }
});

test('the map reports which file failed',async()=>{
 await assert.rejects(loaderHarness({'events-lite.json':jsonResponse({},false,404)}).load(),/events-lite\.json unavailable/);
 await assert.rejects(loaderHarness({'events-lite.json':jsonResponse({events:[]})}).load(),/events-lite\.json invalid/);
});

test('the map fallback removes Judicial records across topics and retains real incidents',async()=>{
 const oldSnapshot={events:[
  {id:'court',title:'Biological court update',primary_event_type:'JUDICIAL',category:'Biological Terrorism'},
  {id:'legacy',title:'Old judicial record',category:'Legal / Judicial'},
  {id:'arrest',title:'Actual arrest',primary_event_type:'ARREST',category:'Legal / Judicial'},
  {id:'attack',title:'Actual attack',primary_event_type:'ATTACK',categories:['Attacks','Legal / Judicial']}
 ],last_updated:'old'};
 const h=loaderHarness({'events-lite.json':jsonResponse(oldSnapshot)});
 const result=await h.load();
 assert.deepEqual(result.events.map(event=>event.id),['arrest','attack']);
 assert.equal(result.events[0].category,'Arrests');
 assert.deepEqual(result.events[1].categories,['Attacks']);
 assert.equal(h.window.eventsDataSource,'events-lite.json');
});

test('the map never fetches events.json, and the startup chain uses the loader',()=>{
 const html=read('index.html');
 assert.equal((html.match(/fetch\(\s*"events\.json"\s*,/g)||[]).length,0);
 assert.equal((html.match(/fetch\(\s*"events-lite\.json"\s*,/g)||[]).length,1);
 assert.match(html,/loadEventsDatabase\(\)\s*\.then\(/);
});

// ---------------------------------------------------------------- publication

test('every workflow that publishes GitHub Pages builds events-lite.json first',()=>{
 const dir='.github/workflows';
 let publishing=0;
 for(const file of fs.readdirSync(dir).filter(f=>/\.ya?ml$/.test(f))){
  const text=read(path.join(dir,file));
  if(!text.includes('upload-pages-artifact'))continue;
  publishing++;
  const build=text.indexOf('./.github/actions/build-events-lite');
  assert.ok(build>=0,`${file} publishes Pages without building events-lite.json`);
  assert.ok(build<text.indexOf('upload-pages-artifact'),`${file} must build events-lite.json BEFORE uploading the site`);
 }
 assert.ok(publishing>=7,'expected the 7 Pages-publishing workflows');
});

test('the build step never fails a deployment and cleans up after itself',()=>{
 const action=read('.github/actions/build-events-lite/action.yml');
 assert.match(action,/python3 tools\/build_events_lite\.py/);
 assert.match(action,/rm -f events-lite\.json/);
 assert.match(action,/::warning::/);
 assert.doesNotMatch(action,/\bexit\s+1\b/);
});

test('events-lite.json is derived, never committed',()=>{
 assert.match(read('.gitignore').replace(/\r\n/g,'\n'),/^events-lite\.json$/m);
});

test('the Cloudflare mirror builds and serves events-lite.json from the events.json it copies',()=>{
 // Built aside, then staged through the lossless chunking, like events.json: a
 // whole file over the 25 MiB asset cap failed every deploy. The old "rm on
 // failure" fallback is gone because the publication manifest needs the file.
 const script=read('tools/deploy_mirror.sh');
 assert.match(script,/python3 tools\/build_events_lite\.py --input events\.json --output "\$DERIVED\/events-lite\.json"/);
 assert.match(script,/python3 tools\/compact_mirror_json\.py --input "\$DERIVED\/events-lite\.json" --output "\$STAGING\/events-lite\.json" --allow-chunks/);
});

test('the live smoke test rejects a lite file that disagrees with events.json but only warns when it is absent',()=>{
 const smoke=read('.github/workflows/live-smoke.yml');
 const step=smoke.slice(smoke.indexOf('- name: Check lightweight map data'));
 assert.ok(step.length>0,'smoke step missing');
 assert.match(step,/::warning::events-lite\.json is not published/);
 assert.match(step,/last_updated/);
 assert.match(step,/event ids differ/);
});

test('the Worker deployment workflow runs the lite builder tests',()=>{
 assert.match(read('.github/workflows/deploy-report-worker.yml'),/python3 tests\/build_events_lite_test\.py/);
});



test('a database list cannot silently read a lite snapshot older than its map',async()=>{
  const minVersion='2026-10-07T11:00:00Z';
  const freshURL=ENV.EVENTS_LITE_URL+'?ct_atlas_version='+Date.parse(minVersion);
  const stale={...LITE,last_updated:'2026-10-07T10:00:00Z'};
  const latest={...LITE,last_updated:minVersion};
  const h=fetchHarness({[ENV.EVENTS_LITE_URL]:jsonResponse(stale),[freshURL]:jsonResponse(latest)});
  assert.equal((await h.call(ENV,{minVersion})).db.last_updated,minVersion);
  assert.deepEqual(h.calls.map(c=>c.url),[ENV.EVENTS_LITE_URL,freshURL]);
  assert.equal(h.calls[1].options.cache,'no-store');
});

test('an older lite snapshot falls back to a current full database when refreshing lite fails',async()=>{
  const minVersion='2026-10-07T11:00:00Z';
  const h=fetchHarness({[ENV.EVENTS_LITE_URL]:jsonResponse({...LITE,last_updated:'2026-10-06T10:00:00Z'}),
    [ENV.EVENTS_URL]:jsonResponse({...FULL,last_updated:minVersion})});
  const result=await h.call(ENV,{minVersion});
  assert.equal(result.ok,true);
  assert.equal(result.source,'full');
  assert.equal(result.db.last_updated,minVersion);
});
