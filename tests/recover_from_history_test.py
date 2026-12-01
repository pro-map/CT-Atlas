"""Tests for tools/recover_from_history.py's classification: only events
that left the map for no editorial reason, or that today's Gemini selection
still finds relevant, may reach the archive, and only once."""
import ast
import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location("recover_from_history", "tools/recover_from_history.py")
recover = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recover)

LEFT = datetime(2026, 9, 2, 12, tzinfo=timezone.utc)


def event(published, score=80):
    return {"title": "Some event", "published": published, "ai_relevance_score": score}


class ClassifyTests(unittest.TestCase):
    def test_deliberate_cleanups_are_already_archived(self):
        self.assertEqual(
            recover.classify(event("2026-09-01T00:00:00+00:00"),
                             "2026-09-29 Retroactive cleanup: remove non-operational events", LEFT, None),
            ("deliberate_cleanup", None),
        )

    def test_the_current_selections_score_decides_when_it_exists(self):
        self.assertEqual(recover.classify(event("2026-08-30T00:00:00+00:00"), "x", LEFT, 35), ("rereviewed", 35))
        self.assertEqual(recover.classify(event("2026-08-30T00:00:00+00:00"), "x", LEFT, 0), ("rereviewed", None))

    def test_events_that_aged_out_keep_their_map_score(self):
        self.assertEqual(recover.classify(event("2026-03-01T00:00:00+00:00", 90), "x", LEFT, None),
                         ("retention_prune", 90))

    def test_anything_else_waits_for_a_review(self):
        self.assertEqual(recover.classify(event("2026-08-30T00:00:00+00:00", 90), "x", LEFT, None), ("unknown", None))
        self.assertEqual(recover.classify(event("2026-03-01T00:00:00+00:00", None), "x", LEFT, None),
                         ("retention_prune", None))

    def test_a_removal_is_judged_by_the_retention_of_the_version_that_made_it(self):
        # The cut from 180 to 120 days: a version pruned at 120 removes 130-day-old events
        # for their age, while a 180-day version removed them for another reason.
        left = datetime(2027, 1, 10, 6, tzinfo=timezone.utc)
        aged = event((left - timedelta(days=130)).isoformat(), 85)
        self.assertEqual(recover.classify(aged, "x", left, None, 120), ("retention_prune", 85))
        self.assertEqual(recover.classify(aged, "x", left, None, 180), ("unknown", None))
        self.assertEqual(recover.classify(aged, "x", left, None), ("unknown", None))
        # The slack: a prune runs on the collector's schedule, not at midnight.
        self.assertEqual(recover.classify(event((left - timedelta(days=119)).isoformat(), 85), "x", left, None, 120),
                         ("retention_prune", 85))
        self.assertEqual(recover.classify(event((left - timedelta(days=117)).isoformat(), 85), "x", left, None, 120),
                         ("unknown", None))

    def test_the_retention_comes_from_the_version(self):
        self.assertEqual(recover.retention_of({"retention_days": 120, "events": []}), 120)
        self.assertEqual(recover.retention_of({"retention_days": 90}), 90)
        # A version that does not state it, or states nonsense: the longest retention used.
        for version in ({"events": []}, {"retention_days": True}, {"retention_days": "120"},
                        {"retention_days": 0}, None):
            with self.subTest(version=version):
                self.assertEqual(recover.retention_of(version), recover.DEFAULT_RETENTION_DAYS)
        self.assertEqual(recover.DEFAULT_RETENTION_DAYS, 180)


class HistoryLayoutTests(unittest.TestCase):
    """The scan reads every version, before and after the database moved to data/events/."""

    def test_both_layouts_are_scanned(self):
        import contextlib
        import io
        import os
        import shutil
        import subprocess
        import tempfile
        from pathlib import Path
        from unittest import mock
        store = recover.events_store

        def item(key, published):
            return {"id": key, "url": f"https://news.test/{key}", "title": key, "published": published}

        def save(*events, retention=180):
            (root / "events.json").write_bytes(store.canonical(
                {"retention_days": retention, "number_of_events": len(events), "events": list(events)}))

        def git(*args):
            subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)

        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, {"GITHUB_ACTIONS": ""}), \
                contextlib.redirect_stdout(io.StringIO()):
            root = Path(folder)
            git("init", "--quiet", "--initial-branch=main")
            git("config", "user.email", "test@example.test")
            git("config", "user.name", "Test")
            shutil.copyfile(Path(recover.ROOT) / ".gitattributes", root / ".gitattributes")
            a, b, c = item("a", "2026-11-02T00:00:00Z"), item("b", "2026-10-01T00:00:00Z"), item("c", "2026-11-05T00:00:00Z")
            save(a, b)
            git("add", "-A")
            git("commit", "-q", "-m", "Legacy")
            save(a)
            git("add", "-A")
            git("commit", "-q", "-m", "Legacy removal of b")
            for direction in ("expand", "contract"):
                git("commit", "-q", "-m", store.migrate(root, direction)["message"])
            save(c, retention=120)
            with mock.patch.dict(os.environ, {"ALLOW_SHRINK": "1"}):
                store.stage(root)
            git("commit", "-q", "-m", "Store removal of a")
            with mock.patch.object(recover, "ROOT", root):
                leads, _ = recover.scan_history(lambda url: url)
        self.assertEqual(set(leads), {a["url"], b["url"], c["url"]})
        self.assertIn("Legacy removal of b", leads[b["url"]]["removed_by"])
        self.assertIn("Store removal of a", leads[a["url"]]["removed_by"])
        self.assertIsNone(leads[c["url"]]["removed_by"])
        # Each removal carries the retention of the version that made it.
        self.assertEqual(leads[b["url"]]["retention_days"], 180)
        self.assertEqual(leads[a["url"]]["retention_days"], 120)
        self.assertIsNone(leads[c["url"]]["retention_days"])


REMOVED_AT = "2026-11-30T06:17:00+00:00"
OLD, RECENT = "2026-07-01T00:00:00+00:00", "2026-11-20T00:00:00+00:00"
JUDICIAL = {"category": "Legal / Judicial", "categories": ["Legal / Judicial"], "primary_event_type": "JUDICIAL"}
# Every lead event of the stubbed history, with how its last version differs
# from former()'s defaults (published recently, score 70, removed on REMOVED_AT
# from a version pruned at 120 days).
LEADS = {
    # Already archived, each through another file the sync reads.
    "https://aged.test/a?utm_source=rss": {"published": OLD, "score": 80},  # an aged-out month, spelt differently
    # Aged out in October 2026, archived without its reports.
    "https://aged.test/october": {"published": OLD, "id": "oct-1", "incident_id": "inc-oct", "country": "Iraq"},
    "https://aged.test/merged": {},  # a related article of an archived event
    # Archived by a cleanup on 29 September, put back on the map and gone again on
    # 30 November without a copy: it keeps the verdict the archive holds.
    "https://old.test/cleanup": {"removed_by": f"{REMOVED_AT} Consolidate duplicate incidents"},
    "https://old.test/recovered": {"published": OLD, "score": 90},  # an earlier recovery
    "https://old.test/reviewed": {"score": None},  # the review of an earlier recovery
    # A retired Judicial record, kept in the retired evidence: skipped, whatever the archive holds.
    "https://old.test/judicial": {**JUDICIAL, "removed_by": "2026-10-14T08:58:52+00:00 Retire Judicial records"},
    # Not archived: classified as before.
    "https://new.test/aged": {"published": OLD, "score": 85},  # retention_prune
    "https://new.test/rereviewed": {"score": 90},  # rereviewed: 35 in a later selection cache
    "https://new.test/unknown": {},  # unknown
    "https://old.test/queued": {},  # waits in a pending-review file, which is not the archive
    # An arrest merged into the Judicial record, so kept only inside the retired evidence: unknown.
    "https://news.test/arrest": {"published": "2026-09-30T00:00:00+00:00", "score": 85, "category": "Arrests",
                                 "categories": ["Arrests", "Weapons"], "primary_event_type": "ARREST",
                                 "removed_by": "2026-10-05T06:17:00+00:00 Consolidate duplicate incidents"},
    "https://map.test/live": {"removed_by": None},  # still on the map
}
# Related articles of the stubbed history: link -> the event that last held it.
RELATED = {
    "https://live.test/dropped-before": "https://map.test/live",  # recovered by an earlier run
    "https://live.test/dropped-new": "https://map.test/live",
    "https://map.test/live-report": "https://map.test/live",  # still on the map
    "https://aged.test/a-report": "https://aged.test/a",  # archived inside its event
    "https://aged.test/october-report": "https://aged.test/october",  # its event was archived without it
    "https://new.test/aged-report": "https://new.test/aged",  # travels inside its recovered event
    "https://new.test/unknown-report": "https://new.test/unknown",  # its event waits for a review
    "https://old.test/judicial-report": "https://old.test/judicial",  # left out with its retired record
}
# The links in the files the sync reads as former map events (not the retired evidence).
ARCHIVED = {
    "https://aged.test/a", "https://aged.test/merged", "https://aged.test/a-report", "https://aged.test/october",
    "https://old.test/cleanup", "https://old.test/recovered", "https://old.test/reviewed",
    "https://live.test/dropped-before",
}


def former(url, published=RECENT, score=70, removed_by=f"{REMOVED_AT} Update CT database", retention=120, **fields):
    """A lead event as scan_history returns it: its last version and the commit that removed it."""
    event = {field: None for field in recover.EVENT_FIELDS} | {
        "url": url, "title": f"Event at {url}", "published": published, "ai_relevance_score": score,
        "related_articles": []} | fields
    return {"event": event, "removed_by": removed_by, "retention_days": retention if removed_by else None}


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def load_sync():
    sync_spec = importlib.util.spec_from_file_location("sync_background_corpus", "tools/sync_background_corpus.py")
    sync = importlib.util.module_from_spec(sync_spec)
    sync_spec.loader.exec_module(sync)
    return sync


class PinnedClock(datetime):
    """The tool's clock, pinned: the runs of one test share a day, even across midnight UTC."""

    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 12, 1, 18, tzinfo=timezone.utc).astimezone(tz)


class ArchivedLinkTests(unittest.TestCase):
    """What the archive already holds is skipped, and so is a retired Judicial
    record. The sync files a link by its most recent file, so a second copy
    would not only cost bytes: it could replace the verdict the archive holds.
    The history scan is stubbed."""

    @classmethod
    def setUpClass(cls):
        cls.collector = recover.load_collector()

    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        write(self.root / "events.json", {"retention_days": 120, "events": [{
            "id": "live-1", "incident_id": "inc-live", "url": "https://map.test/live", "title": "Live event",
            "category": "Attacks", "categories": ["Attacks"], "country": "Mali", "region": "Africa",
            "related_articles": [{"url": "https://map.test/live-report", "title": "Still on the map"}],
        }]})
        archive = self.root / "archive"
        write(archive / "removed-events-aged-out-202612.json", {"removed_at": "2026-12-01T11:52:56+00:00", "events": [
            {"url": "https://Aged.test/a/", "title": "Aged out", "related_articles": [
                {"url": "https://aged.test/merged", "title": "Merged into it"},
                {"url": "https://aged.test/a-report", "title": "Another outlet"}]}]})
        write(archive / "removed-events-aged-out-202610.json", {"removed_at": "2026-10-31T16:21:29+00:00", "events": [
            {"url": "https://aged.test/october", "title": "Aged out in October"}]})
        write(archive / "removed-events-20260929-085233.json", {"removed_at": "2026-09-29T08:52:33+00:00", "events": [
            {"url": "https://old.test/cleanup", "title": "Cleanup", "_cleanup_reason": "keyword: opinion"}]})
        write(archive / "removed-events-judicial-retired-20261014.json", {
            "reason": "retired Judicial collection; preserved evidence outside the active map/database",
            "events": [{"url": "https://old.test/judicial", "title": "Court case", **JUDICIAL, "related_articles": [
                {"url": "https://news.test/arrest", "title": "Arrested"},
                {"url": "https://old.test/judicial-report", "title": "Another outlet"}]}]})
        write(archive / "recovered-events-20261002.json", {
            "created_at": "2026-10-02T09:55:08+00:00",
            "events": [{"url": "https://old.test/recovered", "title": "Recovered", "_recovery_reason": "retention_prune"}],
            "related_articles": [{"article": {"url": "https://live.test/dropped-before", "title": "Dropped"},
                                  "parent": {"id": "live-1"}}]})
        write(archive / "recovered-events-reviewed-20261003.json", {"created_at": "2026-10-03T09:04:48+00:00", "events": [
            {"url": "https://old.test/reviewed", "title": "Reviewed", "_recovery_reason": "pending_review"}]})
        write(archive / "recovery-pending-review-20261002.json", {"events": [{"url": "https://old.test/queued"}]})

    @staticmethod
    def history(canonical_url):
        leads = {canonical_url(url): former(url, **fields) for url, fields in LEADS.items()}
        related = {}
        for url, parent in RELATED.items():
            article = {"url": url, "title": f"Report {url}"}
            # The last version of the event that last held it carries it (for the
            # live event, the map's copy is what the tool reads).
            leads[canonical_url(parent)]["event"]["related_articles"].append(article)
            related[canonical_url(url)] = {"article": article, "parent_url": canonical_url(parent),
                                           "removed_by": f"{REMOVED_AT} x"}
        return leads, related

    def later_scores(self, fingerprints):
        cached = {self.collector.selection_fingerprint(former("https://new.test/rereviewed")["event"]): 35}
        return {fingerprint: score for fingerprint, score in cached.items() if fingerprint in fingerprints}

    def run_tool(self, *args):
        output = io.StringIO()
        with mock.patch.object(recover, "ROOT", self.root), \
                mock.patch.object(recover, "datetime", PinnedClock), \
                mock.patch.object(recover, "load_collector", return_value=self.collector), \
                mock.patch.object(recover, "scan_history", self.history), \
                mock.patch.object(recover, "later_selection_scores", self.later_scores), \
                contextlib.redirect_stdout(output):
            self.assertEqual(recover.main(list(args)), 0)
        return output.getvalue()

    def run_and_read(self):
        """The report and the two files the run wrote."""
        report = self.run_tool()
        names = re.search(r"Wrote archive/(\S+) and archive/(\S+)", report).groups()
        return (report, *(json.loads((self.root / "archive" / name).read_text(encoding="utf-8")) for name in names))

    @staticmethod
    def reasons(report):
        return ast.literal_eval(re.search(r"Removed events by reason: (\{.*\})", report)[1])

    def test_the_archive_is_read_like_the_syncs_former_events(self):
        self.assertEqual([Path(path).name for path in recover.archive_files(self.root)], [
            "removed-events-20260929-085233.json", "removed-events-aged-out-202610.json",
            "removed-events-aged-out-202612.json", "recovered-events-20261002.json",
            "recovered-events-reviewed-20261003.json"])
        # The sync's globs are inline (collect_articles): a change there must reach archive_files.
        source = (Path(recover.ROOT) / "tools" / "sync_background_corpus.py").read_text(encoding="utf-8")
        for pattern in ('"removed-events-*.json"', '"recovered-events-*.json"'):
            self.assertIn(pattern, source)
        # So must its selection: former_event_files leaves out the retired Judicial evidence.
        sync = load_sync()
        archive = self.root / "archive"
        found = [str(path) for pattern in ("removed-events-*.json", "recovered-events-*.json")
                 for path in sorted(archive.glob(pattern))]
        self.assertEqual(sorted(Path(path).name for path, _ in sync.former_event_files(found)),
                         sorted(Path(path).name for path in recover.archive_files(self.root)))
        for name, data in (("removed-events-judicial-retired-20261014.json", {}),
                           ("removed-events-20261014-000000.json", {"reason": "Retired Judicial collection, copied"}),
                           ("removed-events-aged-out-202612.json", {"reason": "Aged out of the map's retention"})):
            with self.subTest(name=name):
                self.assertEqual(recover.retired_evidence(archive / name, data),
                                 sync.offline_retirement_archive(archive / name, data))

    def test_events_their_related_articles_and_recovered_related_articles_count(self):
        links = recover.archived_links(recover.archive_files(self.root), self.collector.canonical_url)
        self.assertEqual(links, ARCHIVED)

    def test_an_unreadable_archive_file_is_skipped_with_a_note(self):
        archive = self.root / "archive"
        (archive / "removed-events-20261004-000000.json").write_text("{not json", encoding="utf-8")
        write(archive / "recovered-events-20261005.json", ["not", "an", "object"])
        write(archive / "removed-events-20261006-000000.json", {
            "events": ["text", {"url": 42}, {"url": ""}, {"url": "https://ok.test/x", "related_articles": "none"},
                       {"related_articles": [None, {"url": None}, {"url": "https://ok.test/y"}]}],
            "related_articles": [None, {"article": "text"}, {"article": {"url": "https://ok.test/z"}}]})
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            links = recover.archived_links(recover.archive_files(self.root), self.collector.canonical_url)
        self.assertEqual(links, ARCHIVED | {"https://ok.test/x", "https://ok.test/y", "https://ok.test/z"})
        for name in ("removed-events-20261004-000000.json", "recovered-events-20261005.json"):
            self.assertIn(f"Skipped unreadable archive file {name}", output.getvalue())
        # A whole run goes on with the files it can read.
        report = self.run_tool("--dry-run")
        self.assertIn("Skipped unreadable archive file removed-events-20261004-000000.json", report)
        self.assertEqual(self.reasons(report)["already_archived"], 6)

    def test_what_the_archive_holds_is_not_recovered_again(self):
        report, recovered, pending = self.run_and_read()
        self.assertEqual(self.reasons(report), {"already_archived": 6, "retired_judicial": 1, "retention_prune": 1,
                                                "rereviewed": 1, "unknown": 3})
        self.assertIn("Already archived, skipped: 6 events, 2 related articles", report)
        self.assertIn("Recovered: 2 events (with their related articles), 1 related articles of events still on "
                      "the map, 1 of events already archived; pending review: 3", report)
        self.assertIn("Related articles left out (parent neither live, recovered nor archived): 2, of which 1 of "
                      "retired Judicial records", report)
        self.assertEqual({(event["url"], event["_recovery_reason"], event["ai_relevance_score"])
                          for event in recovered["events"]},
                         {("https://new.test/aged", "retention_prune", 85), ("https://new.test/rereviewed", "rereviewed", 35)})
        self.assertEqual([item["article"]["url"] for item in recovered["related_articles"]],
                         ["https://live.test/dropped-new", "https://aged.test/october-report"])
        self.assertEqual(recovered["related_articles"][0], {
            "article": {"url": "https://live.test/dropped-new", "title": "Report https://live.test/dropped-new"},
            "parent": {"id": "live-1", "incident_id": "inc-live", "category": "Attacks", "categories": ["Attacks"],
                       "actor_group": None, "primary_event_type": None, "country": "Mali", "region": "Africa"}})
        self.assertEqual({event["url"] for event in pending["events"]},
                         {"https://new.test/unknown", "https://old.test/queued", "https://news.test/arrest"})

    def test_reports_that_left_with_an_archived_event_are_kept_beside_it(self):
        # The October aged-out file kept no related articles. A second copy of the event used to carry
        # its report; the report is now kept alone, with the event's context from its last version.
        _, recovered, _ = self.run_and_read()
        self.assertNotIn("https://aged.test/october", {event["url"] for event in recovered["events"]})
        self.assertIn({
            "article": {"url": "https://aged.test/october-report", "title": "Report https://aged.test/october-report"},
            "parent": {"id": "oct-1", "incident_id": "inc-oct", "category": None, "categories": None,
                       "actor_group": None, "primary_event_type": None, "country": "Iraq", "region": None},
        }, recovered["related_articles"])

    def test_a_retired_judicial_record_is_skipped_but_its_evidence_is_not_the_archive(self):
        # The sync files nothing from the retired evidence, whatever the file's name: an operational
        # report kept only inside it is classified like any other, and the retired record never reaches
        # a review that could label it again.
        write(self.root / "archive" / "removed-events-20261014-000000.json", {
            "reason": "Retired Judicial collection, copied", "events": [{"url": "https://news.test/arrest"}]})
        links = recover.archived_links(recover.archive_files(self.root), self.collector.canonical_url)
        self.assertEqual(links, ARCHIVED)
        report, recovered, pending = self.run_and_read()
        self.assertEqual(self.reasons(report)["retired_judicial"], 1)
        self.assertIn("https://news.test/arrest", {event["url"] for event in pending["events"]})
        self.assertNotIn("https://old.test/judicial", {event["url"] for event in pending["events"] + recovered["events"]})

    def test_links_not_archived_are_handled_as_without_an_archive(self):
        _, recovered, pending = self.run_and_read()
        for path in recover.archive_files(self.root):
            os.remove(path)
        _, unarchived, unarchived_pending = self.run_and_read()
        canonical = self.collector.canonical_url
        self.assertEqual(recovered["events"], [event for event in unarchived["events"]
                                               if canonical(event["url"]) not in ARCHIVED])
        self.assertEqual([item for item in recovered["related_articles"] if item["parent"]["id"] == "live-1"],
                         [item for item in unarchived["related_articles"]
                          if canonical(item["article"]["url"]) not in ARCHIVED])
        self.assertEqual(pending["events"], [event for event in unarchived_pending["events"]
                                             if canonical(event["url"]) not in ARCHIVED])
        # Without the archive, both aged-out events and the earlier recovery are recovered a second time
        # (the October one carrying the report its archived copy lacks), and three archived events go back
        # to the review queue. The retired Judicial record is skipped either way.
        self.assertEqual(len(unarchived["events"]), 5)
        self.assertEqual(len(unarchived_pending["events"]), 6)
        october = next(event for event in unarchived["events"] if event["url"] == "https://aged.test/october")
        self.assertEqual([article["url"] for article in october["related_articles"]], ["https://aged.test/october-report"])

    def test_a_later_run_skips_what_an_earlier_run_recovered(self):
        report, recovered, _ = self.run_and_read()
        name = re.search(r"Wrote archive/(\S+) ", report)[1]
        os.replace(self.root / "archive" / name, self.root / "archive" / "recovered-events-20261101.json")
        report, recovered, _ = self.run_and_read()
        self.assertEqual((recovered["events"], recovered["related_articles"]), ([], []))
        self.assertEqual(self.reasons(report)["already_archived"], 8)
        self.assertIn("Already archived, skipped: 8 events, 5 related articles", report)

    def test_a_second_run_the_same_day_rewrites_its_file_instead_of_emptying_it(self):
        _, first, _ = self.run_and_read()
        report, second, _ = self.run_and_read()
        self.assertIn("Wrote archive/recovered-events-20261201.json ", report)
        self.assertEqual((len(second["events"]), len(second["related_articles"])), (2, 2))
        self.assertEqual((second["events"], second["related_articles"]), (first["events"], first["related_articles"]))
        self.assertEqual(self.reasons(report)["already_archived"], 6)

    def test_a_dry_run_reports_without_writing(self):
        before = sorted(os.listdir(self.root / "archive"))
        report = self.run_tool("--dry-run")
        self.assertEqual(sorted(os.listdir(self.root / "archive")), before)
        self.assertEqual(self.reasons(report)["already_archived"], 6)
        self.assertNotIn("Wrote", report)


if __name__ == "__main__":
    unittest.main()
