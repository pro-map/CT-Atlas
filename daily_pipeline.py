"""Durable, separate daily news queues. This module never calls an AI provider."""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

QUEUE_FILE = "daily_candidate_queue.json"
STATUS_FILE = "daily-collection-status.json"
# Older feed results only in these categories are not queued: their historical
# collection was cancelled on 2026-10-21 and Legal / Judicial is retired. What
# already waits in the durable queue is daily reporting and is always reviewed.
CANCELLED_BACKLOG_CATEGORIES = frozenset({
    "Radiological/Nuclear", "Chemicals and Explosives", "Biological Terrorism",
    "Legal / Judicial", "CBRN", "CBRNE",
})


def load_queue(path=QUEUE_FILE):
    path = Path(path)
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("events"), list):
        raise ValueError("Invalid daily candidate queue; refusing to discard pending articles.")
    if any(not isinstance(item, dict) for item in data["events"]):
        raise ValueError("Invalid pending article in daily candidate queue.")
    return data["events"]


def save_queue(events, write, path=QUEUE_FILE, now=None):
    write(path, {"version": 1, "updated_at": (now or datetime.now(timezone.utc)).isoformat(),
                 "events": events})


def partition(events, engine, now, disabled_history=()):
    """Publication time selects the daily lane, never incident time or outlet location.

    A stopped historical category cannot be restarted by a stale daily RSS result.
    Pending recent articles automatically move to the older queue as they age.
    """
    cutoff = now - timedelta(days=engine.DAILY_LOOKBACK_DAYS)
    retention = now - timedelta(days=engine.RETENTION_DAYS)
    disabled_history = set(disabled_history)
    recent, backlog, seen = [], [], set()
    dropped = {"expired": 0, "retired": 0, "cancelled_history": 0, "duplicates": 0}
    for item in events:
        if engine.out_of_scope_reason(item):
            dropped["retired"] += 1
            continue
        fingerprint = engine.selection_fingerprint(item)
        if fingerprint in seen:
            dropped["duplicates"] += 1
            continue
        seen.add(fingerprint)
        published = engine.event_datetime(item)
        if published and published < retention:
            dropped["expired"] += 1
            continue
        if published and cutoff <= published <= now + timedelta(days=1):
            recent.append(item)
        else:
            categories = item.get("categories") or [item.get("category")]
            if isinstance(categories, str):
                categories = [categories]
            if all(category in disabled_history for category in categories):
                dropped["cancelled_history"] += 1
                continue
            backlog.append(item)
    key = lambda item: engine.event_datetime(item) or datetime.min.replace(tzinfo=timezone.utc)
    recent.sort(key=key, reverse=True)
    backlog.sort(key=key, reverse=True)
    return recent, backlog, dropped


def prepare(fresh, queued, existing, engine, now, disabled_history=(), reviewed=None):
    """Keep queued clusters unchanged so cached partial reviews stay reusable.

    New stories are clustered separately in each lane. Their source fingerprints
    and links prevent feeds from reintroducing copies already held in the
    durable queue, including a copy whose headline or snippet was edited since.

    `fresh` must already be filtered by engine.exclude_reviewed_articles, as
    main() does. The queue is filtered here: it is the only guard for a queued
    article published since. `reviewed` is engine.reviewed_articles(existing)
    when the caller already has it.

    The cancelled-history rule stops stale feed rows from entering the queue. It
    never applies to the queue itself: an article that merely waited there past
    the recent window was lost unreviewed (887 between 14 October and 5 November).
    """
    if queued:
        queued = engine.exclude_reviewed_articles(queued, existing, reviewed=reviewed)
    known = {engine.selection_fingerprint(item) for item in queued}
    for item in queued:
        known.update(item.get("source_article_fingerprints") or [])
    known_urls = engine.article_urls(queued)
    fresh = [item for item in fresh if engine.selection_fingerprint(item) not in known
             and engine.canonical_url(item.get("url") or "") not in known_urls]
    recent, backlog, dropped = partition(fresh, engine, now, disabled_history)
    old_recent, old_backlog, old_dropped = partition(queued, engine, now)
    # Feed rows are noise by the thousand; a queue loss is an article that had
    # been waiting for review, so it is counted on its own.
    dropped["from_queue"] = old_dropped
    return (old_recent + engine.deduplicate_events(recent),
            old_backlog + engine.deduplicate_events(backlog), dropped)


def unresolved(originals, cache, engine):
    """Call only after publication; completed decisions survive failed runs in queue."""
    items = cache.get("items") or {}
    return [item for item in originals if not (
        isinstance(items.get(engine.selection_fingerprint(item)), dict)
        and items[engine.selection_fingerprint(item)].get("version") == engine.AI_SELECTION_VERSION
        and isinstance(items[engine.selection_fingerprint(item)].get("result"), dict))]


def begin_status(now, previous_published=None):
    unknown = {"candidates": None, "reviewed": None, "pending": None, "status": "unknown"}
    return {"schema_version": 2, "status": "running", "run_started_at": now.isoformat(),
            "last_attempt_at": now.isoformat(), "published_at": previous_published,
            "recent": deepcopy(unknown), "backlog": deepcopy(unknown),
            "maintenance": deepcopy(unknown), "source": {}, "reasons": []}


def finish_status(status, telemetry, google, gdelt, now, recent_days=3, source_failure=None):
    result = deepcopy(status)
    lanes = telemetry.get("lanes") or {}
    for lane in ("recent", "backlog", "maintenance"):
        if lane in lanes:
            result[lane] = deepcopy(lanes[lane])
    result["recent"].update(window_start=(now - timedelta(days=recent_days)).isoformat(),
                            window_end=now.isoformat())
    source_errors = int(google.get("failed", 0)) + int(gdelt.get("failed", 0))
    # The searches stopped at their deadline and kept what they had fetched.
    deadline = bool(google.get("deadline_reached"))
    result["source"] = {"google": dict(google), "gdelt": dict(gdelt), "errors": source_errors,
                        "status": "failed" if source_failure else "partial" if source_errors or deadline
                        else "complete"}
    if source_failure:
        result["source"]["failure"] = source_failure
    reasons = list(telemetry.get("reasons") or [])
    for lane in ("recent", "backlog", "maintenance"):
        if result[lane].get("pending", 0):
            reason = f"{lane}_pending"
            if reason not in reasons:
                reasons.append(reason)
    if deadline:
        reasons.append("collection_deadline")
    if source_errors or source_failure:
        reasons.append("source_errors")
    result["reasons"] = list(dict.fromkeys(reasons))
    result["budgets"] = deepcopy(telemetry.get("budgets") or {})
    result["status"] = "partial" if reasons or telemetry.get("partial") else "complete"
    result["last_attempt_at"] = now.isoformat()
    return result
