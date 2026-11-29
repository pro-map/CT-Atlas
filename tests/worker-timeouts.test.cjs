// A stalled upstream -- a model that never answers, an outlet that never sends its page --
// ends within its deadline with an explained error, instead of holding the analyst's request
// and its permit open. The clock is mocked: nothing here waits for real.
"use strict";
const {test,mock}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const START=Date.parse('2026-11-27T12:00:00Z');
// Node's own setTimeout, taken before any test mocks it: real waits, outside the mocked clock.
const realSetTimeout=setTimeout;
// The daily AI allowance (gemini-budget.js), granting each attempt the rotation's first model at once.
const GRANTING={claim:async candidates=>candidates[0]};
const strip=source=>source
  .replace(/import\s*\{[\s\S]*?\}\s*from\s*["']\.\/[^"']+["'];\s*/g,'')
  .replace(/export\s*\{[\s\S]*?\};?\s*$/,'')
  .replace(/^export /gm,'');

let sharedModule;
function loadShared(){
  sharedModule??=import('data:text/javascript;base64,'+Buffer.from(fs.readFileSync('cloudflare-worker/shared.js','utf8')).toString('base64'));
  return sharedModule;
}

// A request that never answers. As with the real fetch, only its signal can end it.
function stalledFetch(calls){
  return (url,init={})=>{
    calls.push(String(url));
    return new Promise((_,reject)=>{
      const signal=init.signal;
      if(!signal)return;
      if(signal.aborted)return reject(signal.reason);
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
  };
}

// Mocked setTimeout and Date for the test's body. AbortSignal.timeout runs on Node's own clock,
// which mock timers do not reach: its stand-in aborts on the mocked clock with the TimeoutError
// a real timeout gives, and records each delay asked for.
async function onMockedClock(run){
  mock.timers.enable({apis:['setTimeout','Date'],now:START});
  const realTimeout=AbortSignal.timeout;
  const asked=[];
  const timeout=ms=>{
    asked.push(ms);
    const controller=new AbortController();
    setTimeout(()=>controller.abort(new DOMException('The operation was aborted due to timeout','TimeoutError')),ms);
    return controller.signal;
  };
  AbortSignal.timeout=timeout;
  try{
    return await run({asked,AbortSignal:{timeout}});
  }finally{
    AbortSignal.timeout=realTimeout;
    mock.timers.reset();
  }
}

// Moves the mocked clock a second at a time until the promise settles or limitMs has passed.
// ready() says when the code under test waits on the mocked clock. Until then the clock stays
// still and the test waits in real time, at most 10 s: a crypto.subtle digest runs on Node's
// thread pool, which the mocked clock cannot move. On 28 Nov 2026 a loaded runner ticked the
// whole limit away before an attribution's first request had started.
async function settleWithin(promise,limitMs,ready=()=>true){
  let outcome=null;
  promise.then(value=>{outcome={value};},error=>{outcome={error};});
  for(let waited=0;!outcome&&!ready()&&waited<10000;waited+=5){
    await new Promise(resolve=>realSetTimeout(resolve,5));
  }
  const start=Date.now();
  for(;;){
    await new Promise(resolve=>setImmediate(resolve));
    if(outcome||Date.now()-start>=limitMs)break;
    mock.timers.tick(1000);
  }
  return {settled:Boolean(outcome),elapsed:Date.now()-start,...outcome};
}

// ---------------------------------------------------------------- the model calls

test('a report model call that never answers ends after one 90-s attempt, within 150 s',async()=>{
  const {callGemini}=await loadShared();
  const realFetch=globalThis.fetch;
  const calls=[];
  globalThis.fetch=stalledFetch(calls);
  try{
    await onMockedClock(async({asked})=>{
      const result=await settleWithin(callGemini({GEMINI_API_KEY:'test',__geminiBudget:GRANTING},{}),300000);
      assert.ok(result.settled,'the call ended');
      assert.ok(result.elapsed<=150000,`it ended after ${result.elapsed} ms`);
      assert.match(String(result.error?.message),/^Gemini did not answer within 90 seconds on gemini-3\.5-flash-lite\.$/);
      assert.equal(calls.length,1,'a second 90-s attempt would end past the deadline');
      assert.deepEqual(asked,[90000]);
    });
  }finally{globalThis.fetch=realFetch;}
});

test('a report model call retries a quick failure, never an attempt that would end past 150 s',async()=>{
  const {callGemini}=await loadShared();
  const realFetch=globalThis.fetch;
  const calls=[];
  const stalled=stalledFetch(calls);
  // A 503 at once, then a model that never answers.
  globalThis.fetch=(url,init)=>calls.length?stalled(url,init):(calls.push(String(url)),Promise.resolve(new Response('busy',{status:503})));
  try{
    await onMockedClock(async({asked})=>{
      const result=await settleWithin(callGemini({GEMINI_API_KEY:'test',__geminiBudget:GRANTING},{}),300000);
      assert.ok(result.settled,'the call ended');
      assert.ok(result.elapsed<=150000,`it ended after ${result.elapsed} ms`);
      assert.match(String(result.error?.message),/did not answer within 90 seconds on gemini-3\.6-flash/);
      assert.equal(calls.length,2,'the 503 is retried, the timed-out retry is not');
      assert.deepEqual(asked,[90000,90000]);
    });
  }finally{globalThis.fetch=realFetch;}
});

test('a slow daily AI allowance shortens the attempt it counts, so the report call still ends within 150 s',async()=>{
  const {callGemini}=await loadShared();
  const realFetch=globalThis.fetch;
  const calls=[];
  const stalled=stalledFetch(calls);
  // A 503 after 51 s, then a model that never answers.
  globalThis.fetch=(url,init)=>calls.length?stalled(url,init):(calls.push(String(url)),
    new Promise(resolve=>setTimeout(()=>resolve(new Response('busy',{status:503,headers:{'retry-after':'0'}})),51000)));
  try{
    await onMockedClock(async({asked})=>{
      // Each claim is answered after 4.9 s, just inside the allowance's own 5-s limit.
      const claimWait=4900;
      const claims=[];
      const slow={claim:candidates=>new Promise(resolve=>{claims.push(candidates);setTimeout(()=>resolve(candidates[0]),claimWait);})};
      const result=await settleWithin(callGemini({GEMINI_API_KEY:'test',__geminiBudget:slow},{}),300000);
      assert.ok(result.settled,'the call ended');
      assert.ok(result.elapsed<=150000,`it ended after ${result.elapsed} ms`);
      assert.match(String(result.error?.message),/did not answer within 90 seconds on gemini-3\.6-flash/);
      assert.equal(claims.length,2,'each attempt is counted before it is sent');
      assert.equal(calls.length,2);
      assert.equal(asked.length,2);
      for(const ms of asked)assert.ok(ms<=90000-claimWait,`an attempt was given ${ms} ms, the claim's wait included`);
    });
  }finally{globalThis.fetch=realFetch;}
});

function deepSearchModel(shared,fetch,clock){
  const context=vm.createContext({
    fetch,AbortSignal:clock.AbortSignal,setTimeout,Date,URL,URLSearchParams,console,
    GEMINI_URL:shared.GEMINI_URL,cleanText:shared.cleanText,extractGeminiText:shared.extractGeminiText,
    waitBeforeGeminiRetry:shared.waitBeforeGeminiRetry,geminiModelRotation:shared.geminiModelRotation,
    GEMINI_SECOND_FALLBACK_MODEL:shared.GEMINI_SECOND_FALLBACK_MODEL
  });
  vm.runInContext(strip(fs.readFileSync('cloudflare-worker/deep-search.js','utf8')),context);
  return vm.runInContext('callGeminiJson',context);
}

test('a Deep Search model call that never answers ends after one 90-s attempt, within 150 s',async()=>{
  const shared=await loadShared();
  const calls=[];
  await onMockedClock(async clock=>{
    const callGeminiJson=deepSearchModel(shared,stalledFetch(calls),clock);
    const result=await settleWithin(callGeminiJson({GEMINI_API_KEY:'test',__geminiBudget:GRANTING},'Plan the search.','question',{},6000),300000);
    assert.ok(result.settled,'the call ended');
    assert.ok(result.elapsed<=150000,`it ended after ${result.elapsed} ms`);
    assert.match(String(result.error?.message),/^Gemini did not answer within 90 seconds on gemini-3\.5-flash-lite\.$/);
    assert.equal(calls.length,1);
    assert.deepEqual(clock.asked,[90000]);
  });
});

// Headers at once, then a body that never ends. As with the real fetch, the request's signal
// also ends the reading of its body.
function stalledBodyFetch(calls,status){
  return (url,init={})=>{
    calls.push(String(url));
    const body=new ReadableStream({start(controller){
      const signal=init.signal;
      if(!signal)return;
      const stop=()=>controller.error(signal.reason);
      if(signal.aborted)stop();else signal.addEventListener('abort',stop,{once:true});
    }});
    return Promise.resolve(new Response(body,{status,headers:{'Content-Type':'application/json'}}));
  };
}

test('a model answer that stalls after its headers ends the same way, with the same explained error',async()=>{
  const shared=await loadShared();
  const realFetch=globalThis.fetch;
  try{
    // An answer, or the reason for a refusal, that never finishes arriving.
    for(const status of [200,400]){
      for(const name of ['callGemini','callGeminiJson']){
        const label=`${name}, HTTP ${status}`;
        const calls=[];
        await onMockedClock(async clock=>{
          const fetch=stalledBodyFetch(calls,status);
          globalThis.fetch=fetch;
          const call=name==='callGemini'
            ?shared.callGemini({GEMINI_API_KEY:'test',__geminiBudget:GRANTING},{})
            :deepSearchModel(shared,fetch,clock)({GEMINI_API_KEY:'test',__geminiBudget:GRANTING},'Plan the search.','question',{},6000);
          const result=await settleWithin(call,300000);
          assert.ok(result.settled,`${label}: the call ended`);
          assert.ok(result.elapsed<=150000,`${label}: it ended after ${result.elapsed} ms`);
          assert.match(String(result.error?.message),/^Gemini did not answer within 90 seconds on gemini-3\.5-flash-lite\.$/,label);
          assert.equal(calls.length,1,`${label}: no second attempt fits after a timeout`);
          assert.deepEqual(clock.asked,[90000],label);
        });
      }
    }
  }finally{globalThis.fetch=realFetch;}
});

test('an exchange attribution that never answers is cut at 60 s an attempt',async()=>{
  const shared=await loadShared();
  const calls=[];
  // The cache key's digest takes 200 ms of real time here, as on a loaded runner: the clock must
  // not move until the first request has started.
  const slowCrypto={subtle:{digest:(algorithm,data)=>new Promise(resolve=>realSetTimeout(resolve,200))
    .then(()=>globalThis.crypto.subtle.digest(algorithm,data))}};
  await onMockedClock(async clock=>{
    const context=vm.createContext({
      fetch:stalledFetch(calls),AbortSignal:clock.AbortSignal,setTimeout,Date,console,Response,Request,TextEncoder,
      crypto:slowCrypto,GEMINI_URL:shared.GEMINI_URL,cleanText:shared.cleanText,jsonResponse:shared.jsonResponse,
      extractGeminiText:shared.extractGeminiText,waitBeforeGeminiRetry:shared.waitBeforeGeminiRetry,
      geminiModelRotation:shared.geminiModelRotation,GEMINI_SECOND_FALLBACK_MODEL:shared.GEMINI_SECOND_FALLBACK_MODEL,
      normalizeUsername:value=>String(value||'').trim().toLowerCase(),isAllowedUser:()=>true,retiredChainError:()=>'',
      gateCall:async(env,route)=>new Response(JSON.stringify(route==='/session-get'?{username:'analyst'}:{hit:false}))
    });
    vm.runInContext(strip(fs.readFileSync('cloudflare-worker/exchange-attribution.js','utf8')),context);
    const request=new Request('https://worker.test/crypto-exchange-attribution',{method:'POST',headers:{'X-Session-Token':'session'},
      body:JSON.stringify({user_id:'analyst',chain:'tron',wallets:[{address:'TExchange'}]})});
    const result=await settleWithin(context.handleExchangeAttribution(request,{GEMINI_API_KEY:'test',__geminiBudget:GRANTING}),600000,()=>calls.length>0);
    assert.ok(result.settled,'the page gets an answer');
    assert.equal(result.value.status,502);
    assert.match((await result.value.json()).error,/^Gemini did not answer within 60 seconds\.$/);
    assert.deepEqual(clock.asked,[60000,60000,60000],'each of the three attempts has its own 60 s');
    assert.ok(result.elapsed<=3*60000+10000,`it ended after ${result.elapsed} ms`);
  });
});

// ---------------------------------------------------------------- articles and pictures

// source-preview.js and report-illustration.js in one sandbox, as the Worker links them.
function previewSandbox(fetch,clock){
  const context=vm.createContext({
    fetch,AbortSignal:clock.AbortSignal,setTimeout,Date,URL,Headers,Response,TextDecoder,TextEncoder,Uint8Array,
    crypto:globalThis.crypto,encodeURIComponent,decodeURIComponent,console:{log(){},warn(){},error(){}},
    cleanText:(value,max=10000)=>String(value??'').replace(/\s+/g,' ').trim().slice(0,max),
    corsHeaders:()=>({}),jsonResponse:(body,status=200)=>new Response(JSON.stringify(body),{status}),
    gateCall:async()=>new Response('{}'),normalizeUsername:value=>String(value||''),isAllowedUser:()=>true
  });
  vm.runInContext(strip(fs.readFileSync('cloudflare-worker/source-preview.js','utf8')),context);
  vm.runInContext(strip(fs.readFileSync('cloudflare-worker/report-illustration.js','utf8')),context);
  return context;
}

test('an article or picture that never answers fails after 10 s a hop',async()=>{
  await onMockedClock(async clock=>{
    const calls=[];
    const sandbox=previewSandbox(stalledFetch(calls),clock);
    const stalled=await settleWithin(sandbox.fetchSafe('https://outlet.test/story'),60000);
    assert.ok(stalled.settled,'the fetch ended');
    assert.equal(stalled.error?.name,'TimeoutError');
    assert.ok(stalled.elapsed<=10000,`it ended after ${stalled.elapsed} ms`);
    assert.deepEqual(clock.asked,[10000]);
    // The picture search reads that as an article without a picture.
    const image=await settleWithin(sandbox.fetchArticleImage('https://outlet.test/story'),60000);
    assert.ok(image.settled&&image.value===null&&image.elapsed<=10000);
  });
});

test('each redirect hop gets its own 10 s, and a caller\'s own signal replaces them',async()=>{
  await onMockedClock(async clock=>{
    const calls=[];
    const stalled=stalledFetch(calls);
    const moved=new Response(null,{status:302,headers:{Location:'https://outlet.test/moved'}});
    const sandbox=previewSandbox((url,init)=>calls.length?stalled(url,init):(calls.push(String(url)),Promise.resolve(moved)),clock);
    const result=await settleWithin(sandbox.fetchSafe('https://outlet.test/story'),60000);
    assert.equal(result.error?.name,'TimeoutError');
    assert.deepEqual(calls,['https://outlet.test/story','https://outlet.test/moved']);
    assert.deepEqual(clock.asked,[10000,10000]);
    assert.ok(result.elapsed<=10000,`it ended after ${result.elapsed} ms`);

    const own=new AbortController();
    const pending=sandbox.fetchSafe('https://outlet.test/other',{signal:own.signal});
    own.abort(new Error('the caller gave up'));
    await assert.rejects(pending,/the caller gave up/);
    assert.deepEqual(clock.asked,[10000,10000],'no timeout of its own beside the caller\'s signal');
  });
});

test('one stalled outlet cannot hold up the rest of its batch',async()=>{
  await onMockedClock(async clock=>{
    const sandbox=previewSandbox(stalledFetch([]),clock);
    const candidates=['S01','S02','S03'].map((id,index)=>({id,citations:3-index,url:`https://outlet${index}.test/story`}));
    // The most cited article never finishes; the other two have photos.
    const inspect=candidate=>candidate.id==='S01'?new Promise(()=>{}):
      Promise.resolve({candidate,image:{url:`https://cdn.test/${candidate.id}.jpg`,width:1200,height:700}});
    const result=await settleWithin(sandbox.findIllustration(candidates,inspect),120000);
    assert.ok(result.settled,'the batch ended');
    assert.ok(result.elapsed<=20000,`it ended after ${result.elapsed} ms`);
    assert.equal(result.value.candidate.id,'S02');
    assert.deepEqual(clock.asked,[20000,20000,20000]);
  });
});
