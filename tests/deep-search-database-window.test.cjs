// Custom Intelligence compares what it finds with the database the page loads. That database
// keeps a rolling window (collector.py RETENTION_DAYS, 120 days since the cut from 180), so an
// article older than its oldest record, or CT Atlas's own archived incident, matches no database
// event without being a CT Atlas gap: neither may be labelled or counted as one.
"use strict";
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

function source(file){
  return fs.readFileSync(file,'utf8')
    .replace(/import\s*\{[\s\S]*?\}\s*from\s*["']\.\/[^"']+["'];\s*/g,'')
    .replace(/export\s*\{[\s\S]*?\};?\s*$/,'')
    .replace(/^export /gm,'');
}
const shared=vm.createContext({crypto:globalThis.crypto,TextEncoder,Intl,console});
vm.runInContext(source('cloudflare-worker/shared.js'),shared);
const helpers=Object.fromEntries(['cleanText','normalizeTitle','titleTokens','tokenSimilarity','dateDistanceDays','isSameStory',
  'parseEventDate','eventUniqueKey','isRetiredJudicialEvent','priority','parseDatabaseFilters','matchesDatabaseFilters']
  .map(name=>[name,vm.runInContext(name,shared)]));
const plain=value=>JSON.parse(JSON.stringify(value));

function worker(){
  const context=vm.createContext({...helpers,URL,URLSearchParams,Request,Response,
    console:{log(){},warn(){},error(){}},illustrationCandidates:()=>[]});
  vm.runInContext(source('cloudflare-worker/deep-search.js'),context);
  return {context,run:code=>vm.runInContext(code,context)};
}

const DAY=86400000;
const now=Date.now();
const daysAgo=days=>new Date(now-days*DAY).toISOString();
// The database as the page loads it: its oldest record is 120 days old.
const db={last_updated:daysAgo(0),events:[
  {id:'recent',title:'Militants attack army post near Gao',published:daysAgo(3),url:'https://db.test/recent',
    country:'Mali',category:'Attacks',categories:['Attacks']},
  {id:'oldest',title:'Suicide bomber strikes market in Maiduguri',published:daysAgo(120),url:'https://db.test/oldest',
    country:'Nigeria',category:'Attacks',categories:['Attacks']},
]};
// "Over the last 6 months": two months longer than the database.
const searchWindow={mode:'relative',label:'Last 6 months',startDt:new Date(now-180*DAY),endDt:new Date(now)};
const plan={interpreted_request:'Attacks in the Sahel and Nigeria',anchors:{},
  queries:[{language:'en',variant:'primary',query:'Sahel Nigeria militant attacks'}]};
const article=(title,days,extra={})=>({title,url:'https://news.test/'+encodeURIComponent(title),source:'News',
  published:daysAgo(days),language:'en',search_engine:'google_news',...extra});
const archived=(title,days)=>article(title,days,{source:'CT Atlas archive',search_engine:'ct_atlas_corpus',corpus_kind:'archived_incident'});

test('the database part of a search gives the oldest record the database keeps',()=>{
  const w=worker();
  assert.equal(w.context.pageDatabaseEvidence(db,plan,searchWindow,{}).databaseCoverageStart,daysAgo(120));
  assert.equal(w.context.pageDatabaseEvidence(null,plan,searchWindow,{}).databaseCoverageStart,'','no database loaded, no start');
});

test('an article no database event matches is a potential gap only inside the database window',()=>{
  const w=worker();
  const mapEvents=w.context.candidateMapEvents(db,searchWindow);
  const rows=[
    article('Militants attack army post near Gao',3),
    article('Gunmen kill villagers in Zamfara state',30),
    // Three days before the oldest record, and a report of that record: a match still wins.
    article('Suicide bomber strikes market in Maiduguri',123),
    article('Jihadists ambush convoy near Menaka',150),
    archived('Al-Shabaab fighters storm Mogadishu hotel',150),
    archived('Police disrupt bomb plot in Hamburg',30),
    article('Report without a date',0,{published:''}),
  ];
  const statuses=plain(w.context.compareWithAtlas(rows,mapEvents,daysAgo(120))).map(row=>row.atlas_status);
  assert.deepEqual(statuses,['already_in_atlas','potential_gap','already_in_atlas','before_database',
    'archived_in_atlas','archived_in_atlas','potential_gap']);
  const [beforeDatabase]=plain(w.context.compareWithAtlas([rows[3]],mapEvents,daysAgo(120)));
  assert.deepEqual([beforeDatabase.atlas_match_id,beforeDatabase.atlas_match_key,beforeDatabase.atlas_match_score],['','',0]);
  assert.deepEqual(plain(w.context.compareWithAtlas([rows[3]],mapEvents)).map(row=>row.atlas_status),['potential_gap'],
    'without the database\'s start (no database loaded) nothing changes');
});

test('the assessment counts only real potential gaps and is told where the database starts',async()=>{
  const w=worker();
  const retrieval={rows:[article('Gunmen kill villagers in Zamfara state',30),article('Jihadists ambush convoy near Menaka',150)],
    waves:[],subrequest_budget:{search_requests:0}};
  const corpus={available:true,rows:[archived('Al-Shabaab fighters storm Mogadishu hotel',150)]};
  const assembly=plain(w.context.assembleDeepSearch({...w.context.pageDatabaseEvidence(db,plan,searchWindow,{}),
    plan,priorityLanguages:['en'],retrieval,corpus}));
  assert.equal(assembly.database_coverage_start,daysAgo(120));
  const status=title=>assembly.evidence.find(item=>item.title===title)?.atlas_status;
  assert.equal(status('Gunmen kill villagers in Zamfara state'),'potential_gap');
  assert.equal(status('Jihadists ambush convoy near Menaka'),'before_database');
  assert.equal(status('Al-Shabaab fighters storm Mogadishu hotel'),'archived_in_atlas');
  assert.equal(assembly.retrieval.potential_atlas_gaps,1,'neither the archived incident nor the older article');

  // The Worker keeps the date of an honest assembly as it is, and nothing else.
  assert.deepEqual(plain(w.context.acceptDeepSearchAssembly(assembly)),assembly);
  assert.equal(w.context.acceptDeepSearchAssembly({...assembly,database_coverage_start:'<b>never</b>'}).database_coverage_start,'');
  assert.equal(w.context.acceptDeepSearchAssembly({...assembly,database_coverage_start:undefined}).database_coverage_start,'');

  let dataset=null;
  w.context.__capture=input=>{dataset=JSON.parse(input.slice(input.indexOf('\n\n')+2));};
  w.run('callGeminiJson = async (env, instruction, input) => { __capture(input); return { title: "Assessment", analysis: "KEY JUDGEMENTS\\nAn attack in Zamfara [S01]." }; };');
  const write=accepted=>w.context.writeDeepSearchReport({},{question:'Attacks in the Sahel and Nigeria over the last 6 months',
    scope:'Global · all categories · all groups · any date',interpretedRequest:plan.interpreted_request,
    detectedPeriod:{mode:'relative',start:searchWindow.startDt.toISOString(),end:searchWindow.endDt.toISOString(),label:'Last 6 months'},
    assembly:w.context.acceptDeepSearchAssembly(accepted)});
  await write(assembly);
  assert.equal(dataset.database_coverage_start,daysAgo(120));
  assert.equal(dataset.evidence.find(item=>item.title==='Jihadists ambush convoy near Menaka').atlas_status,'before_database');
  await write({...assembly,database_coverage_start:''});
  assert.ok(!('database_coverage_start' in dataset),'no date, no field');

  const instruction=w.run('REPORT_INSTRUCTION');
  assert.match(instruction,/"archived_in_atlas"[\s\S]*never a potential\s+CT Atlas gap/);
  assert.match(instruction,/"before_database" means the record was published before database_coverage_start/);
  assert.match(instruction,/Never list either under POTENTIAL CT ATLAS GAPS/);
  assert.match(instruction,/never\s+read the absence of database records before database_coverage_start as a change\s+in activity/);
});

test('the page labels an archived incident and an article before the database window, never as a gap',()=>{
  const client=fs.readFileSync('deep-search.js','utf8');
  const context=vm.createContext({esc:v=>String(v||''),fmtDate:v=>v,engineLabel:v=>v});
  const start=client.indexOf('function evidenceHtml(');
  vm.runInContext(client.slice(start,client.indexOf('\nfunction render(',start)),context);
  const badge=item=>{
    context.payload={evidence:[{id:'S01',title:'An article',...item}]};
    const [,cls,label]=vm.runInContext('evidenceHtml(payload)',context).match(/<span class="deep-gap-badge([^"]*)">([^<]*)<\/span>/);
    return [cls,label];
  };
  assert.deepEqual(badge({atlas_status:'archived_in_atlas',search_engine:'ct_atlas_corpus',corpus_kind:'archived_incident'}),
    [' matched','CT ATLAS ARCHIVE']);
  assert.deepEqual(badge({atlas_status:'before_database',search_engine:'google_news'}),['','BEFORE DATABASE WINDOW']);
  assert.deepEqual(badge({atlas_status:'potential_gap',search_engine:'google_news'}),[' gap','POTENTIAL ATLAS GAP']);
  assert.deepEqual(badge({atlas_status:'already_in_atlas',search_engine:'google_news'}),[' matched','MATCHED IN CT ATLAS']);
  assert.match(client,/over the last 4 months/,'the example question stays inside the database window');
});

// A tab keeps its code for hours, so a Worker deployed meanwhile can send a status the tab's
// renderer does not know: on 1 Dec 2026 older tabs showed archived_in_atlas and before_database
// as MATCHED IN CT ATLAS. A status the page does not know, or none, is neither a match nor a gap.
test('the page shows a status it does not know, or none, as neither a match nor a gap',()=>{
  const client=fs.readFileSync('deep-search.js','utf8');
  const context=vm.createContext({fmtDate:v=>v,engineLabel:v=>v});
  // The page's own esc(): the label of an unknown status is the Worker's text.
  vm.runInContext(client.slice(client.indexOf('function esc('),client.indexOf('\nfunction token(')),context);
  const start=client.indexOf('function evidenceHtml(');
  vm.runInContext(client.slice(start,client.indexOf('\nfunction render(',start)),context);
  const html=item=>{
    context.payload={evidence:[{id:'S01',title:'An article',search_engine:'google_news',...item}]};
    return vm.runInContext('evidenceHtml(payload)',context);
  };
  const badge=item=>html(item).match(/<span class="deep-gap-badge([^"]*)">([^<]*)<\/span>/).slice(1);
  assert.deepEqual(badge({atlas_status:'some_future_status'}),['','SOME FUTURE STATUS']);
  for(const missing of [{},{atlas_status:''},{atlas_status:null}]){
    assert.deepEqual(badge(missing),['','CT ATLAS STATUS UNKNOWN'],JSON.stringify(missing));
  }
  // A database event still says where it comes from, but is no match on a status the page does not know.
  assert.deepEqual(badge({atlas_status:'some_future_status',search_engine:'ct_atlas_database'}),['','CT ATLAS DATABASE']);
  assert.deepEqual(badge({atlas_status:'already_in_atlas',search_engine:'ct_atlas_database'}),[' matched','CT ATLAS DATABASE']);

  // No match line either, even with a match id. A status named like a built-in property is unknown too.
  const match={atlas_match_id:'ct-1',atlas_match_title:'Militants attack army post near Gao',atlas_match_score:90};
  for(const status of [undefined,'some_future_status','constructor','__proto__','toString']){
    assert.doesNotMatch(html({atlas_status:status,...match}),/MATCHED IN CT ATLAS|POTENTIAL ATLAS GAP|deep-gap-badge (?:gap|matched)|Atlas match/,String(status));
  }
  assert.match(html({atlas_status:'already_in_atlas',...match}),/Atlas match: Militants attack army post near Gao \(90%\)/);

  // The Worker's text is never markup, and a long status is capped.
  const hostile=html({atlas_status:'<img src=x onerror=alert(1)>&"\''});
  assert.doesNotMatch(hostile,/<img/i);
  assert.match(hostile,/<span class="deep-gap-badge">&lt;IMG SRC=X ONERROR=ALERT\(1\)&gt;&amp;&quot;&#039;<\/span>/);
  assert.deepEqual(badge({atlas_status:'x'.repeat(200)}),['','X'.repeat(40)]);
});

// The page and the Worker are deployed apart, and nothing else compares their statuses: a status
// the Worker adds needs its badge in ATLAS_BADGES in the same change, or new tabs show it in raw
// words. The scan reads what the Worker assigns to atlas_status or compares it with, and what
// unmatchedAtlasStatus returns. Both ways, so a scan that stops seeing one fails too.
test('the page has a badge for exactly the statuses the Worker gives',()=>{
  const code=fs.readFileSync('cloudflare-worker/deep-search.js','utf8');
  const from=code.indexOf('\nfunction unmatchedAtlasStatus(');
  assert.ok(from>=0,'unmatchedAtlasStatus was renamed or moved: update this scan');
  const given=new Set([
    ...[...code.matchAll(/atlas_status\s*(?::|[!=]==?)\s*(?:[\w.]+\s*\?\s*)?"([^"]*)"/g)].map(m=>m[1]),
    ...[...code.slice(from,code.indexOf('\n}\n',from)).matchAll(/(?:return|\?|:)\s*"([^"]*)"/g)].map(m=>m[1])
  ]);
  const client=fs.readFileSync('deep-search.js','utf8');
  const context=vm.createContext({});
  const start=client.indexOf('function evidenceHtml(');
  vm.runInContext(client.slice(start,client.indexOf('\nfunction render(',start)),context);
  // background_only has its own branch at the top of atlasBadge.
  const labelled=[...vm.runInContext('ATLAS_BADGES',context).keys(),'background_only'];
  assert.deepEqual([...given].sort(),labelled.sort());
});
