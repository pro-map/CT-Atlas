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
