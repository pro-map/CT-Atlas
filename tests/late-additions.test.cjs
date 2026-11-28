// An incident that reaches CT Atlas after its article is a day old still shows in the
// periods of the day it arrived (owner's request of 2026-11-26). From 12 to 26 Nov 2026,
// 141 of the 607 attacks added to the map (23%) arrived with an article already more
// than 24 hours old, and the "last 24 hours" view, keyed on the article alone, never
// showed them. See also tests/late_additions_test.py for the collector side.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const {pathToFileURL}=require("node:url");
const {realDatabasePath}=require("./helpers/real-database.cjs");

const html=fs.readFileSync("index.html","utf8").replace(/\r\n/g,"\n");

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
const formats=html.slice(html.indexOf("const POPUP_DATE_FORMAT"),html.indexOf("function createMarker("));
const hour=3600000, day=24*hour;

function page(now){
  class Clock extends Date {
    constructor(...args){ super(...(args.length ? args : [now])); }
    static now(){ return now; }
  }
  const c=vm.createContext({Date:Clock,Intl,Number,String});
  vm.runInContext(formats+extract("inPeriod")+extract("addedLateText"),c);
  return c;
}
const at=ms=>new Date(ms).toISOString();

// The period rule before it kept each record's time: both dates and a cutoff
// parsed at every check.
const OLD_RULE=`function oldInPeriod(event, days) {
  const within = (dateString, days) => {
    if (!dateString) return false;
    const eventDate = new Date(dateString);
    if (isNaN(eventDate.getTime())) return false;
    return eventDate >= new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  };
  return within(event?.published, days) || within(event?.added_at, days);
}`;

// inPeriod and the old rule on one clock that can move, counting the dates built
// from a value (Date.now() builds none).
function clockPage(){
  let now=0,built=0;
  class Clock extends Date {
    constructor(...args){ if(args.length){ super(...args); built++; } else super(now); }
    static now(){ return now; }
  }
  const c=vm.createContext({Date:Clock,Number,String});
  vm.runInContext(extract("inPeriod")+OLD_RULE,c);
  return {c,at:ms=>{now=ms;},built:()=>built};
}

test("a late arrival is in the last 24 hours for a whole day after it reaches CT Atlas",()=>{
  const now=Date.parse("2026-11-26T10:00:00Z");
  const c=page(now);
  const late={published:at(now-2*day),added_at:at(now-3*hour)};
  assert.equal(c.inPeriod(late,1),true,"article of two days ago, added this morning");
  assert.equal(c.inPeriod({...late,added_at:at(now-25*hour)},1),false,"arrived more than a day ago");
  assert.equal(c.inPeriod({...late,added_at:at(now-25*hour)},7),true,"still in the 7 days by its article");
  assert.equal(c.inPeriod({published:at(now-3*hour)},1),true,"no added_at: the article decides, as before");
  assert.equal(c.inPeriod({published:at(now-2*day)},1),false);
  assert.equal(c.inPeriod({},1),false);
  assert.equal(c.inPeriod({published:"not a date",added_at:at(now-hour)},1),true);
});

test("each record's dates are read once, however many periods the minute tick checks",()=>{
  // On the 27 Nov map one tick made 56,405 checks, each parsing both dates and a cutoff.
  const h=clockPage();
  const now=Date.parse("2026-11-26T10:00:00Z");
  const events=Array.from({length:500},(_,i)=>i%3?{published:at(now-i*3*hour)}:{published:at(now-i*3*hour),added_at:at(now-i*hour)});
  const dates=events.reduce((count,event)=>count+Object.keys(event).length,0);
  for(let minute=0;minute<3;minute++){
    h.at(now+minute*60000);
    for(const days of [1,7,30,120])for(const event of events)h.c.inPeriod(event,days);
  }
  assert.equal(h.built(),dates,"one parse per date, then a comparison of numbers");
});

test("a kept time follows the clock and the record, and is never written on the record",()=>{
  const h=clockPage();
  const now=Date.parse("2026-11-26T10:00:00Z");
  h.at(now);
  const ageing={id:"a",published:at(now-day+30000)};
  assert.equal(h.c.inPeriod(ageing,1),true);
  h.at(now+61000);
  assert.equal(h.c.inPeriod(ageing,1),false,"the record ages out of the 24 hours a minute later");
  assert.equal(h.c.inPeriod(ageing,7),true);
  ageing.added_at=at(now);
  assert.equal(h.c.inPeriod(ageing,1),true,"a date set later is read again");
  ageing.published="not a date";
  delete ageing.added_at;
  assert.equal(h.c.inPeriod(ageing,120),false,"so is a date changed or removed");
  assert.deepEqual(Object.keys(ageing),["id","published"]);
  assert.equal(JSON.stringify({...ageing}),'{"id":"a","published":"not a date"}',"a copy carries nothing stale");
  for(const value of [null,undefined,"",0,"text"])assert.equal(h.c.inPeriod(value,1),false);
});

test("the kept times give the old rule's answer for every record of the database and every period",()=>{
  const h=clockPage();
  const mismatches=[];
  const compare=(events,now,offsets)=>{
    for(const offset of offsets){
      h.at(now+offset);
      for(const event of events)for(const days of [1,7,30,120]){
        if(h.c.inPeriod(event,days)!==h.c.oldInPeriod(event,days))mismatches.push({event,days,offset});
      }
    }
  };
  // Every edge of the rule: each period's cutoff to the millisecond, both fields,
  // missing, empty, unreadable, date-only and numeric values, the future.
  const now=Date.parse("2026-11-26T10:00:00Z");
  const near=ms=>[ms,ms-1,ms+1,ms-1000,ms+1000,ms-hour,ms+hour];
  const values=[undefined,null,"","not a date","2026-11-26","2026-11-25T11:00:00+01:00",0,now-hour,at(now+day),
    ...[1,7,30,120].flatMap(days=>near(now-days*day)).map(at)];
  const edges=[];
  for(const published of values)for(const added of values){
    const event={};
    if(published!==undefined)event.published=published;
    if(added!==undefined)event.added_at=added;
    edges.push(event);
  }
  compare(edges,now,[0,hour,9*hour,26*hour,5*day+7*hour]);
  const database=JSON.parse(fs.readFileSync(realDatabasePath(),"utf8")).events;
  const latest=Math.max(...database.map(event=>Date.parse(event.published)).filter(Number.isFinite));
  compare(database,latest,[hour,26*hour]);
  assert.ok(database.length>1000&&database.some(event=>event.added_at),"the real database, late arrivals included");
  assert.deepEqual(mismatches.slice(0,5),[]);
});

test("the event says when it reached CT Atlas only when its article is more than a day older",()=>{
  const c=page(Date.parse("2026-11-26T10:00:00Z"));
  assert.equal(c.addedLateText({published:"2026-11-24T08:00:00Z",added_at:"2026-11-26T05:31:12Z"}),
    "Added to CT Atlas 26 Nov 2026, 06:31 Paris");
  assert.equal(c.addedLateText({published:"2026-11-26T04:00:00Z",added_at:"2026-11-26T05:31:12Z"}),"","same-day arrival");
  assert.equal(c.addedLateText({published:"2026-11-24T08:00:00Z"}),"","collected before the field existed");
  assert.equal(c.addedLateText({added_at:"2026-11-26T05:31:12Z"}),"");
});

test("every period check of the map uses the same rule",()=>{
  assert.doesNotMatch(html,/withinDays\(\s*event\.published/,"no article-only period check is left");
  assert.doesNotMatch(html,/function withinDays\(/,"inPeriod reads the dates itself");
  // Five since 28 Nov 2026: the hidden KPI tiles and the hidden 24h rail, which
  // counted their own periods, are no longer computed.
  const uses=html.match(/(?<!function )inPeriod\(event, (?:selectedDays|days)\)/g)||[];
  assert.equal(uses.length,5,"map scope, filtered events, period buttons, category counts, the card note");
});

test("the popup, the Database list and the Database card show the arrival note",()=>{
  assert.match(extract("popupHtml"),/addedLateText\(event\) \? `<div class="popup-added-late">\$\{escapeHtml\(addedLateText\(event\)\)\}<\/div>` : ""/);
  assert.match(html,/addedCell\.className = "chronology-added-late";\n\s*addedCell\.textContent = addedLate;/);
  assert.match(extract("showDatabaseEventCard"),/addedLateText\(event\) \? `<div class="database-event-added-late">/);
  assert.match(html,/\.popup-added-late, \.chronology-added-late, \.database-event-added-late \{/);
  // Like Leaflet: content given as a function is built when the popup opens.
  const popup={html:""};
  const c=vm.createContext({
    categoryStyle:{},L:{divIcon:icon=>icon,marker:()=>({bindPopup(content){popup.html=typeof content==="function"?content(this):content;return this;},on(){return this;}})},
    escapeHtml:String,eventCategories:()=>["Attacks"],isMapAttackEvent:()=>true,safeHttpUrl:()=>"",Number,Date,Intl});
  vm.runInContext(formats+extract("addedLateText")+extract("createMarker")+extract("popupHtml"),c);
  c.createMarker({latitude:1,longitude:2,title:"x",published:"2026-11-24T08:00:00Z",added_at:"2026-11-26T05:31:12Z"});
  assert.match(popup.html,/<div class="popup-added-late">Added to CT Atlas 26 Nov 2026, 06:31 Paris<\/div>/);
  c.createMarker({latitude:1,longitude:2,title:"x",published:"2026-11-26T05:00:00Z",added_at:"2026-11-26T05:31:12Z"});
  assert.doesNotMatch(popup.html,/popup-added-late/);
});

test("the Database panel counts a late arrival in its period too, and its rows carry the date",async()=>{
  const shared=await import(pathToFileURL(path.resolve("cloudflare-worker/shared.js")).href);
  const query=await import(pathToFileURL(path.resolve("cloudflare-worker/database-query.js")).href);
  const now=new Date("2026-11-26T10:00:00Z");
  const filters=shared.parseDatabaseFilters({period_days:1});
  const late={id:"a",title:"Attack",categories:["Attacks"],published:"2026-11-24T08:00:00Z",added_at:"2026-11-26T05:31:12Z"};
  assert.equal(shared.matchesDatabaseFilters(late,filters,now),true);
  assert.equal(shared.matchesDatabaseFilters({...late,added_at:undefined},filters,now),false,"article only, as before");
  assert.equal(shared.matchesDatabaseFilters({...late,added_at:"2026-11-27T05:00:00Z"},filters,now),false,"not in the future");
  assert.equal(shared.matchesDatabaseFilters({...late,added_at:"garbage"},filters,now),false);
  assert.equal(shared.matchesDatabaseFilters(late,shared.parseDatabaseFilters({}),now),true,"no period");
  assert.equal(query.databaseEventRow(late,0).added_at,"2026-11-26T05:31:12Z");
  assert.equal(query.databaseEventRow({...late,added_at:undefined},0).added_at,"");
});

test("the page loads the changed Database module, not a cached one",()=>{
  assert.match(html,/const DATABASE_QUERY_MODULE = "\.\/cloudflare-worker\/database-query\.js\?v=20261126";/);
});
