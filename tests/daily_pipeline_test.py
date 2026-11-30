"""Daily priority, durable pending evidence and honest provider-source coverage."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import collector
import daily_pipeline as daily

NOW = datetime(2026, 10, 14, 9, 0, tzinfo=timezone.utc)


def article(name, age=1, category="Arrests"):
    return {"id": name, "title": f"Police arrest ISIS suspect {name}", "summary": "Police detained a terrorist suspect.",
            "url": f"https://example.org/{name}", "published": (NOW-timedelta(days=age)).isoformat(),
            "category": category, "categories": [category]}


class DailyPipelineTests(unittest.TestCase):
    def test_publication_not_incident_date_selects_recent_lane(self):
        update = article("update")
        update["incident_date"] = "2024-01-01"
        recent, backlog, _ = daily.partition([update, article("old", 20), article("boundary", 3)], collector, NOW)
        self.assertEqual([row["id"] for row in recent], ["update", "boundary"])
        self.assertEqual([row["id"] for row in backlog], ["old"])

    def test_aged_pending_moves_to_backlog_without_new_search_or_loss(self):
        queued = [article("yesterday", 4)]
        with patch.object(collector, "deduplicate_events", side_effect=lambda rows: rows):
            recent, backlog, _ = daily.prepare([], queued, [], collector, NOW)
        self.assertEqual(recent, [])
        self.assertEqual(backlog, queued)

    def test_stale_daily_result_cannot_restart_cancelled_history(self):
        recent, backlog, dropped = daily.partition([
            article("recent-radnuc", 1, "Radiological/Nuclear"),
            article("old-radnuc", 20, "Radiological/Nuclear"),
            article("expired", 190), {**article("court"), "primary_event_type": "JUDICIAL"}],
            collector, NOW, {"Radiological/Nuclear", "Legal / Judicial"})
        self.assertEqual([row["id"] for row in recent], ["recent-radnuc"])
        self.assertEqual(backlog, [])
        self.assertEqual((dropped["expired"], dropped["retired"], dropped["cancelled_history"]), (1, 1, 1))

    def test_cancelled_history_stops_stale_feed_rows_and_never_touches_the_queue(self):
        disabled = daily.CANCELLED_BACKLOG_CATEGORIES
        queued = [article('queued-old-bio',20,'Biological Terrorism'),
                  article('queued-old-cbrn',20,'CBRN'),
                  article('queued-recent-cbrne',1,'CBRNE')]
        fresh = [article('fresh-old-cbrne',20,'CBRNE'),
                 article('fresh-recent-bio',1,'Biological Terrorism'),
                 article('fresh-old-arrest',20,'Arrests')]
        originals = deepcopy((fresh,queued))
        with patch.object(collector,'deduplicate_events',side_effect=lambda rows:rows):
            recent,backlog,dropped=daily.prepare(fresh,queued,[],collector,NOW,disabled)
        self.assertEqual({row['id'] for row in recent},{'queued-recent-cbrne','fresh-recent-bio'})
        self.assertEqual({row['id'] for row in backlog},{'queued-old-bio','queued-old-cbrn','fresh-old-arrest'})
        self.assertEqual(dropped['cancelled_history'],1)
        self.assertEqual(dropped['from_queue']['cancelled_history'],0)
        self.assertEqual((fresh,queued),originals)

    def test_a_waiting_candidate_past_three_days_is_not_deleted_unreviewed(self):
        # 887 waiting candidates vanished between 14 October and 5 November, 664 of
        # them 3 to 4 days old, among them a Colombian car bomb report. Attacks plus
        # Chemicals and Explosives was dropped while plain Attacks was kept.
        queued = [{**article('car-bomb', 3.1, 'Attacks'), 'categories': ['Attacks', 'Chemicals and Explosives']},
                  article('hezbollah-explosives', 3.5, 'Chemicals and Explosives'),
                  article('plain-attack', 3.1, 'Attacks')]
        with patch.object(collector, 'deduplicate_events', side_effect=lambda rows: rows):
            _, backlog, dropped = daily.prepare([], queued, [], collector, NOW, daily.CANCELLED_BACKLOG_CATEGORIES)
        self.assertEqual({row['id'] for row in backlog}, {'car-bomb', 'hezbollah-explosives', 'plain-attack'})
        self.assertEqual(dropped['from_queue']['cancelled_history'], 0)

    def test_a_stale_feed_row_also_tagged_attacks_is_not_cancelled_history(self):
        both = {**article('attack-and-explosives', 9, 'Attacks'), 'categories': ['Attacks', 'Chemicals and Explosives']}
        _, backlog, dropped = daily.partition([both, article('only-explosives', 9, 'Chemicals and Explosives')],
                                              collector, NOW, daily.CANCELLED_BACKLOG_CATEGORIES)
        self.assertEqual([row['id'] for row in backlog], ['attack-and-explosives'])
        self.assertEqual(dropped['cancelled_history'], 1)

    def test_queue_losses_are_reported_apart_from_feed_rows(self):
        with patch.object(collector, 'deduplicate_events', side_effect=lambda rows: rows):
            _, _, dropped = daily.prepare([article('old-feed-row', 190)], [article('old-queued', 200)], [],
                                          collector, NOW, daily.CANCELLED_BACKLOG_CATEGORIES)
        self.assertEqual(dropped['expired'], 1)
        self.assertEqual(dropped['from_queue']['expired'], 1)

    def test_cancelled_categories_stay_in_recent_daily_collection(self):
        bio = collector.threat_categories.BIO
        self.assertIn(bio, daily.CANCELLED_BACKLOG_CATEGORIES)
        self.assertIn(bio, collector.CORE_SEARCH_QUERIES)
        for profile in collector.MULTILINGUAL_PROFILES:
            self.assertIn(bio, {query["category"] for query in profile["queries"]})
        recent, backlog, dropped = daily.partition(
            [article("recent-bio", 1, bio), article("old-bio", 20, bio)],
            collector, NOW, daily.CANCELLED_BACKLOG_CATEGORIES)
        self.assertEqual([row["id"] for row in recent], ["recent-bio"])
        self.assertEqual(backlog, [])
        self.assertEqual(dropped["cancelled_history"], 1)

    def test_queues_are_clustered_separately_and_cached_original_is_unchanged(self):
        queued = article("queued", 10)
        fresh = [deepcopy(queued), article("new"), article("older", 8)]
        clustered = []
        def cluster(rows):
            clustered.append([row["id"] for row in rows])
            return rows
        with patch.object(collector, "deduplicate_events", side_effect=cluster):
            recent, backlog, _ = daily.prepare(fresh, [queued], [], collector, NOW)
        self.assertEqual(clustered, [["new"], ["older"]])
        self.assertIs(backlog[0], queued)
        self.assertEqual([row["id"] for row in recent], ["new"])

    def test_prepare_leaves_the_feed_rows_to_main_and_skips_an_empty_queue(self):
        # main() has filtered the feed rows already: the second pass removed nothing
        # in four of four runs and cost about a minute.
        reviewed = ({"fingerprint"}, {"https://example.org/link"})
        calls = []
        def exclude(rows, existing, reviewed=None):
            calls.append(([row["id"] for row in rows], reviewed))
            return rows
        with patch.object(collector, "exclude_reviewed_articles", exclude), \
             patch.object(collector, "deduplicate_events", side_effect=lambda rows: rows):
            daily.prepare([article("feed")], [], [], collector, NOW, reviewed=reviewed)
            self.assertEqual(calls, [], "nothing to filter")
            recent, _, _ = daily.prepare([article("feed")], [article("queued")], [], collector, NOW, reviewed=reviewed)
        self.assertEqual(calls, [(["queued"], reviewed)], "the queue only, with the sets main built")
        self.assertEqual([row["id"] for row in recent], ["queued", "feed"])

    def test_one_run_builds_the_reviewed_article_sets_once(self):
        # Built three times per run (main, then twice in prepare): 67 to 122 s.
        clock = datetime.now(timezone.utc)
        def recent(name):
            return {**article(name), "published": (clock - timedelta(days=1)).isoformat()}
        published = {**recent("published"), "ai_selection_complete": True}
        builds, reviewed = [], []
        build = collector.reviewed_article_fingerprints
        def counted(events):
            builds.append(len(events))
            return build(events)
        def select(rows, lane=None):
            reviewed.extend((lane, row["id"]) for row in rows)
            return []
        patches = {
            "load_existing": lambda: [published],
            "load_database_strict": lambda: {"events": [published], "last_updated": "previous"},
            "collect_all": lambda _: [deepcopy(published), recent("new")],
            "reviewed_article_fingerprints": counted, "deduplicate_events": lambda rows: rows,
            "ai_select_events": select, "deduplicate_incremental": lambda old, new: old,
            "prune_old": lambda rows, aged=None: rows, "archive_aged_out_events": lambda rows: None,
            "load_incident_state": lambda: {}, "consolidate_incidents": lambda rows, state: (rows, {}),
            "save_incident_state": lambda *args: None, "generate_24h_trend_summary": lambda rows: {},
            "save_database": lambda *args, **kwargs: None,
            "load_selection_cache": lambda: {"items": {}}, "atomic_json_write": lambda *args: None,
        }
        from contextlib import ExitStack
        with ExitStack() as stack:
            for name, replacement in patches.items():
                stack.enter_context(patch.object(collector, name, replacement))
            stack.enter_context(patch.object(collector.collection_config, "validate_runtime", return_value={}))
            stack.enter_context(patch.object(daily, "load_queue", return_value=[recent("waiting"), deepcopy(published)]))
            stack.enter_context(patch.object(daily, "save_queue"))
            collector.main()
        self.assertEqual(builds, [1])
        self.assertEqual(sorted(row for row in reviewed if row[0] != "maintenance"),
                         [("recent", "new"), ("recent", "waiting")],
                         "the reviewed article is still dropped from the feeds and from the queue")

    def test_original_fingerprint_removes_reviewed_foreign_candidate_only_after_publication(self):
        source = article("foreign")
        fingerprint = collector.selection_fingerprint(source)
        cache = {"items": {fingerprint: {"version": collector.AI_SELECTION_VERSION,
                                       "result": {"english_title": "A different translated title"}}}}
        self.assertEqual(daily.unresolved([source, article("pending")], cache, collector), [article("pending")])

    def test_malformed_queue_is_not_silently_emptied(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/"queue.json"
            path.write_text('{"events": "broken"}')
            with self.assertRaises(ValueError):
                daily.load_queue(path)
            self.assertEqual(path.read_text(), '{"events": "broken"}')

    def test_collector_refuses_the_removed_backfill_commands(self):
        # A temporary folder: were the guard to fail, nothing would land in the repository.
        with tempfile.TemporaryDirectory() as folder:
            result = subprocess.run([sys.executable, str(Path(collector.__file__).resolve()), "backfill"],
                                    cwd=folder, capture_output=True, text=True, timeout=120)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no argument other than 'daily'", result.stderr)

    def test_daily_calls_recent_then_backlog_then_maintenance_and_checkpoints_originals(self):
        existing = [article("legacy", 15)]
        calls, snapshots = [], []
        fresh = [article("old", 9), article("new")]
        def select(rows, lane=None):
            calls.append(lane)
            return []
        patches = {
            "load_existing": lambda: existing,
            "load_database_strict": lambda: {"events": existing, "last_updated": "previous"},
            "collect_all": lambda _: fresh, "deduplicate_events": lambda rows: rows,
            "ai_select_events": select, "deduplicate_incremental": lambda old, new: old,
            "prune_old": lambda rows, aged=None: rows, "archive_aged_out_events": lambda rows: None,
            "load_incident_state": lambda: {}, "consolidate_incidents": lambda rows, state: (rows, {}),
            "save_incident_state": lambda *args: None, "generate_24h_trend_summary": lambda rows: {},
            "save_database": lambda *args, **kwargs: None,
            "load_selection_cache": lambda: {"items": {}}, "atomic_json_write": lambda *args: None,
        }
        from contextlib import ExitStack
        # Relative dates in this test must remain within today's real daily window.
        clock = datetime.now(timezone.utc)
        for row in fresh:
            row["published"] = (clock-timedelta(days=1 if row["id"] == "new" else 9)).isoformat()
        with ExitStack() as stack:
            for name, replacement in patches.items():
                stack.enter_context(patch.object(collector, name, replacement))
            stack.enter_context(patch.object(collector.collection_config, "validate_runtime", return_value={}))
            stack.enter_context(patch.object(daily, "load_queue", return_value=[]))
            stack.enter_context(patch.object(daily, "save_queue", side_effect=lambda rows, *args, **kwargs: snapshots.append(deepcopy(rows))))
            collector.main()
        self.assertEqual(calls, ["recent", "backlog", "maintenance"])
        self.assertEqual([row["id"] for row in snapshots[0]], ["new", "old"])
        self.assertEqual(snapshots[0], snapshots[-1], "Unreviewed rows remain durable.")

    def run_main_with_queue(self, collect_all, select=None, writes=None):
        """collector.main() over one queued article, every provider call stubbed.
        select replaces the AI selection; writes, a list, receives a copy of
        each file main() writes, as (path, data)."""
        waiting = {**article("waiting"), "published": (datetime.now(timezone.utc)-timedelta(days=1)).isoformat()}
        reviewed, published = [], []
        def review(rows, lane=None):
            reviewed.extend((lane, row["id"]) for row in rows)
            return []
        def write(path, data, *args, **kwargs):
            if writes is not None:
                writes.append((path, deepcopy(data)))
        patches = {
            "load_existing": lambda: [],
            "load_database_strict": lambda: {"events": [], "last_updated": "previous"},
            "collect_all": collect_all, "deduplicate_events": lambda rows: rows,
            "ai_select_events": select or review, "deduplicate_incremental": lambda old, new: old,
            "prune_old": lambda rows, aged=None: rows, "archive_aged_out_events": lambda rows: None,
            "load_incident_state": lambda: {}, "consolidate_incidents": lambda rows, state: (rows, {}),
            "save_incident_state": lambda *args: None, "generate_24h_trend_summary": lambda rows: {},
            "save_database": lambda *args, **kwargs: published.append(args),
            "load_selection_cache": lambda: {"items": {}}, "atomic_json_write": write,
        }
        from contextlib import ExitStack
        with ExitStack() as stack:
            for name, replacement in patches.items():
                stack.enter_context(patch.object(collector, name, replacement))
            stack.enter_context(patch.object(collector.collection_config, "validate_runtime", return_value={}))
            stack.enter_context(patch.object(daily, "load_queue", return_value=[waiting]))
            stack.enter_context(patch.object(daily, "save_queue"))
            collector.main()
        return reviewed, published

    def test_a_google_news_block_still_reviews_the_durable_queue(self):
        # Run on a scratch export, this ended with 0 Gemini requests and a queue
        # of 4,228 articles untouched although Gemini was fine.
        def blocked(days):
            raise collector.GoogleNewsUnavailable("Too many Google News queries failed (70/100).")
        reviewed, published = self.run_main_with_queue(blocked)
        self.assertIn(("recent", "waiting"), reviewed)
        self.assertEqual(len(published), 1, "the run publishes what it reviewed")
        source = collector.COLLECTION_STATUS["source"]
        self.assertEqual(source["status"], "failed")
        self.assertEqual(source["failure"], "Too many Google News queries failed (70/100).")
        self.assertIn("source_errors", collector.COLLECTION_STATUS["reasons"])
        self.assertEqual(collector.COLLECTION_STATUS["status"], "partial")

    @staticmethod
    def stopped_at_the_deadline(days):
        collector.QUERY_STATS.update(successful=1100, failed=0, deadline_reached=1, queries_skipped=120)
        return [{**article("fetched"), "published": (datetime.now(timezone.utc)-timedelta(days=1)).isoformat()}]

    def test_a_collection_stopped_at_its_deadline_reviews_and_publishes_what_it_fetched(self):
        # Reaching the deadline used to drop every article the run had fetched.
        self.addCleanup(collector.QUERY_STATS.clear)
        reviewed, published = self.run_main_with_queue(self.stopped_at_the_deadline)
        self.assertIn(("recent", "fetched"), reviewed)
        self.assertIn(("recent", "waiting"), reviewed)
        self.assertEqual(len(published), 1)
        source = collector.COLLECTION_STATUS["source"]
        self.assertEqual(source["status"], "partial")
        self.assertNotIn("failure", source)
        self.assertEqual(source["google"]["queries_skipped"], 120)
        self.assertIn("collection_deadline", collector.COLLECTION_STATUS["reasons"])
        self.assertEqual(collector.COLLECTION_STATUS["status"], "partial")

    def test_a_run_paused_after_the_deadline_has_already_reported_a_partial_source(self):
        # A selection that pauses (exit 75) leaves the status main() wrote before
        # it. Without a source status there, finalize takes 0 errors for complete.
        self.addCleanup(collector.QUERY_STATS.clear)
        writes = []
        with self.assertRaises(SystemExit) as paused:
            self.run_main_with_queue(self.stopped_at_the_deadline, select=lambda rows, lane=None: None, writes=writes)
        self.assertEqual(paused.exception.code, 75)
        status = [data for path, data in writes if path == daily.STATUS_FILE][-1]
        self.assertEqual(status["source"]["status"], "partial")
        self.assertEqual(status["source"]["google"]["deadline_reached"], 1)
        self.assertNotIn("failure", status["source"])

    def test_any_other_collection_crash_still_fails_the_run(self):
        def broken(days):
            raise ValueError("a bug, not a block")
        with self.assertRaises(ValueError):
            self.run_main_with_queue(broken)
        self.assertEqual(collector.COLLECTION_STATUS["status"], "failed")

    def test_gdelt_rate_limit_is_visible_independently_of_google(self):
        collector.GDELT_STATS.clear()
        response = SimpleNamespace(status_code=429)
        with patch.object(collector.requests, "get", return_value=response), patch.object(collector.time, "sleep"):
            self.assertEqual(collector.fetch_gdelt_doc_articles("terrorism", days=3), [])
        telemetry = {"lanes": {"recent": {"candidates": 0, "reviewed": 0, "pending": 0},
                                 "backlog": {"candidates": 0, "reviewed": 0, "pending": 0}}, "reasons": []}
        status = daily.finish_status(daily.begin_status(NOW), telemetry, {}, collector.GDELT_STATS, NOW)
        self.assertEqual(status["status"], "partial")
        self.assertEqual(status["source"]["errors"], 1)
        self.assertEqual(status["source"]["gdelt"]["rate_limited"], 1)
        collector.GDELT_STATS.clear()

    def test_maintenance_pending_has_its_own_reason(self):
        status = daily.finish_status(daily.begin_status(NOW), {
            "lanes": {"recent": {"pending": 0}, "backlog": {"pending": 0},
                      "maintenance": {"pending": 1}}, "reasons": []}, {}, {}, NOW)
        self.assertIn("maintenance_pending", status["reasons"])
        self.assertNotIn("backlog_pending", status["reasons"])

    def test_successful_split_subbatch_is_checkpointed_before_later_quota_error(self):
        rows = [article("left"), article("right")]
        cache = {"items": {}}
        def call(batch):
            if len(batch) == 2:
                raise collector.AISelectionIncompleteError("split")
            if batch[0]["event_id"] == "right":
                raise collector.AISelectionQuotaError("quota")
            return [{"event_id": "left", "relevance_score": 0, "is_current_ct_event": False,
                     "primary_event_type": "OTHER_CT", "categories": []}]
        with patch.object(collector, "load_selection_cache", return_value=cache), \
             patch.object(collector, "save_selection_cache"), \
             patch.object(collector, "call_ai_selection_batch", side_effect=call):
            self.assertIsNone(collector.ai_select_events(rows))
        self.assertIn(collector.selection_fingerprint(rows[0]), cache["items"])
        self.assertNotIn(collector.selection_fingerprint(rows[1]), cache["items"])
        self.assertIsNone(collector.AI_SELECTION_PARTIAL_CHECKPOINT)


if __name__ == "__main__":
    unittest.main()
