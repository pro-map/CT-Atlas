const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

const html=fs.readFileSync("index.html","utf8");
// This file writes one token per line; collapse whitespace so substring checks below don't
// depend on the exact line-wrapping style used at any given spot.
const norm=html.replace(/\s+/g," ");

function normBetween(startMarker,endMarker){
  const start=norm.indexOf(startMarker);
  assert.ok(start!==-1,"could not find start marker: "+startMarker);
  const end=norm.indexOf(endMarker,start+startMarker.length);
  assert.ok(end!==-1,"could not find end marker after start: "+endMarker);
  return norm.slice(start,end);
}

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

// The page froze 3-4 s on a fast desktop, about 30 s on a phone-class CPU, at load
// and on every minute tick: 16,464 formatters per pass on 6,381 events.
function parisDayContext(nowIso){
  let built=0,formatted=0,now=Date.parse(nowIso);
  class Clock extends Date { constructor(...args){if(args.length)super(...args);else super(now);} static now(){return now;} }
  class Counting extends Intl.DateTimeFormat {
    constructor(...args){super(...args);built++;}
    formatToParts(date){formatted++;return super.formatToParts(date);}
  }
  const c=vm.createContext({Date:Clock,Intl:{DateTimeFormat:Counting},Map,Number,Math});
  const start=html.indexOf("const PARIS_DAY_FORMAT");
  vm.runInContext(html.slice(start,html.indexOf("function parisCalendarDateString(",start))+
    extract("parisCalendarDateString")+extract("shiftCalendarDateString"),c);
  return {c,counts:()=>({built,formatted}),at:iso=>{now=Date.parse(iso);},Clock};
}

test("one pass over thousands of events builds one Intl formatter and formats each timestamp once",()=>{
  const h=parisDayContext("2026-11-06T11:00:30Z");
  const published=Array.from({length:6381},(_,i)=>new h.Clock(Date.UTC(2026,5,1)+i*3600000));
  for(let pass=0;pass<3;pass++)for(const date of published)h.c.parisCalendarDateString(date);
  const counts=h.counts();
  assert.equal(counts.built,1);
  assert.equal(counts.formatted,published.length,"each event once");
});

test("cached Paris days stay exact across midnight and both clock changes",()=>{
  const reference=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Paris",year:"numeric",month:"2-digit",day:"2-digit"});
  const h=parisDayContext("2026-11-06T11:00:00Z");
  for(const iso of ["2026-03-28T22:59:59Z","2026-03-28T23:00:00Z","2026-03-29T00:59:59Z","2026-03-29T01:00:00Z","2026-10-24T21:59:59Z",
    "2026-10-24T22:00:00Z","2026-10-25T00:59:59Z","2026-10-25T01:00:00Z","2026-11-05T22:59:59Z","2026-11-05T23:00:00Z"]){
    for(let repeat=0;repeat<2;repeat++)assert.equal(h.c.parisCalendarDateString(new h.Clock(iso)),reference.format(new Date(iso)),iso);
  }
  assert.equal(h.c.parisCalendarDateString(new h.Clock("not a date")),"");
  assert.equal(h.c.parisCalendarDateString("2026-11-05"),"");
});

test("the day cache of a tab left open for weeks stays bounded",()=>{
  const h=parisDayContext("2026-11-06T11:00:00Z");
  const limit=vm.runInContext("PARIS_DAY_CACHE_LIMIT",h.c);
  for(let i=0;i<limit+5;i++)h.c.parisCalendarDateString(new h.Clock(Date.UTC(2026,0,1)+i*1000));
  assert.ok(vm.runInContext("parisDayByTimestamp.size",h.c)<=limit);
});

test("the heat layer can never abort refreshDashboard(): its construction is wrapped in try/catch",()=>{
  const heatBlock=normBetween("if ( showHeat","const totalSelected =");
  assert.ok(/\btry\s*\{/.test(heatBlock),"heat layer construction must be inside a try block");
  assert.ok(heatBlock.includes("catch (heatError)"),"missing a catch for the heat layer");
  assert.ok(heatBlock.includes("heatLayer = null;"),
    "on failure heatLayer must be reset to null, not left pointing at a half-built layer");
  // Regression guard: a 0-height map container at init throws IndexSizeError inside leaflet.heat's
  // own draw(); this must be a caught warning, never an uncaught exception that skips every call
  // after renderEvents() in refreshDashboard() (the timeline, the header brief, renderChronology...).
  assert.ok(heatBlock.includes("console.warn"));
  assert.ok(heatBlock.includes("Heat layer unavailable for this render"));
});

test("a single malformed event can never abort marker rendering for every event after it",()=>{
  const loopBlock=normBetween("visible.forEach(","addMarkersInChunks(");
  assert.ok(/\btry\s*\{/.test(loopBlock),"createMarker(event) must be called inside a try block");
  assert.ok(loopBlock.includes("catch (markerError)"),"missing a catch around createMarker(event)");
  assert.ok(loopBlock.includes("console.warn"));
  assert.ok(loopBlock.includes("Skipping unmappable event"));
});

test("markers go in bulk, in slices this page can cancel, not through the plugin's chunkedLoading",()=>{
  // addLayer() (singular) refreshes the clusters per marker. Regression guard against
  // reintroducing a per-event call in the main render loop. The plugin's chunkedLoading cannot be
  // cancelled by clearLayers(): at 4x CPU, 6 MONTHS then 24H left 2,243-3,843 markers where 6 belonged.
  assert.ok(norm.includes("addMarkersInChunks( newMarkers );"),"expected the bulk slice loader");
  assert.ok(!/markerCluster\.addLayer\(/.test(norm));
  const clusterOptions=normBetween("const markerCluster = L.markerClusterGroup({","});");
  assert.ok(!clusterOptions.includes("chunkedLoading"));
});

function chunkHarness(){
  const added=[],timers=[];
  const c=vm.createContext({markerCluster:{addLayers:layers=>added.push(...layers)},setTimeout:callback=>timers.push(callback)});
  const start=html.indexOf("const MARKER_CHUNK_SIZE");
  vm.runInContext(html.slice(start,html.indexOf("function addMarkersInChunks(",start))+extract("addMarkersInChunks"),c);
  return {c,added,timers,flush(){while(timers.length)timers.shift()();}};
}

test("a large period reaches the map in full, slice by slice",()=>{
  const h=chunkHarness();
  const markers=Array.from({length:6037},(_,index)=>index);
  h.c.addMarkersInChunks(markers);
  assert.equal(h.added.length,vm.runInContext("MARKER_CHUNK_SIZE",h.c),"the first slice goes in at once");
  h.flush();
  assert.deepEqual(h.added,markers);
});

test("a small period reaches the map in the same tick, with no timer",()=>{
  const h=chunkHarness();
  h.c.addMarkersInChunks([1,2,3,4,5,6]);
  assert.equal(h.added.length,6);
  assert.equal(h.timers.length,0);
});

test("a newer render ends the older one: 6 MONTHS then 24H leaves only the 24H markers",()=>{
  const h=chunkHarness();
  h.c.addMarkersInChunks(Array.from({length:6037},(_,index)=>"old"+index));
  h.added.length=0;
  vm.runInContext("markerRenderGeneration += 1",h.c);
  h.c.addMarkersInChunks(["a","b","c","d","e","f"]);
  h.flush();
  assert.deepEqual(h.added,["a","b","c","d","e","f"]);
});

test("renderEvents cancels pending slices before it clears the cluster",()=>{
  const body=extract("renderEvents");
  assert.ok(body.indexOf("markerRenderGeneration += 1")<body.indexOf("markerCluster.clearLayers()"));
});

function agingHarness(){
  let draws=0;
  const c=vm.createContext({renderEvents(){draws++;},applyPendingMapPublication:()=>false,markerCluster:{_spiderfied:null}});
  vm.runInContext("let mapPopupOpen = false; let mapRebuildDeferred = true;"+extract("mapStackOpen")+extract("rebuildAgedMap"),c);
  return {c,draws:()=>draws,set:code=>vm.runInContext(code,c)};
}

test("an event ageing out waits for an open popup or a spiderfied stack, then the map catches up",()=>{
  // Verified live: an open popup closed by itself about every 15 minutes.
  const h=agingHarness();
  h.set("mapPopupOpen = true");
  h.c.rebuildAgedMap();
  assert.equal(h.draws(),0);
  h.set("mapPopupOpen = false; markerCluster._spiderfied = {}");
  h.c.rebuildAgedMap();
  assert.equal(h.draws(),0);
  h.set("markerCluster._spiderfied = null");
  h.c.rebuildAgedMap();
  assert.equal(h.draws(),1);
  h.c.rebuildAgedMap();
  assert.equal(h.draws(),1,"once per change");
});

test("closing a popup or folding a stack lets a waiting rebuild run, after the next one had the chance to open",()=>{
  assert.match(html,/map\.on\("popupclose", \(\) => \{ mapPopupOpen = false; setTimeout\(rebuildAgedMap, 0\); \}\);/);
  assert.match(html,/markerCluster\.on\("unspiderfied", \(\) => \{ setTimeout\(rebuildAgedMap, 0\); \}\);/);
  assert.match(extract("refreshTimeSensitiveDashboard"),/mapRebuildDeferred = true;\s*rebuildAgedMap\(\);/);
  // Whether a stack is open comes from the plugin: its 'spiderfied' event is late.
  assert.match(extract("mapStackOpen"),/return Boolean\(markerCluster\._spiderfied\);/);
  assert.doesNotMatch(html,/markerCluster\.on\("spiderfied"|mapSpiderfied/);
});

test("the pinned cluster plugin sets and clears the stack state the way mapStackOpen() reads it",()=>{
  // _spiderfied is the plugin's own field, not public API: these are the lines of
  // vendor/leaflet.markercluster-1.5.3 the page relies on. Another version must be
  // checked again.
  const scripts=html.match(/src="vendor\/leaflet\.markercluster-[^"]*"/g);
  assert.deepEqual(scripts,['src="vendor/leaflet.markercluster-1.5.3/leaflet.markercluster.js"']);
  const plugin=fs.readFileSync("vendor/leaflet.markercluster-1.5.3/leaflet.markercluster.js","utf8");
  // spiderfy() folds any other stack and sets _spiderfied before its fan-out starts...
  assert.match(plugin,/spiderfy:function\(\)\{if\(this\._group\._spiderfied!==this&&!this\._group\._inZoomAnimation\)\{[^}]*this\._group\._unspiderfy\(\),e=\(this\._group\._spiderfied=this\)[^}]*this\._animationSpiderfy\(t,e\)\}\}/);
  // ...and the animated fan-out fires 'spiderfied' 200 ms later;
  assert.match(plugin,/setTimeout\(function\(\)\{l\._animationEnd\(\),l\.fire\("spiderfied",\{cluster:h,markers:e\}\)\},200\)/);
  // an animated fold clears _spiderfied as it starts;
  assert.match(plugin,/unspiderfy:function\(e\)\{this\._group\._inZoomAnimation\|\|\(this\._animationUnspiderfy\(e\),this\._group\._spiderfied=null\)\}/);
  // a fold without animation fires 'unspiderfied', then clears it;
  assert.match(plugin,/i\.fire\("unspiderfied",\{cluster:this,markers:s\}\),i\._ignoreMove=!1,i\._spiderfied=null\}/);
  // and clearLayers() is such a fold.
  assert.match(plugin,/clearLayers:function\(\)\{[^}]*this\._noanimationUnspiderfy&&this\._noanimationUnspiderfy\(\)/);
});

// The page's own popup and stack handlers, rebuildAgedMap and the publication that
// waits for them, around a model of the pinned plugin's spiderfier (checked above):
// spiderfy() folds any open stack, sets _spiderfied at once and fires 'spiderfied'
// when its 200 ms fan-out ends; an animated fold clears it at once and fires
// 'unspiderfied' when its own 200 ms end; neither starts while another animation
// runs; clearLayers() folds at once, firing 'unspiderfied' before it clears
// _spiderfied. As in the page, renderEvents() clears the cluster, and applying a
// publication redraws the markers. Timers run on a clock the test advances.
function readingHarness(){
  const handlers={},timers=[],shown=[];
  let now=0,order=0,draws=0,animations=0;
  const fire=name=>{for(const handler of handlers[name]||[])handler();};
  const later=(fn,ms=0)=>{timers.push({at:now+ms,order:order++,fn});};
  const on=target=>(type,handler)=>{(handlers[target+" "+type]||=[]).push(handler);};
  const cluster={_spiderfied:null,on:on("cluster"),
    // layoutMs: the fan-out's own work, between the fold of the previous stack and
    // the start of its 200 ms.
    spiderfy(stack,layoutMs=0){
      if(cluster._spiderfied===stack||animations)return;
      cluster.unspiderfy();
      now+=layoutMs;
      cluster._spiderfied=stack;animations++;
      later(()=>{animations--;fire("cluster spiderfied");},200);
    },
    unspiderfy(){
      if(!cluster._spiderfied||animations)return;
      cluster._spiderfied=null;animations++;
      later(()=>{animations--;fire("cluster unspiderfied");},200);
    },
    clearLayers(){
      if(!cluster._spiderfied)return;
      fire("cluster unspiderfied");
      cluster._spiderfied=null;
    }};
  const c=vm.createContext({map:{on:on("map")},markerCluster:cluster,setTimeout:later,
    chronologySelectedKeys:new Set(),renderCollectionStatus(){},refreshDatabaseArchiveTotal(){}});
  // A redraw also settles any rebuild that was waiting.
  c.renderEvents=()=>{draws++;vm.runInContext("mapRebuildDeferred = false;",c);cluster.clearLayers();};
  c.applyMapDatabase=data=>{shown.push(data.version);c.renderEvents();};
  const start=html.indexOf('map.on("popupopen"');
  const end=html.indexOf("\n",html.indexOf('markerCluster.on("unspiderfied"'));
  vm.runInContext("let mapPopupOpen = false; let mapRebuildDeferred = false; let mapPublicationPending = null;"+
    extract("mapStackOpen")+extract("rebuildAgedMap")+extract("applyPendingMapPublication")+html.slice(start,end),c);
  return {c,cluster,shown,draws:()=>draws,set:code=>vm.runInContext(code,c),fire,
    // A downloaded publication, as refreshMapPublication() hands it over.
    publish:version=>vm.runInContext(`mapPublicationPending = {version: ${JSON.stringify(version)}}; applyPendingMapPublication();`,c),
    advance(ms=0){
      const until=now+ms;
      for(;;){
        timers.sort((a,b)=>a.at-b.at||a.order-b.order);
        if(!timers.length||timers[0].at>until)break;
        const next=timers.shift();
        now=Math.max(now,next.at);
        next.fn();
      }
      now=until;
    }};
}

test("a new publication waits for the popup or the spiderfied stack being read, then the map shows it",()=>{
  // Reproduced on the 27 Nov map: a publication closed the popup being read.
  const h=readingHarness();
  h.fire("map popupopen");
  h.set('mapPublicationPending = {version: "13:01"};');
  h.c.rebuildAgedMap();
  assert.deepEqual(h.shown,[],"the minute tick leaves it waiting");
  h.fire("map popupclose");h.fire("map popupopen");h.advance();
  assert.deepEqual(h.shown,[],"moving to another marker is still reading");
  h.fire("map popupclose");h.advance();
  assert.deepEqual(h.shown,["13:01"]);
  h.cluster.spiderfy("Kidal");h.advance(200);
  h.set('mapPublicationPending = {version: "19:08"}; mapRebuildDeferred = true;');
  h.c.rebuildAgedMap();
  assert.deepEqual(h.shown,["13:01"]);
  h.cluster.unspiderfy();h.advance(200);
  assert.deepEqual(h.shown,["13:01","19:08"]);
  h.c.rebuildAgedMap();
  assert.equal(h.draws(),2,"one redraw per publication, the events that aged meanwhile with it");
});

// Review, 29 Nov, reproduced in headless Chrome with the pinned plugin: the page kept
// its own flag from the plugin's events, and 'spiderfied' comes at the end of the
// 200 ms fan-out. A redraw inside those 200 ms folded the stack, the late event then
// marked a stack as open with none on screen, and every later publication waited
// for good under a badge reading UPDATE OK.
test("a redraw inside a stack's fan-out leaves no stack marked open: the next publication shows at once",()=>{
  const h=readingHarness();
  h.cluster.spiderfy("Kidal");
  h.c.renderEvents();// a period or filter change: clearLayers() fires 'unspiderfied' and clears _spiderfied
  h.advance(0);
  assert.equal(h.cluster._spiderfied,null);
  h.advance(200);// the fan-out's late 'spiderfied'
  assert.equal(h.publish("19:08"),true,"nothing is open: shown at once");
  assert.deepEqual(h.shown,["19:08"]);
});

test("a click that closes a popup and opens a stack keeps the publication waiting, and the stack open",()=>{
  const h=readingHarness();
  h.fire("map popupopen");
  assert.equal(h.publish("13:01"),false);
  // One click: Leaflet's preclick closes the popup, then the click opens the stack.
  h.fire("map popupclose");h.cluster.spiderfy("Kidal");
  h.advance(0);
  assert.deepEqual(h.shown,[],"the stack fanning out is being read");
  h.advance(200);
  assert.equal(h.cluster._spiderfied,"Kidal","no redraw folded it");
  h.cluster.unspiderfy();h.advance(200);
  assert.deepEqual(h.shown,["13:01"],"shown once the stack is folded");
  assert.equal(h.publish("19:08"),true,"and the next one at once");
});

test("a publication that arrives while a stack fans out waits for it, and shows after 'unspiderfied'",()=>{
  const h=readingHarness();
  h.cluster.spiderfy("Kidal");
  assert.equal(h.publish("13:01"),false,"the stack being opened is being read");
  h.advance(200);
  assert.equal(h.cluster._spiderfied,"Kidal","it did not snap shut");
  assert.deepEqual(h.shown,[]);
  h.cluster.unspiderfy();h.advance(200);
  assert.deepEqual(h.shown,["13:01"]);
  assert.equal(h.draws(),1);
});

test("opening a second stack keeps the publication waiting for that one",()=>{
  // The first stack's fold ends before the second's fan-out: its 'unspiderfied'
  // ran the waiting rebuild while the plugin already had the second stack open.
  const h=readingHarness();
  h.cluster.spiderfy("Kidal");h.advance(200);
  assert.equal(h.publish("13:01"),false);
  h.cluster.spiderfy("Gao",10);// folds Kidal: its fold ends 10 ms before Gao's fan-out
  h.advance(195);
  assert.deepEqual(h.shown,[],"Gao is being read");
  h.advance(10);
  assert.equal(h.cluster._spiderfied,"Gao");
  h.cluster.unspiderfy();h.advance(200);
  assert.deepEqual(h.shown,["13:01"]);
  assert.equal(h.publish("19:08"),true);
});

test("a rebuild no longer builds every popup: each one is built when it opens",()=>{
  // At four months, creating the markers took 0.4 s, three quarters of it for popups nobody opened.
  let built=0,content=null;
  const c=vm.createContext({categoryStyle:{Attacks:{code:"AT",className:"attacks"}},
    L:{divIcon:icon=>icon,marker:(position,options)=>({options,bindPopup(value){content=value;return this;}})},
    escapeHtml:value=>{built++;return String(value??"");},eventCategories:()=>["Attacks"],isMapAttackEvent:()=>true,
    addedLateText:()=>"",safeHttpUrl:url=>url});
  vm.runInContext(html.slice(html.indexOf("const POPUP_DATE_FORMAT"),html.indexOf("function createMarker("))+
    extract("createMarker")+extract("popupHtml"),c);
  const marker=c.createMarker({latitude:1,longitude:2,title:"Attack in Kidal",published:"2026-11-26T10:00:00Z",source:"Paper",url:"https://example.test/a"});
  assert.equal(marker.options.ctAttack,true);
  assert.equal(typeof content,"function","Leaflet calls it when the popup opens");
  assert.equal(built,0,"nothing of the popup is built with the marker");
  const popup=content(marker);
  assert.match(popup,/<div class="popup-title">\s*Attack in Kidal\s*<\/div>/);
  assert.match(popup,/26\/11\/2026 Paris/);
  assert.match(popup,/href="https:\/\/example\.test\/a"/);
});

// The minute tick took 137-309 ms (median 274) of every visible tab's main thread
// on 27 Nov 2026, and a period click 0.4-0.9 s: the period buttons filtered the map
// scope once each, every check re-read its dates, and hidden panels were recomputed.
function facetHarness(events){
  let scopes=0;
  const buttons=[1,7,30,120].map(days=>{
    const badge={textContent:""};
    return {dataset:{days:String(days)},title:"",badge,querySelector:selector=>selector===".time-count"?badge:null};
  });
  const c=vm.createContext({Number,
    document:{querySelectorAll:selector=>selector===".time-button"?buttons:[]},
    initialiseFacetCountBadges(){},selectedCategories:()=>["Attacks","Arrests"],
    mapScopeCandidates:()=>{scopes++;return events;},searchMatches:()=>true,eventCategories:event=>event.categories,
    mapDataOlderThan:()=>false,dataPublishedTime:()=>null,mapDataFacts:null,collectionStatusDate:String});
  vm.runInContext(extract("facetMappedEvent")+extract("inPeriod")+extract("updateFacetCounts"),c);
  return {c,badges:()=>buttons.map(button=>button.badge.textContent),scopes:()=>scopes};
}

test("the four period buttons count the map scope in one pass, not one pass each",()=>{
  const hour=3600000,day=24*hour,ago=ms=>new Date(Date.now()-ms).toISOString();
  const h=facetHarness([
    {categories:["Attacks"],published:ago(hour),latitude:1,longitude:1},
    {categories:["Arrests"],published:ago(3*day),latitude:1,longitude:1},
    {categories:["Arrests"],published:ago(20*day),added_at:ago(hour),latitude:1,longitude:1},
    {categories:["Attacks"],published:ago(100*day),latitude:1,longitude:1},
    {categories:["Weapons"],published:ago(hour),latitude:1,longitude:1},
    {categories:["Attacks"],published:ago(hour),latitude:1,longitude:1,location_precision:"unlocated"},
    {categories:["Attacks"],published:ago(hour)},
  ]);
  h.c.updateFacetCounts();
  assert.equal(h.scopes(),1);
  assert.deepEqual(h.badges(),["2","3","3","4"],"a late arrival counts in 24H; other categories and unplaced events do not");
});

test("a category list already worked out costs no retirement check",()=>{
  // 65,000 retirement checks a tick, 45-50 ms, on records already cleared at load.
  let checks=0;
  const c=vm.createContext({isRetiredJudicialEvent:()=>{checks++;return false;},isJudicialCategory:()=>false,
    normalizeCategoryName:String,eventLooksLikeMaritimePiracy:()=>false});
  vm.runInContext(extract("eventCategories"),c);
  const event={categories:["Attacks","Weapons"]};
  for(let pass=0;pass<5;pass++)assert.deepEqual([...c.eventCategories(event)],["Attacks","Weapons"]);
  assert.equal(checks,1,"checked once, when the list is worked out");
});

test("the minute tick and a rebuild no longer compute the panels hidden at every width",()=>{
  const css=html.replace(/\r\n/g,"\n");
  assert.match(css,/#sidebar \.kpis \{\n    display: none;\n\}/,"the KPI tiles");
  assert.match(css,/\n#analyticsRail \{\n    display: none !important;\n\}/,"the analytics rail");
  assert.match(css,/#sidebar \.coverage-box \{\n    display: none !important;\n\}/,"the coverage box");
  const hidden=["updateKPIs","updateCoverage","updateTopLocations"];
  const shown=["updateFacetCounts","renderEvents","updateCommandCenterPanels","updateHealthStatusPanel","renderHeaderSituationBrief","renderDataStateBadge"];
  const calls=[];
  const c=vm.createContext({Date,Math,allEvents:[{}],recentContextEvents:[],chronologyOpen:false,
    mapRebuildDeferred:true,mapPopupOpen:false,markerCluster:{_spiderfied:null},filteredMappedEvents:()=>[],invalidateFilterCache(){},
    applyPendingMapPublication:()=>false});
  for(const name of [...hidden,...shown])c[name]=()=>{calls.push(name);};
  vm.runInContext("let dashboardClockMinute = -1;"+["mapStackOpen","rebuildAgedMap","refreshTimeSensitiveDashboard","refreshDashboard"].map(extract).join("\n"),c);
  c.refreshTimeSensitiveDashboard();
  c.refreshDashboard();
  c.mapRebuildDeferred=true;
  c.rebuildAgedMap();
  assert.deepEqual(calls.filter(name=>hidden.includes(name)),[]);
  for(const name of shown)assert.ok(calls.includes(name),name+" still runs");
  for(const name of ["countMapped","visibleEventsForPeriod",...hidden])assert.doesNotMatch(html,new RegExp(`function ${name}\\(`));
  // The command-centre panels write the timeline under the map, nothing else.
  const read=new Set();
  const nodes=new Map();
  const node=id=>{read.add(id);if(!nodes.has(id))nodes.set(id,{textContent:"",innerHTML:""});return nodes.get(id);};
  const panels=vm.createContext({Date,Intl,Map,Math,document:{getElementById:node},allEvents:[{published:new Date().toISOString()}]});
  const start=html.indexOf("const PARIS_DAY_FORMAT");
  vm.runInContext(html.slice(start,html.indexOf("function parisCalendarDateString(",start))+
    html.slice(html.indexOf("const TIMELINE_DAY_FORMAT"),html.indexOf("function updateCommandCenterPanels("))+
    ["parisCalendarDateString","shiftCalendarDateString","shiftCalendarDateStringToDate","updateCommandCenterPanels"].map(extract).join("\n"),panels);
  panels.updateCommandCenterPanels();
  assert.deepEqual([...read].sort(),["timelineBars","timelineStartLabel","timelineTodayLabel"]);
  assert.equal(nodes.get("timelineTodayLabel").textContent,"Today 1");
});

test("a marker still waiting for its slice falls back to centring the map instead of throwing",()=>{
  assert.match(extract("focusChronologyEvent"),/!marker\s*\|\|\s*!markerCluster\.hasLayer\(\s*marker\s*\)/);
});

test("both basemap tile layers keep a larger tile buffer and skip mid-zoom refetches",()=>{
  // Built at start-up, added to the map on its own route only (map-load-recovery).
  const baseBlock=normBetween("const englishBaseLayer = L.tileLayer(","} );");
  const afterBase=norm.indexOf("} );",norm.indexOf("const englishBaseLayer ="))+"} );".length;
  const refBlock=normBetween("const englishReferenceLayer = L.tileLayer(","} );");
  assert.ok(norm.indexOf("const englishReferenceLayer =")>afterBase,"reference layer must be defined after the base layer");
  assert.ok(norm.includes("if (mapRouteActive()) { englishBaseLayer.addTo(map); englishReferenceLayer.addTo(map); }"),"labels above the base");
  for(const block of [baseBlock,refBlock]){
    assert.ok(block.includes("TILE_LOAD_TUNING"),"tile layer must spread the shared load-tuning options");
  }
  assert.ok(norm.includes("keepBuffer: 6"));
  assert.ok(norm.includes("updateWhenZooming: false"));
});

test("the one-off notice of 24 Nov and its minute timer are gone, and so is the unused date parser",()=>{
  // Inert since noon on 24 Nov, the notice still ran every minute in every tab.
  assert.doesNotMatch(html,/mapNotice|updateMapNotice|MapNoticeBlink/);
  assert.doesNotMatch(html,/parseEventOccurrenceDate/);
});
