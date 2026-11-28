// The admin panel's AI ALLOWANCE block (usage-admin.js renderAiAllowance). Since 27 Nov 2026 every
// Gemini request of Situation Reports, Custom Intelligence and the AI exchange attribution counts
// against one daily cap per model, for every account, admin included, and /usage-stats carries the
// day's counts as gemini_budget. The block shows them under the summary strip, as text only, the
// same for every period, and stays hidden when an older Worker sends nothing.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

const client=fs.readFileSync("usage-admin.js","utf8");
const css=fs.readFileSync("usage-admin.css","utf8");

// Just enough DOM for the panel: text and element children, a class name, classes and hidden. The
// block must be built as text: innerHTML on it, or on any element it creates, throws.
class FakeElement{
  constructor(id="",created=false){
    this.id=id;this.created=created;this.className="";this.hidden=false;this.children=[];this.classes=new Set();this.html="";
    const element=this;
    this.classList={
      add(name){element.classes.add(name);},remove(name){element.classes.delete(name);},
      toggle(name,on){if(on)element.classes.add(name);else element.classes.delete(name);},
      contains(name){return element.classes.has(name);}
    };
  }
  append(...items){for(const item of items)this.children.push(item instanceof FakeElement?item:String(item));}
  get textContent(){return this.children.map(child=>typeof child==="string"?child:child.textContent).join("");}
  set textContent(value){this.children=String(value)?[String(value)]:[];}
  get innerHTML(){return this.html;}
  set innerHTML(value){
    if(this.created||this.id==="adminAiAllowance")throw new Error("the AI ALLOWANCE block must be built as text");
    this.html=String(value);
  }
}

// The block's lines: their class, their text and the [text, class] of their spans.
function lines(box){
  return box.children.filter(child=>child instanceof FakeElement).map(line=>({
    className:line.className,
    text:line.textContent,
    spans:line.children.filter(child=>child instanceof FakeElement).map(span=>[span.textContent,span.className])
  }));
}
const texts=box=>lines(box).map(line=>line.text);

// usage-admin.js's helpers and loadAdmin, run in a sandbox with this DOM and a stub fetch.
function adminPanel({fetch=async()=>({ok:false,json:async()=>({})}),signedIn=()=>true}={}){
  const elements=new Map();
  const byId=id=>{
    if(!elements.has(id))elements.set(id,new FakeElement(id));
    return elements.get(id);
  };
  const context=vm.createContext({
    console,
    document:{getElementById:byId,createElement:()=>new FakeElement("",true)},
    isAdmin:()=>true,
    token:()=>(signedIn()?"admin-session":""),
    API_BASE:"https://worker.test",
    nativeFetch:fetch
  });
  const helpers=client.slice(client.indexOf("function escapeCell"),client.indexOf("function refreshAdminButton"));
  const start=client.indexOf("async function loadAdmin");
  const loader=client.slice(start,client.indexOf("\ndocument.addEventListener",start));
  assert.ok(helpers.includes("function renderAiAllowance(")&&start!==-1,"usage-admin.js changed shape");
  vm.runInContext(helpers+'\nlet adminRenderedPeriod="today",adminLoadRequest=0;\n'+loader+
    "\nglobalThis.api={renderAiAllowance,loadAdmin};",context);
  const box=byId("adminAiAllowance");
  box.hidden=true;  // as injectAdminUi creates it
  return {api:context.api,box};
}

// Friday 27 Nov 2026 at 18:00 UTC: 10:00 in Los Angeles, 19:00 in Paris. The AI day resets at
// midnight in Los Angeles, 09:00 Paris on the 28th, in 14 hours.
const NOW=Date.parse("2026-11-27T18:00:00.000Z");
const QUIET_DAYS=["2026-11-24","2026-11-23","2026-11-22","2026-11-21"].map(day=>({pacific_day:day,used:{},refused:{}}));
// gemini_budget as the gate builds it (report-gate.js geminiBudgetView).
const VIEW=Object.freeze({
  version:1,mode:"enforce",caps_source:"default",caps_ignored:[],day_basis:"America/Los_Angeles",
  pacific_day:"2026-11-27",resets_at:"2026-11-28T08:00:00.000Z",resets_paris:"09:00",switched_off:false,
  models:[
    {model:"gemini-3.5-flash-lite",used:12,cap:50,left:38,capped_at:null},
    {model:"gemini-3.6-flash",used:1,cap:18,left:17,capped_at:null},
    {model:"gemini-3.1-flash-lite",used:0,cap:45,left:45,capped_at:null}
  ],
  features:{report:5,deep_search_plan:3,deep_search_report:4,crypto_attribution:1},
  refused:{},
  uncapped:[],
  history:[
    {pacific_day:"2026-11-26",used:{"gemini-3.5-flash-lite":13,"gemini-3.6-flash":1},refused:{}},
    {pacific_day:"2026-11-25",used:{"gemini-3.5-flash-lite":3},refused:{deep_search_report:1}},
    ...QUIET_DAYS
  ]
});
const NOTE="One allowance for every account, admin included; cached answers are not counted.";

test("the block shows the AI day and its reset, each model against its cap, the features and the six days before",()=>{
  const {api,box}=adminPanel();
  api.renderAiAllowance(VIEW,NOW);
  assert.equal(box.hidden,false);
  assert.deepEqual(texts(box),[
    "AI ALLOWANCE · AI day 27 Nov · resets 09:00 Paris (in 14 h)",
    "3.5 Flash Lite 12 / 50 · 3.6 Flash 1 / 18 · 3.1 Flash Lite 0 / 45 · refused 0",
    "By feature: Situation Reports 5 · Custom Intelligence plans 3 · Custom Intelligence assessments 4 · AI exchange attribution 1",
    "Previous days: 26 Nov 14 · 25 Nov 3 (1 refused) · 24 Nov 0 · 23 Nov 0 · 22 Nov 0 · 21 Nov 0",
    "Caps from the code. "+NOTE
  ]);
  assert.deepEqual(lines(box).map(line=>line.className),["admin-ai-title","admin-ai-line admin-ai-models","admin-ai-line","admin-ai-line","admin-ai-note"]);
  assert.deepEqual(lines(box).flatMap(line=>line.spans),[],"nothing stands out on an ordinary day");
  // Under an hour and a half before the reset, minutes rounded up to 5, as the refusals say it.
  api.renderAiAllowance(VIEW,Date.parse("2026-11-28T07:16:00.000Z"));
  assert.equal(texts(box)[0],"AI ALLOWANCE · AI day 27 Nov · resets 09:00 Paris (in 45 min)");
  assert.equal(lines(box).length,5,"a new render replaces the lines");
});

test("a model at its cap, a model switched off and the refusals stand out, and the dashboard's caps are flagged",()=>{
  const {api,box}=adminPanel();
  api.renderAiAllowance({
    ...VIEW,
    caps_source:"GEMINI_INTERACTIVE_DAILY_CAPS",
    caps_ignored:["gemini-3.5-flash-lite: 99 is above the code's 50","gemini-9-pro: no cap in the code"],
    models:[
      {model:"gemini-3.5-flash-lite",used:50,cap:50,left:0,capped_at:"2026-11-27T19:02:11.000Z"},
      {model:"gemini-3.6-flash",used:0,cap:0,left:0,capped_at:null},
      {model:"gemini-3.1-flash-lite",used:2,cap:45,left:43,capped_at:null}
    ],
    features:{report:40,deep_search_plan:6,deep_search_report:6,other:1},
    refused:{report:1,deep_search_report:2},
    uncapped:["gemini-9-pro"]
  },NOW);
  const shown=lines(box);
  assert.deepEqual(shown.map(line=>line.text),[
    "AI ALLOWANCE · AI day 27 Nov · resets 09:00 Paris (in 14 h)",
    // 19:02 UTC is 20:02 in Paris.
    "3.5 Flash Lite 50 / 50 (cap reached 20:02) · 3.6 Flash 0 / 0 (off) · 3.1 Flash Lite 2 / 45 · refused 3",
    "By feature: Situation Reports 40 (1 refused) · Custom Intelligence plans 6 · Custom Intelligence assessments 6 (2 refused) · AI exchange attribution 0 · Other 1",
    "Previous days: 26 Nov 14 · 25 Nov 3 (1 refused) · 24 Nov 0 · 23 Nov 0 · 22 Nov 0 · 21 Nov 0",
    "Caps: GEMINI_INTERACTIVE_DAILY_CAPS",
    "Ignored in GEMINI_INTERACTIVE_DAILY_CAPS: gemini-3.5-flash-lite: 99 is above the code's 50; gemini-9-pro: no cap in the code",
    "No cap for: gemini-9-pro (its requests are refused)",
    NOTE
  ]);
  assert.deepEqual(shown[1].spans,[
    ["3.5 Flash Lite 50 / 50 (cap reached 20:02)","admin-ai-full"],["3.6 Flash 0 / 0 (off)","admin-ai-off"],["refused 3","admin-ai-refused"]
  ]);
  assert.deepEqual(shown[2].spans,[
    ["Situation Reports 40 (1 refused)","admin-ai-refused"],["Custom Intelligence assessments 6 (2 refused)","admin-ai-refused"]
  ]);
  assert.deepEqual(shown.filter(line=>line.className==="admin-ai-warning").length,3);
  // Every class the block uses has its style.
  const classes=new Set(shown.flatMap(line=>[...line.className.split(" "),...line.spans.map(span=>span[1])]));
  for(const name of classes)assert.ok(css.includes("."+name),name+" has no rule in usage-admin.css");
});

test("switched off, counting only and an unreadable variable each get their warning",()=>{
  const {api,box}=adminPanel();
  api.renderAiAllowance({
    ...VIEW,caps_source:"GEMINI_INTERACTIVE_DAILY_CAPS",switched_off:true,
    models:VIEW.models.map(row=>({...row,used:0,cap:0,left:0})),features:{},refused:{report:2}
  },NOW);
  assert.equal(texts(box)[1],"3.5 Flash Lite 0 / 0 (off) · 3.6 Flash 0 / 0 (off) · 3.1 Flash Lite 0 / 0 (off) · refused 2");
  assert.deepEqual(lines(box).filter(line=>line.className==="admin-ai-warning").map(line=>line.text),[
    "AI switched off: every cap is 0","Caps: GEMINI_INTERACTIVE_DAILY_CAPS"
  ]);
  // Saturday 31 Oct 2026, a day whose reset falls at 08:00 Paris; counting only, the variable
  // unreadable, a report counted on a model without a cap. No day before is known yet.
  api.renderAiAllowance({
    ...VIEW,mode:"count",caps_source:"default (GEMINI_INTERACTIVE_DAILY_CAPS unreadable)",
    pacific_day:"2026-10-31",resets_at:"2026-11-01T07:00:00.000Z",resets_paris:"08:00",
    models:[...VIEW.models.map(row=>({...row,used:0,left:row.cap})),{model:"gemini-9-pro",used:1,cap:null,left:0,capped_at:null}],
    features:{report:1},uncapped:["gemini-9-pro"],history:[]
  },Date.parse("2026-10-31T20:00:00.000Z"));
  assert.deepEqual(texts(box),[
    "AI ALLOWANCE · AI day 31 Oct · resets 08:00 Paris (in 11 h)",
    "3.5 Flash Lite 0 / 50 · 3.6 Flash 0 / 18 · 3.1 Flash Lite 0 / 45 · 9 Pro 1 / no cap · refused 0",
    "By feature: Situation Reports 1 · Custom Intelligence plans 0 · Custom Intelligence assessments 0 · AI exchange attribution 0",
    "COUNTING ONLY: caps not enforced (GEMINI_INTERACTIVE_CAP_MODE=count)",
    "Caps: default (GEMINI_INTERACTIVE_DAILY_CAPS unreadable)",
    "No cap for: gemini-9-pro (counted only: nothing is refused)",
    "Caps from the code. "+NOTE
  ]);
  assert.deepEqual(lines(box)[1].spans,[["9 Pro 1 / no cap","admin-ai-uncapped"]]);
});

test("without gemini_budget, from an older Worker, the block is empty and hidden; what it shows is only ever text",()=>{
  const {api,box}=adminPanel();
  for(const missing of [undefined,null,{},{version:1},"text"]){
    api.renderAiAllowance(VIEW,NOW);
    api.renderAiAllowance(missing,NOW);
    assert.equal(box.hidden,true,String(missing));
    assert.equal(box.children.length,0,"nothing of the last render stays");
  }
  const markup="<img src=x onerror=alert(1)>";
  api.renderAiAllowance({...VIEW,resets_paris:markup,models:[{model:markup,used:1,cap:50,left:49}],caps_source:markup,uncapped:[markup]},NOW);
  assert.equal(texts(box).filter(text=>text.includes(markup)).length,4,"markup is shown as text");
  const render=client.slice(client.indexOf("function renderAiAllowance("),client.indexOf("function refreshAdminButton"));
  assert.doesNotMatch(render,/innerHTML|insertAdjacentHTML|outerHTML/);
});

test("loadAdmin shows the block from /usage-stats for every period, hides it for an older Worker, and clears it on a failed load or signed out",async()=>{
  let answer="budget",signedIn=true;
  const asked=[];
  const {api,box}=adminPanel({
    signedIn:()=>signedIn,
    fetch:async(url,options)=>{
      asked.push([url,options?.headers?.["X-Session-Token"]]);
      if(answer==="fail")return {ok:false,json:async()=>({error:"Admin access required."})};
      if(url.includes("/tab-access-stats"))return {ok:true,json:async()=>({users:[],period_label:"Last 7 days"})};
      // 14 hours, less a minute, before the reset.
      const budget={...VIEW,resets_at:new Date(Date.now()+14*3600000-60000).toISOString()};
      return {ok:true,json:async()=>({users:[],summary:{},period_label:"Last 7 days",...(answer==="budget"?{gemini_budget:budget}:{})})};
    }
  });
  await api.loadAdmin("7");
  assert.ok(asked.some(([url,session])=>url==="https://worker.test/usage-stats?period=7"&&session==="admin-session"));
  assert.equal(box.hidden,false);
  assert.deepEqual(texts(box).slice(0,2),[
    "AI ALLOWANCE · AI day 27 Nov · resets 09:00 Paris (in 14 h)",
    "3.5 Flash Lite 12 / 50 · 3.6 Flash 1 / 18 · 3.1 Flash Lite 0 / 45 · refused 0"
  ]);
  answer="fail";
  await api.loadAdmin("30");
  assert.equal(box.hidden,true);
  assert.equal(box.children.length,0,"a failed load leaves no figure of an earlier one");
  answer="budget";
  await api.loadAdmin("all");
  assert.equal(box.hidden,false);
  assert.equal(texts(box)[0],"AI ALLOWANCE · AI day 27 Nov · resets 09:00 Paris (in 14 h)","the same block for every period");
  answer="older";
  await api.loadAdmin("today");
  assert.equal(box.hidden,true,"an older Worker sends no gemini_budget");
  answer="budget";
  await api.loadAdmin("7");
  signedIn=false;
  await api.loadAdmin("7");
  assert.equal(box.hidden,true);
  assert.equal(box.children.length,0,"a signed-out panel shows nothing of the last session");
});

test("the pages ask for usage-admin.js and usage-admin.css under new versions, so browsers load the block",()=>{
  // The versions of the files without the block: a browser holding them would keep the old files.
  const before={"usage-admin.js":"retired-ip-20261106","usage-admin.css":"usage-history-20261006"};
  for(const page of ["index.html","main.html"]){
    const html=fs.readFileSync(page,"utf8");
    for(const [file,old] of Object.entries(before)){
      const version=html.match(new RegExp(file.replace(".","\\.")+"\\?v=([^\"]+)\""))?.[1];
      assert.ok(version&&version!==old,page+" asks for "+file+" under "+version);
    }
  }
});

test("the block reads the real gate's view: what /usage-stats sends after a day of claims",async()=>{
  const sharedSource=fs.readFileSync(path.join(__dirname,"../cloudflare-worker/shared.js"),"utf8");
  const gateSource=fs.readFileSync(path.join(__dirname,"../cloudflare-worker/report-gate.js"),"utf8");
  const sharedUrl="data:text/javascript;base64,"+Buffer.from(sharedSource).toString("base64");
  const anchor='from"./shared.js";';
  assert.ok(gateSource.includes(anchor));
  const {ReportGate}=await import("data:text/javascript;base64,"+Buffer.from(gateSource.replace(anchor,'from"'+sharedUrl+'";')).toString("base64"));
  const values=new Map();
  const storage={
    async get(key){
      return Array.isArray(key)?new Map(key.filter(k=>values.has(k)).map(k=>[k,structuredClone(values.get(k))])):structuredClone(values.get(key));
    },
    async put(key,value){values.set(key,structuredClone(value));},
    async getAlarm(){return null;},
    async setAlarm(){}
  };
  // 3.6 Flash lowered to 1 in the dashboard. Friday 27 Nov 2026, noon in Los Angeles.
  const gate=new ReportGate({storage},{GEMINI_INTERACTIVE_DAILY_CAPS:JSON.stringify({"gemini-3.6-flash":1})});
  const now=Date.parse("2026-11-27T20:00:00.000Z");
  const chain=["gemini-3.5-flash-lite","gemini-3.6-flash","gemini-3.1-flash-lite"];
  const claims=[
    [chain,"report"],[chain,"report"],[chain,"deep_search_plan",2],[chain,"deep_search_report"],
    [["gemini-3.5-flash-lite","gemini-3.1-flash-lite"],"crypto_attribution"],
    // The first reaches 3.6 Flash's cap of 1, the second is refused.
    [["gemini-3.6-flash"],"report"],[["gemini-3.6-flash"],"report"]
  ];
  const log=console.log;
  console.log=()=>{};
  try{
    for(const [candidates,feature,need] of claims)await gate.geminiClaim({candidates,feature,need},now);
  }finally{
    console.log=log;
  }
  const view=JSON.parse(JSON.stringify(await gate.geminiBudgetView(now)));
  const {api,box}=adminPanel();
  api.renderAiAllowance(view,now);
  assert.deepEqual(texts(box),[
    "AI ALLOWANCE · AI day 27 Nov · resets 09:00 Paris (in 12 h)",
    "3.5 Flash Lite 5 / 50 · 3.6 Flash 1 / 1 (cap reached 21:00) · 3.1 Flash Lite 0 / 45 · refused 1",
    "By feature: Situation Reports 3 (1 refused) · Custom Intelligence plans 1 · Custom Intelligence assessments 1 · AI exchange attribution 1",
    "Previous days: 26 Nov 0 · 25 Nov 0 · 24 Nov 0 · 23 Nov 0 · 22 Nov 0 · 21 Nov 0",
    "Caps: GEMINI_INTERACTIVE_DAILY_CAPS",
    NOTE
  ]);
});
