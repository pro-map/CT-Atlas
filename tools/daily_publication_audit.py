#!/usr/bin/env python3
"""Dataset receipts and post-deploy checks. No model calls or runtime quota changes."""
from __future__ import annotations
import argparse
import copy
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from attack_points import _located, held_indexes, is_map_attack, published_at
from daily_reliability import digest, metadata_repair, publication_delta, rows, timing, repair_known_city
FILES = ('events.json', 'events-lite.json', 'events-map.json')
# The code an open tab runs: the pages, the scripts and styles they load, and the report
# Worker modules they import. A tab keeps it for its whole session, up to 12 h. Vendor
# folders carry their version in the path, so a new copy changes the page that names it.
# tests/publication_audit_test.py checks that this list follows the pages.
UI_FILES = ('index.html', 'main.html', 'crypto.html', 'privacy.html',
            'crypto-report.js', 'crypto.js', 'deep-search.js', 'feedback.js', 'pdf-export.js',
            'report-illustration.js', 'sound-effects.js', 'tab-access.js', 'tab-health.js',
            'usage-admin.js', 'usage-auth-fix.js', 'workspace-ui.js',
            'crypto.css', 'deep-search.css', 'feedback.css', 'tab-health.css', 'usage-admin.css',
            'workspace-ui.css',
            'cloudflare-worker/background-corpus.js', 'cloudflare-worker/database-query.js',
            'cloudflare-worker/deep-search.js', 'cloudflare-worker/report-illustration.js',
            'cloudflare-worker/report-selection.js', 'cloudflare-worker/shared.js',
            'cloudflare-worker/source-preview.js')
# The site the mirror follows, so both publication gates compare with it: a mirror
# compared with itself would refuse the shrink a retirement has just published.
LIVE_SITE = 'https://ct-atlas.com'
MIN_RECORD_SHARE = 0.9
MIN_LOCATED_SHARE = 0.5
MAX_UNREADABLE_DATES = 0.01
# Gaps between map updates since the Worker starts the runs on time (26 Nov): 5.8 h by
# day and 12.0 h overnight, about 14 h after the slowest run (2 h 06 min). An older map
# has missed a run.
MAX_MAP_AGE_HOURS = 16
# Records of the 24 h before each of 46 collection runs: median 92, lowest 47, except
# 21 and 7 on the starved runs of 5 Nov.
MIN_RECORDS_24H = 30
# The mirror followed Pages within 9 minutes on every run since its last repair.
MIRROR_CATCH_UP_HOURS = 2
# deploy-pages reports success before Pages answers every request with the new files.
# On 30 Nov 2026 the map run 46358600609 still got an events.json (69 MB) other than the
# deployed one 72 s after the deploy, when both derived files already matched, and gave
# up; a redeploy of the same files matched 3 minutes later. Pages sends max-age=600 and
# can answer an ?integrity= URL from its CDN's cache, so verify() checks for 11 minutes,
# as live_check() does: up to 15 attempts, 4, 8, 16, 32 and then 60 s apart, fewer when
# the answers are slow.
VERIFY_WINDOW = 660
VERIFY_ATTEMPTS = 15
# A push that changes the pages publishes them, with a map rebuilt from main, through
# this workflow, and the mirror follows its success. It usually publishes 3-4 minutes
# after the push, later when it queues behind a map run for the shared lock
# (ct-map-update-main). The other pushes live-smoke follows, to the report Worker or to
# live-smoke.yml itself, publish no map.
UI_DEPLOY = 'deploy-current-ct-atlas-ui.yml'
# GitHub creates the runs of a push together: the UI deploy and live-smoke runs of
# 9019586 (1 Dec 2026) were created in the same second. A push with no UI deploy run
# listed after this has none.
PUSH_DEPLOY_GRACE = 120
# Past this the live check reads the map as served, as on a scheduled run.
PUSH_WAIT = 1800
PUSH_POLL = 30


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def write(path, value):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)+'\n', encoding='utf-8')
    tmp.replace(path)


def snapshot(path):
    rows(read('events.json'))
    shutil.copyfile('events.json', path)


def repair(path, audit, apply=False, repair_geography=False):
    data = read(path); original = copy.deepcopy(data); by_id = rows(data)
    changes = []
    geography_ids = []
    for event in data['events']:
        change = metadata_repair(event)
        if change:
            changes.append({'id': event['id'], 'reason': 'derived_labels_reconciled_with_validated_categories', 'fields': change})
        if repair_geography and event.get('id')=='82b5e133d2a54751':
            import geolocate
            geo_change=repair_known_city(event, geolocate.resolve_city)
            if geo_change:
                geography_ids.append(event['id'])
                changes.append({'id':event['id'],'reason':'audited_Garsten_Windischgarsten_contradiction','fields':geo_change})
    # Forbid collateral changes; repairs are not discoveries or incident additions.
    for old, new in zip(original['events'], data['events']):
        for key in set(old)|set(new):
            allowed={'threat_categories','cbrn_subgroups'}
            if old.get('id') in geography_ids:
                allowed.update(('city','latitude','longitude','location_precision','location_method',
                    'location_confidence','location_confidence_score','geolocation_review_required'))
            if key not in allowed and old.get(key) != new.get(key):
                raise ValueError('Repair altered protected field: '+key)
    report = {'created_at': datetime.now(timezone.utc).isoformat(), 'mode': 'apply' if apply else 'dry_run',
              'new_records': 0, 'deleted_records': 0, 'repaired_entries': len(changes), 'geography_changed_ids':geography_ids, 'changes': changes}
    write(audit, report)
    if apply and changes:
        write(path, data)
    return report


def receipt(before, output):
    report = publication_delta(read(before), read('events.json'))
    created = None
    if os.getenv('GITHUB_RUN_ID') and os.getenv('GH_TOKEN'):
        # Only run metadata. Never log the token or any response headers.
        try:
            url = 'https://api.github.com/repos/'+os.environ['GITHUB_REPOSITORY']+'/actions/runs/'+os.environ['GITHUB_RUN_ID']
            req = urllib.request.Request(url, headers={'Authorization':'Bearer '+os.environ['GH_TOKEN'], 'Accept':'application/vnd.github+json'})
            with urllib.request.urlopen(req, timeout=15) as response:
                created = json.load(response).get('created_at')
        except Exception:
            pass
    report['timing'] = timing(os.getenv('CT_ATLAS_SCHEDULE'), created, os.getenv('CT_ATLAS_RUN_STARTED_AT'))
    report['run_id'] = os.getenv('GITHUB_RUN_ID')
    report['source_revision'] = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    report['collection_status'] = read('events.json').get('collection_status', {})
    write(output, report)
    summary = os.getenv('GITHUB_STEP_SUMMARY')
    if summary:
        with open(summary, 'a', encoding='utf-8') as stream:
            stream.write('\n### Dataset receipt (not a deployment confirmation)\n')
            stream.write(f"Added record IDs: {len(report['added_record_ids'])}; changed: {len(report['changed_record_ids'])}; removed: {len(report['removed_record_ids'])}.\n")
            stream.write('Record additions are not independently corroborated incidents.\n')
    return report


def content_problems(full, mapped, points, cutoff, held):
    """Damage that matching identifiers cannot see. No freshness rule on purpose:
    a failed collection must still be able to publish its honest status."""
    dates = {identifier: published_at(event) for identifier, event in full.items()}
    lost = sorted(identifier for identifier, when in dates.items()
                  if when and when >= cutoff and identifier not in mapped and identifier not in held)
    unreadable = sum(when is None for when in dates.values())
    located = sum(_located(event) for event in full.values())
    problems = []
    if lost:
        problems.append(f'{len(lost)} records inside the map window are not in the map, such as {lost[0]}')
    if unreadable > MAX_UNREADABLE_DATES * len(full):
        problems.append(f'{unreadable} of {len(full)} published dates are unreadable')
    if located < MIN_LOCATED_SHARE * len(full):
        problems.append(f'only {located} of {len(full)} records are located')
    if not any(is_map_attack(event) and _located(event) for event in points):
        problems.append('the map has no attack point')
    return problems


def shrink_problems(files):
    if os.getenv('ALLOW_SHRINK') == '1':
        return []
    live = served_manifest(LIVE_SITE)
    try:
        return [f"{name} has {files[name]['record_count']} records, the live site {live['files'][name]['record_count']}"
                for name in FILES if files[name]['record_count'] < MIN_RECORD_SHARE * live['files'][name]['record_count']]
    except (KeyError, TypeError):
        print('::warning::The live manifest could not be read, so the shrink check was skipped.')
        return []


def ui_version(directory):
    """SHA-256 of the sorted (path, SHA-256) pairs of the UI files a directory publishes.
    Data alone never changes it, so a tab can tell new code from a new map. A file the
    directory lacks is left out: the migration's dry runs publish data only."""
    root = Path(directory)
    pairs = sorted((name, hashlib.sha256((root / name).read_bytes()).hexdigest())
                   for name in UI_FILES if (root / name).is_file())
    return hashlib.sha256(''.join(f'{name}\t{sha}\n' for name, sha in pairs).encode('utf-8')).hexdigest()


def manifest(directory, output, now=None):
    now = now or datetime.now(timezone.utc)
    root = Path(directory)
    from compact_mirror_json import read_mirror_bytes
    payloads = {name: read_mirror_bytes(root, name) for name in FILES}
    documents = {name: json.loads(content) for name, content in payloads.items()}
    import build_events_lite as light
    import build_events_map as map_file
    from retired_categories import active_event, is_retired_judicial_event
    light.validate(documents['events-lite.json'], documents['events.json'])
    full = {e['id']:active_event(e) for e in documents['events.json']['events'] if not is_retired_judicial_event(e)}
    lite, mapped = rows(documents['events-lite.json']), rows(documents['events-map.json'],True)
    if full.keys() != lite.keys() or not mapped.keys() <= full.keys():
        raise ValueError('Derived dataset identifiers do not match the full dataset')
    for name, subset in [('events-lite.json', lite), ('events-map.json', mapped)]:
        for identifier, row in subset.items():
            # A map point on its incident's city shows the record that lent it.
            lender = full.get(row.get('location_from_record'), full[identifier])
            for field in ('title', 'summary', 'categories', 'threat_categories', 'latitude', 'longitude'):
                source = lender if field in ('latitude', 'longitude') else full[identifier]
                if field in row and row[field] != source.get(field):
                    raise ValueError(f'Derived data differs: {name}/{identifier}/{field}')
    result = {'version': 1, 'created_at': now.isoformat(),
              'source_revision': subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip(),
              # Not source_revision: every data commit moves that.
              'ui_version': ui_version(root),
              'files': {name: {'sha256_canonical_json': digest(document),
                              'sha256_bytes': hashlib.sha256(payloads[name]).hexdigest(),
                              'size_bytes': len(payloads[name]),
                              'last_updated': document.get('last_updated'),
                              'collection_status_finalized_at': (document.get('collection_status') or {}).get('finalized_at'),
                              'record_count': len(rows(document, name=='events-map.json'))}
                        for name, document in documents.items()}}
    # The map leaves out two kinds of record at any date: the retired Judicial ones, which
    # full has already dropped, and these. Read from the source, as the builder does, so
    # that a flag on a damaged derived file cannot excuse a missing record.
    sources = documents['events.json']['events']
    held = {sources[index]['id'] for index in held_indexes(sources)}
    problems = content_problems(full, mapped, documents['events-map.json']['events'],
                                now - timedelta(days=map_file.RECENT_DAYS), held) + shrink_problems(result['files'])
    if problems:
        raise ValueError('Publication refused: ' + '; '.join(problems))
    write(output, result)
    return result


def verify(url, expected_path, output, attempts=VERIFY_ATTEMPTS, sleep=time.sleep, clock=time.monotonic):
    """Downloads each published file until it matches the manifest; a file that matched
    is not downloaded again. Prints one line per attempt and file, and rewrites the
    receipt after every attempt."""
    if not url.startswith('https://'):
        raise ValueError('An HTTPS deployment URL is required')
    expected = read(expected_path); result = {'url': url, 'publication_confirmed': False, 'files': {}}
    if not set(expected['files']) <= set(FILES):
        raise ValueError('Unexpected manifest path')
    verified, started = set(), clock()
    for attempt in range(1, attempts+1):
        errors = {}
        for name, target in expected['files'].items():
            if name in verified:
                continue
            try:
                request = urllib.request.Request(url.rstrip('/')+'/'+name+'?integrity='+str(time.time_ns()),
                    headers={'Cache-Control': 'no-cache', 'Accept-Encoding': 'identity',
                             'User-Agent':'CT-Atlas-Publication-Check/1.0'})
                # The local build manifest is trusted and knows the real payload size.
                # A fixed 40 MiB ceiling rejected valid deployments as the database grew.
                expected_size = target.get('size_bytes', 0)
                if not isinstance(expected_size, int) or isinstance(expected_size, bool) or expected_size < 0:
                    raise ValueError('Invalid expected dataset size')
                read_limit = max(40 * 1024 * 1024, expected_size)
                with urllib.request.urlopen(request, timeout=60) as response:
                    content = response.read(read_limit + 1)
                if len(content) > read_limit:
                    raise ValueError('Published dataset exceeds its expected size bound')
                data = json.loads(content)
                if digest(data) != target['sha256_canonical_json'] or len(rows(data, name=='events-map.json')) != target['record_count']:
                    raise ValueError('Published data differs from expected deployment')
                verified.add(name)
                outcome = name+' matches the deployment'
            except Exception as error:
                errors[name] = type(error).__name__+': '+str(error)[:160]
                outcome = name+': '+errors[name]
            print(f'Attempt {attempt} of {attempts} at {clock()-started:.0f} s: {outcome}', flush=True)
        result.update(checked_at=datetime.now(timezone.utc).isoformat(), attempt=attempt,
                      files={name: target for name, target in expected['files'].items() if name in verified},
                      errors=errors, publication_confirmed=not errors)
        write(output, result)
        if not errors:
            return result
        elapsed = clock()-started
        if attempt == attempts or elapsed >= VERIFY_WINDOW:
            # An annotation, which the run's page shows: the error raised below names no file.
            print(f"::error title=Publication not confirmed::Gave up at attempt {attempt} of {attempts}, "
                  f"after {elapsed:.0f} s: {', '.join(errors)} not served as deployed.", flush=True)
            break
        sleep(min(60, 4*2**(attempt-1)))
    raise RuntimeError('Deployment content verification failed; see receipt')


def served_manifest(url):
    """The manifest a deployment serves now; None when it cannot be read."""
    if not url.startswith('https://'):
        raise ValueError('An HTTPS deployment URL is required')
    try:
        request = urllib.request.Request(url.rstrip('/')+'/publication-manifest.json?integrity='+str(time.time_ns()),
            headers={'Cache-Control': 'no-cache', 'User-Agent': 'CT-Atlas-Publication-Check/1.0'})
        with urllib.request.urlopen(request, timeout=30) as response:
            document = json.loads(response.read(1024 * 1024))
    except Exception:
        return None
    return document if isinstance(document, dict) else None


def served_revision(url):
    """Source revision of the manifest a deployment serves now; None when unknown."""
    # Unknown means "deploy": a skipped redeploy must never hide a stale site.
    revision = (served_manifest(url) or {}).get('source_revision')
    if isinstance(revision, str) and len(revision) == 40 and all(c in '0123456789abcdef' for c in revision):
        return revision
    return None


def read_live(url):
    """What a site serves at the URLs users fetch, so through the CDN cache."""
    def fetch(name):
        request = urllib.request.Request(url.rstrip('/')+'/'+name,
            headers={'Accept-Encoding': 'identity', 'User-Agent': 'CT-Atlas-Publication-Check/1.0'})
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.read()
    try:
        document, payload = json.loads(fetch('publication-manifest.json')), fetch('events-map.json')
        return {'url': url, 'manifest': document, 'map': json.loads(payload),
                'sha256_bytes': hashlib.sha256(payload).hexdigest()}
    except Exception as error:
        raise RuntimeError(f'{url}: {type(error).__name__}: {str(error)[:160]}') from error


def moment(value):
    return published_at({'published': value})


def records_24h(document):
    """Records of the 24 h before the last collection run. Not before now: late in a long
    gap that window holds hours no run has reached yet, and a healthy map looks starved.
    Not before last_updated either: a repair moves it without collecting anything.
    A record counts by its article or by its arrival (added_at), as in the map's periods,
    so the check counts the 24 h analysts see."""
    since = moment(document['collection_status']['last_attempt_at']) - timedelta(hours=24)
    def recent(event):
        return any(when and when >= since for when in (published_at(event), moment(event.get('added_at'))))
    return sum(1 for event in document['events'] + document['recent_events'] if recent(event))


def live_problems(main, mirror, now):
    problems = [f"{site['url']}: events-map.json is not the file its manifest names"
                for site in (main, mirror)
                if site['sha256_bytes'] != site['manifest']['files']['events-map.json']['sha256_bytes']]
    # A repair moves last_updated without collecting anything: a frozen map stays frozen.
    updated = main['map'].get('collection_status', {}).get('published_at') or main['map']['last_updated']
    age = (now - moment(updated)).total_seconds() / 3600
    if age > MAX_MAP_AGE_HOURS:
        problems.append(f'the map was last updated {age:.1f} h ago, at {updated}')
    count = records_24h(main['map'])
    if count < MIN_RECORDS_24H:
        problems.append(f'only {count} records were published in the 24 h before the last collection run')
    # Comparing the two created_at alone would read the overnight gap as lag in the
    # minute before the mirror follows Pages, so the clock starts at the publication.
    ours, theirs = main['manifest'], mirror['manifest']
    if ours['files']['events.json']['sha256_canonical_json'] != theirs['files']['events.json']['sha256_canonical_json']:
        published, mirrored = moment(ours['created_at']), moment(theirs['created_at'])
        if mirrored < published and now - published > timedelta(hours=MIRROR_CATCH_UP_HOURS):
            problems.append(f"the mirror still serves the publication of {theirs['created_at']}, "
                            f"the site that of {ours['created_at']}")
    return problems


def live_check(url, mirror_url, attempts=12, sleep=time.sleep, now=None):
    """Fail while the public map is stale or the sites disagree. Retried for 11 minutes
    because Pages can serve a new manifest beside the old map until max-age=600 ends."""
    if not (url.startswith('https://') and mirror_url.startswith('https://')):
        raise ValueError('An HTTPS deployment URL is required')
    for attempt in range(attempts):
        try:
            main, mirror = read_live(url), read_live(mirror_url)
            problems = live_problems(main, mirror, now or datetime.now(timezone.utc))
        except Exception as error:
            problems = [f'{type(error).__name__}: {str(error)[:240]}']
        if not problems:
            print(f"Live map consistent: updated {main['map']['last_updated']}, "
                  f"{records_24h(main['map'])} records in the 24 h before its last collection run.")
            return
        print(f'Attempt {attempt+1} of {attempts}: ' + '; '.join(problems), flush=True)
        if attempt+1 < attempts:
            sleep(60)
    raise RuntimeError('Live publication check failed: ' + '; '.join(problems))


def is_revision(value):
    return isinstance(value, str) and len(value) == 40 and all(c in '0123456789abcdef' for c in value)


def live_revision(url):
    """Source revision of the manifest a site serves at the URL users fetch, so through
    the CDN cache, as read_live() reads it; None when unknown."""
    try:
        request = urllib.request.Request(url.rstrip('/')+'/publication-manifest.json',
            headers={'Accept-Encoding': 'identity', 'User-Agent': 'CT-Atlas-Publication-Check/1.0'})
        with urllib.request.urlopen(request, timeout=30) as response:
            revision = json.loads(response.read(1024 * 1024)).get('source_revision')
    except Exception:
        return None
    return revision if is_revision(revision) else None


def github_api(path):
    """One GET of GitHub's REST API, with the job's token (GH_TOKEN) when there is one.
    Raises when there is no answer. Never log the token or any response headers."""
    request = urllib.request.Request(os.getenv('GITHUB_API_URL', 'https://api.github.com').rstrip('/')+'/'+path,
        headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'CT-Atlas-Publication-Check/1.0'})
    if os.getenv('GH_TOKEN'):
        request.add_header('Authorization', 'Bearer '+os.environ['GH_TOKEN'])
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def wait_for_push(url, mirror_url, revision, repository, api=github_api, read=live_revision,
                  sleep=time.sleep, clock=time.monotonic):
    """Holds the live check of a push until both sites serve the map that push deployed.
    On 1 Dec the check of 9019586 passed at 06:51:10 on the map the merge replaced: the
    mirror deployed the new one at 06:51:38 and Pages at 06:52:42. A deploy checks out
    main, so a manifest may name a later commit of main, which contains the push. A push
    that deployed no map, a failed deploy or PUSH_WAIT without the map end the wait, never
    with an error: the live check then reads the map as served, as on a scheduled run.
    Returns why the wait ended."""
    if not (url.startswith('https://') and mirror_url.startswith('https://')):
        raise ValueError('An HTTPS deployment URL is required')
    if not is_revision(revision) or not repository:
        print('::warning title=Map of this push not checked::No pushed revision or repository was given; '
              'the live check reads the map as served.', flush=True)
        return 'unknown'
    contains, run, started = {}, None, clock()

    def site(address, value):
        host = address.split('://', 1)[1].strip('/')
        if value is None:
            return host+' serves no readable manifest'
        relation = 'the push' if value == revision else \
            {True: 'contains the push', False: 'without the push'}.get(contains.get(value), 'not compared')
        return f'{host} serves {value[:7]} ({relation})'

    while True:
        served = {address: read(address) for address in (url, mirror_url)}
        for value in set(served.values()) - set(contains) - {None}:
            try:
                # "ahead": the site's commit descends from the push. A commit's answer never
                # changes, so each is asked once; one the API did not answer is asked again.
                contains[value] = value == revision or \
                    api(f'repos/{repository}/compare/{revision}...{value}')['status'] in ('ahead', 'identical')
            except Exception:
                pass
        elapsed = clock() - started
        sites = ', '.join(site(address, value) for address, value in served.items())
        if all(contains.get(value) for value in served.values()):
            print(f'At {elapsed:.0f} s: {sites}. The live check reads the map of this push.', flush=True)
            return 'deployed'
        listed = False
        if not (run and run.get('status') == 'completed'):
            try:
                runs = api(f'repos/{repository}/actions/workflows/{UI_DEPLOY}/runs?event=push&head_sha={revision}')
                run, listed = (runs['workflow_runs'] or [None])[0], True
            except Exception:
                pass
        if run:
            deploy = f"the push's UI deploy, run {run.get('id')}, is {run.get('status')}"
            if run.get('status') == 'completed':
                deploy += f" ({run.get('conclusion')})"
        else:
            deploy = 'the push has no UI deploy run yet' if listed else "GitHub did not list the push's UI deploy runs"
        print(f'At {elapsed:.0f} s: {sites}; {deploy}.', flush=True)
        if listed and run is None and elapsed >= PUSH_DEPLOY_GRACE:
            print(f'The push {revision[:7]} started no UI deploy, so it published no map: '
                  'the live check reads the map as served.', flush=True)
            return 'no deploy'
        if run and run.get('status') == 'completed' and run.get('conclusion') != 'success':
            print(f"::warning title=Map of this push not checked::The UI deploy of {revision[:7]} (run {run.get('id')}) "
                  f"ended with {run.get('conclusion')}; the live check reads the map as served.", flush=True)
            return 'deploy failed'
        if elapsed >= PUSH_WAIT:
            print(f'::warning title=Map of this push not checked::After {elapsed / 60:.0f} minutes {sites}, and {deploy}. '
                  'The live check reads the map as served.', flush=True)
            return 'late'
        sleep(PUSH_POLL)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('mode', choices=['snapshot', 'repair', 'receipt', 'manifest', 'verify', 'served-revision', 'live',
                                    'wait-for-push'])
    p.add_argument('--before', default=os.getenv('RUNNER_TEMP', '.')+'/daily-before.json')
    p.add_argument('--output', default='publication-audit.json')
    p.add_argument('--directory', default='.')
    p.add_argument('--url')
    p.add_argument('--mirror-url')
    p.add_argument('--revision')
    p.add_argument('--expected', default='publication-manifest.json')
    p.add_argument('--apply', action='store_true')
    p.add_argument('--repair-known-geography', action='store_true')
    a = p.parse_args()
    if a.mode=='snapshot': snapshot(a.before)
    elif a.mode=='repair': print(json.dumps(repair('events.json', a.output, a.apply, a.repair_known_geography)))
    elif a.mode=='receipt': receipt(a.before, a.output)
    elif a.mode=='manifest': manifest(a.directory, a.output)
    elif a.mode=='verify': verify(a.url or '', a.expected, a.output)
    elif a.mode=='served-revision': print(served_revision(a.url or '') or '')
    elif a.mode=='live': live_check(a.url or '', a.mirror_url or '')
    elif a.mode=='wait-for-push':
        wait_for_push(a.url or '', a.mirror_url or '', a.revision or '', os.getenv('GITHUB_REPOSITORY', ''))

if __name__=='__main__': main()
