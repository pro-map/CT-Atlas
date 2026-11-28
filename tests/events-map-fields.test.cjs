// events-map.json leaves out, on top of events-lite.json's list, the fields in
// tools/events-map-excluded-fields.json. The Database panel, its exports, the Report
// Generator and Custom Intelligence read rows of events-lite.json, which keeps them.
// These tests prove the other half: no code that handles the map's own events reads
// a field on that list. The map's events are allEvents and recentContextEvents
// (index.html), and every function they reach.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const read=file=>fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n');
const dropped=JSON.parse(read('tools/events-map-excluded-fields.json'));
const html=read('index.html');

// A name used as a value: not obj.name, but ...name (a spread) counts.
const used=names=>new RegExp(`(?<![\\w$])(?<!(?<!\\.)\\.)(?:${names.join('|')})(?![\\w$])`);
const MAP_EVENTS=['allEvents','recentContextEvents'];
// They hand the map's events out: a function calling one handles them too.
const HANDED_OUT=['filteredAllEvents','filteredMappedEvents','mapScopeEvents','mapScopeCandidates','visibleEventsForPeriod'];
// Where the walk stops: the map's events never go further. Each reason is a test below.
const STOPS={
  queryDatabase:'lists rows of events-lite.json (databaseResults)',
  renderChronology:'the Database event list shows those rows',
};
// The one call the walk does not follow, checked below: groupMatches() asks
// eventActorGroup() only for a list of checked groups, and the map has no group
// checkboxes. From any other function the walk goes on into eventActorGroup().
const UNFOLLOWED={groupMatches:'eventActorGroup'};

// A script as two strings of its length: `code` without its comments, and `bare`
// without the text of its strings, templates and regular expressions too. Braces and
// names are matched on `bare`, so that a brace in a regular expression or a name in a
// message never counts; a quoted field name is looked for in `code`.
function blank(source){
  const code=source.split(''),bare=source.split('');
  const clear=(target,from,to)=>{for(let k=from;k<to;k++)if(source[k]!=='\n')target[k]=' ';};
  const templates=[];
  let depth=0,i=0,previous='';
  const regexAllowed=()=>!previous||/^[(,=:[!&|?{};+\-*%<>~^]$/.test(previous)
    ||/^(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/.test(previous);
  const templateText=()=>{
    const start=i;
    while(i<source.length&&source[i]!=='`'){
      if(source[i]==='\\'){i+=2;continue;}
      if(source[i]==='$'&&source[i+1]==='{'){clear(bare,start,i);templates.push(depth);depth++;i+=2;previous='{';return;}
      i++;
    }
    clear(bare,start,i);
    i++;
    previous='a';
  };
  while(i<source.length){
    const c=source[i],next=source[i+1];
    if(c==='/'&&next==='/'){
      const end=source.indexOf('\n',i),stop=end<0?source.length:end;
      clear(code,i,stop);clear(bare,i,stop);i=stop;continue;
    }
    if(c==='/'&&next==='*'){
      const end=source.indexOf('*/',i+2)+2;
      clear(code,i,end);clear(bare,i,end);i=end;continue;
    }
    if(c==='"'||c==="'"){
      // A string never spans a line: stopping there keeps a misread quote local.
      const start=++i;
      while(i<source.length&&source[i]!==c&&source[i]!=='\n'){if(source[i]==='\\')i++;i++;}
      clear(bare,start,i);i++;previous='a';continue;
    }
    if(c==='`'){i++;templateText();continue;}
    if(c==='/'&&regexAllowed()){
      const start=++i;
      let inClass=false;
      while(i<source.length){
        const ch=source[i];
        if(ch==='\\'){i+=2;continue;}
        if(ch==='[')inClass=true;
        else if(ch===']')inClass=false;
        else if(ch==='/'&&!inClass)break;
        i++;
      }
      clear(bare,start,i);i++;
      while(/[a-z]/.test(source[i]||''))i++;
      previous='a';continue;
    }
    if(c==='{')depth++;
    else if(c==='}'){
      depth--;
      if(templates.length&&templates[templates.length-1]===depth){templates.pop();i++;templateText();continue;}
    }
    if(/[\w$]/.test(c)){
      let j=i;
      while(j<source.length&&/[\w$]/.test(source[j]))j++;
      previous=source.slice(i,j);i=j;continue;
    }
    if(!/\s/.test(c))previous=c;
    i++;
  }
  return {code:code.join(''),bare:bare.join(''),balanced:depth===0&&!templates.length};
}

const scripts=[...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(match=>blank(match[1]));

// Every named function of the page's own scripts, with what it calls.
const functions=[];
for(const script of scripts){
  const {bare}=script;
  for(const match of bare.matchAll(/\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)){
    let i=match.index+match[0].length,parens=1;
    while(parens&&i<bare.length){if(bare[i]==='(')parens++;else if(bare[i]===')')parens--;i++;}
    let close=bare.indexOf('{',i),depth=0;
    for(;close<bare.length;close++){if(bare[close]==='{')depth++;else if(bare[close]==='}'&&--depth===0)break;}
    functions.push({name:match[1],script,start:match.index,end:close+1,
      bare:bare.slice(match.index,close+1),code:script.code.slice(match.index,close+1)});
  }
}
const byName=new Map();
for(const fn of functions)byName.set(fn.name,[...(byName.get(fn.name)||[]),fn]);
const named=text=>new Set(text.match(/(?<![\w$])(?<!(?<!\.)\.)[A-Za-z_$][\w$]*/g)||[]);
for(const fn of functions){
  fn.calls=[...named(fn.bare.slice(fn.bare.indexOf('{')))].filter(name=>byName.has(name)&&name!==fn.name);
}
const only=name=>{
  const found=byName.get(name)||[];
  assert.equal(found.length,1,`${name}() should be one function of index.html`);
  return found[0];
};

// The functions that handle the map's events: those that use them or get them handed
// out, and every function they call, up to the stops.
function mapFunctions(){
  const seeds=functions.filter(fn=>used(MAP_EVENTS).test(fn.bare)||fn.calls.some(name=>HANDED_OUT.includes(name)));
  const reached=new Map(seeds.map(fn=>[fn.name,[fn.name]]));
  const queue=seeds.map(fn=>fn.name);
  while(queue.length){
    const name=queue.shift();
    for(const fn of byName.get(name))for(const callee of fn.calls){
      if(callee in STOPS||UNFOLLOWED[name]===callee||reached.has(callee))continue;
      reached.set(callee,[...reached.get(name),callee]);
      queue.push(callee);
    }
  }
  return reached;
}

// The field as a name (event.field, {field}, field: ...) or as a string ("field").
function mentions(fn,field){
  return new RegExp(`(?<![\\w$])${field}(?![\\w$])`).test(fn.bare)
    ||new RegExp(`(["'\`])${field}\\1`).test(fn.code);
}

// Every use of a function outside its own body: the innermost named function around
// it (none at the top level of a script) and its arguments, split at the commas
// between them. null arguments: the function is handed out as a value, not called.
function usesOf(name){
  const uses=[];
  scripts.forEach((script,index)=>{
    const text=script.bare;
    for(const match of text.matchAll(new RegExp(`(?<![\\w$.])${name}(?![\\w$])`,'g'))){
      const fn=functions.filter(other=>other.script===script&&other.start<=match.index&&match.index<other.end)
        .sort((a,b)=>(a.end-a.start)-(b.end-b.start))[0];
      if(fn?.name===name)continue;
      let i=match.index+name.length,args=null;
      while(/\s/.test(text[i]))i++;
      if(text[i]==='('){
        args=[];
        for(let start=++i,depth=0;i<text.length;i++){
          if('([{'.includes(text[i]))depth++;
          else if(')]}'.includes(text[i])&&depth)depth--;
          else if(text[i]===')'){args.push(text.slice(start,i).trim());break;}
          else if(text[i]===','&&!depth){args.push(text.slice(start,i).trim());start=i+1;}
        }
        args=args.filter(Boolean);
      }
      uses.push({fn,where:fn?`${fn.name}()`:`inline script #${index}`,body:fn?fn.bare:text,args});
    }
  });
  return uses;
}

// Functions and every named function they call, in page order: a helper split out of
// one of them comes along.
function withCallees(names){
  const found=new Set(),queue=[...names];
  while(queue.length){
    const name=queue.shift();
    if(found.has(name))continue;
    found.add(name);
    for(const fn of byName.get(name))queue.push(...fn.calls);
  }
  return functions.filter(fn=>found.has(fn.name));
}

test('the page scripts are read whole, function by function',()=>{
  assert.ok(scripts.length>0&&scripts.every(script=>script.balanced),'an inline script did not scan to balanced braces');
  assert.ok(functions.length>100);
  for(const fn of functions)assert.ok(fn.end>fn.start&&fn.bare.endsWith('}'),`${fn.name}() has no body`);
  for(const name of [...HANDED_OUT,...Object.keys(STOPS),...Object.entries(UNFOLLOWED).flat()])only(name);
  assert.ok(dropped.length>0&&new Set(dropped).size===dropped.length);
});

test('no function that handles the map\'s events reads a field the map file leaves out',()=>{
  const reached=mapFunctions();
  // The popup builder, the heat, the category rules and the readers of both arrays.
  for(const name of ['createMarker','isHeatEligibleEvent','eventCategories','eventLooksLikeMaritimePiracy',
                     'categoryMatches','mapScopeMatches','isMapAttackEvent','inPeriod','mapScopeEvents',
                     'mapScopeCandidates','focusChronologyEvent','linkDatabaseRowsToMap','isOnMapNow']){
    assert.ok(reached.has(name),`${name}() should handle the map's events`);
  }
  const offenders=[];
  for(const [name,route] of reached)for(const fn of byName.get(name))for(const field of dropped){
    if(mentions(fn,field))offenders.push(`${route.join(' > ')} reads ${field}`);
  }
  assert.deepEqual(offenders,[],'the map reads these fields: take them off tools/events-map-excluded-fields.json');
});

test('no page code outside a function reads a field the map file leaves out',()=>{
  const offenders=[];
  scripts.forEach((script,index)=>{
    const outside=text=>{
      const chars=text.split('');
      for(const fn of functions)if(fn.script===script)for(let k=fn.start;k<fn.end;k++)if(chars[k]!=='\n')chars[k]=' ';
      return chars.join('');
    };
    const rest={bare:outside(script.bare),code:outside(script.code)};
    for(const field of dropped)if(mentions(rest,field))offenders.push(`inline script #${index}: ${field}`);
  });
  assert.deepEqual(offenders,[]);
});

test('the Database panel, where the walk stops, lists rows of events-lite.json',()=>{
  const touches=fn=>used([...MAP_EVENTS,...HANDED_OUT]).test(fn.bare);
  for(const name of ['queryDatabase','renderChronology','chronologyBaseEvents','chronologyFilteredEvents',
                     'selectedDatabaseEvents','exportChronologyExcel','excelRowsFromEvents','showDatabaseEventCard',
                     'fetchDatabaseAnswer','loadDatabaseEvents','buildReportSelection']){
    assert.ok(!touches(only(name)),`${name}() must not read the map's events`);
  }
  // The event list, its card and both exports work on the Database rows.
  for(const name of ['chronologyBaseEvents','selectedDatabaseEvents'])assert.match(only(name).bare,/\bdatabaseResults\b/,name);
  assert.match(only('chronologyFilteredEvents').bare,/\bchronologyBaseEvents\(\)/);
  assert.match(only('renderChronology').bare,/\bchronologyFilteredEvents\(\)/);
  assert.match(only('exportChronologyExcel').bare,/\bselectedDatabaseEvents\(\)/);
  assert.match(html,/exportDatabaseMapJpeg\(\s*selectedDatabaseEvents\(\),/);
  assert.match(only('queryDatabase').bare,/\bfetchDatabaseAnswer\(filters\)/);
  assert.match(only('queryDatabase').bare,/\bdatabaseResults = /);
  for(const name of ['fetchDatabaseAnswer','buildReportSelection'])assert.match(only(name).bare,/\bloadDatabaseEvents\(/,name);
  assert.match(only('loadDatabaseEvents').code,/"events-lite\.json"/);
  // Custom Intelligence (deep-search.js) asks for the database here.
  const api=html.slice(html.indexOf('window.CTAtlasDatabase = {'));
  assert.match(api.slice(0,api.indexOf('};')),/events: \(\) => loadDatabaseQueryModule\(\)\.then\(loadDatabaseEvents\)/);
});

test('actor_group is read only through group checkboxes, and the map has none',()=>{
  // selectedGroups() looks for them; nothing in the page or its scripts makes one.
  const checkbox=/group-filter(?![\w-])/g;
  const selectors=only('selectedGroups').code.match(checkbox)||[];
  assert.ok(selectors.length>0);
  assert.equal((html.match(checkbox)||[]).length,selectors.length,
    'a group-filter element would make groupMatches() read actor_group from the map\'s events');
  for(const file of pageScripts())assert.doesNotMatch(read(file),checkbox,file);
  // Without them, a map event goes through groupMatches() unread.
  const seen=new Set();
  const spy=event=>new Proxy(event,{get(target,key){if(typeof key==='string')seen.add(key);return target[key];}});
  const context=vm.createContext({document:{querySelector:()=>null,querySelectorAll:()=>[]},UNSPECIFIED_GROUP_LABEL:'none'});
  vm.runInContext(['selectedGroups','eventActorGroup','groupMatches'].map(name=>only(name).code).join('\n'),context);
  const event=spy({id:'a',actor_group:'Group'});
  assert.equal(context.groupMatches(event),true);
  assert.equal(context.groupMatches(event,context.selectedGroups()),true);
  assert.ok(!seen.has('actor_group'));
  // And the map's code hands it that list or none, so the walk need not follow it into
  // eventActorGroup(). A group list of its own would read actor_group.
  const reached=mapFunctions();
  const checkboxList=(list,body)=>list===undefined||list==='selectedGroups()'||/^[A-Za-z_]\w*$/.test(list)
    &&new RegExp(`(?<![\\w$.])${list}\\s*=\\s*selectedGroups\\(\\)`).test(body);
  const uses=usesOf('groupMatches').filter(use=>!use.fn||reached.has(use.fn.name));
  assert.ok(uses.length>0);
  for(const {where,body,args} of uses){
    assert.ok(args&&checkboxList(args[1],body),`${where} hands groupMatches() a group list that is not the checkboxes'`);
  }
});

function mapRows(){
  const listed=Object.fromEntries(dropped.map(name=>[name,`${name} value`]));
  const base={...listed,id:'row',published:'2026-11-26T08:00:00Z',added_at:'2026-11-27T08:00:00Z',
    title:'Pirates boarded a vessel off the coast',summary:'Armed clashes near the port',
    original_title:'Titre original',original_summary:'Résumé original',url:'https://news.example.test/a',
    source:'Example News',latitude:1,longitude:2,city:'Town',region:'Region',country:'Country',
    location_confidence:'high',location_method:'geonames',location_evidence:['Town'],incident_id:'inc-1'};
  return [
    {...base,primary_event_type:'ATTACK',is_attack:true,categories:['Attacks'],location_precision:'city'},
    {...base,primary_event_type:'CBRN',categories:['CBRN'],threat_categories:['Radiological/Nuclear'],
     cbrn_subgroups:['RADNUC'],actor_scope:'NON_STATE',location_precision:'region'},
    {...base,primary_event_type:'ARREST',category:'Arrests',location_precision:'country_capital'},
    {...base,primary_event_type:'CT_OPERATION',categories:['Counter Terrorism Action'],
     location_precision:'unlocated',excluded_from_map:true,attack_update:true},
  ];
}

test('the popup, the heat and the category rules read none of them, on rows that carry them all',()=>{
  const seen=new Set();
  const spy=row=>new Proxy(row,{
    get(target,key){if(typeof key==='string')seen.add(key);return target[key];},
    has(target,key){if(typeof key==='string')seen.add(key);return key in target;},
  });
  // Leaflet builds a popup given as a function when it opens, from the marker: here
  // at once, so that a popup built late is read too.
  const marker=(position,options)=>({options,bindPopup(content){if(typeof content==='function')content(this);return this;},
    on(){return this;}});
  const context=vm.createContext({
    CATEGORY_ALIASES:new Map(),categoryStyle:{},
    L:{divIcon:icon=>icon,marker},
    POPUP_DATE_FORMAT:new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Paris'}),
    EVENT_TIME_FORMAT:new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Paris',day:'2-digit',month:'short',
      year:'numeric',hour:'2-digit',minute:'2-digit'}),
  });
  vm.runInContext(withCallees(['createMarker','isHeatEligibleEvent','inPeriod','eventMatchKey'])
    .map(fn=>fn.code).join('\n'),context);
  for(const row of mapRows()){
    context.createMarker(spy(row));
    context.isHeatEligibleEvent(spy(row));
    context.inPeriod(spy(row),7);
    context.eventMatchKey(spy(row));
  }
  for(const name of ['title','summary','original_title','original_summary','published','added_at','url','source',
                     'location_evidence','threat_categories','cbrn_subgroups']){
    assert.ok(seen.has(name),`the rules should read ${name}`);
  }
  assert.deepEqual([...seen].filter(name=>dropped.includes(name)),[]);
});

// Everything else that runs in the map's page: the scripts index.html loads, the ones
// they add, and the modules they import (the Database and report code among them).
function pageScripts(){
  const files=new Set();
  const local=(from,target)=>{
    const clean=target.split('?')[0];
    if(/^[a-z]+:|^\/\//i.test(clean)||clean.startsWith('vendor/'))return null;
    const file=path.posix.normalize(path.posix.join(path.posix.dirname(from),clean));
    return fs.existsSync(file)?file:null;
  };
  const queue=[];
  const add=file=>{if(file&&!files.has(file)){files.add(file);queue.push(file);}};
  for(const match of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g))add(local('index.html',match[1]));
  const paths=/["'`]((?:\.\.?\/)?[\w\-/]+\.m?js)(?:\?[^"'`]*)?["'`]/g;
  for(const match of html.matchAll(paths))add(local('index.html',match[1]));
  while(queue.length){
    const file=queue.shift();
    for(const match of read(file).matchAll(paths))add(local(file,match[1]));
  }
  return [...files];
}

test('the scripts the map page loads never touch its events',()=>{
  const files=pageScripts();
  for(const file of ['workspace-ui.js','pdf-export.js','usage-admin.js','usage-auth-fix.js','deep-search.js',
                     'cloudflare-worker/database-query.js','cloudflare-worker/report-selection.js','cloudflare-worker/shared.js']){
    assert.ok(files.includes(file),`${file} should be among the page's scripts`);
  }
  // A script may name a variable of its own so: report-selection.js calls the rows of
  // the database it is handed allEvents.
  const reads=(text,name)=>used([name]).test(text)&&!new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`).test(text);
  const offenders=files.filter(file=>{
    const text=read(file);
    return [...MAP_EVENTS,...HANDED_OUT].some(name=>reads(text,name))||text.includes('events-map.json');
  });
  assert.deepEqual(offenders,[],'these scripts read the map\'s events: check the fields they read');
});
