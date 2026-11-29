// Audit, 6 Nov: an aborted request or a 503 on /session-check removed a valid
// token and showed a login screen that needs the same Worker, even though the map
// data had loaded. Only the Worker's own refusal may end a session.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

const html=fs.readFileSync("index.html","utf8");
const main=fs.readFileSync("main.html","utf8");

function extract(source,name){
  const start=source.indexOf(`function ${name}(`);
  assert.ok(start>=0,name);
  let depth=0,i=source.indexOf("{",start);
  for(;i<source.length;i++){
    if(source[i]==="{")depth++;
    else if(source[i]==="}"&&--depth===0)break;
  }
  return source.slice(start,i+1);
}
const storage=entries=>{
  const map=new Map(Object.entries(entries));
  return {getItem:key=>map.has(key)?map.get(key):null,setItem:(key,value)=>map.set(key,String(value)),removeItem:key=>map.delete(key)};
};
const stored={ct_map_session_token:"token",ct_map_username:"analyst",ct_map_authorized:"yes",ct_map_session_expires:"2099-01-01T00:00:00Z"};

function mapPage(fetch,route="map"){
  const state={locked:0,unlocked:[],redirects:[],timers:[],note:{hidden:true}};
  const sessionStorage=storage(stored);
  const c=vm.createContext({sessionStorage,fetch,console:{warn(){}},URLSearchParams,String,Error,
    window:{ctAtlasRoute:route,location:{search:"?workspace=map",replace:url=>state.redirects.push(url)}},
    document:{getElementById:id=>id==="sessionCheckNote"?state.note:null},
    setTimeout:(callback,ms)=>state.timers.push({callback,ms}),
    API_BASE:"https://worker",TOKEN_KEY:"ct_map_session_token",SESSION_USER_KEY:"ct_map_username",
    TOKEN_EXPIRY_KEY:"ct_map_session_expires",SESSION_RECHECK_MS:60000,
    lock(){state.locked++;},unlock(user){state.unlocked.push(user);}});
  vm.runInContext(extract(html,"showSessionCheckNote")+"async "+extract(html,"restoreSession"),c);
  return {c,state,sessionStorage};
}

for(const [label,fetch] of [
  ["an aborted request",async()=>{throw new TypeError("Failed to fetch");}],
  ["a 503 from the Worker",async()=>new Response("upstream failed",{status:503})],
  ["a 500 with a JSON error",async()=>Response.json({error:"boom"},{status:500})],
  ["a 200 that is not the Worker's answer",async()=>new Response("<html>proxy</html>",{status:200})],
]){
  test(`${label} keeps the token, the page and a visible note, and checks again`,async()=>{
    const h=mapPage(fetch);
    await h.c.restoreSession();
    assert.equal(h.state.locked,0,"signed out on an outage");
    assert.deepEqual(h.state.unlocked,["analyst"]);
    assert.equal(h.sessionStorage.getItem("ct_map_session_token"),"token");
    assert.equal(h.state.note.hidden,false);
    assert.equal(h.state.timers.length,1);
    assert.equal(h.state.timers[0].ms,60000);
  });
}

for(const status of [401,403]){
  test(`an explicit ${status} still signs the user out`,async()=>{
    const h=mapPage(async()=>Response.json({error:"Session expired."},{status}));
    await h.c.restoreSession();
    assert.equal(h.state.locked,1);
    assert.deepEqual(h.state.unlocked,[]);
    assert.equal(h.state.timers.length,0);
  });
}

test("the check that follows an outage ends it: a valid answer clears the note, a refusal signs out",async()=>{
  let answer=new Response("down",{status:503});
  const h=mapPage(async()=>answer);
  await h.c.restoreSession();
  answer=Response.json({ok:true,username:"analyst",expires_at:"2099-02-02T00:00:00Z"});
  await h.state.timers[0].callback();
  assert.equal(h.state.note.hidden,true);
  assert.equal(h.sessionStorage.getItem("ct_map_session_expires"),"2099-02-02T00:00:00Z");
  const expired=mapPage(async()=>answer);
  answer=new Response("down",{status:503});
  await expired.c.restoreSession();
  answer=Response.json({error:"Session expired."},{status:401});
  await expired.state.timers[0].callback();
  assert.equal(expired.state.locked,1);
});

// Audit, 27 Nov: the login screen and the bare domain downloaded and parsed the 5.7 MB
// map file behind the access screen, and a signed-in visit to the bare domain waited
// for the session check before it left for the hub.
const routeScript=(()=>{
  const start=html.indexOf("<script");
  return {start,source:html.slice(html.indexOf(">",start)+1,html.indexOf("</script>",start))};
})();

function visit(search,entries){
  const replaced=[],listeners={};
  const window={addEventListener:(type,listener)=>{listeners[type]=listener;}};
  const sessionStorage=entries===null?{getItem(){throw new Error("storage blocked");}}:storage(entries);
  vm.runInNewContext(routeScript.source,{window,sessionStorage,URLSearchParams,location:{search,replace:url=>replaced.push(url)}});
  return {route:window.ctAtlasRoute,replaced,listeners,sessionStorage};
}
const route=(search,entries)=>(({route,replaced})=>({route,replaced}))(visit(search,entries));

test("the page's first script decides the route, before anything else loads",()=>{
  assert.match(routeScript.source,/window\.ctAtlasRoute = /);
  const head=html.slice(0,html.indexOf("</head>"));
  assert.ok(routeScript.start<head.indexOf("<link"),"before any stylesheet");
  assert.ok(routeScript.start<head.indexOf("<script src="),"before any other script");
  assert.deepEqual(route("",stored),{route:"hub",replaced:["main.html"]},"signed in: straight to the hub");
  assert.deepEqual(route("?workspace=crypto",stored),{route:"hub",replaced:["main.html"]});
  assert.deepEqual(route("?workspace=map",stored),{route:"map",replaced:[]});
  assert.deepEqual(route("",{}),{route:"login",replaced:[]},"signed out: the login only");
  assert.deepEqual(route("?workspace=map",{}),{route:"map",replaced:[]},"signed out on the map: it loads behind the login");
  assert.deepEqual(route("",null),{route:"login",replaced:[]},"blocked storage reads as signed out");
});

test("a login page brought back from the back/forward cache once the tab is signed in goes to the hub",()=>{
  // Review, 28 Nov: Chrome restored the bare domain's login page unlocked after a sign-in
  // and Back from the hub, with no map, no tiles and no minute refresh to load them. The
  // route script does not run again on such a restore.
  const login=visit("",{});
  login.sessionStorage.setItem("ct_map_session_token","fresh");
  login.listeners.pageshow({persisted:false});
  assert.deepEqual(login.replaced,[],"a normal load has already taken its route");
  login.listeners.pageshow({persisted:true});
  assert.deepEqual(login.replaced,["main.html"]);
  const signedOut=visit("",{});
  signedOut.listeners.pageshow({persisted:true});
  assert.deepEqual(signedOut.replaced,[],"still signed out: the login stays");
  const map=visit("?workspace=map",{});
  map.sessionStorage.setItem("ct_map_session_token","fresh");
  map.listeners.pageshow({persisted:true});
  assert.deepEqual(map.replaced,[],"the map loaded behind its login and comes back whole");
  const blocked=visit("",null);
  blocked.listeners.pageshow({persisted:true});
  assert.deepEqual(blocked.replaced,[],"blocked storage reads as signed out");
});

test("a visit on its way to the hub sends no session check: main.html makes its own",async()=>{
  let requests=0;
  const h=mapPage(async()=>{requests++;return Response.json({ok:true,username:"analyst"});},"hub");
  await h.c.restoreSession();
  assert.equal(requests,0);
  assert.deepEqual([h.state.locked,h.state.unlocked,h.state.redirects],[0,[],[]],"the page shows nothing on its way out");
});

function login(route){
  const state={unlocked:[],replaced:[],href:route==="map"?"index.html?workspace=map":"index.html"};
  const sessionStorage=storage({});
  const nodes={"access-username":{value:" Analyst "},"access-password":{value:"test-only",focus(){}},"access-error":{textContent:""}};
  const c=vm.createContext({sessionStorage,navigator:{userAgent:"test"},JSON,Date,String,Error,console:{error(){}},
    window:{ctAtlasRoute:route,location:{get href(){return state.href;},set href(value){state.href=value;},replace:url=>state.replaced.push(url)}},
    // The page is locked while its access screen shows.
    document:{body:{classList:{contains:name=>name==="locked"}},getElementById:id=>nodes[id]||null},API_BASE:"https://worker",
    TOKEN_KEY:"ct_map_session_token",TOKEN_EXPIRY_KEY:"ct_map_session_expires",SESSION_KEY:"ct_map_authorized",SESSION_USER_KEY:"ct_map_username",
    fetch:async()=>Response.json({session_token:"fresh",username:"Analyst",expires_at:"2099-01-01T00:00:00Z"}),
    unlock(user){state.unlocked.push(user);}});
  vm.runInContext("async "+extract(html,"tryAccess"),c);
  return {c,state,sessionStorage,nodes};
}

test("signing in on the map shows the map loaded behind the login; from anywhere else the hub comes next",async()=>{
  const map=login("map");
  await map.c.tryAccess();
  assert.deepEqual(map.state.unlocked,["Analyst"]);
  assert.equal(map.state.href,"index.html?workspace=map","no detour through the hub and a second load of the map");
  assert.deepEqual(map.state.replaced,[]);
  assert.equal(map.sessionStorage.getItem("ct_map_session_token"),"fresh");
  const elsewhere=login("login");
  await elsewhere.c.tryAccess();
  assert.deepEqual(elsewhere.state.replaced,["main.html"]);
});

test("the login page leaves the history for the hub, locked, with the session the hub reads",async()=>{
  // Review, 28 Nov: left with location.href, it stayed in the history, and Back from the
  // hub restored it from the back/forward cache unlocked and empty: it loads no map.
  const h=login("login");
  await h.c.tryAccess();
  assert.deepEqual(h.state.replaced,["main.html"]);
  assert.equal(h.state.href,"index.html","no new history entry");
  assert.deepEqual(h.state.unlocked,[],"the access screen stays until the hub is there");
  assert.equal(h.nodes["access-error"].textContent,"Opening CT Atlas…");
  for(const [key,value] of [["ct_map_session_token","fresh"],["ct_map_session_expires","2099-01-01T00:00:00Z"],
    ["ct_map_username","analyst"],["ct_map_authorized","yes"]]){
    assert.equal(h.sessionStorage.getItem(key),value,key);
  }
  // What the hub falls back to when its own session check meets an outage.
  assert.match(extract(main,"verify"),/sessionStorage\.getItem\(USER\)/);
});

// usage-auth-fix.js as the page runs it, up to DOMContentLoaded.
function authWrapper(route,{locked=true}={}){
  const listeners={},appended=[],observers=[];
  const classes=new Set(locked?["locked"]:[]);
  const document={body:{classList:{contains:name=>classes.has(name)}},head:{appendChild:node=>appended.push(node.src)},
    getElementById:id=>id==="deepSearchClientScript"&&appended.length?{}:null,createElement:()=>({}),
    addEventListener:(type,listener)=>{listeners[type]=listener;}};
  const context={document,sessionStorage:storage({}),Headers,URL,Date,String,setInterval(){},fetch:async()=>new Response("{}"),
    MutationObserver:class{constructor(callback){this.callback=callback;observers.push(this);}observe(){this.watching=true;}disconnect(){this.watching=false;}}};
  context.window=context;
  context.ctAtlasRoute=route;
  vm.runInNewContext(fs.readFileSync("usage-auth-fix.js","utf8"),context);
  listeners.DOMContentLoaded();
  return {appended,unlock(){classes.delete("locked");for(const observer of observers)if(observer.watching)observer.callback();}};
}

test("Custom Intelligence loads once the map is unlocked, and never behind a login on its way to the hub",()=>{
  const map=authWrapper("map");
  assert.deepEqual(map.appended,[],"nothing behind the login screen");
  map.unlock();
  assert.deepEqual(map.appended,["deep-search.js?v=20261116b"]);
  map.unlock();
  assert.equal(map.appended.length,1,"loaded once");
  assert.deepEqual(authWrapper("map",{locked:false}).appended,["deep-search.js?v=20261116b"],"unlocked before the wrapper ran");
  assert.deepEqual(authWrapper(undefined,{locked:false}).appended,["deep-search.js?v=20261116b"],"a page cached from before the route script");
  for(const away of ["login","hub"]){
    const h=authWrapper(away);
    h.unlock();
    assert.deepEqual(h.appended,[],away);
  }
});

function hub(fetch,entries=stored){
  const state={replaced:[],timers:[],user:{textContent:"VERIFYING SESSION…"}};
  const sessionStorage=storage(entries);
  const c=vm.createContext({sessionStorage,fetch,String,Error,location:{replace:url=>state.replaced.push(url)},
    document:{getElementById:()=>state.user},setTimeout:(callback,ms)=>state.timers.push({callback,ms}),
    API:"https://worker",TOKEN:"ct_map_session_token",USER:"ct_map_username",EXPIRY:"ct_map_session_expires",AUTHORIZED:"ct_map_authorized"});
  vm.runInContext(extract(main,"clear")+"async "+extract(main,"verify"),c);
  return {c,state,sessionStorage};
}

test("the hub keeps the session through the same outages and names what happened",async()=>{
  for(const fetch of [async()=>{throw new TypeError("Failed to fetch");},async()=>new Response("down",{status:503})]){
    const h=hub(fetch);
    await h.c.verify();
    assert.deepEqual(h.state.replaced,[]);
    assert.equal(h.sessionStorage.getItem("ct_map_session_token"),"token");
    assert.equal(h.state.user.textContent,"ANALYST · SESSION CHECK UNAVAILABLE");
    assert.equal(h.state.timers.length,1);
  }
});

test("the hub signs out on an explicit refusal, and when it cannot say who is signed in",async()=>{
  const refused=hub(async()=>Response.json({error:"Session expired."},{status:401}));
  await refused.c.verify();
  assert.deepEqual(refused.state.replaced,["index.html"]);
  assert.equal(refused.sessionStorage.getItem("ct_map_session_token"),null);
  const anonymous=hub(async()=>new Response("down",{status:503}),{ct_map_session_token:"token"});
  await anonymous.c.verify();
  assert.deepEqual(anonymous.state.replaced,["index.html"]);
});

test("the Worker reports a failing gate as an outage, not as an expired session",()=>{
  const worker=fs.readFileSync("cloudflare-worker/index.js","utf8");
  const route=worker.slice(worker.indexOf('url.pathname === "/session-check"'),worker.indexOf('url.pathname === "/session-revoke"'));
  assert.match(route,/sessionResponse\.status >= 500\) return jsonResponse\(\{ error: "Session check unavailable\." \}, 503, env\)/);
  assert.ok(route.indexOf("status >= 500")<route.indexOf('"Session expired." }, 401, env);\nreturn'),"checked before the 401");
});
