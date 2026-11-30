const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync('index.html','utf8');
function extract(name){
    const start=html.indexOf(`function ${name}(`);
    assert.ok(start>=0,name);
    let depth=0,i=html.indexOf('{',start);
    for(;i<html.length;i++){
        if(html[i]==='{')depth++;
        else if(html[i]==='}'&&--depth===0)break;
    }
    return html.slice(start,i+1);
}
const before='2026-11-01T22:04:19Z',after='2026-11-02T08:00:00Z';
const snapshot=(version,hash=version===before?'a':'b')=>({_publicationBytesHash:hash.repeat(64),last_updated:version,collection_status:{finalized_at:version},events:[{id:version}],recent_events:[]});
const target=(version,hash='a')=>({last_updated:version,collection_status_finalized_at:version,
    record_count:1,sha256_canonical_json:hash.repeat(64),sha256_bytes:hash.repeat(64)});
// The page's own timing of the check: MAP_PUBLICATION_POLL_MS and its margin.
const pollConstants=Object.fromEntries([...html.matchAll(/^const (MAP_PUBLICATION_\w+_MS) = ([^;]+);/gm)]
    .map(([,name,value])=>[name,vm.runInNewContext(value)]));
assert.equal(pollConstants.MAP_PUBLICATION_POLL_MS,60*1000,'advance() moves the clock one poll');
function harness(){
    let clock=1_000_000,publication=target(before),data=snapshot(after),loads=0,checks=0,applied=0,badges=0,failure=false,uiVersion;
    const archiveRefreshes=[];
    const banner={hidden:true};
    const c=vm.createContext({Promise,Date:{now:()=>clock},console:{warn(){}},
        refreshDatabaseArchiveTotal:(force=false)=>{archiveRefreshes.push(force);return Promise.resolve();},
        document:{visibilityState:'visible',getElementById:id=>id==='uiUpdateBanner'?banner:null},window:{eventsDataSource:'events-map.json'},
        mapUiVersion:'',mapUiLatestVersion:'',mapUiDismissedVersion:'',
        mapLoadFailed:false,mapRefreshFailures:0,mapRefreshRetryAt:0,mapRefreshFailedSignature:'',MAP_REFRESH_BACKOFF_MS:[300000,900000,3600000],
        mapDatabaseVersion:before,mapSnapshotStatusFinalizedAt:before,mapSnapshotBytesHash:'a'.repeat(64),mapInitialLoadComplete:true,
        allEvents:snapshot(before).events,recentContextEvents:[],mapPublicationSignature:'',
        mapPublicationCheckedAt:0,mapPublicationPromise:null,...pollConstants,chronologySelectedKeys:new Set(),
        mapPopupOpen:false,markerCluster:{_spiderfied:null},mapPublicationPending:null,
        fetch:async(url,options)=>{checks++;assert.equal(url,'publication-manifest.json');assert.equal(options.cache,'no-store');
            if(failure)throw new Error('network unavailable');
            return {ok:true,json:async()=>({files:{'events-map.json':publication},...(uiVersion===undefined?{}:{ui_version:uiVersion})})};},
        loadMapDatabase:async()=>{loads++;return data;},renderCollectionStatus(){},renderDataStateBadge(){badges++;},
        applyMapDatabase:next=>{applied++;c.mapDatabaseVersion=next.last_updated;c.mapSnapshotStatusFinalizedAt=next.collection_status.finalized_at;c.mapSnapshotBytesHash=next._publicationBytesHash;c.allEvents=next.events;}
    });
    vm.runInContext(['mapPublicationMatches','deferMapRefresh','clearMapRefreshBackoff','mapStackOpen','applyPendingMapPublication','noteUiVersion','readOwnUiVersion','dismissUiUpdateBanner','refreshMapPublication'].map(extract).join('\n'),c);
    return {c,banner,advance(minutes=1){clock+=minutes*60000;},advanceMs(ms){clock+=ms;},
        publish(value){publication=value;},dataset(value){data=value;},fail(value){failure=value;},
        ui(value){uiVersion=value;},counts:()=>({loads,checks,applied}),badges:()=>badges,archiveRefreshes};
}
test('unchanged publication polls a tiny manifest without downloading the map again',async()=>{
    const h=harness();await h.c.refreshMapPublication();
    assert.deepEqual(h.counts(),{loads:0,checks:1,applied:0});
    await h.c.refreshMapPublication();assert.equal(h.counts().checks,1);
    h.advance();await h.c.refreshMapPublication();assert.deepEqual(h.counts(),{loads:0,checks:2,applied:0});
});
test('the minute tick checks even when it fires a little early, and a call soon after a check does not',async()=>{
    // Review, 29 Nov: setInterval fired a few ms early against the last tick's stamp, the
    // one-minute hold skipped that tick (tick 2, headless Chrome on the live page), and a
    // new publication reached the tab up to a minute late. The hold is still there for
    // the other callers: a focus, a return to the tab.
    const h=harness();await h.c.refreshMapPublication();
    h.advanceMs(1000);await h.c.refreshMapPublication();
    assert.equal(h.counts().checks,1,'a call 1 s after a check does not check again');
    h.advanceMs(60000-1-1000);await h.c.refreshMapPublication();
    assert.equal(h.counts().checks,2,'a tick 1 ms early checks');
    for(let tick=0;tick<10;tick++){h.advanceMs(60000-1);await h.c.refreshMapPublication();}
    assert.equal(h.counts().checks,12,'every tick of a timer 1 ms early each minute checks, not every other one');
    h.publish(target(after,'b'));h.advanceMs(60000-1);await h.c.refreshMapPublication();
    assert.deepEqual(h.counts(),{loads:1,checks:13,applied:1},'a new publication is shown at the next tick');
});
test('a new publication refreshes the loaded map exactly once',async()=>{
    const h=harness();await h.c.refreshMapPublication();h.publish(target(after,'b'));h.advance();
    await Promise.all([h.c.refreshMapPublication(),h.c.refreshMapPublication()]);
    assert.deepEqual(h.counts(),{loads:1,checks:2,applied:1});assert.equal(h.c.mapDatabaseVersion,after);
    h.advance();await h.c.refreshMapPublication();assert.equal(h.counts().loads,1);
});
test('a new publication asks for the archive total at once; an unchanged or unusable one does not',async()=>{
    // The total is otherwise asked every 30 minutes, and the map run behind a publication changes it.
    const h=harness();await h.c.refreshMapPublication();
    h.advance();await h.c.refreshMapPublication();
    assert.deepEqual(h.archiveRefreshes,[],'nothing new published');
    h.publish(target(after,'b'));h.dataset(snapshot(before));h.advance();
    await h.c.refreshMapPublication();
    assert.deepEqual(h.archiveRefreshes,[],'a download that does not match the manifest is not applied');
    h.dataset(snapshot(after));h.advance(5);
    await h.c.refreshMapPublication();
    assert.equal(h.counts().applied,1);
    assert.deepEqual(h.archiveRefreshes,[true]);
    h.advance();await h.c.refreshMapPublication();
    assert.deepEqual(h.archiveRefreshes,[true],'once per publication');
});
test('a publication waits while a popup is read or a stack is spiderfied, then shows once, from one download',async()=>{
    // Reproduced on the 27 Nov map: applying a publication closed the popup being
    // read and folded the spiderfied stack, as an event ageing out once did.
    // A stack is open while the cluster plugin has one spiderfied (mapStackOpen).
    const readings={popup:(c,open)=>{c.mapPopupOpen=open;},stack:(c,open)=>{c.markerCluster._spiderfied=open?{}:null;}};
    for(const [reading,set] of Object.entries(readings)){
        const h=harness();await h.c.refreshMapPublication();
        set(h.c,true);h.publish(target(after,'b'));h.advance();
        await h.c.refreshMapPublication();
        assert.deepEqual(h.counts(),{loads:1,checks:2,applied:0},reading);
        assert.equal(h.c.mapDatabaseVersion,before,'the map keeps the snapshot being read');
        assert.deepEqual(h.archiveRefreshes,[]);
        h.advance();await h.c.refreshMapPublication();
        assert.deepEqual(h.counts(),{loads:1,checks:3,applied:0},'no download every minute while it waits');
        set(h.c,false);
        assert.equal(h.c.applyPendingMapPublication(),true);
        assert.equal(h.counts().applied,1);
        assert.equal(h.c.mapDatabaseVersion,after);
        assert.deepEqual(h.archiveRefreshes,[true]);
        assert.equal(h.c.applyPendingMapPublication(),false,'shown once');
    }
});
test('a publication held for a popup reaches the badge at once; one shown at once redraws it anyway',async()=>{
    // Review, 28 Nov: until the next minute tick, the badge named the run behind a
    // waiting publication as missing (renderDataStateBadge counts mapPublicationPending).
    const h=harness();await h.c.refreshMapPublication();
    h.c.mapPopupOpen=true;h.publish(target(after,'b'));h.advance();
    await h.c.refreshMapPublication();
    assert.equal(h.c.mapPublicationPending.last_updated,after);
    assert.equal(h.badges(),1);
    const shown=harness();await shown.c.refreshMapPublication();
    shown.publish(target(after,'b'));shown.advance();
    await shown.c.refreshMapPublication();
    assert.equal(shown.counts().applied,1);
    assert.equal(shown.badges(),0,'applyMapDatabase redraws the dashboard, the badge with it');
});
test('a publication that waited behind an export selection is shown by the first poll after it',async()=>{
    const h=harness();await h.c.refreshMapPublication();
    h.c.mapPopupOpen=true;h.publish(target(after,'b'));h.advance();
    await h.c.refreshMapPublication();
    h.c.chronologySelectedKeys.add('selected-record');h.c.mapPopupOpen=false;
    assert.equal(h.c.applyPendingMapPublication(),false,'the selection keeps its snapshot');
    h.advance();await h.c.refreshMapPublication();
    assert.equal(h.counts().applied,0);
    h.c.chronologySelectedKeys.clear();await h.c.refreshMapPublication();
    assert.equal(h.counts().applied,1);
    assert.equal(h.counts().loads,1,'from the download made while the popup was open');
    assert.equal(h.c.mapDatabaseVersion,after);
});
test('a later publication replaces the one waiting: one redraw, of the latest',async()=>{
    const h=harness();await h.c.refreshMapPublication();
    h.c.mapPopupOpen=true;h.publish(target(after,'b'));h.advance();
    await h.c.refreshMapPublication();
    const later='2026-11-02T18:00:00Z';
    h.publish(target(later,'c'));h.dataset(snapshot(later,'c'));h.advance();
    await h.c.refreshMapPublication();
    assert.equal(h.counts().loads,2);
    h.c.mapPopupOpen=false;h.c.applyPendingMapPublication();
    assert.equal(h.counts().applied,1);
    assert.equal(h.c.mapDatabaseVersion,later);
});
test('out-of-sync and failed publications preserve the previous data and retry later',async()=>{
    const h=harness();await h.c.refreshMapPublication();h.publish(target(after,'b'));h.dataset(snapshot(before));h.advance();
    await h.c.refreshMapPublication();assert.equal(h.counts().applied,0);assert.equal(h.c.mapDatabaseVersion,before);
    h.fail(true);h.advance();await h.c.refreshMapPublication();assert.equal(h.counts().applied,0);
    h.fail(false);h.dataset(snapshot(after));h.advance(5);await h.c.refreshMapPublication();assert.equal(h.counts().applied,1);
});
test('status-only updates refresh, and hidden pages do not poll',async()=>{
    const h=harness();await h.c.refreshMapPublication();const next=snapshot(before,'b');next.collection_status.finalized_at=after;
    h.publish({...target(before,'b'),collection_status_finalized_at:after});h.dataset(next);h.advance();
    h.c.document.visibilityState='hidden';await h.c.refreshMapPublication();assert.equal(h.counts().checks,1);
    h.c.document.visibilityState='visible';await h.c.refreshMapPublication();assert.equal(h.counts().applied,1);
});
test('an export selection keeps its snapshot until the analyst finishes',async()=>{
    const h=harness();await h.c.refreshMapPublication();h.publish(target(after,'b'));h.advance();
    h.c.chronologySelectedKeys.add('selected-record');await h.c.refreshMapPublication();
    assert.equal(h.counts().checks,1);assert.equal(h.c.mapDatabaseVersion,before);
    h.c.chronologySelectedKeys.clear();await h.c.refreshMapPublication();assert.equal(h.counts().applied,1);
});
test('a selection made during a download prevents replacing its snapshot',async()=>{
    const h=harness();await h.c.refreshMapPublication();h.publish(target(after,'b'));h.advance();
    h.c.loadMapDatabase=async()=>{h.c.chronologySelectedKeys.add('selected-during-download');return snapshot(after);};
    await h.c.refreshMapPublication();assert.equal(h.counts().applied,0);assert.equal(h.c.mapDatabaseVersion,before);
    h.c.loadMapDatabase=async()=>snapshot(after);h.c.chronologySelectedKeys.clear();h.advance();
    await h.c.refreshMapPublication();assert.equal(h.counts().applied,1);
});
test('a metadata correction with the same timestamp and record count cannot accept stale bytes',async()=>{
    const h=harness();await h.c.refreshMapPublication();h.publish(target(before,'b'));h.dataset(snapshot(before));h.advance();
    await h.c.refreshMapPublication();assert.equal(h.counts().applied,0);
    h.dataset(snapshot(before,'b'));h.advance(5);await h.c.refreshMapPublication();assert.equal(h.counts().applied,1);
});
test('a mismatch downloads after 5, then 15, then 60 minutes instead of every minute',async()=>{
    // Verified live: 3 polls gave 3 downloads of 12.4 MB, 44 MB more once the fallbacks joined in.
    const h=harness();await h.c.refreshMapPublication();h.publish(target(after,'b'));h.dataset(snapshot(before));h.advance();
    await h.c.refreshMapPublication();assert.equal(h.counts().loads,1);
    for(const [waited,loads] of [[4,1],[1,2],[14,2],[1,3],[59,3],[1,4],[59,4],[1,5]]){
        h.advance(waited);await h.c.refreshMapPublication();
        assert.equal(h.counts().loads,loads,'after '+waited+' more minutes');
    }
    assert.equal(h.counts().applied,0);
    assert.ok(h.counts().checks>=10,'the small manifest keeps its one-minute poll');
});
test('a new publication during a backoff is fetched at once, and success ends the backoff',async()=>{
    const h=harness();await h.c.refreshMapPublication();h.publish(target(after,'b'));h.dataset(snapshot(before));h.advance();
    await h.c.refreshMapPublication();assert.equal(h.counts().loads,1);
    const later='2026-11-02T18:00:00Z';
    h.publish(target(later,'c'));h.dataset(snapshot(later,'c'));h.advance();
    await h.c.refreshMapPublication();assert.equal(h.counts().loads,2);assert.equal(h.counts().applied,1);
    assert.equal(h.c.mapRefreshFailures,0);assert.equal(h.c.mapRefreshRetryAt,0);
});
test('a page on a fallback file settles on the publication instead of downloading every minute',async()=>{
    const h=harness();h.c.mapSnapshotBytesHash='';h.c.window.eventsDataSource='events-lite.json';
    const lite={...snapshot(before),_publicationBytesHash:undefined};h.dataset(lite);
    await h.c.refreshMapPublication();assert.equal(h.counts().loads,1,'the map file is tried once');
    assert.equal(h.counts().applied,0,'the same publication is not redrawn');
    assert.equal(h.c.mapPublicationSignature,'a'.repeat(64));
    for(let minute=0;minute<3;minute++){h.advance();await h.c.refreshMapPublication();}
    assert.equal(h.counts().loads,1);
});
test('a fallback file carrying a newer publication is shown, one lagging behind it is not',async()=>{
    const h=harness();await h.c.refreshMapPublication();h.publish(target(after,'b'));h.advance();
    h.c.loadMapDatabase=async()=>{h.c.window.eventsDataSource='events-lite.json';return {...snapshot(before),_publicationBytesHash:undefined};};
    await h.c.refreshMapPublication();assert.equal(h.counts().applied,0);
    assert.equal(h.c.window.eventsDataSource,'events-map.json','the failed attempt leaves the source as it was');
    h.c.loadMapDatabase=async()=>{h.c.window.eventsDataSource='events-lite.json';return {...snapshot(after),_publicationBytesHash:undefined};};
    h.advance(5);await h.c.refreshMapPublication();assert.equal(h.counts().applied,1);
    assert.equal(h.c.mapDatabaseVersion,after);
});
test('a failed first load is retried by the minute poll, then with the backoff',async()=>{
    const h=harness();let starts=0;h.c.mapLoadFailed=true;h.c.startMapLoad=async()=>{starts++;};
    await h.c.refreshMapPublication();assert.equal(starts,1);
    h.advance();await h.c.refreshMapPublication();assert.equal(starts,1);
    h.advance(4);await h.c.refreshMapPublication();assert.equal(starts,2);
    assert.equal(h.counts().checks,0,'nothing on screen: the manifest cannot help');
});
// Audit, 27 Nov: a tab open all day kept its old page code after each UI deploy, and
// imported newer modules beside it, with nothing to say so.
test('a new UI version in the manifest shows the reload banner; the page\'s own version, or none, shows nothing',async()=>{
    const h=harness();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,true,'a manifest without ui_version changes nothing');
    h.ui('a1');h.advance();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,true,'the first version seen is the page\'s own');
    h.advance();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,true,'a data-only deploy keeps it');
    h.ui('b2');h.advance();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,false);
    assert.deepEqual(h.counts(),{loads:0,checks:4,applied:0},'the manifest poll alone: no map download, no redraw');
    h.ui('a1');h.advance();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,true,'back to the code the page runs');
});
test('a hidden banner stays hidden for that version, and a later one shows it again',async()=>{
    const h=harness();h.ui('a1');await h.c.refreshMapPublication();
    h.ui('b2');h.advance();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,false);
    h.c.dismissUiUpdateBanner();
    assert.equal(h.banner.hidden,true);
    h.advance();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,true,'not again at the next poll');
    h.ui('c3');h.advance();await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,false);
});
test('a tab opened in the background takes its own UI version at load, not at its first visible poll',async()=>{
    // Review, 28 Nov: polls skip hidden tabs, so a tab opened behind the hub and first
    // looked at after a UI deploy took the new version for its own and never said so.
    const h=harness();h.ui('a1');h.c.document.visibilityState='hidden';
    await h.c.readOwnUiVersion();
    assert.equal(h.c.mapUiVersion,'a1');
    assert.equal(h.banner.hidden,true);
    h.ui('b2');h.advance(120);
    await h.c.refreshMapPublication();
    assert.equal(h.counts().checks,1,'the hidden tab does not poll');
    h.c.document.visibilityState='visible';
    await h.c.refreshMapPublication();
    assert.equal(h.banner.hidden,false,'it runs a1 while b2 is published');
    h.ui('c3');await h.c.readOwnUiVersion();
    assert.equal(h.c.mapUiVersion,'a1','read once: a later answer is no longer the page\'s own');
    const failed=harness();failed.fail(true);
    await failed.c.readOwnUiVersion();
    assert.equal(failed.c.mapUiVersion,'','an unreachable manifest leaves it to the first poll');
    assert.match(html,/if \(mapRouteActive\(\)\) \{\s*readOwnUiVersion\(\);/,'on the map route only, at load');
});
test('the page never reloads by itself: only the banner\'s button does',()=>{
    assert.doesNotMatch(['noteUiVersion','dismissUiUpdateBanner','refreshMapPublication','applyMapDatabase','applyPendingMapPublication'].map(extract).join('\n'),/reload\(/);
    assert.match(html,/getElementById\("uiUpdateReload"\)\?\.addEventListener\("click", \(\) => window\.location\.reload\(\)\);/);
    assert.match(html,/<div id="uiUpdateBanner" role="status" hidden>/);
});
test('the loader hashes the original UTF-8 bytes without changing returned JSON fields',async()=>{
    const crypto=require('node:crypto');const text=JSON.stringify(snapshot(before));
    const c=vm.createContext({crypto:crypto.webcrypto,TextDecoder,Uint8Array});
    vm.runInContext(extract('readMapSnapshotResponse'),c);
    const data=await c.readMapSnapshotResponse(new Response(text));
    assert.equal(data._publicationBytesHash,crypto.createHash('sha256').update(text).digest('hex'));
    const expected=JSON.parse(text);delete expected._publicationBytesHash;
    assert.deepEqual(JSON.parse(JSON.stringify(data)),expected);
});
test('the existing visible-page refresh checks publications without navigation or filter resets',()=>{
    assert.match(html,/refreshDatabaseArchiveTotal\(\);\s*refreshMapPublication\(\);\s*refreshTimeSensitiveDashboard\(\);/);
    assert.doesNotMatch(extract('applyMapDatabase'),/selectedDays\s*=|mapCategoryScope\s*=|location\.reload|fitBounds|setView/);
    assert.doesNotMatch(extract('loadEventsDatabase'),/"events\.json"/,'a refresh after a failure never escalates to the full database');
});
