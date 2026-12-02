const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

const read=file=>fs.readFileSync(file,"utf8").replace(/\r\n/g,"\n");
const plain=value=>JSON.parse(JSON.stringify(value));

const logged=[];
const context=vm.createContext({
  URLSearchParams,AbortSignal,
  console:{log:(...a)=>logged.push(a.join(" ")),error:(...a)=>logged.push(a.join(" "))},
  // The owner's alerts have their own tests, on the real modules (dispatcher-alerts.test.cjs).
  sendOwnerEmail:async()=>false
});
vm.runInContext(read("cloudflare-worker/schedule-dispatcher.js").replace(/^import \{[^}]*\} from "[^"]+";\n/gm,"").replace(/export \{[\s\S]*?\};\s*$/,""),context);
const {DISPATCH_CRON,SCHEDULE_SLOTS,dueSlots,parisMinuteOfDay,runScheduleDispatcher,slotExpression,slotTitle}=
  vm.runInContext("({DISPATCH_CRON,SCHEDULE_SLOTS,dueSlots,parisMinuteOfDay,runScheduleDispatcher,slotExpression,slotTitle})",context);

const ON={GITHUB_DISPATCH_TOKEN:"test-value-not-a-token",SCHEDULE_DISPATCH_ENABLED:"true"};
const SIX_HOUR_CRON="17 */6 * * *";
const at=iso=>Date.parse(iso);
const posts=calls=>calls.filter(call=>call.init.method==="POST");
const morningMap=()=>SCHEDULE_SLOTS.find(slot=>slot.workflow==="update-map.yml"&&slot.hour===6);

// A run as GitHub's list gives it: by default the dispatcher's run of a slot, created
// a few seconds after its minute.
const slotRun=(title,created,{event="workflow_dispatch",conclusion=null}={})=>
  ({display_title:title,created_at:created,event,conclusion});

// GitHub's run list, newest first, a page at a time as per_page and page ask.
function page(runs,url){
  const params=new URL(url).searchParams;
  const size=Number(params.get("per_page")),number=Number(params.get("page"));
  return size&&number?runs.slice((number-1)*size,number*size):runs;
}

function github(runs=[],{listStatus=200,postStatus=204}={}){
  const calls=[];
  const fetcher=async(url,init={})=>{
    calls.push({url:String(url),init});
    if(init.method==="POST")return {ok:postStatus<300,status:postStatus};
    return {ok:listStatus<300,status:listStatus,json:async()=>({workflow_runs:page(runs,String(url))})};
  };
  return {calls,fetcher};
}

// The real scheduled() from index.js, with its jobs replaced by recorders.
function scheduledHandler({crypto=async()=>{},probe=async()=>{}}={}){
  const source=read("cloudflare-worker/index.js").match(/async scheduled\(controller, env, ctx\) \{[\s\S]*?\n\}(?=\n\};)/)[0];
  const calls=[],errors=[],waits=[];
  const sandbox=vm.createContext({
    DISPATCH_CRON,
    console:{error:message=>errors.push(message)},
    runCryptoMonitor:env=>{calls.push({job:"crypto",env});return crypto();},
    runCryptoProviderProbe:(env,time)=>{calls.push({job:"probe",env,time});return probe();},
    runScheduleDispatcher:async(env,time)=>{calls.push({job:"dispatch",env,time});return [];}
  });
  const {scheduled}=vm.runInContext(`({${source}})`,sandbox);
  const fire=async(controller,env)=>{
    await scheduled(controller,env,{waitUntil:promise=>waits.push(promise)});
    await Promise.all(waits);
  };
  return {calls,errors,waits,fire};
}

// The input names under `workflow_dispatch: inputs:`.
function dispatchInputs(yaml){
  const block=yaml.match(/^ {2}workflow_dispatch:\n((?:(?: {4}.*)?\n)+)/m)?.[1]||"";
  return [...block.matchAll(/^ {6}([a-z_]+):$/gm)].map(match=>match[1]);
}

test("without the secret or without the switch nothing is contacted",async()=>{
  for(const env of [{},undefined,{GITHUB_DISPATCH_TOKEN:"   ",SCHEDULE_DISPATCH_ENABLED:"true"},
    {GITHUB_DISPATCH_TOKEN:"x"},{GITHUB_DISPATCH_TOKEN:"x",SCHEDULE_DISPATCH_ENABLED:"false"},{SCHEDULE_DISPATCH_ENABLED:"true"}]){
    const {calls,fetcher}=github();
    assert.deepEqual(plain(await runScheduleDispatcher(env,at("2026-11-05T05:17:00Z"),fetcher)),[]);
    assert.equal(calls.length,0);
  }
});

test("as shipped, the switch is on: the token alone starts the slots",async()=>{
  const shipped=read("cloudflare-worker/wrangler.toml").match(/^SCHEDULE_DISPATCH_ENABLED = "(.*)"$/m)[1];
  assert.equal(shipped,"true");
  const {calls,fetcher}=github();
  const result=await runScheduleDispatcher({GITHUB_DISPATCH_TOKEN:"x",SCHEDULE_DISPATCH_ENABLED:shipped},at("2026-11-05T05:17:00Z"),fetcher);
  assert.deepEqual(plain(result),[{slot:"update-map.yml 17 6 * * *",outcome:"dispatched"}]);
  assert.equal(posts(calls).length,1);
});

test("no dispatched workflow keeps a GitHub schedule, or every slot would run twice",()=>{
  for(const workflow of new Set(SCHEDULE_SLOTS.map(slot=>slot.workflow))){
    const triggers=read(`.github/workflows/${workflow}`).split("\non:\n")[1].split("\npermissions:")[0];
    assert.doesNotMatch(triggers,/^ {2}schedule:/m,workflow);
    assert.doesNotMatch(triggers,/^\s*- cron:/m,workflow);
    assert.match(triggers,/^ {2}workflow_dispatch:$/m,workflow);
  }
});

test("the dispatcher starts each workflow at its agreed Paris times",()=>{
  const times=SCHEDULE_SLOTS.map(slot=>`${slot.workflow} ${String(slot.hour).padStart(2,"0")}:${String(slot.minute).padStart(2,"0")}`);
  assert.deepEqual(plain(times.sort()),[
    "consolidate-incidents.yml 07:37",
    "daily-radnuc-background.yml 10:27","daily-radnuc-background.yml 16:27",
    "refresh-sanctions.yml 04:47","refresh-sanctions.yml 09:47","refresh-sanctions.yml 15:47",
    "refresh-sanctions.yml 17:47","refresh-sanctions.yml 20:47","refresh-sanctions.yml 22:47",
    "sync-background-corpus.yml 20:47",
    "update-map.yml 06:17","update-map.yml 12:17","update-map.yml 18:17"
  ]);
});

test("a quiet tick makes no request",async()=>{
  // 14:17 Paris: the 12:17 map slot's window closed at 13:46.
  const {calls,fetcher}=github();
  assert.deepEqual(plain(await runScheduleDispatcher(ON,at("2026-11-05T13:17:00Z"),fetcher)),[]);
  assert.equal(calls.length,0);
});

test("06:17 Paris dispatches update-map with daily mode, its slot and a User-Agent",async()=>{
  const {calls,fetcher}=github();
  const result=await runScheduleDispatcher(ON,at("2026-11-05T05:17:00Z"),fetcher); // CET
  assert.deepEqual(plain(result),[{slot:"update-map.yml 17 6 * * *",outcome:"dispatched"}]);
  assert.equal(calls.length,2);
  assert.match(calls[0].url,/pro-map\/CT-Atlas\/actions\/workflows\/update-map\.yml\/runs\?per_page=10&page=1$/);
  assert.equal(calls[1].init.method,"POST");
  assert.match(calls[1].url,/pro-map\/CT-Atlas\/actions\/workflows\/update-map\.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(calls[1].init.body),{ref:"main",inputs:{mode:"daily",slot:"17 6 * * *"}});
  for(const call of calls){
    assert.equal(call.init.headers["User-Agent"],"CT-Atlas-Schedule-Dispatcher/1.0");
    assert.equal(call.init.headers.Authorization,"Bearer test-value-not-a-token");
  }
});

test("the same slot in summer falls one hour earlier in UTC",async()=>{
  const {calls,fetcher}=github();
  const result=await runScheduleDispatcher(ON,at("2027-07-05T04:17:00Z"),fetcher); // CEST
  assert.equal(result[0].outcome,"dispatched");
  assert.equal(JSON.parse(calls[1].init.body).inputs.slot,"17 6 * * *");
});

test("a slot that already started is not dispatched again, on any later tick",async()=>{
  const {calls,fetcher}=github([slotRun(slotTitle(morningMap()),"2026-11-05T05:17:36Z")]);
  const result=await runScheduleDispatcher(ON,at("2026-11-05T05:27:00Z"),fetcher);
  assert.deepEqual(plain(result),[{slot:"update-map.yml 17 6 * * *",outcome:"already_started"}]);
  assert.equal(posts(calls).length,0);
});

test("a manual run with another title does not count as the slot; a cancelled one neither",async()=>{
  const {calls,fetcher}=github([slotRun("Daily CT Intelligence Map Update","2026-11-05T05:17:50Z",{conclusion:"success"}),
    slotRun(slotTitle(morningMap()),"2026-11-05T05:17:36Z",{conclusion:"cancelled"})]);
  await runScheduleDispatcher(ON,at("2026-11-05T05:27:00Z"),fetcher);
  assert.equal(posts(calls).length,1);
});

test("past its first 29 minutes, a map slot whose run was cancelled is left alone",async()=>{
  // 12:17 Paris, CET. The later ticks are there for a dispatch that never reached GitHub,
  // not to undo a cancellation: a run cancelled at 12:50 stays cancelled.
  const cancelled=[slotRun("Slot 17 12 * * *","2026-11-05T11:17:36Z",{conclusion:"cancelled"})];
  for(const [tick,outcome] of [["2026-11-05T11:37:00Z","dispatched"],["2026-11-05T11:57:00Z","already_started"],["2026-11-05T12:37:00Z","already_started"]]){
    const {calls,fetcher}=github(cancelled);
    assert.deepEqual(plain(await runScheduleDispatcher(ON,at(tick),fetcher)),[{slot:"update-map.yml 17 12 * * *",outcome}],tick);
    assert.equal(posts(calls).length,outcome==="dispatched"?1:0,tick);
  }
  const {calls,fetcher}=github();
  assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T12:37:00Z"),fetcher))[0].outcome,"dispatched","no run at all is still started late");
  assert.equal(posts(calls).length,1);
});

test("GitHub failures neither throw nor POST blind, and never print the token",async()=>{
  logged.length=0;
  for(const options of [{listStatus:503},{listStatus:401},{postStatus:401},{postStatus:422},{postStatus:500}]){
    const {calls,fetcher}=github([],options);
    const result=await runScheduleDispatcher(ON,at("2026-11-05T05:17:00Z"),fetcher);
    assert.equal(result[0].outcome,"failed");
    if(options.listStatus)assert.equal(posts(calls).length,0);
  }
  const unreachable=async()=>{throw new Error("network down");};
  assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T05:17:00Z"),unreachable))[0].outcome,"failed");
  assert.ok(logged.length>0);
  assert.ok(!logged.join("\n").includes("test-value-not-a-token"));
});

test("a failed tick is retried on the next ones, and stops once started",async()=>{
  let posted=0,up=false,now="";
  const started=new Map();
  const workflowOf=url=>String(url).match(/workflows\/([^/]+)\//)[1];
  const fetcher=async(url,init={})=>{
    if(init.method==="POST"){
      if(!up)return {ok:false,status:502};
      posted++;
      started.set(workflowOf(url),slotRun(`Slot ${JSON.parse(init.body).inputs.slot}`,now));
      return {ok:true,status:204};
    }
    const run=started.get(workflowOf(url));
    return {ok:true,status:200,json:async()=>({workflow_runs:run?[run]:[]})};
  };
  const tick=iso=>{now=iso.replace(":00Z",":05Z");return runScheduleDispatcher(ON,at(iso),fetcher);};
  const first=await tick("2026-11-05T17:17:00Z");
  up=true;
  const second=await tick("2026-11-05T17:27:00Z");
  const third=await tick("2026-11-05T17:37:00Z");
  // 18:17 to 18:37 Paris: the map slot is the only one due, RadNuc ran at 16:27.
  const outcomes=results=>plain(results).map(result=>`${result.slot} ${result.outcome}`);
  assert.deepEqual(outcomes(first),["update-map.yml 17 18 * * * failed"]);
  assert.deepEqual(outcomes(second),["update-map.yml 17 18 * * * dispatched"]);
  assert.deepEqual(outcomes(third),["update-map.yml 17 18 * * * already_started"]);
  assert.equal(posted,1);
});

test("2 Dec 2026: a filtered run list an hour behind no longer starts a slot again on every tick",async()=>{
  // During GitHub's Actions incident the filtered list (event=, created>=) showed no run for
  // about an hour, while the plain list showed each one within seconds. The dispatcher read
  // the filtered one and started the 17:47 sanctions slot 3 times and the 18:17 map slot 7 times.
  const recorded=new Map([["update-map.yml",[slotRun("Slot 17 12 * * *","2026-12-02T11:17:36Z",{conclusion:"success"}),
    slotRun("Slot 17 18 * * *","2026-12-01T17:17:36Z",{conclusion:"success"})]]]);
  const workflowOf=url=>String(url).match(/workflows\/([^/]+)\//)[1];
  const gets=[],dispatched=[];
  let now=0;
  const fetcher=async(url,init={})=>{
    const workflow=workflowOf(url);
    if(init.method==="POST"){
      dispatched.push(workflow);
      const run=slotRun(`Slot ${JSON.parse(init.body).inputs.slot}`,new Date(now+36000).toISOString());
      recorded.set(workflow,[run,...(recorded.get(workflow)||[])]);
      return {ok:true,status:204};
    }
    gets.push(String(url));
    const lagging=/[?&](event|created|status)=/.test(String(url));
    return {ok:true,status:200,json:async()=>({workflow_runs:lagging?[]:page(recorded.get(workflow)||[],String(url))})};
  };
  const outcomes=[];
  for(now=at("2026-12-02T16:47:00Z");now<=at("2026-12-02T18:47:00Z");now+=600000){
    for(const result of plain(await runScheduleDispatcher(ON,now,fetcher)))outcomes.push(`${result.slot} ${result.outcome}`);
  }
  assert.deepEqual(dispatched,["refresh-sanctions.yml","update-map.yml"],"one run per slot");
  assert.deepEqual(outcomes,[
    "refresh-sanctions.yml 47 17 * * * dispatched",
    "refresh-sanctions.yml 47 17 * * * already_started","refresh-sanctions.yml 47 17 * * * already_started",
    "update-map.yml 17 18 * * * dispatched",
    ...Array(8).fill("update-map.yml 17 18 * * * already_started")
  ]);
  assert.ok(gets.every(url=>/\/runs\?per_page=10&page=\d+$/.test(url)),"the list is read with no filter");
});

test("a later page that fails, or an answer with no run list, never dispatches blind",async()=>{
  // Page 1 holds ten runs newer than the slot, none its own, so page 2 must be read.
  const newer=Array.from({length:10},(_,index)=>slotRun("Daily CT Intelligence Map Update",new Date(at("2026-11-05T05:30:00Z")-index*30000).toISOString(),{event:"push"}));
  const failures={
    "HTTP 502":()=>({ok:false,status:502,json:async()=>({})}),
    "a body that is not JSON":()=>({ok:true,status:200,json:async()=>{throw new SyntaxError("Unexpected token <");}}),
    "a timeout":()=>{throw Object.assign(new Error("timed out"),{name:"TimeoutError"});},
    "no workflow_runs":()=>({ok:true,status:200,json:async()=>({message:"Server Error"})}),
    "a null body":()=>({ok:true,status:200,json:async()=>null})
  };
  for(const [name,answer] of Object.entries(failures)){
    const calls=[];
    const fetcher=async(url,init={})=>{
      calls.push({url:String(url),init});
      if(init.method==="POST")return {ok:true,status:204};
      return new URL(String(url)).searchParams.get("page")==="1"?{ok:true,status:200,json:async()=>({workflow_runs:newer})}:answer();
    };
    const result=await runScheduleDispatcher(ON,at("2026-11-05T05:37:00Z"),fetcher);
    assert.deepEqual(plain(result),[{slot:"update-map.yml 17 6 * * *",outcome:"failed",http_status:name==="HTTP 502"?502:null}],name);
    assert.equal(posts(calls).length,0,name);
  }
  for(const body of [null,{},{message:"Server Error"}]){
    const {calls,fetcher}=github();
    const answer=async(url,init={})=>init.method==="POST"?fetcher(url,init):{ok:true,status:200,json:async()=>body};
    assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T05:17:00Z"),answer))[0].outcome,"failed",JSON.stringify(body));
    assert.equal(posts(calls).length,0,JSON.stringify(body));
  }
});

test("only the dispatcher's run of this slot counts: not yesterday's, nor one from another event",async()=>{
  for(const runs of [[slotRun("Slot 17 6 * * *","2026-11-04T05:17:36Z",{conclusion:"success"})],
    [slotRun("Slot 17 6 * * *","2026-11-05T05:17:40Z",{event:"push"})],
    [slotRun("Slot 17 18 * * *","2026-11-05T05:17:40Z")]]){
    const {calls,fetcher}=github(runs);
    assert.deepEqual(plain(await runScheduleDispatcher(ON,at("2026-11-05T05:27:00Z"),fetcher)),[{slot:"update-map.yml 17 6 * * *",outcome:"dispatched"}],JSON.stringify(runs));
    assert.equal(posts(calls).length,1);
  }
  // GitHub stamps a run seconds after the dispatch; a minute's clock gap still counts.
  const {calls,fetcher}=github([slotRun("Slot 17 6 * * *","2026-11-05T05:16:30Z")]);
  assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T05:27:00Z"),fetcher))[0].outcome,"already_started");
  assert.equal(posts(calls).length,0);
});

test("the list is read a page at a time, back to the slot's minute and no further",async()=>{
  const title="Slot 17 6 * * *";
  const older=Array.from({length:25},(_,index)=>slotRun("Daily CT Intelligence Map Update",new Date(at("2026-11-04T20:00:00Z")-index*600000).toISOString()));
  const newer=count=>Array.from({length:count},(_,index)=>slotRun("Daily CT Intelligence Map Update",new Date(at("2026-11-05T05:47:00Z")-index*30000).toISOString(),{event:"push"}));
  const gets=calls=>calls.filter(call=>call.init.method!=="POST");
  // An ordinary first tick: the newest run is older than the slot, so one page is enough.
  let {calls,fetcher}=github(older);
  assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T05:17:00Z"),fetcher))[0].outcome,"dispatched");
  assert.equal(gets(calls).length,1);
  // The slot's run on the third page, behind 25 newer runs of the workflow, is found there.
  ({calls,fetcher}=github([...newer(25),slotRun(title,"2026-11-05T05:17:36Z"),...older]));
  assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T05:37:00Z"),fetcher))[0].outcome,"already_started");
  assert.deepEqual(gets(calls).map(call=>new URL(call.url).searchParams.get("page")),["1","2","3"]);
  // Three pages is the limit: more runs than that since the slot's minute, and none its own.
  ({calls,fetcher}=github([...newer(30),slotRun(title,"2026-11-05T05:17:36Z")]));
  assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T05:37:00Z"),fetcher))[0].outcome,"dispatched");
  assert.equal(gets(calls).length,3);
  // A run with no creation time is skipped, not taken for an old one.
  ({calls,fetcher}=github([{display_title:"Daily CT Intelligence Map Update",event:"push",conclusion:null},slotRun(title,"2026-11-05T05:17:36Z")]));
  assert.equal((await runScheduleDispatcher(ON,at("2026-11-05T05:27:00Z"),fetcher))[0].outcome,"already_started");
});

test("the evening RadNuc run starts at 16:27 Paris, winter and summer",async()=>{
  for(const [tick,slot] of [["2026-11-05T15:27:00Z","27 16 * * *"],["2027-07-05T14:27:00Z","27 16 * * *"],["2026-11-05T09:27:00Z","27 10 * * *"]]){
    const {calls,fetcher}=github();
    const result=await runScheduleDispatcher(ON,at(tick),fetcher);
    assert.deepEqual(plain(result),[{slot:`daily-radnuc-background.yml ${slot}`,outcome:"dispatched"}],tick);
    assert.deepEqual(JSON.parse(posts(calls)[0].init.body),{ref:"main",inputs:{slot}},tick);
  }
});

test("both RadNuc runs share one quota day, and the evening one is over before the 18:17 map run",()=>{
  // The archive-review ledger allows 40 calls a Pacific day, 20 a run. A run may start on
  // its last tick and the collect job stops after 30 minutes (daily-radnuc-background.yml).
  const pacificDay=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles"});
  const parisDay=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Paris"});
  const radnuc=new Map(),eveningMap=new Map();
  for(let ms=at("2026-11-01T00:07:00Z");ms<at("2027-11-02T00:00:00Z");ms+=600000){
    for(const slot of dueSlots(ms)){
      const day=parisDay.format(new Date(slot.startedAt));
      if(slot.workflow==="daily-radnuc-background.yml"){
        const runs=radnuc.get(day)||new Map();
        const run=runs.get(slot.startedAt)||{startedAt:slot.startedAt,lastAttemptAt:ms};
        run.lastAttemptAt=Math.max(run.lastAttemptAt,ms);
        runs.set(slot.startedAt,run);
        radnuc.set(day,runs);
      }
      if(slot.workflow==="update-map.yml"&&slot.hour===18)eveningMap.set(day,slot.startedAt);
    }
  }
  const days=[...radnuc.keys()].slice(1,-1);
  assert.ok(days.length>360);
  for(const day of days){
    const runs=[...radnuc.get(day).values()].sort((a,b)=>a.startedAt-b.startedAt);
    assert.equal(runs.length,2,day);
    const [morning,evening]=runs;
    const latestEnd=evening.lastAttemptAt+30*60000;
    assert.equal(pacificDay.format(new Date(morning.startedAt)),pacificDay.format(new Date(latestEnd)),day);
    assert.ok(latestEnd<eveningMap.get(day),`${day}: RadNuc may still run when the 18:17 map run checks out main`);
  }
});

// Every tick of the cron from 1 Nov 2026 to 1 Nov 2027, both clock changes included,
// grouped by Paris day and slot. Built once: it walks every minute of the year.
let yearOfTicks;
function ticksOfAYear(){
  return yearOfTicks||=walkAYear();
}
function walkAYear(){
  const cronMinutes=DISPATCH_CRON.split(" ")[0].split(",").map(Number);
  const parisDay=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Paris"});
  const start=at("2026-11-01T00:00:00Z"),end=at("2027-11-02T00:00:00Z");
  const hits=new Map();
  for(let ms=start;ms<end;ms+=60000){
    if(!cronMinutes.includes(new Date(ms).getUTCMinutes()))continue;
    for(const slot of dueSlots(ms)){
      const key=`${parisDay.format(new Date(ms))}|${slot.workflow}|${slotExpression(slot)}`;
      hits.set(key,[...(hits.get(key)||[]),{ms,startedAt:slot.startedAt,lastTick:slot.lastTick}]);
    }
  }
  return {hits,days:(end-start)/86400000};
}

test("each slot is tried on every tick of its window, on all 366 days, across both clock changes",()=>{
  // Nine attempts, the last 80 minutes on, for the daytime map updates; three for the rest.
  const attempts={"update-map.yml|17 12 * * *":9,"update-map.yml|17 18 * * *":9};
  const {hits,days}=ticksOfAYear();
  assert.equal(hits.size,days*SCHEDULE_SLOTS.length,"every slot on every day");
  for(const [key,list] of hits){
    const slot=key.split("|").slice(1).join("|");
    assert.equal(list.length,attempts[slot]||3,key);
    assert.equal(new Set(list.map(hit=>hit.startedAt)).size,1,`one start time for ${key}`);
    assert.equal(list[0].ms,list[0].startedAt,`first tick is exactly on the slot ${key}`);
    list.forEach((hit,index)=>assert.equal(hit.ms-hit.startedAt,index*600000,key));
    assert.deepEqual(list.map(hit=>hit.lastTick),list.map((hit,index)=>index===list.length-1),`only the last tick is the last ${key}`);
    const [minute,hour]=key.split("|")[2].split(" ").map(Number);
    assert.equal(parisMinuteOfDay(list[0].startedAt),hour*60+minute,key);
  }
});

test("a 06:17 run that starts on its last tick and runs 80 minutes ends inside its quota day",()=>{
  // The quota day ends at Pacific midnight: 09:00 Paris, or 08:00 for a few weeks a year.
  // A later start would spend the next day's 06:17 share.
  const pacificDay=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles"});
  const {hits}=ticksOfAYear();
  const mornings=[...hits].filter(([key])=>key.endsWith("|update-map.yml|17 6 * * *"));
  assert.ok(mornings.length>360);
  for(const [key,list] of mornings){
    const lastTick=list[list.length-1].ms;
    assert.equal(pacificDay.format(new Date(lastTick+80*60000)),pacificDay.format(new Date(list[0].startedAt)),key);
  }
});

test("a GitHub outage of an hour no longer loses the 12:17 or 18:17 map update, while 06:17 stops at 06:37",async()=>{
  for(const [last,after] of [["2026-11-05T12:37:00Z","2026-11-05T12:47:00Z"],["2026-11-05T18:37:00Z","2026-11-05T18:47:00Z"],
    ["2027-07-05T11:37:00Z","2027-07-05T11:47:00Z"]]){
    const {calls,fetcher}=github();
    const result=await runScheduleDispatcher(ON,at(last),fetcher);
    assert.equal(plain(result).length,1,last);
    assert.equal(result[0].outcome,"dispatched",last);
    assert.equal(posts(calls).length,1,last);
    assert.deepEqual(plain(await runScheduleDispatcher(ON,at(after),github().fetcher)),[],after);
  }
  const {fetcher}=github();
  assert.deepEqual(plain(await runScheduleDispatcher(ON,at("2026-11-05T05:37:00Z"),fetcher)).map(result=>result.slot),["update-map.yml 17 6 * * *"]);
  assert.deepEqual(plain(await runScheduleDispatcher(ON,at("2026-11-05T05:47:00Z"),fetcher)),[]);
});

test("the six-hour cron runs the crypto monitor as before and never the dispatcher",async()=>{
  const env={marker:"env"};
  const handler=scheduledHandler();
  await handler.fire({cron:SIX_HOUR_CRON,scheduledTime:at("2026-11-05T12:17:00Z")},env);
  assert.equal(handler.calls.length,1);
  assert.equal(handler.calls[0].job,"crypto");
  assert.equal(handler.calls[0].env,env);
  assert.equal(handler.waits.length,1);
});

test("a trigger without a cron string still means the crypto monitor",async()=>{
  const handler=scheduledHandler();
  await handler.fire({},{});
  assert.deepEqual(handler.calls.map(call=>call.job),["crypto"]);
});

test("a crypto monitor failure stays logged and contained",async()=>{
  const handler=scheduledHandler({crypto:async()=>{throw new Error("explorer down");}});
  await handler.fire({cron:SIX_HOUR_CRON},{});
  assert.deepEqual(handler.errors,["Scheduled Crypto monitoring failed"]);
});

test("the ten-minute cron runs the dispatcher, then the provider probe, and never the crypto monitor",async()=>{
  const env={marker:"env"};
  const time=at("2026-11-05T05:17:00Z");
  const handler=scheduledHandler();
  await handler.fire({cron:DISPATCH_CRON,scheduledTime:time},env);
  assert.deepEqual(handler.calls.map(call=>call.job),["dispatch","probe"]);
  for(const call of handler.calls){
    assert.equal(call.env,env);
    assert.equal(call.time,time);
  }
  assert.equal(handler.waits.length,2,"each job in its own waitUntil");
});

test("a provider probe that fails stays contained and logs no error object that could quote a key",async()=>{
  const handler=scheduledHandler({probe:async()=>{throw new Error("https://api.example.test/?apikey=test-value-not-a-token");}});
  await handler.fire({cron:DISPATCH_CRON,scheduledTime:at("2026-11-05T05:17:00Z")},{});
  assert.deepEqual(handler.calls.map(call=>call.job),["dispatch","probe"]);
  assert.deepEqual(handler.errors,["Crypto provider probe failed"]);
});

test("a provider probe that hangs never holds up the dispatcher",async()=>{
  const handler=scheduledHandler({probe:()=>new Promise(()=>{})});
  handler.fire({cron:DISPATCH_CRON,scheduledTime:at("2026-11-05T05:17:00Z")},{});
  await handler.waits[0];
  assert.equal(handler.calls[0].job,"dispatch");
});

test("the six-hour cron never runs the provider probe",async()=>{
  const handler=scheduledHandler();
  await handler.fire({cron:SIX_HOUR_CRON,scheduledTime:at("2026-11-05T12:17:00Z")},{});
  assert.deepEqual(handler.calls.map(call=>call.job),["crypto"]);
});

test("wrangler.toml keeps the six-hour cron, adds the dispatcher's and holds no token",()=>{
  const toml=read("cloudflare-worker/wrangler.toml");
  assert.deepEqual(JSON.parse(toml.match(/^crons = (\[.*\])$/m)[1]),[SIX_HOUR_CRON,DISPATCH_CRON]);
  assert.doesNotMatch(toml,/^GITHUB_DISPATCH_TOKEN\s*=/m);
});

test("index.js wires the module, and /health says whether the token is set, never its value",()=>{
  const index=read("cloudflare-worker/index.js");
  assert.match(index,/import \{ DISPATCH_CRON, runScheduleDispatcher \} from "\.\/schedule-dispatcher\.js";/);
  assert.ok(index.includes("schedule_dispatcher_configured: Boolean(env.GITHUB_DISPATCH_TOKEN)"));
  assert.equal(index.match(/GITHUB_DISPATCH_TOKEN/g).length,1);
});

test("every dispatched workflow declares what the dispatcher sends: GitHub answers 422 otherwise",()=>{
  for(const slot of SCHEDULE_SLOTS){
    const declared=dispatchInputs(read(`.github/workflows/${slot.workflow}`));
    for(const input of [...Object.keys(slot.inputs||{}),"slot"]){
      assert.ok(declared.includes(input),`${slot.workflow} lacks input ${input}`);
    }
  }
});

test("every dispatched workflow titles a slot run the way the dispatcher looks for it",()=>{
  assert.equal(slotTitle(SCHEDULE_SLOTS[0]),"Slot 37 7 * * *");
  for(const slot of SCHEDULE_SLOTS){
    const yaml=read(`.github/workflows/${slot.workflow}`);
    assert.ok(yaml.includes("\nrun-name: ${{ inputs.slot && format('Slot {0}', inputs.slot) || github.workflow }}\n"),slot.workflow);
  }
});

test("update-map treats a dispatched slot like the schedule and keeps the schedule path for a rollback",()=>{
  const yaml=read(".github/workflows/update-map.yml");
  assert.ok(yaml.includes("CT_ATLAS_SCHEDULE: ${{ github.event.schedule || inputs.slot || '' }}"));
  // The OFAC step that keyed on the 10:17 slot moved to refresh-sanctions.yml;
  // the recovery run is now what a dispatched slot must start like a scheduled one.
  assert.ok(yaml.includes("(github.event_name == 'schedule' || (inputs.mode == 'daily' && inputs.slot != ''))"));
});

test("each Gemini quota day holds exactly the three map slots, across both clock changes",()=>{
  // The quota resets at Pacific midnight (09:00 Paris most of the year, 08:00 for a
  // few weeks): 12:17, 18:17 and the next 06:17 share a day, so a third each fits.
  const pacificDay=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles"});
  const starts=new Map();
  for(let ms=at("2026-11-01T00:07:00Z");ms<at("2027-11-02T00:00:00Z");ms+=600000){
    for(const slot of dueSlots(ms).filter(slot=>slot.workflow==="update-map.yml")){
      starts.set(slot.startedAt,slotExpression(slot));
    }
  }
  const days=new Map();
  for(const [startedAt,expression] of starts){
    const day=pacificDay.format(new Date(startedAt));
    days.set(day,[...(days.get(day)||[]),expression]);
  }
  const whole=[...days.entries()].slice(1,-1);
  assert.ok(whole.length>360);
  for(const [day,expressions] of whole){
    assert.deepEqual(expressions.sort(),["17 12 * * *","17 18 * * *","17 6 * * *"],day);
  }
});

test("update-map's slots are the ones the daily ledger accepts",()=>{
  const ledger=read("daily_reliability.py").match(/^SLOTS = \((.*)\)$/m)[1].match(/'[^']+'/g).map(text=>text.slice(1,-1));
  assert.deepEqual(plain(SCHEDULE_SLOTS.filter(slot=>slot.workflow==="update-map.yml").map(slot=>slotExpression(slot))),ledger);
});
