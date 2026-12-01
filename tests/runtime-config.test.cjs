const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');

const config=JSON.parse(fs.readFileSync('ct-atlas-runtime.json','utf8'));
const html=fs.readFileSync('index.html','utf8');
const workflow=fs.readFileSync('.github/workflows/update-map.yml','utf8');

test('runtime configuration is internally consistent',()=>{
  assert.equal(config.ai_selection_threshold,60);
  assert.equal(config.collection_languages,20);
  assert.equal(config.translated_languages,19);
  assert.equal(config.language_codes.length,21);
  assert.equal(config.language_variants,21);
  assert.equal(config.translated_language_variants,20);
  assert.equal(new Set(config.language_codes.map(code=>code.split('-')[0])).size,config.collection_languages);
  assert.ok(config.language_codes.includes('zh') && config.language_codes.includes('zh-Hant'));
  assert.equal(config.retention_days,120);
  assert.deepEqual(config.update_times,['06:17','12:17','18:17']);
});

test('the page and the privacy notice state the retention the collector prunes with',()=>{
  const retention=Number(fs.readFileSync('collector.py','utf8').match(/^RETENTION_DAYS = (\d+)$/m)[1]);
  assert.equal(config.retention_days,retention);
  // What the page shows and uses before ct-atlas-runtime.json loads, or when it cannot.
  assert.ok(html.includes('<strong id="healthRetention">'+retention+' days</strong>'),'Health panel default');
  assert.match(html,new RegExp('\\bretention_days: '+retention+'\\s*\\};'),'embedded runtime default');
  assert.ok(html.includes('Number(ctAtlasRuntimeConfig.retention_days || '+retention+')'),'Health panel fallback');
  assert.ok(html.includes('const REPORT_DATABASE_COVERAGE_DAYS = '+retention+';'),'report comparison coverage');
  assert.ok(fs.readFileSync('privacy.html','utf8').includes('retained on a rolling '+retention+'-day'),'privacy notice');
});

test('the times shown to users are the map slots the report Worker starts',()=>{
  const dispatcher=fs.readFileSync('cloudflare-worker/schedule-dispatcher.js','utf8');
  const slots=[...dispatcher.matchAll(/\{ workflow: "update-map\.yml", hour: (\d+), minute: (\d+),/g)]
    .map(([,hour,minute])=>`${hour.padStart(2,'0')}:${minute.padStart(2,'0')}`).sort();
  assert.deepEqual(slots,config.update_times);
  assert.match(html,/<strong id="healthSchedule">06:17 · 12:17 · 18:17<\/strong>/);
  assert.match(html,/update_times: \["06:17", "12:17", "18:17"\],/);
});

test('UI and collection workflow consume the runtime configuration',()=>{
  for(const id of ['healthSchedule','healthThreshold','healthCollectionLanguages','healthTranslatedLanguages','healthRetention']){
    assert.match(html,new RegExp('id="' + id + '"'));
  }
  assert.match(html,/ct-atlas-runtime\.json/);
  assert.match(workflow,/AI_SELECTION_THRESHOLD[\s\S]*ct-atlas-runtime\.json/);
});


test('status and summary describe configured languages and both Chinese scripts, not completed translations',()=>{
  const vm=require('node:vm');
  const elements={};
  const context={document:{getElementById(id){return elements[id] ||= {textContent:''};}}};
  vm.createContext(context);
  const start=html.indexOf('let ctAtlasRuntimeConfig =');
  const end=html.indexOf('async function loadCtAtlasRuntimeConfig',start);
  assert.ok(start>=0 && end>start);
  vm.runInContext(html.slice(start,end),context);
  context.applyCtAtlasRuntimeConfig(config);
  assert.equal(elements.healthCollectionLanguages.textContent,'20 languages / 21 codes');
  assert.equal(elements.healthTranslatedLanguages.textContent,'19 languages → English');
  assert.equal(elements.railTranslationLanguages.textContent,19);
  assert.equal(elements.healthRetention.textContent,'120 days');
  assert.match(elements.healthStatusNote.textContent,/configured searches, not completed coverage/);
  assert.match(html,/id="railTranslationLanguages"/);
});
