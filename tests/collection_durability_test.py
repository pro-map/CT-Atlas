"""Durability of the scheduled collection: the committed AI selection cache
stays small (decisions unused for 21 days are dropped, the file is written
compact), every events.json writer produces the same bytes, Google News
failures end a wave early instead of running into the step timeout, the
collection deadline keeps what the searches fetched before it, and one
temporary Gemini error no longer abandons the rest of a selection lane."""
import importlib.util
import itertools
import json
import os
import subprocess
import tempfile
import time
import unittest
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import daily_pipeline

spec = importlib.util.spec_from_file_location("collector", "collector.py")
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)

NOW = datetime(2026, 11, 4, 12, 0, tzinfo=timezone.utc)


def item(days_ago, **extra):
    return {"version": collector.AI_SELECTION_VERSION,
            "reviewed_at": (NOW - timedelta(days=days_ago)).isoformat(),
            "result": {"event_id": "x", "relevance_score": 0}, **extra}


class SelectionCacheTests(unittest.TestCase):
    def test_decisions_unused_for_three_weeks_are_dropped(self):
        cache = {"items": {
            "recent": item(3),
            "old": item(30),
            "old-but-seen": item(30, last_seen_at=(NOW - timedelta(days=1)).isoformat()),
            "old-archive-review": item(40, article={"url": "https://x/1"}),
            "old-queued": item(40),
        }}
        removed = collector.prune_selection_cache(cache, now=NOW, days=21, keep={"old-queued"})
        self.assertEqual(removed, 1)
        self.assertEqual(set(cache["items"]), {"recent", "old-but-seen", "old-archive-review", "old-queued"})

    def test_old_off_topic_verdicts_keep_only_what_rejects_them_again(self):
        full = {"event_id": "e1", "relevance_score": 0, "is_current_ct_event": False,
                "english_title": "Yacht sale", "reason": "Not CT", "english_summary": "long text"}
        cache = {"items": {
            "old-zero": item(5, result=dict(full)),
            "new-zero": item(1, result=dict(full)),
            "old-kept": item(5, result={**full, "relevance_score": 40}),
        }}
        self.assertEqual(collector.slim_off_topic_decisions(cache, now=NOW, days=3), 1)
        self.assertEqual(cache["items"]["old-zero"]["result"],
                         {"event_id": "e1", "relevance_score": 0, "is_current_ct_event": False})
        self.assertIn("reason", cache["items"]["new-zero"]["result"])
        self.assertIn("english_title", cache["items"]["old-kept"]["result"], "archive-bound reviews keep everything")
        event = {"title": "Yacht sale", "summary": "", "categories": ["Attacks"], "category": "Attacks"}
        self.assertFalse(collector.apply_ai_selection(event, cache["items"]["old-zero"]["result"]),
                         "a slim verdict still rejects the candidate")

    def test_zero_days_keeps_everything(self):
        cache = {"items": {"old": item(300)}}
        self.assertEqual(collector.prune_selection_cache(cache, now=NOW, days=0, keep=set()), 0)

    def test_queued_candidates_are_recognised_by_fingerprint(self):
        event = {"title": "Gunmen attack a police post", "summary": "s", "url": "https://x/2",
                 "source_article_fingerprints": ["fp-related"]}
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "queue.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump({"version": 1, "events": [event]}, handle)
            keep = collector.queued_selection_fingerprints(path)
        self.assertIn(collector.selection_fingerprint(event), keep)
        self.assertIn("fp-related", keep)
        self.assertEqual(collector.queued_selection_fingerprints(os.path.join(tmp, "missing.json")), set())

    def test_the_cache_is_written_compact_and_pruned_once_per_run(self):
        saved = (collector.AI_SELECTION_CACHE_FILE, collector._SELECTION_CACHE_PRUNED)
        with tempfile.TemporaryDirectory() as tmp:
            collector.AI_SELECTION_CACHE_FILE = os.path.join(tmp, "cache.json")
            collector._SELECTION_CACHE_PRUNED = False
            try:
                stale = {"version": collector.AI_SELECTION_VERSION, "reviewed_at": "2020-01-01T00:00:00+00:00",
                         "result": {"event_id": "x", "relevance_score": 0}}
                cache = {"items": {"stale": stale}}
                collector.save_selection_cache(cache)
                self.assertNotIn("stale", cache["items"])
                cache["items"]["later"] = dict(stale)
                collector.save_selection_cache(cache)          # not pruned again in the same run
                text = open(collector.AI_SELECTION_CACHE_FILE, encoding="utf-8").read()
            finally:
                collector.AI_SELECTION_CACHE_FILE, collector._SELECTION_CACHE_PRUNED = saved
        self.assertIn('"later"', text)
        self.assertNotIn("\n  ", text, "no indentation")
        self.assertTrue(text.endswith("}\n"))


class OneJsonFormatTests(unittest.TestCase):
    def test_every_events_json_writer_produces_the_same_bytes(self):
        data = {"events": [{"id": "a", "title": "Attaque à Kidal"}], "number_of_events": 1}
        spec = importlib.util.spec_from_file_location("finalize_daily_status", "tools/finalize_daily_status.py")
        finalize = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(finalize)
        from pathlib import Path
        with tempfile.TemporaryDirectory() as tmp:
            a, b = os.path.join(tmp, "a.json"), Path(tmp) / "b.json"
            collector.atomic_json_write(a, data)
            finalize.atomic_write(b, data)
            self.assertEqual(open(a, "rb").read(), b.read_bytes())
        source = open("geolocate.py", encoding="utf-8").read()
        self.assertIn('json.dump(data, handle, ensure_ascii=False, indent=2)\n'
                      '            # The same bytes as every other events.json writer.\n'
                      '            handle.write("\\n")', source)


class Response:
    def __init__(self, status, content=b""):
        self.status_code, self.headers, self.content = status, {}, content

    def raise_for_status(self):
        if self.status_code >= 400:
            raise collector.requests.HTTPError(str(self.status_code))


class GoogleNewsTests(unittest.TestCase):
    def setUp(self):
        self.saved = (collector.session, collector.time, collector.COLLECTION_STARTED,
                      collector.SERVER_ERROR_STREAK, dict(collector.QUERY_STATS))
        self.sleeps = []
        collector.time = SimpleNamespace(sleep=self.sleeps.append, monotonic=time.monotonic)
        collector.QUERY_STATS.clear()
        collector.SERVER_ERROR_STREAK = 0

    def tearDown(self):
        (collector.session, collector.time, collector.COLLECTION_STARTED,
         collector.SERVER_ERROR_STREAK, stats) = self.saved
        collector.QUERY_STATS.clear()
        collector.QUERY_STATS.update(stats)

    def answer(self, *statuses):
        replies = list(statuses)
        collector.session = SimpleNamespace(get=lambda url, timeout: Response(replies.pop(0)))

    def test_no_wait_after_the_last_throttled_attempt(self):
        self.answer(429, 429)
        self.assertIsNone(collector._request_google_news_network("https://news.google.com/rss/search?q=x"))
        self.assertEqual(len(self.sleeps), collector.REQUEST_ATTEMPTS - 1)

    def test_a_clear_failure_rate_ends_the_wave_early(self):
        collector.QUERY_STATS.update(successful=44, failed=15)
        self.answer(429, 429)
        with self.assertRaises(RuntimeError) as raised:
            collector._request_google_news_network("https://news.google.com/rss/search?q=x")
        self.assertIn("Too many Google News queries failed", str(raised.exception))

    def test_a_few_early_failures_do_not_end_the_wave(self):
        collector.QUERY_STATS.update(successful=3, failed=5)
        self.answer(429, 429)
        self.assertIsNone(collector._request_google_news_network("https://news.google.com/rss/search?q=x"))

    def test_the_collection_stops_at_its_deadline(self):
        collector.COLLECTION_STARTED = time.monotonic() - (collector.COLLECTION_DEADLINE_MINUTES + 1) * 60
        self.answer(200)
        with self.assertRaises(collector.CollectionDeadline) as raised:
            collector._request_google_news_network("https://news.google.com/rss/search?q=x")
        self.assertIn("deadline", str(raised.exception))
        self.assertIsInstance(raised.exception, collector.GoogleNewsUnavailable)

    def small_wave(self, reply, deadline_after=None, deadline_at=None):
        """_collect_all_once over two of each kind of search, through the real
        phases, request layer and feed parser. Each answered query takes one
        minute; the deadline falls after `deadline_after` multilingual queries,
        or after `deadline_at` queries in all. reply(n) answers the n-th
        request. Returns the records, the requested URLs, the planned queries
        and how many of them are English."""
        requested = []

        def get(url, timeout):
            requested.append(url)
            return reply(len(requested))
        collector.session = SimpleNamespace(get=get)
        collector.COLLECTION_STARTED = 0.0
        collector.time = SimpleNamespace(sleep=self.sleeps.append, monotonic=lambda: 60.0 * (
            collector.QUERY_STATS["successful"] + collector.QUERY_STATS["failed"]))
        collector.QUERY_STATS.clear()
        profiles = [{**profile, "queries": profile["queries"][:3], "sites": profile.get("sites", [])[:1]}
                    for profile in collector.MULTILINGUAL_PROFILES[:2]]
        with ExitStack() as stack:
            stack.enter_context(patch.object(collector, "CORE_SEARCH_QUERIES", {
                name: collector.CORE_SEARCH_QUERIES[name][:2] for name in ("Attacks", "Arrests")}))
            stack.enter_context(patch.object(collector, "OFFICIAL_BROAD_QUERIES", collector.OFFICIAL_BROAD_QUERIES[:2]))
            stack.enter_context(patch.object(collector, "TARGETED_SOURCE_SITES", collector.TARGETED_SOURCE_SITES[:2]))
            stack.enter_context(patch.object(collector, "MULTILINGUAL_PROFILES", profiles))
            planned = collector.planned_collection_query_count()
            english = planned - collector.multilingual_query_count()
            if deadline_after is not None:
                deadline_at = english + deadline_after
            if deadline_at is not None:
                stack.enter_context(patch.object(collector, "COLLECTION_DEADLINE_MINUTES", deadline_at))
            return collector._collect_all_once(3), requested, planned, english

    @staticmethod
    def story(number):
        return Response(200, (
            '<?xml version="1.0"?><rss version="2.0"><channel><title>News</title><item>'
            '<title>Police arrest ISIS suspect - Outlet</title>'
            f'<link>https://news.example/{number}</link>'
            '<pubDate>Thu, 05 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>').encode())

    def test_a_deadline_in_the_multilingual_phase_keeps_every_record_fetched_so_far(self):
        # The multilingual phase holds 976 of the 1,220 queries and runs last (minutes
        # 21 to 81 on 16 November). Reaching the deadline there dropped the whole wave.
        whole, _, _, _ = self.small_wave(self.story)
        cut, requested, planned, _ = self.small_wave(self.story, deadline_after=5)
        self.assertEqual(self.numbers(cut), [n for n in self.numbers(whole) if n <= len(requested)],
                         "every record of every answered query, in order")
        self.assertLess(len(cut), len(whole))
        self.assertLessEqual({None, "official_primary_source_query", "targeted_source_query", "multilingual_discovery"},
                             {row.get("acquisition_channel") for row in cut}, "core, official, targeted and multilingual")
        self.assertEqual(collector.QUERY_STATS["deadline_reached"], 1)
        self.assertEqual(collector.QUERY_STATS["successful"], len(requested), "no search after the deadline")
        self.assertEqual(collector.QUERY_STATS["queries_skipped"], planned - len(requested))
        self.assertGreater(collector.QUERY_STATS["queries_skipped"], 0)

    @staticmethod
    def numbers(rows):
        """The request each record came from (story numbers its links)."""
        return [int(row["url"].rsplit("/", 1)[1]) for row in rows]

    def test_a_deadline_in_the_core_official_or_targeted_searches_keeps_what_they_fetched(self):
        # These phases run before the multilingual one and outside its own catch:
        # there the deadline reaches _collect_all_once, which must end the
        # searches only, not the wave.
        whole, every, planned, english = self.small_wave(self.story)
        self.assertGreater(english, 6, "core, official and targeted searches")
        for answered in range(1, english):
            with self.subTest(answered=answered):
                cut, requested, _, _ = self.small_wave(self.story, deadline_at=answered)
                self.assertEqual(requested, every[:answered], "no search after the deadline, no multilingual one")
                self.assertEqual(self.numbers(cut), [n for n in self.numbers(whole) if n <= answered],
                                 "every record of every answered query, in order")
                self.assertEqual(collector.QUERY_STATS["deadline_reached"], 1)
                self.assertEqual(collector.QUERY_STATS["queries_skipped"], planned - answered)

    def test_a_sample_cut_by_the_deadline_still_faces_the_block_checks(self):
        consent = Response(200, b'<!DOCTYPE html><html><head><title>Before you continue to Google News</title>'
                                b'</head><body><form action="https://consent.google.com/save"></form></body></html>')
        for reply, refusal in ((lambda number: consent, "soft block"),
                               (lambda number: Response(503), "Too many Google News queries failed (")):
            with self.subTest(refusal=refusal):
                with self.assertRaises(collector.GoogleNewsUnavailable) as raised:
                    self.small_wave(reply, deadline_after=5)
                self.assertIn(refusal, str(raised.exception))
                self.assertNotIsInstance(raised.exception, collector.CollectionDeadline)
                self.assertEqual(collector.QUERY_STATS["deadline_reached"], 1)

    def wave(self, *replies):
        # Every planned query of a real wave, through the real feed parser.
        answers = itertools.cycle(replies)
        collector.session = SimpleNamespace(get=lambda url, timeout: Response(200, next(answers)))
        return collector._collect_all_once(3)

    def test_a_consent_page_answering_http_200_counts_as_a_failed_source(self):
        page = (b'<!DOCTYPE html><html><head><title>Before you continue to Google News</title></head>'
                b'<body><form action="https://consent.google.com/save"><button>Accept all</button></form></body></html>')
        with self.assertRaises(collector.GoogleNewsUnavailable) as raised:
            self.wave(page)
        self.assertIn("soft block", str(raised.exception))
        self.assertIn("Too many Google News queries failed", str(raised.exception), "collect_all retries it once")
        self.assertEqual(collector.QUERY_STATS["failed"], 0, "no query looked failed")
        self.assertEqual(collector.QUERY_STATS["empty_feeds"], collector.QUERY_STATS["successful"])

    def test_the_empty_searches_of_a_normal_wave_are_no_block(self):
        # 18 of 60 real queries came back empty on 2026-11-06.
        empty = b'<?xml version="1.0"?><rss version="2.0"><channel><title>News</title></channel></rss>'
        story = (b'<?xml version="1.0"?><rss version="2.0"><channel><title>News</title><item>'
                 b'<title>Police arrest ISIS suspect - Outlet</title><link>https://news.google.com/rss/articles/x</link>'
                 b'<pubDate>Thu, 05 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>')
        self.wave(empty, empty, empty, story, story, story, story, story, story, story)
        self.assertGreater(collector.QUERY_STATS["empty_feeds"], 300)

    def test_no_second_wave_late_in_the_run(self):
        calls = []

        def failing_wave(*args, **kwargs):
            calls.append(1)
            raise RuntimeError("Too many Google News queries failed (99/100).")
        saved_once = collector._collect_all_once
        collector._collect_all_once = failing_wave
        collector.COLLECTION_STARTED = time.monotonic() - 90 * 60
        try:
            with self.assertRaises(RuntimeError):
                collector.collect_all(3)
        finally:
            collector._collect_all_once = saved_once
        self.assertEqual(len(calls), 1)


class DeadlineStatusTests(unittest.TestCase):
    """What the status says of a run whose searches stopped at the deadline."""

    def finalize(self, sidecar):
        spec = importlib.util.spec_from_file_location("finalize_daily_status", "tools/finalize_daily_status.py")
        finalize = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(finalize)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "events.json").write_text(json.dumps({"last_updated": NOW.isoformat(), "events": []}),
                                              encoding="utf-8")
            for command in (["git", "init", "--quiet"], ["git", "config", "user.email", "test@example.test"],
                            ["git", "config", "user.name", "Test"], ["git", "add", "events.json"],
                            ["git", "commit", "--quiet", "-m", "Published snapshot"]):
                subprocess.run(command, cwd=root, check=True, capture_output=True)
            (root / "status.json").write_text(json.dumps(sidecar), encoding="utf-8")
            return finalize.finalize(root / "events.json", collect_outcome="success", geolocate_outcome="success",
                                     started_at=sidecar["run_started_at"], repository=root,
                                     cache_path=root / "cache.json", status_path=root / "status.json",
                                     radnuc_path=root / "radnuc.json")

    @staticmethod
    def finished(**google):
        lanes = {lane: {"candidates": 0, "reviewed": 0, "pending": 0} for lane in ("recent", "backlog", "maintenance")}
        return daily_pipeline.finish_status(daily_pipeline.begin_status(NOW), {"lanes": lanes, "reasons": []},
                                            {"successful": 1100, "failed": 0, **google}, {}, NOW)

    def test_a_run_stopped_at_its_deadline_is_partial_and_degraded_not_failed(self):
        status = self.finished(deadline_reached=1, queries_skipped=120)
        self.assertEqual(status["source"]["status"], "partial")
        self.assertNotIn("failure", status["source"])
        self.assertEqual((status["status"], status["reasons"]), ("partial", ["collection_deadline"]))
        result = self.finalize(status)
        self.assertEqual(result["status"], "partial")
        self.assertIn("collection_deadline", result["reasons"])
        self.assertEqual((result["health"]["state"], result["health"]["reasons"]), ("degraded", ["collection_deadline"]))

    def test_the_deadline_reason_comes_from_the_searches_not_from_an_old_status(self):
        status = self.finished()
        self.assertEqual(status["source"]["status"], "complete")
        status["reasons"].append("collection_deadline")
        result = self.finalize(status)
        self.assertNotIn("collection_deadline", result["reasons"])
        self.assertEqual(result["health"]["state"], "healthy")


class TransientSelectionTests(unittest.TestCase):
    def run_selection(self, failing_batches, limit=None):
        events = [{"id": f"evt-{n}", "title": f"Attack number {n} on a police post", "summary": "s",
                   "url": f"https://outlet.test/{n}", "source": "Outlet", "published": "2026-11-03T10:00:00+00:00",
                   "category": "Attacks", "categories": ["Attacks"], "related_articles": []} for n in range(6)]
        calls = []

        def fake_batch(batch):
            calls.append([item["event_id"] for item in batch])
            if len(calls) in failing_batches:
                raise collector.AISelectionTransientError("Gemini article-selection service unavailable.")
            return [{"event_id": item["event_id"], "relevance_score": 0, "english_title": item["title"]}
                    for item in batch]

        names = ("AI_SELECTION_ENABLED", "AI_SELECTION_CACHE_FILE", "AI_SELECTION_BATCH_SIZE",
                 "process_ai_selection_batch", "persist_background_articles", "_SELECTION_CACHE_PRUNED",
                 "AI_SELECTION_MAX_CONSECUTIVE_TRANSIENT", "time")
        saved = {name: getattr(collector, name) for name in names}
        skipped = []
        collector.selection_batch_skipped = skipped.append
        with tempfile.TemporaryDirectory() as tmp:
            collector.AI_SELECTION_ENABLED = True
            collector.AI_SELECTION_CACHE_FILE = os.path.join(tmp, "cache.json")
            collector.AI_SELECTION_BATCH_SIZE = 2
            collector.process_ai_selection_batch = fake_batch
            collector.persist_background_articles = lambda rejected: None
            collector._SELECTION_CACHE_PRUNED = True
            collector.AI_SELECTION_MAX_CONSECUTIVE_TRANSIENT = limit or saved["AI_SELECTION_MAX_CONSECUTIVE_TRANSIENT"]
            self.pauses = []
            collector.time = SimpleNamespace(sleep=self.pauses.append, monotonic=time.monotonic)
            try:
                result = collector.ai_select_events(events)
                items = json.load(open(collector.AI_SELECTION_CACHE_FILE, encoding="utf-8"))["items"]
            finally:
                for name, value in saved.items():
                    setattr(collector, name, value)
                del collector.selection_batch_skipped
        return result, calls, items, skipped

    def test_one_failed_batch_is_skipped_and_the_lane_goes_on(self):
        result, calls, items, skipped = self.run_selection({1})
        self.assertEqual(len(calls), 3, "the two later batches were still reviewed")
        self.assertEqual(len(items), 4)
        self.assertIsNone(result, "undecided candidates: partial publication, they stay queued")
        self.assertEqual(len(skipped), 1)

    def test_a_short_outage_no_longer_ends_the_lane(self):
        # Two failed batches in a row stopped both runs of 2026-11-05.
        result, calls, items, skipped = self.run_selection({1, 2})
        self.assertEqual(len(calls), 3, "the lane waits and goes on")
        self.assertEqual(len(items), 2)
        pauses = [seconds for seconds in self.pauses if seconds >= collector.AI_SELECTION_TRANSIENT_PAUSE_SECONDS]
        self.assertEqual(pauses, [60, 120], "each failure waits longer")
        self.assertIsNone(result)

    def test_a_long_outage_still_stops_the_lane(self):
        result, calls, items, skipped = self.run_selection({1, 2}, limit=2)
        self.assertEqual(len(calls), 2)
        self.assertIsNone(result)

    def test_temporary_http_errors_are_retried_three_times_not_five(self):
        self.assertEqual(collector.AI_SELECTION_TRANSIENT_ATTEMPTS, 3)
        self.assertEqual(collector.AI_SELECTION_ATTEMPTS, 5, "429s keep their own retries")


class SavedDatabaseTests(unittest.TestCase):
    def test_the_next_save_drops_the_weekly_report_and_keeps_the_24h_brief(self):
        saved = {}
        with patch.object(collector, "atomic_json_write", lambda path, value: saved.update(value)), \
             patch.object(collector, "COLLECTION_STATUS", {"status": "partial"}):
            collector.save_database([], trend_summary={"overview": "kept"})
        self.assertEqual(saved["trend_summary"], {"overview": "kept"})
        self.assertNotIn("weekly_analysis", saved)


if __name__ == "__main__":
    unittest.main()
