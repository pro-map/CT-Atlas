// The report Worker's entry (cloudflare-worker/index.js) and what sits around it: the answer to a
// failing gate, the dispatcher flag in /health, a page too old for /report or /database-events,
// and the Crypto page's session check. Every account, password and token here is invented.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const {pathToFileURL}=require("node:url");

const entry=import(pathToFileURL(path.resolve("cloudflare-worker/index.js")).href);
const ORIGIN="https://ct-atlas.com";
const sha=text=>crypto.createHash("sha256").update(text).digest("hex");
const PASSWORD="invented-password-1";
const TOKEN="invented-session-token";
const ROSTER=JSON.stringify({analyst:sha(PASSWORD),admin:sha("invented-admin-password")});
const ctx={waitUntil:promise=>{promise?.catch?.(()=>{});}};

function request(method,route,body){
  return new Request("https://worker.test"+route,{method,
    headers:{Origin:ORIGIN,"Content-Type":"application/json","X-Session-Token":TOKEN},
    body:body===undefined?undefined:JSON.stringify(body)});
}

// What Cloudflare documents for a Durable Object reset by a deploy, or overloaded: the call throws.
function throwingGate(){
  const error=new Error("Durable Object reset because its code was updated.");
  error.retryable=true;
  return {idFromName:name=>name,get:()=>({fetch:async()=>{throw error;}})};
}

async function logged(run){
  const saved=console.error;
  const lines=[];
  console.error=(...args)=>lines.push(args.map(String));
  try{return {result:await run(),lines};}finally{console.error=saved;}
}

// ---------------------------------------------------------------- the error boundary

const ROUTES=[
  ["GET","/session-check"],
  ["POST","/auth-login",{username:"analyst",password:PASSWORD}],
  ["POST","/session-revoke"],
  ["POST","/login",{username:"analyst"}],
  ["POST","/usage-record",{username:"analyst",action:"map_search"}],
  ["GET","/usage-stats"],
  ["GET","/tab-access-stats"],
  ["GET","/usage-history?username=analyst&metric=all"],
  ["POST","/report",{user_id:"analyst",period_days:7,selection:{}}],
  // A route handled in another module: its promise rejects instead of throwing.
  ["GET","/crypto-workspace?user_id=analyst"]
];

for(const [method,route,body] of ROUTES){
  test(`a gate call that throws on ${method} ${route.split("?")[0]} gives a readable 503 the page can read`,async()=>{
    const {default:app}=await entry;
    const env={ALLOWED_ORIGIN:ORIGIN,AUTH_USERS_JSON:ROSTER,REPORT_GATE:throwingGate()};
    const {result:response,lines}=await logged(()=>app.fetch(request(method,route,body),env,ctx));
    assert.equal(response.status,503);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"),ORIGIN,"with CORS, or the browser only says Failed to fetch");
    assert.deepEqual(await response.json(),{error:"The service is briefly unavailable. Please retry.",retryable:true});
    const said=JSON.stringify(lines);
    assert.ok(lines.some(line=>line.join(" ")===`Request failed ${route.split("?")[0]} Error`),said);
    for(const secret of [TOKEN,PASSWORD,"Durable Object reset"])assert.ok(!said.includes(secret),"the log holds only the path and the error's name");
  });
}

test("a source image's token stays out of the log",async()=>{
  const {default:app}=await entry;
  const env={ALLOWED_ORIGIN:ORIGIN,AUTH_USERS_JSON:ROSTER,REPORT_GATE:throwingGate()};
  const imageToken="invented-image-token-0123456789";
  const {result:response,lines}=await logged(()=>app.fetch(request("GET","/source-image/"+imageToken),env,ctx));
  assert.equal(response.status,503);
  assert.ok(lines.some(line=>line.join(" ")==="Request failed /source-image/ Error"));
  assert.ok(!JSON.stringify(lines).includes(imageToken));
});

test("answers that are not failures are unchanged: a preflight, an unknown path, an expired session",async()=>{
  const {default:app}=await entry;
  const gate={idFromName:name=>name,get:()=>({fetch:async()=>Response.json({error:"Session expired."},{status:401})})};
  const env={ALLOWED_ORIGIN:ORIGIN,AUTH_USERS_JSON:ROSTER,REPORT_GATE:gate};
  assert.equal((await app.fetch(request("OPTIONS","/report"),env,ctx)).status,204);
  assert.equal((await app.fetch(request("GET","/nothing-here"),env,ctx)).status,404);
  const expired=await app.fetch(request("GET","/session-check"),env,ctx);
  assert.equal(expired.status,401);
  assert.deepEqual(await expired.json(),{error:"Session expired."});
});

// ---------------------------------------------------------------- /health

test("/health says the dispatcher is configured only when it can start a run: token set and switch on",async()=>{
  const {default:app}=await entry;
  const gate={idFromName:name=>name,get:()=>({fetch:async()=>Response.json({ok:true,checked_at:null,providers:{}})})};
  const health=async extra=>{
    const response=await app.fetch(request("GET","/health"),{ALLOWED_ORIGIN:ORIGIN,AUTH_USERS_JSON:ROSTER,REPORT_GATE:gate,...extra},ctx);
    assert.equal(response.status,200);
    return (await response.json()).schedule_dispatcher_configured;
  };
  assert.equal(await health({GITHUB_DISPATCH_TOKEN:"invented-value",SCHEDULE_DISPATCH_ENABLED:"true"}),true);
  assert.equal(await health({GITHUB_DISPATCH_TOKEN:"invented-value",SCHEDULE_DISPATCH_ENABLED:"false"}),false,"switched off");
  assert.equal(await health({GITHUB_DISPATCH_TOKEN:"invented-value"}),false,"switch missing");
  assert.equal(await health({SCHEDULE_DISPATCH_ENABLED:"true"}),false,"no token");
});

// ---------------------------------------------------------------- a page too old for /report

// /report up to the gate's answers, with the network closed: the Worker must never download the database.
async function reportRequest(body){
  const {default:app}=await entry;
  const calls=[],reads=[];
  const gate={idFromName:name=>name,get:()=>({fetch:async url=>{
    const route=new URL(url).pathname;
    calls.push(route);
    return Response.json(route==="/session-get"?{ok:true,username:"analyst"}:route==="/acquire"?{permit_id:"permit"}:{ok:true});
  }})};
  const env={ALLOWED_ORIGIN:ORIGIN,AUTH_USERS_JSON:ROSTER,REPORT_GATE:gate,
    EVENTS_URL:"https://ct-atlas.com/events.json",EVENTS_LITE_URL:"https://ct-atlas.com/events-lite.json"};
  const realFetch=globalThis.fetch;
  globalThis.fetch=async url=>{reads.push(String(url));throw new TypeError("no network in this test");};
  try{
    const pending=[];
    const response=await app.fetch(request("POST","/report",{user_id:"analyst",period_days:7,...body}),env,{waitUntil:promise=>{pending.push(promise);}});
    await Promise.all(pending);
    return {response,calls,reads};
  }finally{globalThis.fetch=realFetch;}
}

test("a report request without a selection is told to reload CT Atlas, before it takes a permit",async()=>{
  for(const body of [{},{selection:null},{selection:"GLOBAL"},{selection:[{id:"a"}]}]){
    const {response,calls,reads}=await reportRequest(body);
    assert.equal(response.status,409,JSON.stringify(body));
    assert.equal(response.headers.get("Access-Control-Allow-Origin"),ORIGIN);
    assert.deepEqual(await response.json(),{error:"Reload CT Atlas"});
    assert.deepEqual(calls,["/session-get"],"no permit is taken");
    assert.deepEqual(reads,[],"the events database is never downloaded");
  }
  const unreadable=await reportRequest({selection:{}});
  assert.equal(unreadable.response.status,400,"a selection that cannot be read is a different answer");
  assert.ok(unreadable.calls.includes("/acquire")&&unreadable.calls.includes("/release"));
  assert.deepEqual(unreadable.reads,[]);
});

// Since 16 Nov 2026 the page builds the Database list itself and asks the Worker only for the
// RadNuc background articles (background_only). A page from before asked for the whole list, which
// took parsing the database: 300-600 ms of CPU on a plan that allows 10 ms a request.
async function databaseRequest(body){
  const {default:app}=await entry;
  const calls=[],reads=[];
  let queries=0;
  const gate={idFromName:name=>name,get:()=>({fetch:async url=>{
    calls.push(new URL(url).pathname);
    return Response.json({ok:true,username:"analyst"});
  }})};
  const env={ALLOWED_ORIGIN:ORIGIN,AUTH_USERS_JSON:ROSTER,REPORT_GATE:gate,
    EVENTS_URL:"https://ct-atlas.com/events.json",EVENTS_LITE_URL:"https://ct-atlas.com/events-lite.json",
    BACKGROUND_DB:{prepare:()=>{queries++;throw new Error("D1 unavailable in this test");}}};
  const realFetch=globalThis.fetch;
  globalThis.fetch=async url=>{reads.push(String(url));throw new TypeError("no network in this test");};
  try{
    const response=await app.fetch(request("POST","/database-events",{user_id:"analyst",topic:"ALL",...body}),env,ctx);
    return {response,calls,reads,queries};
  }finally{globalThis.fetch=realFetch;}
}

test("a Database list request without background_only is told to reload CT Atlas, and nothing is read",async()=>{
  for(const body of [{},{period_days:180,min_database_version:"2026-11-30T06:17:00Z"},{background_only:false},{background_only:"true"}]){
    const {response,calls,reads,queries}=await databaseRequest(body);
    assert.equal(response.status,409,JSON.stringify(body));
    assert.equal(response.headers.get("Access-Control-Allow-Origin"),ORIGIN);
    assert.deepEqual(await response.json(),{error:"Reload CT Atlas"});
    assert.deepEqual(calls,["/session-get"],"only the session is checked");
    assert.deepEqual(reads,[],"the events database is never downloaded");
    assert.equal(queries,0,"and the archive is not queried");
  }
  // The request the page sends still gets the archive's answer, and nothing else.
  const page=await databaseRequest({period_days:1,background_only:true});
  assert.equal(page.response.status,200);
  const answer=await page.response.json();
  assert.deepEqual(Object.keys(answer).sort(),["background_articles","version"]);
  assert.equal(answer.background_articles.reason,"unavailable","the archive failed in this test");
  assert.equal(page.queries,1);
  assert.deepEqual(page.reads,[]);
});

// ---------------------------------------------------------------- the Crypto page's session check

// The real crypto.js in a vm with a fake DOM; only its session check runs.
function cryptoPage(answer){
  const nodes=new Map();
  const element=id=>{
    if(!nodes.has(id))nodes.set(id,{id,value:"",textContent:"",className:"",classList:{add(){},remove(){},toggle(){}}});
    return nodes.get(id);
  };
  const location={href:"https://ct-atlas.com/crypto.html",search:""};
  const stored={ct_map_session_token:TOKEN,ct_map_username:"analyst"};
  const context=vm.createContext({
    console:{warn(){},log(){},error(){}},
    document:{readyState:"loading",addEventListener(){},getElementById:element,body:{classList:{add(){},remove(){}}}},
    sessionStorage:{getItem:key=>stored[key]??null},
    window:{location,CTAtlasCryptoReport:require("../crypto-report.js")},
    setTimeout,clearTimeout,URL,URLSearchParams,
    fetch:async()=>answer()
  });
  vm.runInContext(fs.readFileSync("crypto.js","utf8").replace(/\}\)\(\);\s*$/,"globalThis.verifySession=verifySession;})();"),context);
  return {verify:()=>context.verifySession(),location,status:()=>element("cryptoStatus")};
}

for(const status of [401,403]){
  test(`the Crypto page signs out on the Worker's own ${status}`,async()=>{
    const page=cryptoPage(()=>Response.json({error:"Session expired."},{status}));
    assert.equal(await page.verify(),false);
    assert.equal(page.location.href,"index.html");
  });
}

for(const [label,answer] of [
  ["the Worker's 503",()=>Response.json({error:"The service is briefly unavailable. Please retry.",retryable:true},{status:503})],
  ["a proxy's 502 page",()=>new Response("<html>bad gateway</html>",{status:502})]
]){
  test(`the Crypto page keeps the session on ${label} and says the check is unavailable`,async()=>{
    const page=cryptoPage(answer);
    assert.equal(await page.verify(),false);
    assert.equal(page.location.href,"https://ct-atlas.com/crypto.html","not sent to the sign-in page");
    assert.match(page.status().textContent,/^Session check unavailable\./);
    assert.match(page.status().className,/\berror\b/);
  });
}

test("the Crypto page goes on after a valid session check",async()=>{
  const page=cryptoPage(()=>Response.json({ok:true,username:"analyst"}));
  assert.equal(await page.verify(),true);
  assert.equal(page.location.href,"https://ct-atlas.com/crypto.html");
  assert.equal(page.status().textContent,"");
});
