// The report Worker's entry (cloudflare-worker/index.js) when something behind it fails. Every
// account, password and token here is invented.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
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
