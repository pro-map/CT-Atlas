// A stalled upstream -- a model that never answers, an outlet that never sends its page --
// ends within its deadline with an explained error, instead of holding the analyst's request
// and its permit open. The clock is mocked: nothing here waits for real.
"use strict";
const {test,mock}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const START=Date.parse('2026-11-27T12:00:00Z');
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
async function settleWithin(promise,limitMs){
  let outcome=null;
  promise.then(value=>{outcome={value};},error=>{outcome={error};});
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
      const result=await settleWithin(callGemini({GEMINI_API_KEY:'test'},{}),300000);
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
      const result=await settleWithin(callGemini({GEMINI_API_KEY:'test'},{}),300000);
      assert.ok(result.settled,'the call ended');
      assert.ok(result.elapsed<=150000,`it ended after ${result.elapsed} ms`);
      assert.match(String(result.error?.message),/did not answer within 90 seconds on gemini-3\.6-flash/);
      assert.equal(calls.length,2,'the 503 is retried, the timed-out retry is not');
      assert.deepEqual(asked,[90000,90000]);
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
    const result=await settleWithin(callGeminiJson({GEMINI_API_KEY:'test'},'Plan the search.','question',{},6000),300000);
    assert.ok(result.settled,'the call ended');
    assert.ok(result.elapsed<=150000,`it ended after ${result.elapsed} ms`);
    assert.match(String(result.error?.message),/^Gemini did not answer within 90 seconds on gemini-3\.5-flash-lite\.$/);
    assert.equal(calls.length,1);
    assert.deepEqual(clock.asked,[90000]);
  });
});

test('an exchange attribution that never answers is cut at 60 s an attempt',async()=>{
  const shared=await loadShared();
  const calls=[];
  await onMockedClock(async clock=>{
    const context=vm.createContext({
      fetch:stalledFetch(calls),AbortSignal:clock.AbortSignal,setTimeout,Date,console,Response,Request,TextEncoder,
      crypto:globalThis.crypto,GEMINI_URL:shared.GEMINI_URL,cleanText:shared.cleanText,jsonResponse:shared.jsonResponse,
      extractGeminiText:shared.extractGeminiText,waitBeforeGeminiRetry:shared.waitBeforeGeminiRetry,
      geminiModelRotation:shared.geminiModelRotation,GEMINI_SECOND_FALLBACK_MODEL:shared.GEMINI_SECOND_FALLBACK_MODEL,
      normalizeUsername:value=>String(value||'').trim().toLowerCase(),isAllowedUser:()=>true,retiredChainError:()=>'',
      gateCall:async(env,route)=>new Response(JSON.stringify(route==='/session-get'?{username:'analyst'}:{hit:false}))
    });
    vm.runInContext(strip(fs.readFileSync('cloudflare-worker/exchange-attribution.js','utf8')),context);
    const request=new Request('https://worker.test/crypto-exchange-attribution',{method:'POST',headers:{'X-Session-Token':'session'},
      body:JSON.stringify({user_id:'analyst',chain:'tron',wallets:[{address:'TExchange'}]})});
    const result=await settleWithin(context.handleExchangeAttribution(request,{GEMINI_API_KEY:'test'}),600000);
    assert.ok(result.settled,'the page gets an answer');
    assert.equal(result.value.status,502);
    assert.match((await result.value.json()).error,/^Gemini did not answer within 60 seconds\.$/);
    assert.deepEqual(clock.asked,[60000,60000,60000],'each of the three attempts has its own 60 s');
    assert.ok(result.elapsed<=3*60000+10000,`it ended after ${result.elapsed} ms`);
  });
});
