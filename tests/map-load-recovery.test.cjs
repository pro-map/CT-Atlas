// Audit, 6 Nov: when every map file failed, "Database unavailable" went to a hidden
// element and the page stayed on "Loading database..." with an empty map. A request
// that hung, or a response that sent 1 MB and stalled, timed out never, ran no
// fallback and blocked the refresh poll, so only a reload recovered.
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

// A clock the test moves by hand, so a 30 s stall takes no real time.
function clockContext(extra={}){
  let now=0,nextId=1;
  const timers=new Map();
  const context=vm.createContext({AbortController,TransformStream,Response,console:{error(){},warn(){}},
    setTimeout:(callback,ms)=>{timers.set(nextId,{callback,at:now+ms});return nextId++;},
    clearTimeout:id=>timers.delete(id),...extra});
  vm.runInContext("const MAP_DOWNLOAD_STALL_MS = 30000;"+extract("guardMapDownload"),context);
  return {context,advance(ms){
    now+=ms;
    for(const [id,timer] of [...timers]){if(timer.at<=now){timers.delete(id);timer.callback();}}
  },pending:()=>timers.size};
}
const settled=promise=>promise.then(()=>"resolved",()=>"rejected");
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function hangingFetch(){
  return (url,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener("abort",()=>reject(new DOMException("aborted","AbortError")));
  });
}

test("a request that never answers is aborted after 30 s of silence",async()=>{
  const h=clockContext();
  const result=settled(h.context.guardMapDownload(signal=>hangingFetch()("x",{signal})));
  h.advance(29999);await tick();
  h.advance(1);
  assert.equal(await result,"rejected");
});

function stallingResponse(chunks){
  let controller;
  const body=new ReadableStream({start(c){controller=c;for(const chunk of chunks)c.enqueue(chunk);}});
  return {response:new Response(body),send:chunk=>controller.enqueue(chunk),end:()=>controller.close()};
}

test("a response that stalls midway is aborted, and the body read fails instead of hanging",async()=>{
  const h=clockContext();
  const {response}=stallingResponse([new Uint8Array(1024)]);
  const aborted=new Promise(resolve=>{h.context.onAbort=resolve;});
  const read=h.context.guardMapDownload((signal,watch)=>{
    signal.addEventListener("abort",()=>h.context.onAbort(true));
    return Promise.resolve(response).then(watch).then(answer=>new Promise((resolve,reject)=>{
      signal.addEventListener("abort",()=>reject(new Error("aborted")));
      answer.arrayBuffer().then(resolve,reject);
    }));
  });
  await tick();
  h.advance(30000);
  assert.equal(await aborted,true);
  assert.equal(await settled(read),"rejected");
});

test("a slow link that keeps delivering is not cut off, however long it takes",async()=>{
  const h=clockContext();
  const {response,send,end}=stallingResponse([]);
  const read=h.context.guardMapDownload((signal,watch)=>Promise.resolve(response).then(watch).then(answer=>answer.arrayBuffer()));
  await tick();
  for(let chunk=0;chunk<10;chunk++){
    h.advance(25000);
    send(new Uint8Array(100));
    await tick();await tick();
  }
  end();
  assert.equal((await read).byteLength,1000,"250 s in total, never 30 s of silence");
  assert.equal(h.pending(),0,"the timer ends with the download");
});

test("the status of the answer survives the watchdog",async()=>{
  const h=clockContext();
  const answer=await h.context.guardMapDownload((signal,watch)=>Promise.resolve(new Response("gone",{status:404})).then(watch));
  assert.equal(answer.ok,false);
  assert.equal(answer.status,404);
});

test("a test double without a stream body passes through untouched",async()=>{
  const h=clockContext();
  const double={ok:true,json:async()=>({})};
  assert.equal(await h.context.guardMapDownload((signal,watch)=>Promise.resolve(double).then(watch)),double);
});

function element(id){
  return {id,textContent:"",children:[],replaceChildren(...items){this.children=items;this.textContent=items.filter(item=>typeof item==="string").join("");},
    append(...items){this.children.push(...items);this.textContent+=items.filter(item=>typeof item==="string").join("");},
    addEventListener(type,listener){this.listener=listener;}};
}
function pageHarness(loader){
  const nodes=new Map();
  const node=id=>{if(!nodes.has(id))nodes.set(id,element(id));return nodes.get(id);};
  const applied=[];
  const c=vm.createContext({document:{getElementById:node,createElement:element},console:{error(){}},
    loadMapDatabase:loader,renderCollectionStatus(){},applyMapDatabase:data=>applied.push(data),
    clearMapRefreshBackoff(){},mapInitialLoadComplete:false});
  vm.runInContext("let mapLoadFailed = false; let mapLoadPromise = null;"+extract("renderMapLoadFailure")+extract("startMapLoad"),c);
  return {c,node,applied};
}
const retryIn=node=>node.children.find(child=>typeof child!=="string");

test("a total failure is visible in the header, with a Retry that works",async()=>{
  let fail=true;
  const h=pageHarness(async()=>{if(fail)throw new Error("both map files failed");return {events:[]};});
  await h.c.startMapLoad();
  assert.equal(h.node("lastUpdated").textContent.trim(),"Database unavailable");
  const button=retryIn(h.node("lastUpdated"));
  assert.equal(button.textContent,"RETRY");
  assert.equal(h.c.mapInitialLoadComplete,true,"the refresh poll is released");
  assert.equal(vm.runInContext("mapLoadFailed",h.c),true);
  fail=false;
  const pending=button.listener();
  assert.equal(h.node("lastUpdated").textContent,"Loading database...");
  await pending;
  assert.equal(h.applied.length,1);
  assert.equal(vm.runInContext("mapLoadFailed",h.c),false);
});

// The page's code from start to the end of its first {} block.
function block(start){
  assert.ok(start>=0,"code not found");
  let depth=0,i=html.indexOf("{",start);
  for(;i<html.length;i++){
    if(html[i]==="{")depth++;
    else if(html[i]==="}"&&--depth===0)break;
  }
  return html.slice(start,i+1);
}

// Audit, 27 Nov: the login screen and the bare domain loaded the map behind the access
// screen (5.7 MB, its hash and parse, 32 tiles) and asked the Worker for the archive
// total, for visitors on their way to the hub.
function boot(route){
  const loads=[];
  let layers=0;
  const tiles=["base","labels"];
  const handlers={};
  const c=vm.createContext({
    window:{ctAtlasRoute:route,addEventListener:type=>loads.push("window "+type)},
    L:{tileLayer:()=>{const name=tiles[layers++];return {addTo(){loads.push(name+" tiles");return this;}};}},
    map:{},TILE_LOAD_TUNING:{},startMapLoad:()=>loads.push("map file"),readOwnUiVersion:()=>loads.push("publication manifest"),
    setInterval:(callback,ms)=>loads.push("every "+ms/1000+" s"),
    // keydown: the event card's Escape, which loads nothing.
    document:{getElementById:()=>null,addEventListener:(type,handler)=>{
      if(type==="DOMContentLoaded")handlers.ready=handler;else if(type!=="keydown")loads.push("document "+type);}},
    populateReportRegions(){},updateReportScopeSummary(){},updateReportComparisonAvailability(){}});
  const tileStart=html.indexOf("const englishBaseLayer =");
  const tileGuard=html.indexOf("if (mapRouteActive()) {",tileStart);
  assert.ok(tileGuard>tileStart,"the tiles wait for the route");
  const startUp=html.match(/^if \(mapRouteActive\(\)\) startMapLoad\(\);/m);
  assert.ok(startUp,"the start-up load waits for the route");
  const ready=html.lastIndexOf('document.addEventListener("DOMContentLoaded", () => {',html.indexOf("const refreshVisibleArchive = () => {"));
  vm.runInContext(extract("mapRouteActive")+html.slice(tileStart,tileGuard)+block(tileGuard)+"\n"+startUp[0]+"\n"+block(ready)+");",c);
  handlers.ready();
  return loads;
}

test("the login screen and the bare domain load no map file, no tiles and no minute refresh",()=>{
  assert.deepEqual(boot("login"),[]);
  assert.deepEqual(boot("hub"),[],"the page is leaving for the hub");
  assert.deepEqual(boot("map"),["base tiles","labels tiles","map file","publication manifest","document visibilitychange","window focus","every 60 s"],
    "signed in or not, the map route loads as before, and reads its own UI version once");
});

test("a map without tiles still has a maximum zoom, so the marker clusters can be added",()=>{
  // Seen in Chrome on the login route: without the tiles' maximum, markercluster
  // threw "Map has no maxZoom specified" and stopped the rest of the page's script.
  const call=block(html.indexOf("const map = L.map("));
  const options=vm.runInNewContext("("+call.slice(call.indexOf("{"))+")");
  const tiles=[...html.slice(html.indexOf("const englishBaseLayer ="),html.indexOf("if (mapRouteActive()) {")).matchAll(/maxZoom:\s*(\d+)/g)].map(match=>Number(match[1]));
  assert.deepEqual(tiles,[16,16]);
  assert.equal(options.maxZoom,16);
});

test("two clicks on Retry share one attempt",async()=>{
  let loads=0,finish;
  const h=pageHarness(()=>{loads++;return new Promise(resolve=>{finish=resolve;});});
  const first=h.c.startMapLoad();
  assert.equal(h.c.startMapLoad(),first);
  assert.equal(loads,1);
  finish({events:[]});
  await first;
});

test("map files revalidate instead of downloading whole: every visit cost 3.8 MB for data that changes twice a day",()=>{
  assert.match(extract("loadMapDatabase"),/fetch\("events-map\.json", \{ cache: "no-cache", signal \}\)/);
  assert.match(extract("loadEventsDatabase"),/"events-lite\.json", \{ cache: "no-cache", signal \}/);
  assert.match(extract("refreshMapPublication"),/fetch\("publication-manifest\.json", \{ cache: "no-store" \}\)/);
  assert.match(extract("readMapSnapshotResponse"),/digest\("SHA-256", bytes\)/,"the integrity check stays on the received bytes");
});

function chainContext(answer){
  const requests=[];
  const h=clockContext({window:{},Date,Number,Array,TextDecoder,crypto:globalThis.crypto,
    fetch:(url,options)=>{
      requests.push(url);
      return answer(url,options);
    }});
  vm.runInContext(["isJudicialCategory","isRetiredJudicialEvent","isMapAttackEvent","removeRetiredJudicialData","eventMatchKey","readMapSnapshotResponse","loadEventsDatabase","loadMapDatabase"].map(extract).join("\n")+
    "const MAP_RECENT_EVENT_DAYS = 121;",h.context);
  return {...h,requests};
}
const database=()=>Promise.resolve({ok:true,json:async()=>({events:[{id:"a",category:"Attacks",published:new Date().toISOString()}]})});

test("the fallback chain runs after a stall: map hangs, lite answers",async()=>{
  const h=chainContext((url,options)=>url==="events-map.json"?hangingFetch()(url,options):database());
  const load=vm.runInContext("loadMapDatabase()",h.context);
  await tick();
  h.advance(30000);
  const data=await load;
  assert.deepEqual(h.requests,["events-map.json","events-lite.json"]);
  assert.equal(h.context.window.eventsDataSource,"events-lite.json");
  assert.equal(data.events.length,1);
});

test("after the map file and the lite file, the page shows RETRY: it never downloads events.json",async()=>{
  // Audit, 27 Nov: a stall on the map file and an error on the lite file sent the page
  // to events.json, 20.7 MB compressed and another map (3,099 points instead of 2,686),
  // at every retry. The publication gate needs all three files, so only a bad link
  // gets here, where the biggest download was the least likely to succeed.
  const h=chainContext((url,options)=>{
    if(url==="events-map.json")return hangingFetch()(url,options);
    if(url==="events-lite.json")return Promise.resolve({ok:false,status:503,json:async()=>{throw new SyntaxError("not JSON");}});
    return database();
  });
  const load=settled(vm.runInContext("loadMapDatabase()",h.context));
  await tick();
  h.advance(30000);
  assert.equal(await load,"rejected");
  assert.deepEqual(h.requests,["events-map.json","events-lite.json"]);
  assert.equal(h.pending(),0,"no download left waiting");
});
