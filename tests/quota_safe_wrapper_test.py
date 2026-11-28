"""tools/run_collector_quota_safe.py replaces collector functions with its own
wrappers; each must keep the signature collector.main() calls it with. The
wrapper is imported in a child process so its monkeypatches never leak into
the other tests."""
import json
import subprocess
import sys
import textwrap
import unittest

SCRIPT = textwrap.dedent('''
    import importlib.util, json, sys
    from datetime import datetime, timedelta, timezone
    sys.path.insert(0, "tools")
    spec = importlib.util.spec_from_file_location("quota_safe", "tools/run_collector_quota_safe.py")
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    collector = wrapper.collector
    now = datetime.now(timezone.utc)
    def event(url, days, score):
        return {"url": url, "title": "JNIM fighters attack army post in Mali", "summary": "",
                "published": (now - timedelta(days=days)).isoformat(),
                "ai_selection_complete": True, "ai_relevance_score": score}
    aged_out = []
    kept = collector.prune_old([event("https://a/recent", 2, 85), event("https://a/old", collector.RETENTION_DAYS + 3, 85),
                                event("https://a/below", 2, 40)], aged_out)
    print(json.dumps({"kept": [e["url"] for e in kept], "aged_out": [e["url"] for e in aged_out],
                      "wrapped": collector.prune_old is wrapper.prune}))
''')

# Gemini requests from the collection are spaced at least 6 seconds apart
# (10 a minute); other requests are not slowed down.
PACING = textwrap.dedent('''
    import importlib.util, json, sys
    from types import SimpleNamespace
    sys.path.insert(0, "tools")
    spec = importlib.util.spec_from_file_location("quota_safe", "tools/run_collector_quota_safe.py")
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    clock, sleeps = [100.0], []
    def sleep(seconds):
        sleeps.append(round(seconds, 3))
        clock[0] += seconds
    wrapper.time = SimpleNamespace(monotonic=lambda: clock[0], sleep=sleep)
    wrapper.POST = lambda url, *args, **kwargs: SimpleNamespace(status_code=200)
    post = wrapper.collector.requests.post
    gemini = "https://generativelanguage.googleapis.com/v1beta/interactions"
    post(gemini, json={})
    clock[0] += 2
    post(gemini, json={})
    post("https://news.example/rss")
    clock[0] += 10
    post(gemini, json={})
    print(json.dumps({"sleeps": sleeps}))
''')


# A Gemini answer adds no pause of its own on top of pace(): the collector's
# selection and consolidation calls run for real against a fake POST.
NO_PAUSE = textwrap.dedent('''
    import importlib.util, json, os, sys
    from types import SimpleNamespace
    os.environ["GEMINI_API_KEY"] = "test-only"
    root = sys.argv[1]
    sys.path.insert(0, os.path.join(root, "tools"))
    spec = importlib.util.spec_from_file_location("quota_safe", os.path.join(root, "tools", "run_collector_quota_safe.py"))
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    collector = wrapper.collector
    idle, paced = [], []
    collector.time = SimpleNamespace(sleep=idle.append, monotonic=lambda: 0.0)
    wrapper.time = SimpleNamespace(sleep=paced.append, monotonic=lambda: 0.0)
    text = json.dumps({"results": [], "groups": []})
    answer = {"steps": [{"type": "model_output", "content": [{"type": "text", "text": text}]}]}
    wrapper.POST = lambda url, *args, **kwargs: SimpleNamespace(status_code=200, json=lambda: answer, text="")
    collector.call_ai_selection_batch([{"event_id": "evt-1"}])
    collector.call_gemini_json("Group the incidents below.", "{}", {"type": "object"})
    print(json.dumps({"idle": idle, "paced": paced}))
''')


# Once 3.5 Flash Lite's selection budget is spent, or it answers 429, the
# remaining selection requests go to the overflow model within its own budget.
# Run from an empty directory: no real selection cache, so no usage carried in.
OVERFLOW = textwrap.dedent('''
    import importlib.util, json, os, sys
    from types import SimpleNamespace
    os.environ.update({"AI_SELECTION_MAX_CALLS_PER_RUN": "1", "AI_SELECTION_DAILY_CALL_BUDGET": "60",
                       "AI_SELECTION_OVERFLOW_MODEL": "gemini-3.1-flash-lite",
                       "AI_SELECTION_OVERFLOW_MAX_CALLS_PER_RUN": "2",
                       "AI_SELECTION_OVERFLOW_DAILY_CALL_BUDGET": "50"})
    if len(sys.argv) > 2 and sys.argv[2] == "off":
        os.environ["AI_SELECTION_OVERFLOW_MODEL"] = ""
    root = sys.argv[1]
    sys.path.insert(0, os.path.join(root, "tools"))
    spec = importlib.util.spec_from_file_location("quota_safe", os.path.join(root, "tools", "run_collector_quota_safe.py"))
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    wrapper.time = SimpleNamespace(monotonic=lambda: 0.0, sleep=lambda s: None)
    sent, statuses = [], list(json.loads(sys.argv[3]) if len(sys.argv) > 3 else [])
    def fake_post(url, *args, **kwargs):
        sent.append(kwargs["json"]["model"])
        status = statuses.pop(0) if statuses else 200
        if status == "timeout":
            raise wrapper.collector.requests.exceptions.ReadTimeout("slow")
        status, text = status if isinstance(status, list) else (status, "")
        return SimpleNamespace(status_code=status, json=lambda: {}, text=text)
    wrapper.POST = fake_post
    body = {"model": "gemini-3.5-flash-lite", "system_instruction": "You are the final editorial relevance filter",
            "input": "Review every candidate. " + json.dumps({"events": [{"event_id": "evt-9"}]})}
    gemini = "https://generativelanguage.googleapis.com/v1beta/interactions"
    errors, answers = [], []
    for _ in range(4):
        try:
            answers.append(wrapper.collector.requests.post(gemini, json=body).status_code)
        except wrapper.collector.AISelectionQuotaError as error:
            errors.append(str(error)[:200])
        except wrapper.collector.requests.RequestException as error:
            errors.append("network: " + str(error)[:40])
    cache = {"items": {"fp-new": {"reviewed_at": "2999-01-01T00:00:00+00:00", "result": {"event_id": "evt-9"}},
                       "fp-old": {"reviewed_at": "2000-01-01T00:00:00+00:00", "result": {"event_id": "evt-9"}}}}
    usage = wrapper.inject(cache)["selection_quota_usage"]
    print(json.dumps({"sent": sent, "errors": errors, "answers": answers, "body_model": body["model"], "hit429": wrapper.hit429,
                      "overflow429": wrapper.overflow429, "budget_hit": wrapper.budget_hit,
                      "overflow_calls": usage["overflow_calls"], "calls": usage["calls"],
                      "failures": dict(wrapper.SELECTION_FAILURES),
                      "marked": sorted(k for k, v in cache["items"].items() if v.get("model"))}))
''')


# The collector's own three attempts at two batches, evt-0 then evt-1. argv[2]
# gives each batch's answer on the primary and on the overflow model; the
# collector's 12- and 24-s waits are skipped.
RETRIES = textwrap.dedent('''
    import importlib.util, json, os, sys
    from types import SimpleNamespace
    os.environ.update({"GEMINI_API_KEY": "test-only", "AI_SELECTION_OVERFLOW_MODEL": "gemini-3.1-flash-lite",
                       "AI_SELECTION_OVERFLOW_MAX_CALLS_PER_RUN": "20",
                       "AI_SELECTION_OVERFLOW_DAILY_CALL_BUDGET": "50"})
    root, answers = sys.argv[1], json.loads(sys.argv[2])
    sys.path.insert(0, os.path.join(root, "tools"))
    spec = importlib.util.spec_from_file_location("quota_safe", os.path.join(root, "tools", "run_collector_quota_safe.py"))
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    collector = wrapper.collector
    collector.time = SimpleNamespace(sleep=lambda seconds: None, monotonic=lambda: 0.0)
    wrapper.time = SimpleNamespace(sleep=lambda seconds: None, monotonic=lambda: wrapper.PROCESS_START)
    text = json.dumps({"results": []})
    answer = {"steps": [{"type": "model_output", "content": [{"type": "text", "text": text}]}]}
    sent = []
    def fake_post(url, *args, **kwargs):
        model = kwargs["json"]["model"]
        sent.append(model)
        batch = "evt-0" if "evt-0" in kwargs["json"]["input"] else "evt-1"
        status = answers[batch][0 if model == collector.AI_SELECTION_MODEL else 1]
        if status == "timeout":
            raise collector.requests.exceptions.ReadTimeout("slow")
        return SimpleNamespace(status_code=status, json=lambda: answer, text="")
    wrapper.POST = fake_post
    outcomes = []
    for event_id in ("evt-0", "evt-1"):
        try:
            collector.call_ai_selection_batch([{"event_id": event_id}])
            outcomes.append("answered")
        except collector.AISelectionTransientError:
            outcomes.append("skipped")
    print(json.dumps({"outcomes": outcomes, "sent": ["primary" if model == collector.AI_SELECTION_MODEL else "overflow"
                                                    for model in sent],
                      "calls": [wrapper.calls, wrapper.overflow_calls]}))
''')


# Requests against the deadline, 200 min after the process started: the fake
# clock stands at argv[2] minutes and each fake request takes argv[3] seconds.
# A selection request, a consolidation request, a trend request (180 s of its
# own) and a news feed go out in turn.
DEADLINE = textwrap.dedent('''
    import importlib.util, json, os, sys
    from types import SimpleNamespace
    os.environ.update({"AI_SELECTION_OVERFLOW_MODEL": "gemini-3.1-flash-lite",
                       "AI_SELECTION_OVERFLOW_MAX_CALLS_PER_RUN": "5",
                       "AI_SELECTION_OVERFLOW_DAILY_CALL_BUDGET": "50"})
    root, minutes, takes = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
    statuses = json.loads(sys.argv[4]) if len(sys.argv) > 4 else []
    sys.path.insert(0, os.path.join(root, "tools"))
    spec = importlib.util.spec_from_file_location("quota_safe", os.path.join(root, "tools", "run_collector_quota_safe.py"))
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    wrapper.PROCESS_START, clock = 0.0, [minutes * 60]
    wrapper.time = SimpleNamespace(monotonic=lambda: clock[0], sleep=lambda seconds: None)
    sent = []
    def fake_post(url, *args, **kwargs):
        sent.append([url.split("/")[2], (kwargs.get("json") or {}).get("model"), kwargs.get("timeout")])
        clock[0] += takes
        return SimpleNamespace(status_code=statuses.pop(0) if statuses else 200, json=lambda: {}, text="")
    wrapper.POST = fake_post
    gemini = "https://generativelanguage.googleapis.com/v1beta/interactions"
    selection = {"model": "gemini-3.5-flash-lite", "system_instruction": "You are the final editorial relevance filter",
                 "input": "x"}
    other = {"model": "gemini-3.5-flash-lite", "system_instruction": "Group the incidents below.", "input": "x"}
    outcomes = []
    for url, kwargs in ((gemini, {"json": selection, "timeout": 240}), (gemini, {"json": other, "timeout": 240}),
                        (gemini, {"json": other, "timeout": 180}), ("https://news.example/rss", {"timeout": 20})):
        try:
            outcomes.append(wrapper.collector.requests.post(url, **kwargs).status_code)
        except wrapper.collector.AISelectionQuotaError as error:
            outcomes.append(str(error))
    print(json.dumps({"outcomes": outcomes, "sent": sent, "budget_hit": wrapper.budget_hit,
                      "reasons": [error["reason"] for error in wrapper.SELECTION_ERRORS["recent"]]}))
''')


QUOTA_RESTORE=textwrap.dedent('''
    import importlib.util, json, os, sys
    from datetime import datetime
    from pathlib import Path
    from zoneinfo import ZoneInfo
    root=sys.argv[1]
    Path("ai_article_selection_cache.json").write_text(json.dumps({
        "version":"obsolete-editorial-version","items":{},
        "selection_quota_usage":{"pacific_day":datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat(),
                                 "calls":17,"overflow_calls":9}}))
    sys.path.insert(0,os.path.join(root,"tools"))
    spec=importlib.util.spec_from_file_location("quota_safe",os.path.join(root,"tools","run_collector_quota_safe.py"))
    wrapper=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    print(json.dumps({"primary":wrapper.today_calls(),"overflow":wrapper.today_overflow()}))
''')


# Runs around Pacific midnight (09:00 Paris), on a fake clock set in Pacific
# time with FakeDateTime.at(). "slot": the 06:17 slot of a heavy day, the last
# slot of its Pacific day, runs past midnight. "next": the 12:17 slot after it.
# "recovery": a queue-only recovery run crosses midnight.
BOUNDARY = textwrap.dedent('''
    import contextlib, datetime as datetime_module, importlib.util, io, json, os, sys
    from pathlib import Path
    from types import SimpleNamespace
    from zoneinfo import ZoneInfo
    root, mode = sys.argv[1:3]
    PACIFIC, UTC, Real = ZoneInfo("America/Los_Angeles"), datetime_module.timezone.utc, datetime_module.datetime
    class FakeDateTime(Real):
        offset = datetime_module.timedelta(0)
        @classmethod
        def now(cls, tz=None):
            # In UTC, so that a summer test day does not shift a winter time by an hour.
            return (Real.now(UTC) + cls.offset).astimezone(tz) if tz else Real.now() + cls.offset
        @classmethod
        def at(cls, *pacific_time):
            cls.offset = Real(*pacific_time, tzinfo=PACIFIC) - Real.now(UTC)
    os.environ.update({"GEMINI_MIN_SECONDS_BETWEEN_CALLS": "0",
                       "AI_SELECTION_MAX_CALLS_PER_RUN": "100", "AI_SELECTION_DAILY_CALL_BUDGET": "300",
                       "AI_SELECTION_OVERFLOW_MODEL": "gemini-3.1-flash-lite",
                       "AI_SELECTION_OVERFLOW_MAX_CALLS_PER_RUN": "65",
                       "AI_SELECTION_OVERFLOW_DAILY_CALL_BUDGET": "195",
                       "CT_ATLAS_SCHEDULE": {"slot": "17 6 * * *", "next": "17 12 * * *"}.get(mode, "")})
    ledger = Path("ai_article_selection_cache.json")
    if mode == "slot":
        ledger.write_text(json.dumps({"version": "any", "items": {}, "selection_quota_usage": {
            "pacific_day": "2026-11-26", "calls": 200, "overflow_calls": 130,
            "completed_daily_slots": ["17 12 * * *", "17 18 * * *"]}}))
        FakeDateTime.at(2026, 11, 26, 21, 18)
    elif mode == "recovery":
        ledger.write_text(json.dumps({"version": "any", "items": {}, "selection_quota_usage": {
            "pacific_day": "2026-11-26", "calls": 120, "overflow_calls": 30,
            "completed_daily_slots": ["17 6 * * *", "17 12 * * *", "17 18 * * *"]}}))
        FakeDateTime.at(2026, 11, 26, 23, 30)
        sys.argv = [sys.argv[0], "resume-pending"]
    else:
        FakeDateTime.at(2026, 11, 27, 3, 17)
    datetime_module.datetime = FakeDateTime  # the wrapper binds datetime as it loads
    try:
        sys.path.insert(0, os.path.join(root, "tools"))
        spec = importlib.util.spec_from_file_location("quota_safe", os.path.join(root, "tools", "run_collector_quota_safe.py"))
        wrapper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(wrapper)
    finally:
        datetime_module.datetime = Real
    # In "slot", the first five primary answers are 503s, each rescued by the overflow model.
    failures = [503] * 5 if mode == "slot" else []
    def fake_post(url, *args, **kwargs):
        primary = kwargs["json"]["model"] == "gemini-3.5-flash-lite"
        return SimpleNamespace(status_code=failures.pop(0) if primary and failures else 200, json=lambda: {}, text="")
    wrapper.POST = fake_post
    def select(count):
        """count selection requests, each with its own body as each batch has;
        the message of the error that stops them, if one does."""
        for _ in range(count):
            try:
                wrapper.collector.requests.post("https://generativelanguage.googleapis.com/v1beta/interactions",
                                                json={"model": "gemini-3.5-flash-lite", "input": "x",
                                                      "system_instruction": "You are the final editorial relevance filter"})
            except wrapper.collector.AISelectionQuotaError as error:
                return str(error)
        return None
    def usage():
        saved = json.loads(ledger.read_text())["selection_quota_usage"]
        return {key: saved[key] for key in ("pacific_day", "calls", "overflow_calls", "completed_daily_slots")}
    out = {}
    if mode == "next":
        out.update(stop=select(200), primary=wrapper.calls, overflow=wrapper.overflow_calls)
    else:
        select(60 if mode == "slot" else 30)
        wrapper.save_cache({"items": {}})
        out["before_midnight"] = usage()
        FakeDateTime.at(2026, 11, 27, 0, 5)
        wrapper.save_cache({"items": {}})
        out["at_midnight"] = usage()
        out["stop"] = select(60 if mode == "slot" else 5)
        wrapper.save_cache({"items": {}})
        wrapper.release_slot()
        out["after_midnight"] = usage()
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            wrapper._select_lane([], "backlog")
        out["budget_line"] = [line for line in printed.getvalue().splitlines() if line.startswith("Selection budget")]
    print(json.dumps(out))
''')


# Slot 3 crashes, as a Google block used to make it do: its reservation must go.
SLOT_CRASH=textwrap.dedent('''
    import importlib.util, json, os, sys
    from datetime import datetime
    from pathlib import Path
    from zoneinfo import ZoneInfo
    root,slot=sys.argv[1:3]
    day=datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat()
    path=Path("ai_article_selection_cache.json")
    path.write_text(json.dumps({"version":"any","items":{},"selection_quota_usage":{
        "pacific_day":day,"calls":60,"overflow_calls":50,"completed_daily_slots":["17 6 * * *","17 12 * * *"]}}))
    os.environ["CT_ATLAS_SCHEDULE"]=slot
    sys.path.insert(0,os.path.join(root,"tools"))
    spec=importlib.util.spec_from_file_location("quota_safe",os.path.join(root,"tools","run_collector_quota_safe.py"))
    wrapper=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    def crash(): raise RuntimeError("Too many Google News queries failed")
    wrapper.collector.main=crash
    raised=None
    try: wrapper.run_main()
    except RuntimeError as error: raised=str(error)
    usage=json.loads(path.read_text())["selection_quota_usage"]
    print(json.dumps({"raised":raised,"slots":usage["completed_daily_slots"],
                      "caps":wrapper.recovery_caps(usage,day,30,90,25,75)}))
''')


# Real collector selection, fake deterministic batches and an in-memory cache:
# these cases exercise safe publication and persistent identities without an AI
# request or any durable repository data changes.
LANE_SELECTION = textwrap.dedent('''
    import importlib.util, json, os, sys
    from datetime import datetime, timedelta, timezone
    from types import SimpleNamespace
    root, mode = sys.argv[1:3]
    os.environ.update({"AI_SELECTION_BATCH_SIZE": "1", "AI_SELECTION_MAX_CALLS_PER_RUN": "10",
                       "AI_SELECTION_DAILY_CALL_BUDGET": "60", "AI_SELECTION_OVERFLOW_MODEL": "",
                       "AI_SELECTION_HISTORICAL_MAX_CALLS_PER_RUN": "3",
                       "AI_SELECTION_MAINTENANCE_MAX_CALLS_PER_RUN": "1"})
    if mode == "budget":
        os.environ["AI_SELECTION_MAX_CALLS_PER_RUN"] = "1"
    elif mode == "daily_budget":
        os.environ["AI_SELECTION_DAILY_CALL_BUDGET"] = "1"
    sys.path.insert(0, os.path.join(root, "tools"))
    spec = importlib.util.spec_from_file_location("quota_safe", os.path.join(root, "tools", "run_collector_quota_safe.py"))
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    collector = wrapper.collector
    collector.AI_SELECTION_ENABLED = True
    collector.AI_SELECTION_TRANSIENT_PAUSE_SECONDS = 0
    wrapper.official_result = lambda event: None
    waits = []
    # "late": the run reaches selection 195 minutes in, the wait would pass the deadline.
    # "deadline": selection starts 199 minutes in and each request takes 61 s.
    # waits records the second pass's wait, not pace()'s few seconds.
    clock = [wrapper.PROCESS_START + {"late": 195 * 60, "deadline": 199 * 60}.get(mode, 0)]
    wrapper.time = SimpleNamespace(monotonic=lambda: clock[0],
                                   sleep=lambda seconds: waits.append(seconds) if seconds >= 60 else None)
    cache = {"version": collector.AI_SELECTION_VERSION, "items": {}}
    collector.load_selection_cache = lambda: cache
    wrapper.SAVE_CACHE = lambda current: cache.update(current)
    background = []
    collector.persist_background_articles = lambda events: background.extend(event["id"] for event in events)
    now = datetime.now(timezone.utc)
    def event(key, age=0):
        return {"id": key, "url": "https://example.test/" + key,
                "title": "ISIS attack kills one in Nigeria " + key, "summary": "",
                "categories": ["Attacks"], "published": (now - timedelta(days=age)).isoformat()}
    def decision(key, score=85):
        return {"event_id": key, "relevance_score": score, "is_current_ct_event": True,
                "categories": ["Attacks"], "original_language": "en",
                "english_title": "ISIS attacked a patrol in Nigeria " + key,
                "english_summary": "An attack occurred in Nigeria.",
                "canonical_event": "ISIS patrol attack " + key, "reason": "Confirmed incident.",
                "primary_event_type": "ATTACK", "incident_anchor": "ISIS patrol attack " + key,
                "update_type": "INITIAL"}
    sent, batches = [], []
    def fake_post(url, *args, **kwargs):
        sent.append(wrapper.ACTIVE_LANE)
        if mode == "deadline":
            clock[0] += 61
        status = 429 if mode == "quota" and len(sent) == 2 else 200
        return SimpleNamespace(status_code=status, json=lambda: {}, text="")
    wrapper.POST = fake_post
    def process(batch):
        batches.append([candidate["event_id"] for candidate in batch])
        fail = len(batches) == 2 or mode == "cached"
        if fail and mode in ("transient", "cached"):
            raise collector.AISelectionTransientError("Temporary provider failure")
        if mode == "stubborn" and batches[-1] == ["r2"]:
            raise collector.AISelectionTransientError("Temporary provider failure")
        if (mode == "outage" and len(batches) <= 5) or (mode in ("long_outage", "late") and batches[-1][0].startswith("r")):
            raise collector.AISelectionTransientError("Temporary provider failure")
        # "last_skipped": only the lane's last batch fails, once. "late_outage": one
        # batch is reviewed, then five fail in a row and the lane stops.
        # "tail_outage": three batches are reviewed, then the last four fail.
        if ((mode == "last_skipped" and len(batches) == 3) or (mode == "late_outage" and 2 <= len(batches) <= 6)
                or (mode == "tail_outage" and 4 <= len(batches) <= 7)):
            raise collector.AISelectionTransientError("Temporary provider failure")
        if fail and mode == "incomplete":
            raise collector.AISelectionIncompleteError("Missing result in response")
        collector.requests.post("https://generativelanguage.googleapis.com/v1beta/interactions",
                                json={"model": "gemini-test", "system_instruction": "final editorial relevance filter"})
        return [decision(candidate["event_id"], 40 if candidate["event_id"].endswith("reject") else 85)
                for candidate in batch]
    wrapper.PROCESS_BATCH = process
    events = [event("r1"), event("r2"), event("r3")]
    result = []
    if mode == "mixed":
        events = [event("b1", 20), event("r1"), event("b2", 12), event("r2")]
        result = collector.ai_select_events(events)
    elif mode == "reservation":
        result.extend(collector.ai_select_events([event("m1", 45), event("m2", 44)], lane="maintenance"))
        result.extend(collector.ai_select_events([event("b1", 20), event("b2", 19), event("b3", 18)], lane="backlog"))
        result.extend(collector.ai_select_events([event("r1"), event("r2")], lane="recent"))
    elif mode == "cached":
        events = [event("r1"), event("r-reject"), event("r3")]
        for item in events[:2]:
            cache["items"][collector.selection_fingerprint(item)] = {
                "version": collector.AI_SELECTION_VERSION,
                "result": decision(item["id"], 40 if item["id"].endswith("reject") else 85)}
        result = collector.ai_select_events(events, lane="recent")
    elif mode == "maintenance_cache":
        events = [event("m1", 20), event("m2", 19)]
        for item in events:
            verdict=decision(item["id"])
            if item["id"]=="m1":
                verdict.pop("incident_anchor")
            cache["items"][collector.selection_fingerprint(item)]={
                "version":collector.AI_SELECTION_VERSION,"result":verdict}
        result=collector.ai_select_events(events,lane="maintenance")
    elif mode == "repeat":
        events = events[:1]
        result = collector.ai_select_events(events, lane="recent")
        collector.ai_select_events(events, lane="recent")
        collector.ai_select_events([], lane="backlog")
    elif mode in ("outage", "long_outage", "late"):
        events = [event("r%d" % n) for n in range(1, 8)]
        result = collector.ai_select_events(events, lane="recent")
        result = result + collector.ai_select_events([event("b1", 20), event("b2", 19)], lane="backlog")
        result = result + collector.ai_select_events([event("m1", 45)], lane="maintenance")
    elif mode in ("late_outage", "tail_outage"):
        events = [event("r%d" % n) for n in range(1, 8)]
        result = collector.ai_select_events(events, lane="recent")
    else:
        result = collector.ai_select_events(events, lane="recent")
    print(json.dumps({"retained": [item["id"] for item in result], "sent": sent, "batches": batches, "waits": waits,
                      "telemetry": collector.selection_runtime_status(), "background": background,
                      "complete": [collector.selection_review_complete(item) for item in events],
                      "mutated_pending": [item["id"] for item in events if not collector.selection_review_complete(item)
                                           and item.get("ai_selection_complete")],
                      "cached_telemetry": cache["selection_runtime_telemetry"]}))
''')


def run(script, *args, cwd=None):
    import json
    result = subprocess.run([sys.executable, "-c", script, *args], capture_output=True, text=True, timeout=120, cwd=cwd)
    if result.returncode:
        raise AssertionError(result.stderr[-2000:])
    return json.loads(result.stdout.strip().splitlines()[-1])


class QuotaSafeWrapperTests(unittest.TestCase):
    def test_wrapped_prune_old_keeps_the_aged_out_hand_over(self):
        data = run(SCRIPT)
        self.assertTrue(data["wrapped"])
        self.assertEqual(data["kept"], ["https://a/recent"])          # below-threshold event cleaned up
        self.assertEqual(data["aged_out"], ["https://a/old"])         # aged-out event handed over

    def test_gemini_calls_are_paced_to_ten_a_minute(self):
        self.assertEqual(run(PACING)["sleeps"], [4.0])

    def test_a_gemini_answer_adds_no_pause_of_its_own(self):
        # The collector slept 8 s after every answer, on top of pace(): 5 min a
        # run on average and up to 11.7 min, measured over 63 runs.
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            data = run(NO_PAUSE, os.getcwd(), cwd=empty)
        self.assertFalse(any(data["idle"]), "no sleep after a selection or a consolidation answer")
        self.assertEqual(data["paced"], [6.0], "pace() still spaces the two requests 6 s apart")

    def overflow(self, *args):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            return run(OVERFLOW, os.getcwd(), *args, cwd=empty)

    def test_selection_moves_to_the_overflow_model_within_its_budget(self):
        data = self.overflow("on")
        self.assertEqual(data["sent"], ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.1-flash-lite"])
        self.assertEqual(len(data["errors"]), 1)
        self.assertIn("budget reached", data["errors"][0])
        # 25 November 2026: the overflow's cap stopped the second pass, and the
        # message named only the primary's.
        self.assertIn("gemini-3.1-flash-lite 2 calls/run", data["errors"][0], "the overflow's spent cap is named too")
        self.assertEqual((data["calls"], data["overflow_calls"]), (1, 2))
        self.assertEqual(data["body_model"], "gemini-3.5-flash-lite", "the collector's own body is never changed")
        self.assertFalse(data["hit429"])
        self.assertTrue(data["budget_hit"], "if the overflow model fails, the run still publishes what was reviewed")
        self.assertEqual(data["marked"], ["fp-new"], "only this run's overflow reviews name the overflow model")

    def test_reviews_on_the_main_model_name_no_other_model(self):
        self.assertEqual(self.overflow("off")["marked"], [])

    def test_a_429_on_the_main_model_is_resent_on_the_overflow_model(self):
        data = self.overflow("on", "[429]")
        self.assertEqual(data["sent"][:2], ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"])
        self.assertTrue(data["hit429"], "3.5 Flash Lite is spent, and the run reports it")
        self.assertEqual(data["overflow_calls"], 2)

    def test_a_temporary_failure_on_the_main_model_moves_that_batch_to_the_overflow_model(self):
        # 5 November 2026: 3.5 Flash Lite answered 5xx through two runs, 3.1 Flash
        # Lite worked, and the map received no new events.
        for failure, key in (("503", "503"), ('"timeout"', "ReadTimeout")):
            with self.subTest(failure=failure):
                data = self.overflow("on", f"[{failure}]")
                self.assertEqual(data["sent"][:2], ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"])
                self.assertFalse(data["hit429"], "3.5 Flash Lite is not out of quota")
                self.assertEqual(data["failures"], {"gemini-3.5-flash-lite:" + key: 1})
                self.assertEqual(data["marked"], ["fp-new"], "the review names the model that made it")

    def test_a_temporary_failure_without_overflow_goes_back_to_the_collector_retries(self):
        data = self.overflow("off", "[503]")
        self.assertEqual(data["sent"], ["gemini-3.5-flash-lite"])
        self.assertEqual(data["failures"], {"gemini-3.5-flash-lite:503": 1})
        data = self.overflow("off", '["timeout"]')
        self.assertIn("network: slow", data["errors"])

    def test_a_429_on_the_overflow_model_stops_the_selection(self):
        data = self.overflow("on", "[200, 429]")
        self.assertEqual(data["sent"], ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"])
        self.assertTrue(data["overflow429"] and data["budget_hit"])
        self.assertFalse(data["hit429"], "3.5 Flash Lite itself is not out of quota")
        self.assertEqual(len(data["errors"]), 3)

    def test_a_per_minute_429_on_the_detour_goes_back_to_the_retries(self):
        # One overflow 429 during a primary 5xx stopped the lane with 0 of 1,900
        # reviewed, and the older lane then took the primary calls.
        per_minute = "GenerateRequestsPerMinutePerProjectPerModel-FreeTier"
        data = self.overflow("on", json.dumps([503, [429, per_minute]]))
        self.assertEqual(data["answers"][0], 503, "the collector sees the primary's failure and retries")
        self.assertFalse(data["overflow429"], "a one-minute limit leaves the overflow model available")
        self.assertEqual(data["sent"], ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.1-flash-lite"])
        self.assertEqual(data["failures"], {"gemini-3.5-flash-lite:503": 1, "gemini-3.1-flash-lite:429": 1})

    def test_a_429_on_the_detour_around_a_timeout_raises_the_timeout(self):
        data = self.overflow("on", json.dumps(["timeout", 429]))
        self.assertIn("network: slow", data["errors"])
        self.assertFalse(data["overflow429"])

    def test_a_per_day_429_on_the_detour_closes_the_overflow_model_only(self):
        per_day = "GenerateRequestsPerDayPerProjectPerModel-FreeTier"
        data = self.overflow("on", json.dumps([503, [429, per_day]]))
        self.assertEqual(data["answers"], [503], "that batch still goes back to the retries")
        self.assertTrue(data["overflow429"])
        self.assertEqual(data["sent"], ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"])

    def test_without_an_overflow_model_the_budget_stops_the_selection(self):
        data = self.overflow("off")
        self.assertEqual(data["sent"], ["gemini-3.5-flash-lite"])
        self.assertEqual((len(data["errors"]), data["overflow_calls"]), (3, 0))

    def retries(self, answers):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            return run(RETRIES, os.getcwd(), json.dumps(answers), cwd=empty)

    def test_a_batch_that_fails_on_both_models_tries_the_overflow_model_once(self):
        # 23 November 2026: every attempt probed both failing models, 6 counted
        # calls a batch, and 70 of the run's 85 calls were 503s.
        data = self.retries({"evt-0": [503, 503], "evt-1": [503, 200]})
        self.assertEqual(data["outcomes"], ["skipped", "answered"])
        self.assertEqual(data["sent"], ["primary", "overflow", "primary", "primary", "primary", "overflow"])
        self.assertEqual(data["calls"], [4, 2], "4 counted calls for the failed batch, 2 for the rescued one")

    def test_a_primary_timeout_and_a_failed_detour_also_count_four_calls(self):
        data = self.retries({"evt-0": ["timeout", 503], "evt-1": [200, 200]})
        self.assertEqual(data["outcomes"], ["skipped", "answered"])
        self.assertEqual(data["sent"], ["primary", "overflow", "primary", "primary", "primary"])

    def deadline(self, minutes, takes=0, statuses=None):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            return run(DEADLINE, os.getcwd(), str(minutes), str(takes), json.dumps(statuses or []), cwd=empty)

    def test_no_gemini_request_leaves_after_the_deadline(self):
        # Replayed on a fake clock, a day of hanging requests ran the step into
        # its 240-min limit, and nothing from the run reached the map.
        data = self.deadline(200)
        self.assertEqual(data["sent"], [["news.example", None, 20]], "only the news feed goes out")
        for refused in data["outcomes"][:3]:
            self.assertIn("deadline reached (200 min into the run)", refused)
        self.assertEqual(data["reasons"], ["selection_deadline"], "the selection stops and publishes what it reviewed")
        self.assertTrue(data["budget_hit"])

    def test_each_gemini_request_ends_by_the_deadline(self):
        for minutes, timeouts in ((0, [[10, 240], [10, 240], [10, 180], 20]),
                                  (199, [[10, 60], [10, 60], [10, 60], 20]),
                                  (199.95, [[10, 30], [10, 30], [10, 30], 20])):
            with self.subTest(minutes=minutes):
                data = self.deadline(minutes)
                self.assertEqual([request[2] for request in data["sent"]], timeouts)
                self.assertEqual(data["reasons"], [])

    def test_the_detour_gets_only_the_time_left_after_the_primary(self):
        # At 199 min the primary answers 503 after 50 s: the overflow has 10 s.
        data = self.deadline(199, 50, [503])
        self.assertEqual(data["sent"][:2], [["generativelanguage.googleapis.com", "gemini-3.5-flash-lite", [10, 60]],
                                            ["generativelanguage.googleapis.com", "gemini-3.1-flash-lite", [10, 30]]])
        self.assertEqual(data["outcomes"][0], 200, "the overflow's answer reaches the collector")
        self.assertIn("deadline reached", data["outcomes"][1], "the next request would start after 200 min")

    def lanes(self, mode):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            return run(LANE_SELECTION, os.getcwd(), mode, cwd=empty)

    def test_editorial_cache_version_change_does_not_reset_real_daily_usage(self):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            data=run(QUOTA_RESTORE,os.getcwd(),cwd=empty)
        self.assertEqual(data,{"primary":17,"overflow":9})

    def slot_crash(self, slot):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            return run(SLOT_CRASH, os.getcwd(), slot, cwd=empty)

    def test_a_slot_that_crashed_still_releases_its_reservation(self):
        # The ledger kept only slots 1 and 2, so recovery_caps answered (0, 0) instead of
        # (30, 25) for the rest of that day.
        data = self.slot_crash("17 18 * * *")
        self.assertEqual(data["raised"], "Too many Google News queries failed", "the failure still reaches the run")
        self.assertEqual(data["slots"], ["17 12 * * *", "17 18 * * *", "17 6 * * *"])
        self.assertEqual(data["caps"], [30, 25])

    def test_a_run_that_is_no_timed_slot_releases_nothing(self):
        data = self.slot_crash("")
        self.assertEqual(data["slots"], ["17 6 * * *", "17 12 * * *"])
        self.assertEqual(data["caps"], [0, 0])

    def boundary(self, *modes):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as empty:
            return [run(BOUNDARY, os.getcwd(), mode, cwd=empty) for mode in modes]

    def test_a_run_across_pacific_midnight_charges_the_new_day_only_its_own_calls(self):
        # Reproduced with a fake clock: the ledger said 300 primary and 155
        # overflow calls for the new day against a true 40 and 20, and the
        # 12:17 slot then got no primary call at all.
        slot, following = self.boundary("slot", "next")
        self.assertEqual(slot["before_midnight"], {"pacific_day": "2026-11-26", "calls": 260, "overflow_calls": 135,
                                                   "completed_daily_slots": ["17 12 * * *", "17 18 * * *"]})
        self.assertEqual(slot["at_midnight"], {"pacific_day": "2026-11-27", "calls": 0, "overflow_calls": 0,
                                               "completed_daily_slots": []}, "a save after midnight starts the new day")
        self.assertIsNone(slot["stop"])
        self.assertEqual(slot["after_midnight"], {"pacific_day": "2026-11-27", "calls": 40, "overflow_calls": 20,
                                                  "completed_daily_slots": []}, "the 06:17 slot is no slot of the new day")
        self.assertEqual(slot["budget_line"], ["Selection budget: 100/run, 300/Pacific day | Used before run: 0"])
        self.assertEqual((following["primary"], following["overflow"]), (100, 65), "the next slot gets its whole share")

    def test_a_recovery_stopped_at_midnight_charges_the_new_day_nothing(self):
        recovery, = self.boundary("recovery")
        self.assertIn("Pacific day boundary", recovery["stop"])
        self.assertEqual(recovery["after_midnight"], {"pacific_day": "2026-11-27", "calls": 0, "overflow_calls": 0,
                                                      "completed_daily_slots": []})

    def test_recent_and_backlog_use_separate_newest_first_batches(self):
        data = self.lanes("mixed")
        self.assertEqual(data["batches"], [["r1"], ["r2"], ["b2"], ["b1"]])
        self.assertEqual(data["sent"], ["recent", "recent", "backlog", "backlog"])
        lanes = data["telemetry"]["lanes"]
        self.assertEqual((lanes["recent"]["candidates"], lanes["backlog"]["candidates"]), (2, 2))
        self.assertFalse(data["telemetry"]["partial"])

    def test_historical_caps_reserve_calls_even_if_maintenance_is_called_first(self):
        data = self.lanes("reservation")
        self.assertEqual(data["sent"], ["maintenance", "backlog", "backlog", "recent", "recent"])
        lanes = data["telemetry"]["lanes"]
        self.assertEqual(lanes["maintenance"]["pending"], 1)
        self.assertEqual(lanes["maintenance"]["reasons"], ["maintenance_budget"])
        self.assertEqual(lanes["backlog"]["pending"], 1)
        self.assertEqual(lanes["backlog"]["reasons"], ["historical_budget"])
        self.assertEqual(lanes["recent"]["status"], "complete")
        self.assertEqual(data["telemetry"]["budgets"]["historical_calls_used"], 3)

    def test_self_budget_returns_completed_reviews_and_preserves_pending(self):
        data = self.lanes("budget")
        self.assertEqual(data["retained"], ["r1"])
        self.assertEqual(data["complete"], [True, False, False])
        self.assertEqual(data["mutated_pending"], [])
        recent = data["telemetry"]["lanes"]["recent"]
        self.assertEqual((recent["reviewed"], recent["pending"], recent["new_reviews"]), (1, 2, 1))
        self.assertEqual(recent["reasons"], ["run_budget"])
        self.assertEqual(data["cached_telemetry"]["lanes"], data["telemetry"]["lanes"])

    def test_daily_envelope_is_independent_of_the_larger_run_envelope(self):
        data = self.lanes("daily_budget")
        self.assertEqual(data["retained"], ["r1"])
        self.assertEqual(data["sent"], ["recent"])
        self.assertEqual(data["telemetry"]["daily_call_budget"], 1)
        self.assertEqual(data["telemetry"]["lanes"]["recent"]["reasons"], ["daily_budget"])

    def test_a_provider_429_still_publishes_completed_decisions(self):
        data = self.lanes("quota")
        self.assertEqual(data["retained"], ["r1"])
        self.assertTrue(data["telemetry"]["partial"])
        self.assertTrue(data["telemetry"]["gemini_429"])
        self.assertEqual(data["telemetry"]["lanes"]["recent"]["reasons"], ["primary_quota_429"])
        self.assertEqual(data["mutated_pending"], [])

    def test_transient_and_incomplete_failures_are_partial_with_separate_reasons(self):
        # A temporary error skips its batch (r2 stays queued) and the lane goes
        # on (r3 is reviewed); an incomplete answer still stops the lane.
        for mode, reason, retained, complete in (
                ("stubborn", "transient_error", ["r1", "r3"], [True, False, True]),
                ("incomplete", "incomplete_response", ["r1"], [True, False, False])):
            with self.subTest(mode=mode):
                data = self.lanes(mode)
                self.assertEqual(data["retained"], retained)
                self.assertTrue(data["telemetry"]["partial"])
                self.assertEqual(data["telemetry"]["lanes"]["recent"]["reasons"], [reason])
                self.assertFalse(data["telemetry"]["budget_reached"])
                self.assertEqual(data["complete"], complete)

    def test_a_skipped_batch_gets_the_second_pass_and_the_run_is_complete(self):
        data = self.lanes("transient")
        self.assertEqual(data["batches"], [["r1"], ["r2"], ["r3"], ["r2"]])
        self.assertEqual(data["retained"], ["r1", "r3", "r2"])
        self.assertEqual(data["complete"], [True, True, True])
        # 26 November 2026, 12:17 slot: 40 of 3,669 waited 15 min for a 39-s
        # second pass, although every batch after the skip had been reviewed.
        self.assertEqual(data["waits"], [60], "the lane went on after the skip, so the model was back")
        recent = data["telemetry"]["lanes"]["recent"]
        self.assertEqual((recent["new_reviews"], recent["pending"], recent["reasons"]), (3, 0, []))
        self.assertFalse(data["telemetry"]["partial"])

    def test_a_lane_that_ends_on_skipped_batches_keeps_the_long_wait(self):
        # Fewer than five failed batches in a row do not stop the lane, but when
        # they are its last ones Gemini was still failing as the lane ended: a
        # second pass a minute later would fail again, and those articles would
        # wait 6 h for the next slot.
        for mode, batches in (("last_skipped", ["r1", "r2", "r3", "r3"]),
                              ("tail_outage", ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r4", "r5", "r6", "r7"])):
            with self.subTest(mode=mode):
                data = self.lanes(mode)
                self.assertEqual(data["batches"], [[key] for key in batches])
                self.assertEqual(data["waits"], [900])
                self.assertEqual(data["telemetry"]["lanes"]["recent"]["pending"], 0,
                                 "the second pass after the long wait reviews them")

    def test_an_outage_that_stops_the_lane_after_earlier_reviews_keeps_the_long_wait(self):
        data = self.lanes("late_outage")
        self.assertEqual(data["batches"][:6], [["r%d" % n] for n in range(1, 7)], "r7 is never tried in the first pass")
        self.assertEqual(data["waits"], [900])
        self.assertEqual(data["batches"][6:], [["r%d" % n] for n in range(2, 8)])
        recent = data["telemetry"]["lanes"]["recent"]
        self.assertEqual((recent["new_reviews"], recent["pending"]), (7, 0))

    def test_after_an_outage_the_recovered_gemini_reviews_recent_articles_first(self):
        # 5 November 2026, 23:11 UTC: recent 0 reviewed, then backlog 64 reviewed
        # on the recovered Gemini while 2,616 recent articles waited.
        data = self.lanes("outage")
        self.assertEqual(data["sent"], ["recent"] * 7 + ["backlog"] * 2 + ["maintenance"])
        self.assertEqual(data["waits"], [900], "one wait, before the second pass")
        lanes = data["telemetry"]["lanes"]
        self.assertEqual((lanes["recent"]["new_reviews"], lanes["recent"]["pending"]), (7, 0))
        self.assertEqual((lanes["backlog"]["new_reviews"], lanes["backlog"]["pending"]), (2, 0))

    def test_older_lanes_do_not_start_while_an_outage_holds_recent_articles_back(self):
        data = self.lanes("long_outage")
        self.assertEqual(data["sent"], [])
        self.assertFalse([batch for batch in data["batches"] if not batch[0].startswith("r")])
        self.assertEqual(len(data["batches"]), 10, "two passes of five failed batches, and no third")
        lanes = data["telemetry"]["lanes"]
        self.assertEqual(lanes["recent"]["pending"], 7)
        self.assertEqual(lanes["recent"]["reasons"], ["transient_error"])
        for lane, waiting in (("backlog", 2), ("maintenance", 1)):
            self.assertEqual(lanes[lane]["pending"], waiting)
            self.assertEqual(lanes[lane]["reasons"], ["transient_error"])

    def test_the_deadline_publishes_what_the_selection_reviewed(self):
        data = self.lanes("deadline")
        self.assertEqual(data["sent"], ["recent"], "r2's request would start after 200 min")
        self.assertEqual(data["retained"], ["r1"])
        self.assertEqual(data["complete"], [True, False, False])
        self.assertEqual(data["telemetry"]["lanes"]["recent"]["reasons"], ["selection_deadline"])
        self.assertEqual(data["waits"], [])

    def test_no_second_pass_when_the_wait_would_run_past_the_deadline(self):
        data = self.lanes("late")
        self.assertEqual(data["waits"], [])
        self.assertEqual(len(data["batches"]), 5)
        self.assertEqual(data["telemetry"]["lanes"]["backlog"]["reasons"], ["transient_error"])

    def test_a_healthy_run_waits_for_nothing(self):
        self.assertEqual(self.lanes("mixed")["waits"], [])

    def test_a_lane_stopped_by_the_budget_gets_no_second_pass(self):
        self.assertEqual(self.lanes("budget")["waits"], [])

    def test_cached_retained_and_rejected_decisions_do_not_count_as_new_ai_reviews(self):
        data = self.lanes("cached")
        recent = data["telemetry"]["lanes"]["recent"]
        self.assertEqual((recent["candidates"], recent["reviewed"], recent["cached"], recent["new_reviews"]), (3, 2, 2, 0))
        self.assertEqual((recent["retained"], recent["rejected"], recent["pending"]), (1, 1, 1))
        self.assertEqual(data["background"], ["r-reject"])
        self.assertEqual(data["sent"], [])

    def test_maintenance_refreshes_only_unstructured_cached_verdicts(self):
        data=self.lanes("maintenance_cache")
        self.assertEqual(data["batches"], [["m1"]])
        self.assertEqual(data["sent"], ["maintenance"])
        lane=data["telemetry"]["lanes"]["maintenance"]
        self.assertEqual((lane["cached"],lane["new_reviews"],lane["pending"]), (1,1,0))

    def test_translated_fingerprints_remain_reviewed_and_do_not_recount_or_spend_again(self):
        data = self.lanes("repeat")
        self.assertEqual(data["complete"], [True])
        self.assertEqual(data["sent"], ["recent"])
        recent = data["telemetry"]["lanes"]["recent"]
        self.assertEqual((recent["candidates"], recent["reviewed"], recent["new_reviews"]), (1, 1, 1))
        self.assertEqual(data["telemetry"]["lanes"]["backlog"]["candidates"], 0)
        self.assertEqual(data["telemetry"]["lanes"]["backlog"]["status"], "complete")



if __name__ == "__main__":
    unittest.main()
