// The owner's alerts from the schedule dispatcher, through the real modules: schedule-dispatcher.js
// sends them with feedback.js's sendOwnerEmail. GitHub, the site and Resend answer from one recorded
// fake, so nothing leaves the machine.
const {test}=require("node:test");
const assert=require("node:assert/strict");

const dispatcherModule=import("../cloudflare-worker/schedule-dispatcher.js");
const feedbackModule=import("../cloudflare-worker/feedback.js");

const TOKEN="test-dispatch-value-not-a-token";
const RESEND_KEY="test-resend-value-not-a-key";
const OWNER="owner@example.test";
const ON={GITHUB_DISPATCH_TOKEN:TOKEN,SCHEDULE_DISPATCH_ENABLED:"true"};
const MAIL={RESEND_API_KEY:RESEND_KEY,FEEDBACK_TO_EMAIL:OWNER};
const RESEND="https://api.resend.com/emails";
const MINUTE=60000;
const at=iso=>Date.parse(iso);

const json=(status,body)=>new Response(status===204?null:JSON.stringify(body),{status,headers:{"content-type":"application/json"}});

// `github({workflow,method})` gives GitHub's answer, {status, runs} or an Error to throw;
// `resend` is Resend's status, or a function standing in for the whole call.
function world({github=()=>({status:200}),resend=200}={}){
  const calls=[];
  const fetcher=async(url,init={})=>{
    const call={url:String(url),init};
    calls.push(call);
    if(call.url===RESEND)return typeof resend==="function"?resend(call):json(resend,{id:"test-email"});
    if(call.url.startsWith("https://api.github.com/")){
      const answer=github({workflow:call.url.match(/workflows\/([^/]+)\//)[1],method:init.method||"GET"});
      if(answer instanceof Error)throw answer;
      return json(answer.status,{workflow_runs:answer.runs||[]});
    }
    throw new Error(`unexpected request to ${call.url}`);
  };
  const emails=()=>calls.filter(call=>call.url===RESEND).map(call=>JSON.parse(call.init.body));
  return {calls,fetcher,emails};
}

// Runs `work` with console.log and console.error recorded instead of printed.
async function quietly(work){
  const logged=[];
  const saved={log:console.log,error:console.error};
  console.log=(...parts)=>logged.push(parts.join(" "));
  console.error=(...parts)=>logged.push(parts.join(" "));
  try{return {value:await work(),logged};}
  finally{Object.assign(console,saved);}
}

// Records what each AbortSignal.timeout asks for; `actual` gives the signal really used.
async function timeoutsAskedFor(work,actual=ms=>ms){
  const original=AbortSignal.timeout;
  const asked=[];
  AbortSignal.timeout=ms=>{asked.push(ms);return original.call(AbortSignal,actual(ms));};
  try{return {value:await work(),asked};}
  finally{AbortSignal.timeout=original;}
}

// The cron's ticks from `first` to `last`, ten minutes apart.
function ticks(first,last){
  const list=[];
  for(let ms=at(first);ms<=at(last);ms+=10*MINUTE)list.push(ms);
  return list;
}

const callName=call=>call.url===RESEND?"email":`${call.url.match(/workflows\/([^/]+)\//)[1]} ${call.init.method||"GET"}`;

test("sendOwnerEmail sends nothing without both variables, and otherwise mails the owner with 10 s for Resend",async()=>{
  const {sendOwnerEmail}=await feedbackModule;
  for(const env of [undefined,{},{RESEND_API_KEY:RESEND_KEY},{FEEDBACK_TO_EMAIL:OWNER},{RESEND_API_KEY:"  ",FEEDBACK_TO_EMAIL:OWNER}]){
    const {calls,fetcher}=world();
    assert.equal(await sendOwnerEmail(env,"Subject","Text",fetcher),false,JSON.stringify(env));
    assert.equal(calls.length,0);
  }
  const {calls,fetcher,emails}=world();
  const {value,asked}=await timeoutsAskedFor(()=>sendOwnerEmail(MAIL,"CT Atlas alert: test","Body",fetcher));
  assert.equal(value,true);
  assert.deepEqual(asked,[10000]);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(calls[0].init.method,"POST");
  assert.equal(calls[0].init.headers.Authorization,`Bearer ${RESEND_KEY}`);
  assert.deepEqual(emails(),[{from:"CT Atlas Feedback <onboarding@resend.dev>",to:[OWNER],subject:"CT Atlas alert: test",text:"Body"}]);
  await assert.rejects(sendOwnerEmail(MAIL,"Subject","Text",world({resend:422}).fetcher),/Resend error 422/);
});

test("a feedback request whose Resend call stalls ends with a 503 and gives its quota back",{timeout:5000},async()=>{
  const {handleFeedback}=await feedbackModule;
  const gate=[];
  const answers={"/session-get":{username:"test-analyst"},"/feedback-acquire":{reservation_id:"test-reservation"},"/quota-release":{ok:true}};
  const env={...MAIL,AUTH_USERS_JSON:JSON.stringify({"test-analyst":"0".repeat(64)}),ALLOWED_ORIGIN:"https://ct-atlas.com",
    REPORT_GATE:{idFromName:()=>"global",get:()=>({fetch:async url=>{
      const path=new URL(url).pathname;
      gate.push(path);
      return json(answers[path]?200:500,answers[path]||{});
    }})}};
  const request=new Request("https://worker.example.test/feedback",{method:"POST",
    headers:{"Content-Type":"application/json","X-Session-Token":"test-session"},
    body:JSON.stringify({user_id:"test-analyst",kind:"issue",workspace:"map",feedback_type:"bug",description:"The map did not load."})});
  // Resend never answers: only the request's own deadline, cut to 20 ms here, ends the wait.
  const savedFetch=globalThis.fetch;
  globalThis.fetch=(url,init={})=>new Promise((resolve,reject)=>init.signal?.addEventListener("abort",()=>reject(init.signal.reason)));
  try{
    const {value:{value:response},asked}=await timeoutsAskedFor(()=>quietly(()=>handleFeedback(request,env)),()=>20);
    assert.equal(response.status,503);
    assert.deepEqual(asked,[10000]);
    assert.deepEqual(gate,["/session-get","/feedback-acquire","/quota-release"]);
  }finally{
    globalThis.fetch=savedFetch;
  }
});

test("a slot whose last attempt fails emails the owner once, and an earlier failed attempt never does",async()=>{
  const {runScheduleDispatcher}=await dispatcherModule;
  // CET, UTC+1: 06:17 Paris has three attempts, 18:17 nine.
  for(const [first,last,slot,lastAttempt] of [["2026-11-05T05:17:00Z","2026-11-05T05:37:00Z","06:17","06:37"],
    ["2026-11-05T17:17:00Z","2026-11-05T18:37:00Z","18:17","19:37"]]){
    const {fetcher,emails}=world({github:()=>({status:401})});
    const sentAfterEachTick=[];
    await quietly(async()=>{
      for(const tick of ticks(first,last)){
        const results=await runScheduleDispatcher({...ON,...MAIL},tick,fetcher);
        assert.deepEqual(results.map(result=>[result.outcome,result.http_status]),[["failed",401]]);
        sentAfterEachTick.push(emails().length);
      }
    });
    assert.deepEqual(sentAfterEachTick,sentAfterEachTick.map((count,index)=>index===sentAfterEachTick.length-1?1:0),slot);
    const [email]=emails();
    assert.equal(email.subject,`CT Atlas alert: the ${slot} Paris run of update-map.yml may not have started`);
    assert.ok(email.text.includes(`slot of update-map.yml failed: the run list answered HTTP 401.`),email.text);
    assert.ok(email.text.includes(`Last attempt: 2026-11-05 ${lastAttempt} Paris.`),email.text);
  }
});

test("without RESEND_API_KEY or FEEDBACK_TO_EMAIL a lost slot sends nothing, and the dispatcher carries on",async()=>{
  const {runScheduleDispatcher}=await dispatcherModule;
  for(const mail of [{},{RESEND_API_KEY:RESEND_KEY},{FEEDBACK_TO_EMAIL:OWNER},{RESEND_API_KEY:"  ",FEEDBACK_TO_EMAIL:OWNER},{...MAIL,FEEDBACK_TO_EMAIL:""}]){
    const {calls,fetcher}=world({github:()=>({status:503})});
    const {value}=await quietly(()=>runScheduleDispatcher({...ON,...mail},at("2026-11-05T05:37:00Z"),fetcher));
    assert.deepEqual(value.map(result=>result.outcome),["failed"]);
    assert.deepEqual(calls.map(callName),["update-map.yml GET"],JSON.stringify(mail));
  }
});

test("the alert says what GitHub answered, and never carries the token or a request header",async()=>{
  const {runScheduleDispatcher}=await dispatcherModule;
  const timeout=()=>new DOMException("The operation was aborted due to timeout","TimeoutError");
  // Even an error whose message quotes the token reaches neither the email nor the log.
  const leaky=()=>new TypeError(`fetch failed with Authorization: Bearer ${TOKEN}`);
  for(const [github,reason] of [
    [()=>({status:401}),"the run list answered HTTP 401"],
    [call=>({status:call.method==="POST"?422:200}),"the dispatch answered HTTP 422"],
    [()=>timeout(),"the run list had no answer within 10 s"],
    [call=>call.method==="POST"?leaky():{status:200},"the dispatch failed (TypeError)"]
  ]){
    const {calls,fetcher,emails}=world({github});
    const {logged}=await quietly(()=>runScheduleDispatcher({...ON,...MAIL},at("2026-11-05T05:37:00Z"),fetcher));
    const sent=emails();
    assert.equal(sent.length,1,reason);
    assert.ok(sent[0].text.includes(`failed: ${reason}.`),sent[0].text);
    assert.ok(sent[0].text.includes(`"Slot 17 6 * * *"`),sent[0].text);
    assert.deepEqual(sent[0].to,[OWNER]);
    const resend=calls.find(call=>call.url===RESEND);
    assert.equal(resend.init.headers.Authorization,`Bearer ${RESEND_KEY}`);
    for(const text of [resend.init.body,...logged]){
      assert.ok(!text.includes(TOKEN),`the token leaked into: ${text}`);
      assert.doesNotMatch(text,/vnd\.github|X-GitHub-Api-Version|CT-Atlas-Schedule-Dispatcher\/1\.0|api\.github\.com/,text);
    }
  }
});

test("a last attempt that starts the slot, or finds it started, sends nothing",async()=>{
  const {runScheduleDispatcher}=await dispatcherModule;
  for(const [github,outcome] of [[()=>({status:200}),"dispatched"],[()=>({status:200,runs:[{display_title:"Slot 17 6 * * *",conclusion:null}]}),"already_started"]]){
    const {fetcher,emails}=world({github});
    const {value}=await quietly(()=>runScheduleDispatcher({...ON,...MAIL},at("2026-11-05T05:37:00Z"),fetcher));
    assert.deepEqual(value.map(result=>result.outcome),[outcome]);
    assert.equal(emails().length,0,outcome);
  }
});

test("an alert waits for every dispatch of its tick, and a failing Resend changes nothing",async()=>{
  const {runScheduleDispatcher}=await dispatcherModule;
  // 21:07 Paris is the last attempt of both 20:47 slots: the corpus sync is lost, the OFAC refresh starts.
  const github=call=>call.workflow==="sync-background-corpus.yml"?{status:503}:{status:call.method==="POST"?204:200};
  for(const resend of [200,500,()=>{throw new TypeError("network down");}]){
    const {calls,fetcher}=world({github,resend});
    const {value,logged}=await quietly(()=>runScheduleDispatcher({...ON,...MAIL},at("2026-11-05T20:07:00Z"),fetcher));
    assert.deepEqual(value.map(result=>`${result.slot} ${result.outcome}`),
      ["sync-background-corpus.yml 47 20 * * * failed","refresh-sanctions.yml 47 20 * * * dispatched"]);
    assert.deepEqual(calls.map(callName),["sync-background-corpus.yml GET","refresh-sanctions.yml GET","refresh-sanctions.yml POST","email"]);
    if(resend!==200)assert.ok(logged.some(line=>line.startsWith("Schedule dispatcher could not email the owner")),logged.join("\n"));
  }
});
