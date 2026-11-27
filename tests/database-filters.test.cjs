// The Database panel's filters (place, category, group, period) as the Worker
// applies them for the Report Generator, Atlas AI and Deep Search, and the
// "database first" evidence order of Deep Search. No network.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const strip=source=>source
  .replace(/^import[\s\S]*?from "\.\/[^"]+";\s*/gm,'')
  .replace(/export\s*\{[\s\S]*?\};?\s*$/,'')
  .replace(/^export /gm,'');

const shared=vm.createContext({crypto:globalThis.crypto,TextEncoder,Intl,console});
vm.runInContext(strip(fs.readFileSync('cloudflare-worker/shared.js','utf8')),shared);
const plain=value=>JSON.parse(JSON.stringify(value));

function deepSearchContext(){
  const source=fs.readFileSync('cloudflare-worker/deep-search.js','utf8');
  const block=source.match(/^import\s*\{([\s\S]*?)\}\s*from\s*"\.\/shared.js"/m)[1];
  const names=block.split(',').map(s=>s.trim()).filter(Boolean);
  const injected=Object.fromEntries(names.map(n=>[n,vm.runInContext(`typeof ${n}==='undefined'?undefined:${n}`,shared)]));
  const c=vm.createContext({...injected,fetch:async()=>({}),URL,URLSearchParams,AbortSignal,setTimeout:fn=>fn(),console});
  vm.runInContext(strip(source),c);
  return c;
}

const event=(id,fields)=>({id,title:`Event ${id}`,summary:'',published:'2026-09-28T10:00:00Z',...fields});

test('topics match the map aliases: Maritime Security is piracy, legacy digital categories are Online / Cyber / AI',()=>{
  assert.equal(shared.matchesTopic(event('a',{category:'Maritime Piracy'}),'Maritime Security'),true);
  assert.equal(shared.matchesTopic(event('a',{category:'Maritime Piracy'}),'Maritime Piracy'),true);
  assert.equal(shared.matchesTopic(event('b',{categories:['Online Radicalization / Cyberterrorism']}),'Online / Cyber / AI'),true);
  assert.equal(shared.matchesTopic(event('c',{category:'Arrests'}),'Attacks'),false);
  assert.equal(shared.matchesTopic(event('c',{category:'Arrests'}),'ALL'),true);
});

test('retired judicial developments cannot enter ALL or a thematic database scope',()=>{
  for (const record of [
    event('judicial',{primary_event_type:'JUDICIAL',categories:['Legal / Judicial','Weapons']}),
    event('legacy',{category:'Legal / Judicial'}),
    event('legacy-other',{primary_event_type:'OTHER_CT',categories:['Legal / Judicial']}),
    event('legacy-empty-list',{categories:[],category:'Legal / Judicial'}),
  ]) {
    assert.equal(shared.isRetiredJudicialEvent(record),true);
    assert.equal(shared.matchesTopic(record,'ALL'),false);
    assert.equal(shared.matchesTopic(record,'Weapons'),false);
    assert.deepEqual(plain(shared.eventCategories(record)),[]);
    assert.equal(shared.matchesDatabaseFilters(record,shared.parseDatabaseFilters({})),false);
  }
  assert.equal(shared.isRetiredJudicialEvent({category:'Radiological/Nuclear',primary_event_type:'BACKGROUND_INFO'}),false,
    'the requested regulatory background remains available');
});

test('operational types retain their category after an incidental Judicial tag is removed',()=>{
  for (const [primary,category] of [
    ['ATTACK','Attacks'],['ATTEMPTED_ATTACK','Attacks'],['DISRUPTED_PLOT','Counter Terrorism Action'],
    ['CT_OPERATION','Counter Terrorism Action'],['ARREST','Arrests'],['FINANCING','Terrorist Financing'],
    ['WEAPONS','Weapons'],['ONLINE_CYBER_AI','Online / Cyber / AI'],['PIRACY','Maritime Security'],
  ]) {
    const record=event(primary,{primary_event_type:primary,event_phase:'JUDICIAL_UPDATE',categories:['Legal / Judicial']});
    assert.equal(shared.isRetiredJudicialEvent(record),false);
    assert.deepEqual(plain(shared.eventCategories(record)),[category]);
    assert.equal(shared.matchesTopic(record,'ALL'),true);
    assert.equal(shared.matchesTopic(record,category),true);
    assert.equal(shared.matchesTopic(record,'Legal / Judicial'),false);
  }
  assert.deepEqual(plain(shared.eventCategories({primary_event_type:'ARREST',categories:['Legal / Judicial','Radiological/Nuclear','Arrests']})),
    ['Radiological/Nuclear','Arrests']);
  assert.deepEqual(plain(shared.eventCategories({primary_event_type:'OTHER_CT',categories:['Legal / Judicial','Weapons']})),['Weapons']);
  assert.deepEqual(plain(shared.eventCategories({primary_event_type:'ARREST',categories:[],category:'Legal / Judicial'})),['Arrests']);
  assert.deepEqual(plain(shared.eventCategories({primary_event_type:'CBRN',categories:['Legal / Judicial'],cbrn_subgroups:['RADNUC'],actor_scope:'NON_STATE'})),
    ['Radiological/Nuclear']);
});

test('report statistics exclude retired developments and preserve operational incident measures',()=>{
  const result=plain(shared.stats([
    event('court',{country:'France',primary_event_type:'JUDICIAL',categories:['Weapons','Legal / Judicial']}),
    event('legacy-court',{country:'France',category:'Legal / Judicial'}),
    event('arrest',{country:'France',primary_event_type:'ARREST',event_phase:'JUDICIAL_UPDATE',categories:['Legal / Judicial']}),
    event('attack',{country:'France',primary_event_type:'ATTACK',is_attack:true,categories:['Attacks','Legal / Judicial']}),
  ]));
  assert.equal(result.record_count,2);
  assert.deepEqual(result.categories,{Arrests:1,Attacks:1});
  assert.equal(result.top_countries_by_incident_activity[0].arrest_cases,1);
  assert.equal(result.top_countries_by_incident_activity[0].unique_attacks,1);
  assert.equal(result.top_countries_by_incident_activity[0].reporting_records,2);
  assert.ok(!Object.hasOwn(result.top_countries_by_incident_activity[0],'judicial_cases'));
});

test('report statistics count an attack once: follow-ups and unconfirmed attacks add reporting volume only',()=>{
  const attack={country:'France',primary_event_type:'ATTACK',is_attack:true,categories:['Attacks']};
  const result=plain(shared.stats([
    event('point',{...attack,incident_id:'inc-1'}),
    event('update',{...attack,incident_id:'inc-1',attack_update:true}),
    event('update-only',{...attack,incident_id:'inc-2',attack_update:true}),
    event('foiled-update',{...attack,primary_event_type:'DISRUPTED_PLOT',incident_id:'inc-3',attack_update:true}),
    event('threat',{...attack,is_attack:false,incident_id:'inc-4'}),
    event('attempt',{...attack,primary_event_type:'ATTEMPTED_ATTACK',is_attack:false,incident_id:'inc-5'}),
  ]));
  const row=result.top_countries_by_incident_activity[0];
  assert.equal(row.unique_attacks,1,'a window with only the follow-up does not count the attack');
  assert.equal(row.disrupted_plots,0);
  assert.equal(row.attempted_attacks,1);
  assert.equal(row.reporting_records,6);
  assert.equal(result.record_count,6);
  // A database with no flags (the full events.json fallback) counts as before.
  const unflagged=plain(shared.stats([event('a',{...attack,incident_id:'inc-1'}),event('b',{...attack,incident_id:'inc-2'})]));
  assert.equal(unflagged.top_countries_by_incident_activity[0].unique_attacks,2);
});

test('report sources tell the model which records are follow-ups',()=>{
  assert.equal(shared.compactEvent(event('a',{attack_update:true})).attack_update,true);
  assert.equal(shared.compactEvent(event('b',{})).attack_update,false);
  assert.match(fs.readFileSync('cloudflare-worker/shared.js','utf8'),/attack_update=true is a follow-up/);
});

test('report sources do not give a map marker as the place: a country_capital record names no city',()=>{
  // The source of this foiled synagogue plot never names Rome.
  const marker=plain(shared.compactEvent(event('babe896d8fab7e12',{country:'Italy',city:'Rome',location_precision:'country_capital'})));
  assert.deepEqual([marker.city,marker.country,marker.location_precision],['','Italy','country']);
  const located=plain(shared.compactEvent(event('e7ba970ebd0b6e26',{country:'Turkey',city:'Cizre',location_precision:'city'})));
  assert.deepEqual([located.city,located.location_precision],['Cizre','city']);
  assert.match(fs.readFileSync('cloudflare-worker/shared.js','utf8'),/location_precision "country" reports no city/);
});

test('a period reaching back before the 13 Oct expansion says its counts are not comparable',()=>{
  // A 30-day report of 6 Nov compares with 7 Sep to 7 Oct, on a quarter of the queries.
  const comparison=plain(shared.stats([event('old',{country:'France',published:'2026-10-05T10:00:00Z'})]));
  assert.match(comparison.coverage_note,/13 Oct 2026/);
  const current=plain(shared.stats([event('new',{country:'France',published:'2026-10-13T00:00:00Z'})]));
  assert.ok(!Object.hasOwn(current,'coverage_note'));
  assert.match(fs.readFileSync('cloudflare-worker/shared.js','utf8'),/stats carry coverage_note/);
});

test('a held report reaches the Database with its flag',()=>{
  assert.match(fs.readFileSync('cloudflare-worker/database-query.js','utf8'),/held_for_corroboration: event\.held_for_corroboration === true/);
});

test('groups match case-insensitively and events without a group form their own bucket',()=>{
  assert.equal(shared.matchesGroup(event('a',{actor_group:'Al-Shabaab'}),'al-shabaab'),true);
  assert.equal(shared.matchesGroup(event('a',{actor_group:'Al-Shabaab'}),'ISIS'),false);
  assert.equal(shared.matchesGroup(event('b',{}),shared.eventActorGroup({})),true);
  assert.equal(shared.matchesGroup(event('b',{}),'ALL'),true);
});

test('the Report Generator and Atlas AI accept a 24-hour period, and unknown periods mean no period filter',()=>{
  assert.equal(shared.parseDatabaseFilters({period_days:1}).periodDays,1);
  assert.equal(shared.parseDatabaseFilters({period_days:45}).periodDays,null);
  assert.deepEqual(plain(shared.parseDatabaseFilters({})),{region:'GLOBAL',topic:'ALL',actorGroup:'ALL',periodDays:null});
  assert.equal(shared.hasActiveDatabaseFilters(shared.parseDatabaseFilters({})),false);
  assert.equal(shared.hasActiveDatabaseFilters(shared.parseDatabaseFilters({actor_group:'ISIS'})),true);
});

test('database filters combine place, category, group and period',()=>{
  const now=new Date('2026-09-30T12:00:00Z');
  const filters=shared.parseDatabaseFilters({region:'Somalia',topic:'Attacks',actor_group:'Al-Shabaab',period_days:7});
  const hit=event('hit',{country:'Somalia',category:'Attacks',actor_group:'Al-Shabaab',published:'2026-09-29T08:00:00Z'});
  assert.equal(shared.matchesDatabaseFilters(hit,filters,now),true);
  assert.equal(shared.matchesDatabaseFilters({...hit,published:'2026-09-01T08:00:00Z'},filters,now),false,'outside the period');
  assert.equal(shared.matchesDatabaseFilters({...hit,published:'2026-09-01T08:00:00Z'},filters,now,{ignorePeriod:true}),true);
  assert.equal(shared.matchesDatabaseFilters({...hit,country:'Kenya'},filters,now),false);
  assert.equal(shared.databaseFiltersLabel(filters),'Somalia · Attacks · Al-Shabaab · last 7 days');
  assert.equal(shared.databaseFiltersLabel(shared.parseDatabaseFilters({region:'REGION:ASIA_SOUTH_PACIFIC'})),'ASIA SOUTH PACIFIC · all categories · all groups · any date');
});

const window={startDt:new Date('2026-09-01T00:00:00Z'),endDt:new Date('2026-09-30T23:59:59Z')};
const plan={
  interpreted_request:'Maritime incidents near Djibouti',
  anchors:{en:'djibouti'},
  queries:[{language:'en',variant:'primary',query:'Djibouti maritime attack'},{language:'en',variant:'secondary',query:'Gulf of Aden vessel Djibouti'}]
};

test('Deep Search excludes retired developments from database evidence and map comparison',()=>{
  const c=deepSearchContext();
  const db={events:[
    event('court',{title:'Djibouti maritime attack trial',primary_event_type:'JUDICIAL',categories:['Legal / Judicial','Maritime Security']}),
    event('legacy-court',{title:'Djibouti maritime attack sentencing',category:'Legal / Judicial'}),
    event('arrest',{title:'Djibouti maritime attack suspect arrested',primary_event_type:'ARREST',event_phase:'JUDICIAL_UPDATE',categories:['Legal / Judicial']}),
  ]};
  assert.deepEqual(plain(c.candidateMapEvents(db,window)).map(row=>row.id),['arrest']);
  assert.deepEqual(plain(c.databaseEvidenceRows(db,plan,window,shared.parseDatabaseFilters({}))).map(row=>row.atlas_match_id),['arrest']);
});

test('Deep Search picks in-scope database events that concern the question as primary evidence',()=>{
  const c=deepSearchContext();
  const db={events:[
    event('near',{title:'Vessel attacked off Djibouti',country:'Djibouti',category:'Maritime Piracy',actor_group:'Houthis',source:'Reuters',url:'https://r/1',source_count:3}),
    event('no-anchor',{title:'Vessel attacked off Yemen',country:'Yemen',category:'Maritime Piracy'}),
    event('too-old',{title:'Djibouti port attack',country:'Djibouti',published:'2026-06-01T00:00:00Z'}),
    event('other-group',{title:'Djibouti arrest of suspects',country:'Djibouti',actor_group:'ISIS'}),
  ]};
  const rows=plain(c.databaseEvidenceRows(db,plan,window,shared.parseDatabaseFilters({actor_group:'Houthis'})));
  assert.deepEqual(rows.map(r=>r.atlas_match_id),['near']);
  const [row]=rows;
  assert.equal(row.search_engine,'ct_atlas_database');
  assert.equal(row.atlas_status,'already_in_atlas');
  assert.equal(row.database_event.source_count,3);

  const unfiltered=plain(c.databaseEvidenceRows(db,plan,window,shared.parseDatabaseFilters({})));
  assert.deepEqual(unfiltered.map(r=>r.atlas_match_id).sort(),['near','other-group']);
});

test('Deep Search database evidence is capped so external search keeps most of the 48 slots',()=>{
  const c=deepSearchContext();
  const db={events:Array.from({length:40},(_,i)=>event(`e${i}`,{title:`Djibouti maritime attack number ${i}`,country:'Djibouti'}))};
  const rows=c.databaseEvidenceRows(db,plan,window,shared.parseDatabaseFilters({}));
  assert.equal(rows.length,vm.runInContext('DEEP_SEARCH_MAX_DATABASE_EVIDENCE',c));
  assert.ok(vm.runInContext('DEEP_SEARCH_MAX_DATABASE_EVIDENCE < DEEP_SEARCH_MAX_EVIDENCE / 2',c));
});

test('an external article matching a database event corroborates it instead of taking a slot',()=>{
  const c=deepSearchContext();
  const databaseRows=c.databaseEvidenceRows({events:[event('near',{title:'Vessel attacked off Djibouti',country:'Djibouti',url:'https://r/1'})]},plan,window,shared.parseDatabaseFilters({}));
  const external=[
    {title:'Ship hit near Djibouti',url:'https://ap/2',source:'AP',atlas_status:'already_in_atlas',atlas_match_id:'near',atlas_match_key:databaseRows[0].atlas_match_key,sources:[{source:'AP',url:'https://ap/2'}]},
    {title:'Unrelated gap',url:'https://x/3',source:'X',atlas_status:'potential_gap',atlas_match_id:'',atlas_match_key:'',sources:[{source:'X',url:'https://x/3'}]},
  ];
  const remaining=plain(c.foldIntoDatabaseEvidence(databaseRows,external));
  assert.deepEqual(remaining.map(r=>r.url),['https://x/3']);
  assert.deepEqual(plain(databaseRows)[0].sources.map(s=>s.url),['https://r/1','https://ap/2']);
  assert.equal(plain(c.evidenceItem(databaseRows[0],0)).source_count,2);
});

test('events sharing an id stay distinct: an article folds into the event it actually matched',()=>{
  const c=deepSearchContext();
  const db={events:[
    event('dup',{title:'Vessel attacked off Djibouti',country:'Djibouti',url:'https://r/1'}),
    event('dup',{title:'Djibouti maritime attack on tanker',country:'Djibouti',url:'https://r/2',published:'2026-09-27T10:00:00Z'}),
  ]};
  const databaseRows=c.databaseEvidenceRows(db,plan,window,shared.parseDatabaseFilters({}));
  assert.equal(databaseRows.length,2);
  assert.notEqual(databaseRows[0].atlas_match_key,databaseRows[1].atlas_match_key);
  const [matched]=plain(c.compareWithAtlas(
    [{title:'Djibouti maritime attack on tanker',url:'https://ap/9',published:'2026-09-27T12:00:00Z'}],
    c.candidateMapEvents(db,window)
  ));
  assert.equal(matched.atlas_match_key,shared.eventUniqueKey(db.events[1]));
  const remaining=c.foldIntoDatabaseEvidence(databaseRows,[{...matched,sources:[{source:'AP',url:'https://ap/9'}]}]);
  assert.equal(remaining.length,0);
  const byUrl=Object.fromEntries(plain(databaseRows).map(row=>[row.url,row.sources.map(s=>s.url)]));
  assert.deepEqual(byUrl['https://r/2'],['https://r/2','https://ap/9']);
  assert.deepEqual(byUrl['https://r/1'],['https://r/1']);
});

test('buildEvidence honours a reduced slot count',()=>{
  const c=deepSearchContext();
  const rows=Array.from({length:30},(_,i)=>({title:`t${i}`,url:`https://u/${i}`,language:'en',sources:[{}]}));
  assert.equal(c.buildEvidence(rows,[],10).length,10);
  assert.equal(c.buildEvidence(rows,[],0).length,0);
});

test('Deep Search takes its database evidence from the page and numbers it first',()=>{
  const source=fs.readFileSync('cloudflare-worker/deep-search.js','utf8');
  // The Worker never reads the events database for a search: the page sends its own copy's
  // evidence (pageDatabaseEvidence), and a page from before the steps is told to reload.
  const handler=source.slice(source.indexOf('export async function handleDeepSearch('));
  assert.doesNotMatch(handler,/readDatabaseEvidence|fetchEventsDatabase|retrieveNews/);
  const calls=(source.match(/readDatabaseEvidence\(/g)||[]).length-(source.match(/function readDatabaseEvidence\(/g)||[]).length;
  assert.equal(calls,0,'nothing in the Worker reads the database for a search');
  const client=fs.readFileSync('deep-search.js','utf8');
  assert.match(client,/core\.assembleDeepSearch\(\{\.\.\.core\.pageDatabaseEvidence\(db,plan,searchWindow,scope\),plan,priorityLanguages,retrieval,corpus\}\)/);
  const assembly=source.slice(source.indexOf('export function assembleDeepSearch('));
  assert.match(assembly,/const noCurrentReporting = !unique\.length && !databaseRows\.length;/);
  assert.match(assembly,/\.\.\.databaseRows\.map\(evidenceItem\),\s*\.\.\.buildEvidence\(externalRows, priorityLanguages, DEEP_SEARCH_MAX_EVIDENCE - databaseRows\.length\)/);
  assert.match(source,/search_engine "ct_atlas_database" are verified events/);
});

test('the report route filters by group and keys its cache on it',()=>{
  // The selection is built in the browser and by the Worker with report-selection.js.
  const selection=fs.readFileSync('cloudflare-worker/report-selection.js','utf8');
  assert.match(selection,/matchesRegion\(e, region\)\s*&& matchesTopic\(e, topic\) && matchesGroup\(e, actorGroup\)/);
  const route=fs.readFileSync('cloudflare-worker/index.js','utf8');
  assert.match(route,/JSON\.stringify\(\{ region, topic, actorGroup, periodDays, compare, databaseVersion: input\.databaseVersion, selection: selectionHash, version: REPORT_GENERATOR_VERSION \}\)/);
  assert.ok(vm.runInContext('ALLOWED_PERIODS.has(1)',shared));
});



test('Radiological/Nuclear is standalone and the old RADNUC alias still reads retained data',()=>{
  const rad={category:'CBRN',categories:['CBRN','Arrests'],cbrn_subgroups:['RADNUC'],actor_scope:'NON_STATE'};
  assert.equal(shared.matchesTopic(rad,'RADNUC'),true);
  assert.equal(shared.matchesTopic(rad,'CBRN'),false);
  assert.equal(shared.matchesTopic(rad,'Radiological/Nuclear'),true);
  assert.equal(shared.matchesTopic({...rad,cbrn_subgroups:[]},'RADNUC'),false);
  assert.equal(shared.matchesTopic({...rad,actor_scope:'STATE_ONLY'},'RADNUC'),false);
  assert.equal(shared.matchesTopic({...rad,categories:['Weapons']},'RADNUC'),false);
});


test('all three specialist filters select the same modern categories without a parent',()=>{
  for(const category of ['Radiological/Nuclear','Chemicals and Explosives','Biological Terrorism']){
    const record={id:'one',categories:[category,'Arrests'],actor_scope:'NON_STATE'};
    assert.equal(shared.matchesTopic(record,category),true);
    assert.equal(shared.matchesTopic(record,'Arrests'),true);
    assert.equal(shared.matchesTopic(record,'CBRN'),false);
    assert.equal(shared.matchesTopic({...record,actor_scope:'STATE_ONLY'},category),false);
  }
  const html=fs.readFileSync('index.html','utf8');
  for(const category of ['Radiological/Nuclear','Chemicals and Explosives','Biological Terrorism']){
    assert.equal(html.split('<option value="'+category+'">').length-1,2,
      'both map and database selectors expose '+category);
  }
  assert.ok(!html.includes('<option value="CBRN">'));
  assert.ok(!html.includes('↳ RADNUC'));
});
