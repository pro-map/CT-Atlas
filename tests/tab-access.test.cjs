const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync('cloudflare-worker/report-gate.js','utf8')
 .replace(/^import[\s\S]*?from\s*["']\.\/shared\.js["'];\s*/,'')
 .replace('export class ReportGate','class ReportGate')+'\nglobalThis.__ReportGate=ReportGate;';

function harness(){
 const values=new Map();
 const storage={
  async get(key){
   if(Array.isArray(key)){
    const result=new Map();
    for(const item of key)if(values.has(item))result.set(item,values.get(item));
    return result;
   }
   return values.get(key);
  },
  async put(entries){for(const [key,value] of Object.entries(entries))values.set(key,value);},
  async transaction(callback){return callback(storage);},
  values
 };
 const context=vm.createContext({
  getAllowedUsers:env=>new Set(env.users),
  normalizeUsername:value=>String(value||'').trim().toLowerCase(),
  isAllowedUser:(username,env)=>env.users.includes(username),
  parisDayKey:value=>new Date(value).toISOString().slice(0,10),
  usageTemplate:username=>({username})
 });
 vm.runInContext(source,context);
 const ReportGate=context.__ReportGate;
 return {gate:new ReportGate({storage},{users:['admin','group-i-1','group-p-1']}),storage};
}

test('tab access stats count the two active workspaces and exclude opens of retired tabs',async()=>{
 const {gate,storage}=harness();
 const now=Date.UTC(2026,8,28,12);
 await gate.recordTabAccess('group-i-1','crypto',now);
 await gate.recordTabAccess('group-i-1','crypto',now);
 await gate.recordTabAccess('group-i-1','map',now);
 for(const tab of ['social','facial','darkweb','ip'])assert.equal(await gate.recordTabAccess('group-i-1',tab,now-86400000),false,tab);
 const total=storage.values.get('tab-access-total:group-i-1');
 storage.values.set('tab-access-total:group-i-1',{...total,social:99,facial:7,darkweb:8,ip:9});
 await gate.recordTabAccess('group-p-1','map',now);

 const today=await gate.tabAccessStats('today',now);
 const analyst=today.users.find(row=>row.username==='group-i-1');
 const second=today.users.find(row=>row.username==='group-p-1');
 assert.deepEqual(
  {crypto:analyst.crypto,map:analyst.map},
  {crypto:2,map:1}
 );
 assert.equal(second.map,1);
 assert.equal(today.users.length,3);
 assert.equal(Object.keys(analyst).some(key=>['searches','logins','report_requests'].includes(key)),false);

 const lastSevenDays=await gate.tabAccessStats('7',now);
 for(const tab of ['social','facial','darkweb','ip'])assert.ok(!Object.hasOwn(lastSevenDays.users.find(row=>row.username==='group-i-1'),tab),tab);
 const allTime=await gate.tabAccessStats('all',now);
 assert.equal(allTime.users.find(row=>row.username==='group-i-1').crypto,2);
 for(const tab of ['social','facial','darkweb','ip'])assert.ok(!Object.hasOwn(allTime.users.find(row=>row.username==='group-i-1'),tab),tab);
});

test('tab access rejects values outside the two active workspaces',async()=>{
 const {gate,storage}=harness();
 const result=await gate.recordTabAccess('group-i-1','other',Date.UTC(2026,8,28,12));
 assert.equal(result,false);
 assert.equal(storage.values.size,0);
});

// The pages' side: tab-access.js in a fake page, with the session in sessionStorage,
// the Worker's answers and every request on a list, and the timers on a clock the
// test advances. On the map, the page's own sign-in script (index.html) runs first,
// as it does in the page: the inline script before the deferred tab-access.js.
const pageHtml=fs.readFileSync('index.html','utf8');
const tabAccessScript=fs.readFileSync('tab-access.js','utf8');

function mapLoginScript(){
 const sign=pageHtml.indexOf('async function tryAccess()');
 const start=pageHtml.lastIndexOf('(function () {',sign);
 const end=pageHtml.indexOf('})()',pageHtml.indexOf('restoreSession();',sign));
 assert.ok(sign>0&&start>0&&end>sign,'the map page\'s sign-in script');
 const script=pageHtml.slice(start,end+4);
 assert.match(script,/const TOKEN_KEY = "ct_map_session_token";/);
 return script;
}

// route: window.ctAtlasRoute, which index.html sets first thing in its <head>.
function fakePage(tab,{session=null,login=false,route=tab==='map'?'map':undefined}={}){
 const store=new Map(),elements=new Map(),requests=[],timers=[],navigations=[];
 let now=0,order=0,logins=0;
 const element=id=>{
  if(!elements.has(id)){
   const listeners={};
   elements.set(id,{value:'',textContent:'',hidden:false,style:{},focus(){},listeners,
    addEventListener(type,listener){(listeners[type]||=[]).push(listener);}});
  }
  return elements.get(id);
 };
 const classes=new Set(['locked']);
 // location.replace() only notes the next page: this one stays until that page is there.
 const window={ctAtlasRoute:route,dispatchEvent(){},location:{replace(url){navigations.push(url);}}};
 const c=vm.createContext({window,
  document:{readyState:'interactive',addEventListener(){},getElementById:element,
   body:{dataset:{ctTab:tab},classList:{add:name=>classes.add(name),remove:name=>classes.delete(name),contains:name=>classes.has(name)}}},
  sessionStorage:{getItem:key=>store.has(key)?store.get(key):null,setItem:(key,value)=>store.set(key,String(value)),removeItem:key=>store.delete(key)},
  setTimeout:(fn,ms=0)=>{const timer={at:now+ms,order:order++,fn};timers.push(timer);return timer;},
  clearTimeout:timer=>{const index=timers.indexOf(timer);if(index>=0)timers.splice(index,1);},
  fetch:async(url,options={})=>{
   const path=new URL(url).pathname;
   requests.push({path,options});
   if(path==='/auth-login'){
    const {username}=JSON.parse(options.body);
    return {ok:true,status:200,json:async()=>({session_token:'token-'+(++logins),username,expires_at:'2026-11-30T12:00:00Z'})};
   }
   if(path==='/session-check')return {ok:true,status:200,json:async()=>({ok:true,username:store.get('ct_map_username'),expires_at:'2026-11-30T12:00:00Z'})};
   return {ok:true,status:200,json:async()=>({})};
  },
  navigator:{userAgent:'test'},Event:class{constructor(type){this.type=type;}},console:{error(){},warn(){}}});
 if(session){store.set('ct_map_session_token',session.token);store.set('ct_map_username',session.username);}
 if(login)vm.runInContext(mapLoginScript(),c);
 vm.runInContext(tabAccessScript,c);
 const settle=()=>new Promise(resolve=>setImmediate(resolve));
 const click=async id=>{for(const listener of element(id).listeners.click||[])await listener();await settle();};
 return {
  window,navigations,
  records:()=>requests.filter(request=>request.path==='/usage-record').map(request=>({token:request.options.headers['X-Session-Token'],body:JSON.parse(request.options.body)})),
  error:()=>element('access-error').textContent,
  locked:()=>classes.has('locked'),
  // Types a username and a placeholder password, then clicks SIGN IN.
  async signIn(username){element('access-username').value=username;element('access-password').value='test-only';await click('access-button');},
  signOut:()=>click('logoutButton'),
  // What usage-auth-fix.js does when the session expires (lockLocalSession).
  expire(){for(const key of ['ct_map_authorized','ct_map_username','ct_map_session_token','ct_map_session_expires'])store.delete(key);classes.add('locked');},
  settle,
  async advance(ms){
   const until=now+ms;
   for(;;){
    await settle();
    timers.sort((a,b)=>a.at-b.at||a.order-b.order);
    if(!timers.length||timers[0].at>until)break;
    const timer=timers.shift();
    now=timer.at;
    timer.fn();
   }
   now=until;
   await settle();
  }
 };
}

// Audit, 29 Nov: the map records its tab once per page and waits 30 s for a session.
// Since a sign-in on the map route opens the map in place instead of going through
// the hub, a sign-in after those 30 s, and any new one after an expiry or SIGN OUT
// on the same page, was never counted.
test('a sign-in on the map more than 30 s after the page loaded records the map once',async()=>{
 const page=fakePage('map',{login:true});// index.html?workspace=map, signed out: the map behind its login
 await page.advance(31*1000);
 assert.equal(page.locked(),true);
 assert.deepEqual(page.records(),[],'nobody has signed in');
 await page.signIn('Group-I-1');
 assert.equal(page.error(),'');
 assert.equal(page.locked(),false,'the map is on screen');
 assert.deepEqual(page.records(),[{token:'token-1',body:{username:'group-i-1',action:'tab_access',tab:'map'}}]);
 await page.window.CTAtlasTabAccess.record();
 await page.advance(60*1000);
 assert.equal(page.records().length,1,'a second record() with the same token sends nothing');
});

test('each new session on the same map page records again: after SIGN OUT, and after an expiry',async()=>{
 const page=fakePage('map',{login:true});
 await page.signIn('group-i-1');
 await page.signOut();
 assert.equal(page.locked(),true);
 await page.signIn('group-i-1');
 page.expire();
 await page.signIn('group-i-1');
 await page.advance(60*1000);
 assert.deepEqual(page.records().map(record=>record.token),['token-1','token-2','token-3']);
});

// Review, 29 Nov: ACCESS ATLAS stays enabled and the password filled until the answer,
// so a double click, or Enter then a click, sends two sign-ins. Each answer brings its
// own session, and each counted the map: one visit, two records.
test('a double submit of the map\'s sign-in records the map once',async()=>{
 for(const after of [2*1000,31*1000]){// while the load's own wait for a session runs, and after it
  const page=fakePage('map',{login:true});
  await page.advance(after);
  await Promise.all([page.signIn('group-i-1'),page.signIn('group-i-1')]);
  assert.equal(page.locked(),false,'the map is on screen');
  await page.advance(60*1000);
  assert.deepEqual(page.records().map(record=>record.token),['token-1'],`${after/1000} s after load`);
  await page.signOut();
  await page.signIn('group-i-1');
  assert.deepEqual(page.records().map(record=>record.token),['token-1','token-3'],'a sign-in after SIGN OUT counts again');
 }
});

test('a map reopened with its session records once, at load',async()=>{
 const page=fakePage('map',{login:true,session:{token:'token-0',username:'group-i-1'}});
 await page.advance(60*1000);
 assert.equal(page.locked(),false);
 assert.deepEqual(page.records(),[{token:'token-0',body:{username:'group-i-1',action:'tab_access',tab:'map'}}]);
});

// Review, 29 Nov: index.html is also the login page (signed out, no ?workspace=map) and
// the bare domain's way to the hub (signed in), with data-ct-tab="map" on every route.
// A sign-in on the login page stores the session and leaves for the hub: until main.html
// took over, the load's wait for a session found that session and counted a map nobody
// opened. The map the hub then opens counts on its own page (the test above).
test('the login page and the way to the hub count no map',async()=>{
 const login=fakePage('map',{login:true,route:'login'});
 await login.advance(5*1000);
 await login.signIn('group-i-1');
 assert.deepEqual(login.navigations,['main.html'],'on to the hub');
 await login.advance(60*1000);// however long main.html takes to come
 assert.deepEqual(login.records(),[],'the login page');
 const hub=fakePage('map',{login:true,route:'hub',session:{token:'token-0',username:'group-i-1'}});
 await hub.advance(60*1000);
 assert.deepEqual(hub.records(),[],'signed in without ?workspace=map: on the way to the hub');
});

test('the crypto page still records once, at load',async()=>{
 const page=fakePage('crypto',{session:{token:'token-0',username:'group-s-11'}});
 await page.settle();
 await page.window.CTAtlasTabAccess.record();
 await page.advance(60*1000);
 assert.deepEqual(page.records(),[{token:'token-0',body:{username:'group-s-11',action:'tab_access',tab:'crypto'}}]);
});

test('both pages that load tab-access.js ask for the copy that records per session',()=>{
 // A cached copy would go on recording once per page.
 for(const page of ['index.html','crypto.html']){
  assert.match(fs.readFileSync(page,'utf8'),/<script src="tab-access\.js\?v=per-session-20261129" defer><\/script>/,page);
 }
 assert.match(mapLoginScript(),/const opening = document\.body\.classList\.contains\("locked"\);\s*unlock\(payload\.username \|\| username\);\s*(?:\/\/[^\n]*\n\s*)*if \(opening\) window\.CTAtlasTabAccess\?\.record\(\);/);
});
