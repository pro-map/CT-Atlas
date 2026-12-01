"""Regression coverage for large datasets and mirror publication receipts."""
import contextlib
import hashlib
import io
import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import daily_publication_audit as audit
import compact_mirror_json as mirror
import build_events_lite as light
import build_events_map as map_file
import finalize_daily_status as finalizer

POINT = {"primary_event_type": "ATTACK", "is_attack": True, "latitude": 33.3, "longitude": 44.4}


class PublicationAuditTests(unittest.TestCase):
    def setUp(self):
        # No test may read the live site; PublicationGateTests covers this check.
        offline = patch.object(audit, "shrink_problems", return_value=[])
        offline.start()
        self.addCleanup(offline.stop)

    def test_dataset_over_40_mib_is_verified_using_expected_size(self):
        data = {"events": [{"id": "a", "summary": "x" * (40 * 1024 * 1024)}]}
        raw = json.dumps(data).encode()
        with tempfile.TemporaryDirectory() as directory:
            expected = Path(directory) / "manifest.json"
            output = Path(directory) / "receipt.json"
            audit.write(expected, {"files": {"events.json": {
                "sha256_canonical_json": audit.digest(data), "record_count": 1, "size_bytes": len(raw)
            }}})
            with patch.object(audit.urllib.request, "urlopen", return_value=io.BytesIO(raw)):
                self.assertTrue(audit.verify("https://example.test", expected, output, attempts=1)["publication_confirmed"])
            with patch.object(audit.urllib.request, "urlopen", return_value=io.BytesIO(raw + b" ")):
                with self.assertRaises(RuntimeError):
                    audit.verify("https://example.test", expected, output, attempts=1)
            self.assertFalse(audit.read(output)["publication_confirmed"])

    def test_manifest_covers_reconstructed_full_dataset_and_derived_files(self):
        data = {"events": [{"id": "a", "title": "A source", "published": "2026-11-01", "summary": "Example", **POINT}]}
        lite = light.build_lite(data, light.load_excluded())
        mapped = {"events": lite["events"], "recent_events": []}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.json"
            source.write_text(json.dumps(data, indent=2))
            mirror.write_mirror_copy(source, root / "events.json", limit=60, chunk_bytes=50)
            audit.write(root / "events-lite.json", lite)
            audit.write(root / "events-map.json", mapped)
            result = audit.manifest(root, root / "publication-manifest.json")
            self.assertEqual(result["files"]["events.json"]["record_count"], 1)
            self.assertEqual(result["files"]["events.json"]["sha256_canonical_json"], audit.digest(data))
            compact = mirror.compact_json_bytes(source.read_bytes())
            self.assertEqual(result["files"]["events.json"]["size_bytes"], len(compact))
            self.assertEqual(result["files"]["events.json"]["sha256_bytes"], hashlib.sha256(compact).hexdigest())
            self.assertEqual(result["files"]["events-map.json"]["sha256_bytes"],
                             hashlib.sha256((root / "events-map.json").read_bytes()).hexdigest())
            self.assertEqual(set(result["files"]), set(audit.FILES))

    def test_manifest_accepts_a_dataset_with_stamped_follow_ups(self):
        # A field added to events-lite.json fails validate(), and the builder's
        # failure path deletes the file: the unguarded manifest step then blocks
        # the whole publication.
        attack = {**POINT, "incident_id": "inc-1", "summary": "Example"}
        data = {"events": [
            {"id": "a", "title": "Attack", "published": "2026-11-01T08:00:00Z", "update_type": "INITIAL", **attack},
            {"id": "b", "title": "Funeral", "published": "2026-11-02T08:00:00Z", "update_type": "FOLLOW_UP", **attack},
            {"id": "c", "title": "Arrest", "published": "2026-11-02T08:00:00Z", "primary_event_type": "ARREST",
             "latitude": 33.3, "longitude": 44.4},
        ]}
        excluded = light.load_excluded()
        lite = light.build_lite(data, excluded)
        mapped = map_file.build_map(data, excluded, now=datetime(2026, 11, 3, tzinfo=timezone.utc))
        map_file.validate(mapped, data)
        self.assertEqual([event["id"] for event in mapped["events"]], ["a"])
        self.assertEqual([event["id"] for event in mapped["recent_events"]], ["b", "c"])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            audit.write(root / "events.json", data)
            audit.write(root / "events-lite.json", lite)
            audit.write(root / "events-map.json", mapped)
            result = audit.manifest(root, root / "publication-manifest.json")
        self.assertEqual(result["files"]["events-lite.json"]["record_count"], 3)
        self.assertEqual(result["files"]["events-map.json"]["record_count"], 3)

    def test_manifest_accepts_a_point_drawn_on_a_sibling_record_only(self):
        attack = {"primary_event_type": "ATTACK", "is_attack": True, "incident_id": "inc-1", "summary": "Example",
                  "country_code": "JO"}
        data = {"events": [
            {"id": "a", "title": "Attack", "published": "2026-10-23T08:00:00Z", "update_type": "INITIAL", "city": "Amman",
             "latitude": 31.95, "longitude": 35.93, "location_precision": "country_capital", **attack},
            {"id": "b", "title": "Arrest", "published": "2026-10-24T08:00:00Z", "update_type": "FOLLOW_UP", "city": "Karak",
             "latitude": 31.18, "longitude": 35.70, "location_precision": "city", **attack},
        ]}
        excluded = light.load_excluded()
        mapped = map_file.build_map(data, excluded, now=datetime(2026, 11, 3, tzinfo=timezone.utc))
        self.assertEqual(mapped["events"][0]["latitude"], 31.18)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            audit.write(root / "events.json", data)
            audit.write(root / "events-lite.json", light.build_lite(data, excluded))
            audit.write(root / "events-map.json", mapped)
            audit.manifest(root, root / "publication-manifest.json")
            mapped["events"][0]["latitude"] = 1.0
            audit.write(root / "events-map.json", mapped)
            with self.assertRaisesRegex(ValueError, "Derived data differs"):
                audit.manifest(root, root / "publication-manifest.json")

    def test_manifest_reconstructs_chunked_derived_files(self):
        # The mirror chunks events-lite.json and events-map.json once they
        # outgrow the asset cap; the manifest must still read and check them.
        data = {"events": [{"id": "a", "title": "A source", "published": "2026-11-01", "summary": "Example " * 8, **POINT}]}
        lite = light.build_lite(data, light.load_excluded())
        mapped = {"events": lite["events"], "recent_events": []}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, document in (("events.json", data), ("events-lite.json", lite), ("events-map.json", mapped)):
                source = root / ("source-" + name)
                source.write_text(json.dumps(document, indent=2))
                mirror.write_mirror_copy(source, root / name, limit=60, chunk_bytes=50)
                self.assertFalse((root / name).exists())
            result = audit.manifest(root, root / "publication-manifest.json")
            for name in audit.FILES:
                compact = mirror.compact_json_bytes((root / ("source-" + name)).read_bytes())
                self.assertEqual(result["files"][name]["sha256_bytes"], hashlib.sha256(compact).hexdigest())
            self.assertEqual(result["files"]["events-map.json"]["record_count"], 1)

    def deploy(self, root, data, ui):
        """Writes what a deploy publishes into root: the three datasets built from data,
        and the UI files of ui ({path: text}). Returns the manifest."""
        excluded = light.load_excluded()
        audit.write(root / "events.json", data)
        audit.write(root / "events-lite.json", light.build_lite(data, excluded))
        audit.write(root / "events-map.json", map_file.build_map(data, excluded, now=datetime(2026, 11, 3, tzinfo=timezone.utc)))
        for name, text in ui.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_bytes(text.encode("utf-8"))
        return audit.manifest(root, root / "publication-manifest.json")

    def test_the_ui_version_changes_with_the_code_and_never_with_the_data(self):
        # A tab keeps the code it loaded for its whole session, and most deploys publish
        # data alone. The commit cannot tell them apart: every data commit moves it.
        data = {"events": [{"id": "a", "title": "Attack", "published": "2026-11-01", "summary": "Example", **POINT}]}
        ui = {name: f"// {name}\n" for name in audit.UI_FILES}
        with tempfile.TemporaryDirectory() as pages, tempfile.TemporaryDirectory() as mirror:
            site = Path(pages)
            first = self.deploy(site, data, ui)
            version = first["ui_version"]
            self.assertRegex(version, r"^[0-9a-f]{64}$")
            self.assertEqual(audit.read(site / "publication-manifest.json")["ui_version"], version)
            # The mirror publishes the same files from its own folder.
            self.assertEqual(self.deploy(Path(mirror), data, ui)["ui_version"], version)
            # A data deploy: new records, and files no page loads.
            data["events"].append({"id": "b", "title": "Attack", "published": "2026-11-02", "summary": "Example", **POINT})
            (site / "robots.txt").write_text("User-agent: *\n", encoding="utf-8")
            (site / "_events").mkdir()
            (site / "_events" / "events-map-0000000000000000-00000.bin").write_bytes(b"{}")
            after = self.deploy(site, data, {})
            self.assertNotEqual(after["files"]["events.json"]["sha256_canonical_json"],
                                first["files"]["events.json"]["sha256_canonical_json"])
            self.assertEqual(after["ui_version"], version)
            for name in ("index.html", "workspace-ui.js", "deep-search.css", "cloudflare-worker/shared.js"):
                with self.subTest(changed=name):
                    self.assertNotEqual(self.deploy(site, data, {name: ui[name] + "// fixed\n"})["ui_version"], version)
                    self.assertEqual(self.deploy(site, data, {name: ui[name]})["ui_version"], version)
            # A page taken down is a change too.
            (site / "privacy.html").unlink()
            self.assertNotEqual(self.deploy(site, data, {})["ui_version"], version)

    def test_the_ui_version_covers_every_script_and_style_the_pages_load(self):
        # Followed as a browser would: the pages, what they load, what those scripts add,
        # and the Worker modules they import. Vendor folders are left out on purpose.
        asset = re.compile(r"""["'](?:\./)?([\w./-]+\.(?:js|css))(?:\?[^"']*)?["']""")
        loaded, waiting = set(), ["index.html", "main.html", "crypto.html", "privacy.html"]
        while waiting:
            name = waiting.pop()
            if name in loaded or not (ROOT / name).is_file():
                continue
            loaded.add(name)
            folder = posixpath.dirname(name)
            waiting += [posixpath.normpath(posixpath.join(folder, found))
                        for found in asset.findall((ROOT / name).read_text(encoding="utf-8"))
                        if not found.startswith("vendor/")]
        self.assertEqual(sorted(loaded), sorted(audit.UI_FILES))

    def test_served_revision_reads_the_deployed_manifest_and_never_guesses(self):
        revision = "0123456789abcdef0123456789abcdef01234567"
        def served(body):
            with patch.object(audit.urllib.request, "urlopen", return_value=io.BytesIO(body)) as opened:
                result = audit.served_revision("https://mirror.example.test/")
            self.assertTrue(opened.call_args[0][0].full_url.startswith(
                "https://mirror.example.test/publication-manifest.json?integrity="))
            return result
        self.assertEqual(served(json.dumps({"source_revision": revision}).encode()), revision)
        # Anything unexpected means "unknown", so the mirror deploys instead of skipping.
        for body in (b"{}", b"not json", json.dumps({"source_revision": "HEAD"}).encode(),
                     json.dumps({"source_revision": revision.upper()}).encode()):
            with self.subTest(body=body):
                self.assertIsNone(served(body))
        with patch.object(audit.urllib.request, "urlopen", side_effect=OSError("offline")):
            self.assertIsNone(audit.served_revision("https://mirror.example.test"))
        with self.assertRaises(ValueError):
            audit.served_revision("http://mirror.example.test")


class DeploymentCheckTests(unittest.TestCase):
    """verify() against a site that serves an older events.json for a while after the
    deploy, as on 30 Nov 2026, when the check of map run 46358600609 gave up after 72 s.
    Time moves when verify pauses, and during a download when one is given a duration."""
    NEW = {"events.json": {"last_updated": "2026-11-30T05:59:31+00:00", "events": [{"id": "a"}, {"id": "b"}]},
           "events-lite.json": {"events": [{"id": "a"}, {"id": "b"}]},
           "events-map.json": {"events": [{"id": "a"}], "recent_events": [{"id": "b"}]}}
    OLD = {"last_updated": "2026-11-29T17:59:00+00:00", "events": [{"id": "a"}]}
    DIFFERS = "ValueError: Published data differs from expected deployment"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.expected, self.output = root / "publication-manifest.json", root / "publication-receipt-pages.json"
        self.manifest = {name: {"sha256_canonical_json": audit.digest(document),
                                "size_bytes": len(json.dumps(document).encode()),
                                "record_count": len(audit.rows(document, name == "events-map.json"))}
                         for name, document in self.NEW.items()}
        audit.write(self.expected, {"files": self.manifest})
        self.now, self.pauses, self.downloads, self.receipts = 0, [], [], []

    def sleep(self, seconds):
        self.pauses.append(seconds)
        self.now += seconds

    def verify(self, stale_until=0, download=0, failure=None, **options):
        """Runs verify() against a site that serves the previous events.json until
        stale_until s after the first attempt. Keeps every download, the receipt written
        after each attempt and the lines printed."""
        def urlopen(request, timeout):
            name = request.full_url.rsplit("/", 1)[1].split("?", 1)[0]
            self.downloads.append(name)
            stale = name == "events.json" and self.now < stale_until
            self.now += download
            if failure:
                raise failure
            return io.BytesIO(json.dumps(self.OLD if stale else self.NEW[name]).encode())
        write = audit.write
        def kept(path, value):
            self.receipts.append(json.loads(json.dumps(value)))
            write(path, value)
        with patch.object(audit.urllib.request, "urlopen", side_effect=urlopen), \
                patch.object(audit, "write", side_effect=kept), contextlib.redirect_stdout(io.StringIO()) as printed:
            try:
                return audit.verify("https://ct-atlas.com/", self.expected, self.output, sleep=self.sleep, **options)
            finally:
                self.printed = printed.getvalue().splitlines()

    def test_a_file_served_late_passes_on_the_last_attempt(self):
        # The longest wait the check is sized for: a copy of the previous file cached
        # just after the deploy may be served until max-age=600 runs out.
        result = self.verify(stale_until=601)
        self.assertTrue(result["publication_confirmed"])
        self.assertEqual(result["attempt"], 15)
        self.assertEqual(sum(self.pauses), 660)

    def test_a_file_that_never_matches_fails_once_the_window_is_over(self):
        with self.assertRaisesRegex(RuntimeError, "Deployment content verification failed; see receipt"):
            self.verify(stale_until=float("inf"))
        self.assertEqual(self.pauses, [4, 8, 16, 32] + [60] * 10)
        self.assertEqual(sum(self.pauses), audit.VERIFY_WINDOW)
        self.assertGreater(audit.VERIFY_WINDOW, 600, "Pages' max-age")
        receipt = audit.read(self.output)
        self.assertEqual((receipt["attempt"], receipt["publication_confirmed"]), (15, False))
        self.assertEqual(receipt["errors"], {"events.json": self.DIFFERS})
        self.assertEqual(list(receipt["files"]), ["events-lite.json", "events-map.json"])
        # A workflow command, so the run's page names the file without opening the log.
        self.assertRegex(self.printed[-1], r"^::error title=Publication not confirmed::"
                         r"Gave up at attempt 15 of 15, after \d+ s: events\.json not served as deployed\.$")

    def test_a_file_that_matched_is_not_downloaded_again(self):
        self.verify(stale_until=30)
        self.assertEqual(self.receipts[-1]["attempt"], 5)
        self.assertEqual({name: self.downloads.count(name) for name in self.NEW},
                         {"events.json": 5, "events-lite.json": 1, "events-map.json": 1})

    def test_the_receipt_names_the_attempt_that_confirmed_the_publication(self):
        # About as long as on 30 Nov: a redeploy of the same files matched at 06:05, 3 min
        # after the deploy whose check gave up.
        result = self.verify(stale_until=150)
        self.assertEqual([(receipt["attempt"], receipt["publication_confirmed"]) for receipt in self.receipts],
                         [(1, False), (2, False), (3, False), (4, False), (5, False), (6, False), (7, True)])
        self.assertEqual(result, audit.read(self.output))
        self.assertEqual(list(result), ["url", "publication_confirmed", "files", "checked_at", "attempt", "errors"])
        self.assertEqual((result["files"], result["errors"]), (self.manifest, {}))
        waiting = self.receipts[5]
        self.assertEqual((list(waiting["files"]), waiting["errors"]),
                         (["events-lite.json", "events-map.json"], {"events.json": self.DIFFERS}))

    def test_each_attempt_prints_a_line_for_each_file_it_checks(self):
        self.verify(stale_until=20)
        self.assertEqual([re.sub(r" at \d+ s:", ":", line) for line in self.printed], [
            "Attempt 1 of 15: events.json: " + self.DIFFERS,
            "Attempt 1 of 15: events-lite.json matches the deployment",
            "Attempt 1 of 15: events-map.json matches the deployment",
            "Attempt 2 of 15: events.json: " + self.DIFFERS,
            "Attempt 3 of 15: events.json: " + self.DIFFERS,
            "Attempt 4 of 15: events.json matches the deployment"])

    def test_a_site_that_does_not_answer_is_given_up_with_the_window(self):
        # Each read waits out its 60 s timeout: 15 such attempts would hold the job 56 min.
        with self.assertRaises(RuntimeError):
            self.verify(download=60, failure=TimeoutError("timed out"), clock=lambda: self.now)
        self.assertEqual(self.pauses, [4, 8, 16])
        self.assertEqual(self.now, 748)
        self.assertLessEqual(self.now, audit.VERIFY_WINDOW + 60 + 3 * 60)
        self.assertEqual(self.printed[0], "Attempt 1 of 15 at 60 s: events.json: TimeoutError: timed out")
        self.assertEqual(self.printed[-1], "::error title=Publication not confirmed::Gave up at attempt 4 of 15, "
                                           "after 748 s: events.json, events-lite.json, events-map.json not served as deployed.")


class PublicationGateTests(unittest.TestCase):
    """The audit ran the real builders on 7 damaged copies of events.json (6 Nov 2026):
    all 7 exited 0 and would have deployed. The site it compares with is 100 records."""
    NOW = datetime(2026, 11, 6, 12, tzinfo=timezone.utc)

    def setUp(self):
        self.live = {"files": {name: {"record_count": 100} for name in audit.FILES}}
        served = patch.object(audit, "served_manifest", side_effect=lambda url: self.live)
        self.served = served.start()
        self.addCleanup(served.stop)
        directory = tempfile.TemporaryDirectory()
        self.root = Path(directory.name)
        self.addCleanup(directory.cleanup)

    def database(self, count=100):
        return {"last_updated": "2026-11-05T23:10:25+00:00", "events": [
            {"id": f"e{index}", "title": "Record", "summary": "Example", "published": "2026-11-01T08:00:00Z",
             "incident_id": f"incident-{index}", **POINT} for index in range(count)]}

    def publish(self, data, damage_map=None, env=None):
        excluded = light.load_excluded()
        mapped = map_file.build_map(data, excluded, now=self.NOW)
        if damage_map:
            damage_map(mapped)
        audit.write(self.root / "events.json", data)
        audit.write(self.root / "events-lite.json", light.build_lite(data, excluded))
        audit.write(self.root / "events-map.json", mapped)
        with patch.dict(os.environ, env or {}), contextlib.redirect_stdout(io.StringIO()) as printed:
            result = audit.manifest(self.root, self.root / "publication-manifest.json", now=self.NOW)
        self.assertEqual(result, audit.read(self.root / "publication-manifest.json"))
        return printed.getvalue()

    def refused(self, data, reason, damage_map=None):
        with self.assertRaisesRegex(ValueError, reason):
            self.publish(data, damage_map)
        self.assertFalse((self.root / "publication-manifest.json").exists(),
                         "A refused publication must leave no manifest behind")

    def test_an_intact_dataset_passes(self):
        self.publish(self.database())
        self.assertEqual(self.served.call_args[0][0], "https://ct-atlas.com")

    def test_a_map_missing_one_record_of_its_window_is_refused(self):
        # mapped.keys() <= full.keys() accepted any subset: with every date unreadable
        # the map kept 1,917 of 6,381 records and still passed.
        data = self.database()
        data["events"].append({"id": "arrest", "title": "Arrest", "published": "2026-11-02T08:00:00Z",
                               "primary_event_type": "ARREST", "latitude": 33.3, "longitude": 44.4})
        self.publish(data)
        (self.root / "publication-manifest.json").unlink()
        self.refused(data, "1 records inside the map window are not in the map, such as arrest",
                     lambda mapped: mapped.update(recent_events=[]))

    def report(self, identifier, outlet, **fields):
        return {"id": identifier, "title": "Report", "summary": "Example", "source": outlet,
                "published": "2026-11-02T08:00:00Z", "incident_id": identifier, **POINT, **fields}

    def test_a_report_held_for_corroboration_may_stay_out_of_the_map(self):
        # The real file of 6 Nov: 110 such records, and this check refused the publication.
        data = self.database()
        data["events"].append(self.report("held", "Haber 7"))
        self.publish(data)
        self.assertNotIn("held", audit.rows(audit.read(self.root / "events-map.json"), True))
        self.assertIn("held", audit.rows(audit.read(self.root / "events-lite.json")), "the Database still has it")

    def test_a_report_a_second_outlet_released_must_be_back_on_the_map(self):
        data = self.database()
        data["events"].append(self.report("released", "Haber 7", related_articles=[{"source": "Reuters"}]))
        self.publish(data)
        (self.root / "publication-manifest.json").unlink()
        self.refused(data, "1 records inside the map window are not in the map, such as released",
                     lambda mapped: mapped.update(events=[e for e in mapped["events"] if e["id"] != "released"]))

    def test_a_flag_on_a_damaged_map_excuses_nothing(self):
        data = self.database()
        data["events"].append(self.report("dropped", "Reuters"))

        def lose_it(mapped):
            mapped["events"] = [e for e in mapped["events"] if e["id"] != "dropped"]
            for event in mapped["events"]:
                event["held_for_corroboration"] = True

        self.refused(data, "1 records inside the map window are not in the map, such as dropped", lose_it)

    def test_a_cited_held_report_keeps_its_link_and_a_held_report_of_any_type_passes(self):
        data = self.database()
        data["trend_summary"] = {"developments": [{"event_id": "cited"}]}
        data["events"] += [self.report("cited", "Haber 7"),
                           self.report("arrest", "Haber 7", primary_event_type="ARREST", is_attack=False)]
        self.publish(data)
        mapped = audit.rows(audit.read(self.root / "events-map.json"), True)
        self.assertIn("cited", mapped)
        self.assertNotIn("arrest", mapped)

    def test_only_what_the_builder_leaves_out_is_excused(self):
        # One of each: a follow-up, a hoax, a repeated point and an unlocated attack all
        # travel in the map file, so none needs the exemption the held report gets.
        data = self.database()
        data["events"] += [
            self.report("point", "Reuters", incident_id="shared"),
            self.report("follow-up", "AFP", incident_id="shared", update_type="FOLLOW_UP"),
            self.report("hoax", "AFP", reported_status="HOAX"),
            self.report("unlocated", "AFP", latitude=None, longitude=None, excluded_from_map=True),
            self.report("retired", "AFP", primary_event_type="JUDICIAL", is_attack=False),
            self.report("held", "Haber 7"),
        ]
        self.publish(data)
        mapped = audit.rows(audit.read(self.root / "events-map.json"), True)
        self.assertEqual({"point", "follow-up", "hoax", "unlocated", "retired", "held"} - mapped.keys(), {"retired", "held"})

    def test_a_record_older_than_the_window_may_leave_the_map(self):
        data = self.database()
        window = self.NOW - timedelta(days=map_file.RECENT_DAYS)
        data["events"].append({"id": "old", "title": "Arrest", "published": (window - timedelta(hours=1)).isoformat(),
                               "primary_event_type": "ARREST", "latitude": 33.3, "longitude": 44.4})
        data["events"].append({"id": "edge", "title": "Arrest", "published": (window + timedelta(hours=1)).isoformat(),
                               "primary_event_type": "ARREST", "latitude": 33.3, "longitude": 44.4})
        self.publish(data)
        mapped = audit.read(self.root / "events-map.json")
        self.assertEqual([event["id"] for event in mapped["recent_events"]], ["edge"])

    def test_a_shrink_of_more_than_ten_percent_is_refused(self):
        # The audit's 10-events, half-the-events and nothing-after-September copies.
        for count in (10, 50, 89):
            with self.subTest(count=count):
                self.refused(self.database(count), f"events.json has {count} records, the live site 100")
        self.publish(self.database(90))

    def test_every_published_file_is_compared_with_the_live_site(self):
        self.live["files"]["events-map.json"]["record_count"] = 500
        self.refused(self.database(), "events-map.json has 100 records, the live site 500")

    def test_allow_shrink_lets_the_judicial_retirement_through(self):
        # The largest drop in 353 commits: -21.2%, deliberate. The next was -5.6%.
        self.refused(self.database(79), "events.json has 79 records")
        self.assertEqual(self.publish(self.database(79), env={"ALLOW_SHRINK": "1"}), "")
        self.publish(self.database(95))
        for other in ("0", "true", ""):
            with self.subTest(value=other), self.assertRaises(ValueError):
                self.publish(self.database(79), env={"ALLOW_SHRINK": other})

    def test_the_shrink_rule_is_skipped_only_when_the_live_manifest_cannot_be_read(self):
        for live in (None, {}, {"files": {}}, {"files": {"events.json": {}}}, {"files": []},
                     {"files": {name: {"record_count": "100"} for name in audit.FILES}}):
            with self.subTest(live=live):
                self.live = live
                self.assertIn("::warning::The live manifest could not be read", self.publish(self.database(10)))

    def test_every_coordinate_lost_is_refused(self):
        data = self.database()
        for event in data["events"]:
            event.update(latitude=None, longitude=None, excluded_from_map=True)
        self.refused(data, "only 0 of 100 records are located")

    def test_located_share_stops_at_one_half(self):
        data = self.database()
        for event in data["events"][:50]:
            event.update(latitude=None, longitude=None)
        self.publish(data)
        (self.root / "publication-manifest.json").unlink()
        data["events"][50].update(location_precision="unlocated")
        self.refused(data, "only 49 of 100 records are located")

    def test_unreadable_dates_stop_at_one_percent(self):
        data = self.database()
        data["events"][0]["published"] = "not a date"
        self.publish(data)
        (self.root / "publication-manifest.json").unlink()
        data["events"][1]["published"] = ""
        self.refused(data, "2 of 100 published dates are unreadable")

    def test_every_date_unreadable_is_refused(self):
        data = self.database()
        for event in data["events"]:
            event["published"] = "not a date"
        self.refused(data, "100 of 100 published dates are unreadable")

    def test_a_map_with_no_attack_point_is_refused(self):
        data = self.database()
        for event in data["events"]:
            event.update(primary_event_type="ARREST", is_attack=False)
        self.refused(data, "the map has no attack point")

    def test_attacks_that_cannot_be_drawn_are_not_a_point(self):
        data = self.database()
        data["events"][0].update(primary_event_type="ATTACK")
        for event in data["events"][1:]:
            event.update(primary_event_type="ARREST", is_attack=False)
        data["events"][0].update(latitude=None, longitude=None, excluded_from_map=True)
        self.refused(data, "the map has no attack point")

    def test_an_old_last_updated_is_no_reason_to_refuse(self):
        # A failed collection must still publish its honest status.
        data = self.database()
        data["last_updated"] = "2026-06-01T00:00:00+00:00"
        self.publish(data)


class RunToReadersTests(unittest.TestCase):
    """What one collection run writes is what the page's badge and the live check read."""
    STARTED = "2026-11-05T22:40:38+00:00"
    PAGE = (ROOT / "index.html").read_text(encoding="utf-8")

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        audit.write(self.root / "events.json", {"last_updated": "2026-11-05T12:00:00+00:00", "events": [
            {"id": f"e{index}", "title": "Record", "summary": "Example", "published": "2026-11-05T08:00:00+00:00",
             "incident_id": f"incident-{index}", **POINT} for index in range(40)]})
        for command in (["init", "--quiet"], ["config", "user.email", "test@example.test"], ["config", "user.name", "Test"],
                        ["add", "events.json"], ["commit", "--quiet", "-m", "Published snapshot"]):
            subprocess.run(["git", *command], cwd=self.root, check=True, capture_output=True)

    def run_pipeline(self, outcome="success"):
        lane = {"candidates": 900, "reviewed": 800, "new_reviews": 700, "pending": 100, "status": "partial"}
        audit.write(self.root / "status.json", {
            "schema_version": 2, "status": "partial", "run_started_at": self.STARTED, "last_attempt_at": self.STARTED,
            "recent": lane, "backlog": lane, "maintenance": lane, "source": {"status": "complete"}, "reasons": []})
        finalizer.finalize(self.root / "events.json", collect_outcome=outcome, geolocate_outcome="success",
                           started_at=self.STARTED, repository=self.root, cache_path=self.root / "cache.json",
                           status_path=self.root / "status.json", radnuc_path=self.root / "radnuc.json")
        return map_file.build_map(audit.read(self.root / "events.json"), [], now=datetime(2026, 11, 6, tzinfo=timezone.utc))

    def test_the_badge_knows_every_state_the_pipeline_writes(self):
        names = re.search(r"COLLECTION_HEALTH_NAMES = \{([^}]*)\}", self.PAGE).group(1)
        self.assertEqual(sorted(re.findall(r"(\w+):", names)), ["degraded", "healthy", "starved"])
        states = {finalizer.run_health({"last_attempt_at": self.STARTED, "recent": {"new_reviews": reviews, "pending": waiting}},
                                       [{"published": f"2026-11-0{day}T12:00:00+00:00"} for day in range(1, 6)])["state"]
                  for reviews, waiting in ((900, 100), (300, 700), (1, 700))}
        self.assertEqual(states, {"healthy", "degraded", "starved"})

    def test_a_run_fills_every_name_the_page_reads_and_they_reach_the_map_file(self):
        status = self.run_pipeline()["collection_status"]
        for read in ("status.health?.state", "status.recent?.new_reviews", "status.recent?.pending",
                     "collection_status?.published_at", "status.last_attempt_at", "status.status"):
            self.assertIn(read, self.PAGE)
        self.assertEqual(status["health"]["state"], "healthy")
        self.assertEqual((status["recent"]["new_reviews"], status["recent"]["pending"]), (700, 100))
        self.assertEqual(status["published_at"], "2026-11-05T12:00:00+00:00")
        self.assertEqual(status["status"], "partial")

    def test_the_live_check_finds_the_last_attempt_in_the_map_file(self):
        mapped = self.run_pipeline()
        self.assertEqual(mapped["collection_status"]["last_attempt_at"], self.STARTED)
        self.assertEqual(audit.records_24h(mapped), 40)

    def test_a_failed_collection_still_tells_all_three_readers(self):
        mapped = self.run_pipeline("failure")
        status = mapped["collection_status"]
        self.assertEqual((status["status"], status["health"]["state"]), ("failed", "starved"))
        self.assertEqual(status["last_attempt_at"], self.STARTED)
        self.assertEqual(audit.records_24h(mapped), 40)


class LivePublicationTests(unittest.TestCase):
    """The times and counts are real, from the stored versions of events.json."""
    MAIN, MIRROR = "https://ct-atlas.com", "https://ct-atlas-mirror.fairpeace.workers.dev"

    def records(self, count, published):
        return [{"id": f"e{index}", "published": published} for index in range(count)]

    def site(self, url, *, updated="2026-11-04T23:36:00+00:00", attempt="2026-11-04T22:37:00+00:00",
             created="2026-11-04T23:39:00+00:00", database="same", events=None):
        document = {"last_updated": updated, "collection_status": {"last_attempt_at": attempt},
                    "events": self.records(88, "2026-11-04T12:00:00+00:00") if events is None else events,
                    "recent_events": []}
        payload = hashlib.sha256(json.dumps(document).encode()).hexdigest()
        return {"url": url, "map": document, "sha256_bytes": payload,
                "manifest": {"created_at": created, "files": {"events.json": {"sha256_canonical_json": database},
                                                              "events-map.json": {"sha256_bytes": payload}}}}

    def problems(self, now, main=None, mirror=None):
        return audit.live_problems(main or self.site(self.MAIN), mirror or self.site(self.MIRROR),
                                   datetime.fromisoformat(now))

    def test_a_healthy_publication_is_green(self):
        self.assertEqual(self.problems("2026-11-05T06:47:00+00:00"), [])

    def test_the_longest_normal_gap_is_not_an_alarm(self):
        # The Worker starts the runs on time since 26 Nov: 12.0 h overnight, a little more
        # after a slow morning run. Here 12.5 h.
        self.assertEqual(self.problems("2026-11-05T12:06:00+00:00"), [])

    def test_a_repair_does_not_silence_the_frozen_map_alarm(self):
        main = self.site(self.MAIN, updated="2026-11-05T12:00:00+00:00")
        main["map"]["collection_status"]["published_at"] = "2026-11-04T23:36:00+00:00"
        found = self.problems("2026-11-05T16:36:00+00:00", main=main)
        self.assertTrue(any("the map was last updated 17.0 h ago" in problem for problem in found), found)

    def test_a_frozen_map_turns_the_run_red(self):
        # 17 h is longer than any normal gap: a run was missed. With the 26 h set for
        # GitHub's late schedule this stayed green for 9 more hours.
        found = self.problems("2026-11-05T16:36:00+00:00")
        self.assertEqual(len(found), 1)
        self.assertIn("the map was last updated 17.0 h ago", found[0])

    def test_the_starved_runs_of_5_nov_turn_the_run_red(self):
        # Green all day: the header said Published 6 Nov and the card said partial, as
        # it does every day. 21 records, then 7, against a median of 92.
        for count, attempt, updated in ((21, "2026-11-05T17:26:00+00:00", "2026-11-05T18:04:00+00:00"),
                                        (7, "2026-11-05T22:40:00+00:00", "2026-11-05T23:10:00+00:00")):
            with self.subTest(count=count):
                main = self.site(self.MAIN, attempt=attempt, updated=updated,
                                 events=self.records(count, "2026-11-05T12:00:00+00:00"))
                found = self.problems("2026-11-06T00:47:00+00:00", main)
                self.assertEqual(found, [f"only {count} records were published in the 24 h before the last collection run"])

    def test_the_count_stops_at_30_and_ignores_older_records(self):
        recent = self.records(30, "2026-11-04T12:00:00+00:00")
        older = self.records(500, "2026-11-03T22:36:00+00:00")
        self.assertEqual(self.problems("2026-11-05T06:47:00+00:00", self.site(self.MAIN, events=recent + older)), [])
        self.assertEqual(len(self.problems("2026-11-05T06:47:00+00:00", self.site(self.MAIN, events=recent[1:] + older))), 1)

    def test_a_late_arrival_counts_in_the_24_h_it_reached_the_map(self):
        # Since 26 Nov the map's periods count a record by its article OR by its arrival
        # (added_at): a quarter of the attacks arrive more than a day after their article.
        old = "2026-11-01T12:00:00+00:00"
        arrived = [dict(event, added_at="2026-11-04T22:52:00+00:00") for event in self.records(30, old)]
        self.assertEqual(self.problems("2026-11-05T06:47:00+00:00", self.site(self.MAIN, events=arrived)), [])
        # An arrival before the window counts no more than an old article.
        arrived[0]["added_at"] = "2026-11-02T12:00:00+00:00"
        self.assertEqual(audit.records_24h(self.site(self.MAIN, events=arrived)["map"]), 29)

    def test_the_count_is_not_measured_from_now(self):
        # The run of 26 Nov 17:18, published at 18:06, and the next, published at 06:06. A
        # smoke run just before the second, counting 24 h back from now, misses what the
        # first collected from before 06:00 on 26 Nov: here every record of a healthy map.
        main = self.site(self.MAIN, updated="2026-11-26T18:06:00+00:00", attempt="2026-11-26T17:18:00+00:00",
                         created="2026-11-26T18:09:00+00:00", events=self.records(83, "2026-11-26T05:00:00+00:00"))
        mirror = self.site(self.MIRROR, created="2026-11-26T18:10:00+00:00")
        self.assertEqual(self.problems("2026-11-27T06:00:00+00:00", main, mirror), [])

    def test_the_count_is_not_measured_from_last_updated(self):
        # A write outside collection moves last_updated and keeps last_attempt_at, as
        # tools/repair_map_evidence.py does today. A checkpoint of 19 Oct 13:59, late in
        # the overnight gap, read 14 records from last_updated and 73 from the run.
        main = self.site(self.MAIN, updated="2026-10-19T13:59:00+00:00", attempt="2026-10-18T18:37:00+00:00",
                         events=self.records(73, "2026-10-18T12:00:00+00:00"))
        self.assertEqual(self.problems("2026-10-19T14:47:00+00:00", main), [])

    def test_a_map_that_is_not_the_one_its_manifest_names_is_a_problem(self):
        for label, side in (("ct-atlas.com", "main"), ("workers.dev", "mirror")):
            with self.subTest(side=side):
                broken = self.site(self.MAIN if side == "main" else self.MIRROR)
                broken["sha256_bytes"] = "0" * 64
                found = self.problems("2026-11-05T06:47:00+00:00", **{side: broken})
                self.assertEqual(len(found), 1)
                self.assertIn(label, found[0])
                self.assertIn("is not the file its manifest names", found[0])

    def test_the_seven_day_mirror_failure_turns_the_run_red(self):
        # 36 failed mirror runs, 25 Oct to 1 Nov, with live-smoke green throughout.
        main = self.site(self.MAIN, created="2026-10-26T17:30:00+00:00", database="new",
                         updated="2026-10-26T17:23:00+00:00", attempt="2026-10-26T16:30:00+00:00",
                         events=self.records(84, "2026-10-26T12:00:00+00:00"))
        mirror = self.site(self.MIRROR, created="2026-10-25T20:40:00+00:00", database="old")
        found = self.problems("2026-10-26T19:47:00+00:00", main, mirror)
        self.assertEqual(len(found), 1)
        self.assertIn("the mirror still serves the publication of 2026-10-25T20:40:00+00:00", found[0])

    def test_a_mirror_about_to_follow_pages_is_not_lag(self):
        # After an 18.7 h gap the two created_at are 18.7 h apart until the mirror deploys.
        main = self.site(self.MAIN, created="2026-11-04T18:11:00+00:00", database="new",
                         updated="2026-11-04T18:09:00+00:00", attempt="2026-11-04T17:17:00+00:00",
                         events=self.records(62, "2026-11-04T12:00:00+00:00"))
        mirror = self.site(self.MIRROR, created="2026-11-03T23:29:00+00:00", database="old")
        self.assertEqual(self.problems("2026-11-04T18:47:00+00:00", main, mirror), [])

    def test_a_mirror_ahead_of_pages_is_not_lag(self):
        # The mirror builds from main, which a commit may move after the Pages deploy.
        mirror = self.site(self.MIRROR, created="2026-11-05T01:00:00+00:00", database="newer")
        self.assertEqual(self.problems("2026-11-05T06:47:00+00:00", mirror=mirror), [])

    def test_same_data_on_a_different_build_is_not_lag(self):
        # A UI or a status-free commit changes the revision, not what the map shows.
        mirror = self.site(self.MIRROR, created="2026-11-04T10:00:00+00:00")
        self.assertEqual(self.problems("2026-11-05T06:47:00+00:00", mirror=mirror), [])

    def check(self, reads, **options):
        with patch.object(audit, "read_live", side_effect=reads) as reader, contextlib.redirect_stdout(io.StringIO()) as printed:
            pauses = []
            try:
                audit.live_check(self.MAIN, self.MIRROR, sleep=pauses.append,
                                 now=datetime(2026, 11, 5, 6, 47, tzinfo=timezone.utc), **options)
            finally:
                self.calls = [call[0][0] for call in reader.call_args_list]
                self.pauses = pauses
                self.printed = printed.getvalue()

    def test_the_gap_between_two_cached_files_is_waited_out(self):
        # Pages' files can sit up to max-age=600 apart right after a publication.
        skewed = self.site(self.MAIN)
        skewed["sha256_bytes"] = "0" * 64
        self.check([skewed, self.site(self.MIRROR), self.site(self.MAIN), self.site(self.MIRROR)])
        self.assertEqual(self.calls, [self.MAIN, self.MIRROR] * 2)
        self.assertEqual(self.pauses, [60])
        self.assertIn("Live map consistent: updated 2026-11-04T23:36:00+00:00, 88 records", self.printed)

    def test_retries_outlast_the_cdn_cache_and_then_fail(self):
        skewed = self.site(self.MAIN)
        skewed["sha256_bytes"] = "0" * 64
        with self.assertRaisesRegex(RuntimeError, "Live publication check failed: .*not the file its manifest names"):
            self.check([skewed, self.site(self.MIRROR)] * 12)
        self.assertGreater(sum(self.pauses), 600)

    def test_a_site_that_cannot_be_read_fails_the_check(self):
        # The mirror is there for networks that block the main domain.
        down = RuntimeError(self.MIRROR + ": HTTPError: HTTP Error 503")
        with self.assertRaisesRegex(RuntimeError, "workers.dev: HTTPError"):
            self.check([self.site(self.MAIN), down] * 2, attempts=2)

    def test_a_map_without_its_dates_fails_the_check(self):
        broken = self.site(self.MAIN)
        del broken["map"]["collection_status"]
        with self.assertRaisesRegex(RuntimeError, "Live publication check failed: KeyError"):
            self.check([broken, self.site(self.MIRROR)], attempts=1)

    def test_only_https_urls_are_read(self):
        for urls in (("http://ct-atlas.com", self.MIRROR), (self.MAIN, ""), ("", "")):
            with self.subTest(urls=urls), patch.object(audit, "read_live") as reader:
                with self.assertRaises(ValueError):
                    audit.live_check(*urls, attempts=1)
                reader.assert_not_called()

    def test_the_sites_are_read_at_the_urls_users_fetch(self):
        # The URLs users fetch, with no query. verify adds ?integrity= to its own, but
        # Pages' CDN ignores the query, so both go through the cache users go through.
        body = json.dumps({"events": []}).encode()
        requests = []
        def opened(request, timeout):
            requests.append(request)
            return io.BytesIO(body)
        with patch.object(audit.urllib.request, "urlopen", side_effect=opened):
            result = audit.read_live("https://ct-atlas.com/")
        self.assertEqual([request.full_url for request in requests],
                         ["https://ct-atlas.com/publication-manifest.json", "https://ct-atlas.com/events-map.json"])
        self.assertEqual(result["sha256_bytes"], hashlib.sha256(body).hexdigest())
        self.assertEqual(result["map"], {"events": []})
        with patch.object(audit.urllib.request, "urlopen", return_value=io.BytesIO(b"<html>")):
            with self.assertRaisesRegex(RuntimeError, "https://ct-atlas.com: JSONDecodeError"):
                audit.read_live("https://ct-atlas.com")


class PushWaitTests(unittest.TestCase):
    """wait_for_push() on 1 Dec 2026: 9019586 was pushed at 06:50:46 and the live check
    passed at 06:51:10, on the map of f0c1840 it replaced. The mirror's own push run
    deployed the new map at 06:51:38, Pages at 06:52:42, and the UI deploy ended at
    06:52:53. Here the wait starts at 06:51:00. Time moves only when the wait pauses."""
    MAIN, MIRROR = "https://ct-atlas.com", "https://ct-atlas-mirror.fairpeace.workers.dev"
    REPOSITORY = "pro-map/CT-Atlas"
    PUSHED = "9019586e08f24e28b8bd04f04182666e3274b235"
    BEFORE = "f0c18404b27a170d5d3dfb49b068f40d788feb9c"
    LATER = "29ea084ca18ae9db1635a65f9ce87fa1ab0c3ff4"
    RUNS = f"repos/pro-map/CT-Atlas/actions/workflows/deploy-current-ct-atlas-ui.yml/runs?event=push&head_sha={PUSHED}"

    def setUp(self):
        self.now, self.pauses, self.calls, self.answering = 0, [], [], True
        # What each site serves, and the push's UI deploy run, from a time on.
        self.sites = {self.MAIN: [(0, self.BEFORE), (102, self.PUSHED)],
                      self.MIRROR: [(0, self.BEFORE), (38, self.PUSHED)]}
        self.deploy = [(0, self.ui_run("in_progress")), (113, self.ui_run("completed", "success"))]
        self.compared = {self.BEFORE: "behind", self.LATER: "ahead"}

    @staticmethod
    def ui_run(status, conclusion=None):
        return {"id": 46593614536, "status": status, "conclusion": conclusion}

    @staticmethod
    def at(timeline, now):
        return [value for start, value in timeline if start <= now][-1]

    def api(self, path):
        self.calls.append(path)
        if not self.answering:
            raise OSError("HTTP Error 502: Bad Gateway")
        if path == self.RUNS:
            run = self.at(self.deploy, self.now)
            return {"total_count": int(run is not None), "workflow_runs": [run] if run else []}
        head = re.fullmatch(r"repos/pro-map/CT-Atlas/compare/\w+\.\.\.(\w+)", path)[1]
        return {"status": self.compared[head], "files": []}

    def sleep(self, seconds):
        self.pauses.append(seconds)
        self.now += seconds

    def wait(self, revision=PUSHED):
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            try:
                ended = audit.wait_for_push(self.MAIN, self.MIRROR, revision, self.REPOSITORY, api=self.api,
                                            read=lambda url: self.at(self.sites[url], self.now),
                                            sleep=self.sleep, clock=lambda: self.now)
            finally:
                self.printed = printed.getvalue().splitlines()
        # The push is the base, so "ahead" means a site's commit contains it. Checked here,
        # not in api(): wait_for_push() takes an error raised there for no answer.
        bases = {path.split("/compare/")[1].split("...")[0] for path in self.calls if "/compare/" in path}
        self.assertLessEqual(bases, {revision})
        return ended

    def test_the_push_of_1_dec_is_checked_on_its_own_map(self):
        self.assertEqual(self.wait(), "deployed")
        self.assertEqual(self.pauses, [30] * 4)
        self.assertEqual(self.printed[2], "At 60 s: ct-atlas.com serves f0c1840 (without the push), "
                         "ct-atlas-mirror.fairpeace.workers.dev serves 9019586 (the push); "
                         "the push's UI deploy, run 46593614536, is in_progress.")
        self.assertEqual(self.printed[-1], "At 120 s: ct-atlas.com serves 9019586 (the push), "
                         "ct-atlas-mirror.fairpeace.workers.dev serves 9019586 (the push). "
                         "The live check reads the map of this push.")
        # A commit's answer never changes: the one served before is compared once.
        self.assertEqual(self.calls, [f"repos/pro-map/CT-Atlas/compare/{self.PUSHED}...{self.BEFORE}"] + [self.RUNS] * 4)
        self.assertNotIn("::", "\n".join(self.printed))

    def test_a_later_commit_of_main_counts_and_one_without_the_push_does_not(self):
        # A deploy checks out main, which a data commit may have moved past the push.
        self.sites = {self.MAIN: [(0, self.LATER)], self.MIRROR: [(0, self.LATER)]}
        for status in ("ahead", "identical"):
            with self.subTest(status=status):
                self.calls, self.compared[self.LATER] = [], status
                self.assertEqual(self.wait(), "deployed")
                self.assertEqual(self.calls, [f"repos/pro-map/CT-Atlas/compare/{self.PUSHED}...{self.LATER}"])
                self.assertIn("ct-atlas.com serves 29ea084 (contains the push)", self.printed[-1])
        for status in ("behind", "diverged"):
            with self.subTest(status=status):
                self.now, self.compared[self.LATER] = 0, status
                self.assertEqual(self.wait(), "late")
                self.assertIn("ct-atlas.com serves 29ea084 (without the push)", self.printed[-1])

    def test_a_push_that_started_no_ui_deploy_waits_only_the_grace(self):
        # A change to the report Worker or to live-smoke.yml alone publishes no map.
        self.deploy, self.sites = [(0, None)], {self.MAIN: [(0, self.BEFORE)], self.MIRROR: [(0, self.BEFORE)]}
        self.assertEqual(self.wait(), "no deploy")
        self.assertEqual(self.pauses, [30] * 4)
        self.assertEqual(sum(self.pauses), audit.PUSH_DEPLOY_GRACE)
        self.assertIn("the push has no UI deploy run yet.", self.printed[0])
        self.assertEqual(self.printed[-1], "The push 9019586 started no UI deploy, so it published no map: "
                                           "the live check reads the map as served.")
        self.assertNotIn("::", "\n".join(self.printed))

    def test_a_deploy_run_listed_just_before_the_grace_ends_is_waited_for(self):
        self.deploy = [(0, None), (100, self.ui_run("queued")), (200, self.ui_run("completed", "success"))]
        self.sites = {self.MAIN: [(0, self.BEFORE), (230, self.PUSHED)], self.MIRROR: [(0, self.BEFORE), (330, self.PUSHED)]}
        self.assertEqual(self.wait(), "deployed")
        self.assertEqual(self.now, 330)
        # Once the run is over, it is not asked again.
        self.assertEqual(self.calls.count(self.RUNS), 8)

    def test_a_failed_deploy_ends_the_wait_with_a_warning_and_never_fails_the_run(self):
        for conclusion in ("failure", "cancelled", "timed_out"):
            with self.subTest(conclusion=conclusion):
                self.now = 0
                self.deploy = [(0, self.ui_run("in_progress")), (113, self.ui_run("completed", conclusion))]
                self.sites = {self.MAIN: [(0, self.BEFORE)], self.MIRROR: [(0, self.BEFORE), (38, self.PUSHED)]}
                self.assertEqual(self.wait(), "deploy failed")
                self.assertEqual(self.now, 120)
                self.assertEqual(self.printed[-1], "::warning title=Map of this push not checked::The UI deploy of "
                                 f"9019586 (run 46593614536) ended with {conclusion}; the live check reads the map as served.")
        # A deploy that failed after publishing, in its check, still published the map.
        self.now, self.deploy = 0, [(0, self.ui_run("completed", "failure"))]
        self.sites = {self.MAIN: [(0, self.PUSHED)], self.MIRROR: [(0, self.PUSHED)]}
        self.assertEqual(self.wait(), "deployed")

    def test_a_deploy_queued_behind_the_map_lock_is_given_up_after_30_minutes(self):
        # A map run holds ct-map-update-main for up to 150 minutes.
        self.deploy, self.sites = [(0, self.ui_run("pending"))], {self.MAIN: [(0, self.BEFORE)], self.MIRROR: [(0, self.BEFORE)]}
        self.assertEqual(self.wait(), "late")
        self.assertEqual(sum(self.pauses), audit.PUSH_WAIT)
        self.assertEqual(self.printed[-1], "::warning title=Map of this push not checked::After 30 minutes ct-atlas.com "
                         "serves f0c1840 (without the push), ct-atlas-mirror.fairpeace.workers.dev serves f0c1840 "
                         "(without the push), and the push's UI deploy, run 46593614536, is pending. "
                         "The live check reads the map as served.")
        self.assertEqual(sum("::" in line for line in self.printed), 1)

    def test_an_api_that_does_not_answer_never_fails_the_wait(self):
        self.answering = False
        # The pushed commit itself needs no comparison.
        self.assertEqual(self.wait(), "deployed")
        self.assertIn("ct-atlas.com serves f0c1840 (not compared)", self.printed[0])
        self.assertIn("GitHub did not list the push's UI deploy runs", self.printed[0])
        self.now, self.pauses = 0, []
        self.sites = {self.MAIN: [(0, self.BEFORE)], self.MIRROR: [(0, self.BEFORE)]}
        self.assertEqual(self.wait(), "late")
        self.assertEqual(sum(self.pauses), audit.PUSH_WAIT)
        self.assertTrue(self.printed[-1].startswith("::warning title=Map of this push not checked::"))
        self.assertNotIn("502", "\n".join(self.printed))

    def test_a_site_without_a_readable_manifest_is_waited_for(self):
        self.sites[self.MIRROR] = [(0, None), (150, self.PUSHED)]
        self.assertEqual(self.wait(), "deployed")
        self.assertEqual(self.now, 150)
        self.assertIn("ct-atlas-mirror.fairpeace.workers.dev serves no readable manifest", self.printed[0])

    def test_nothing_is_awaited_without_a_pushed_revision_or_a_repository(self):
        for revision, repository in (("", self.REPOSITORY), ("HEAD", self.REPOSITORY), (self.PUSHED, "")):
            with self.subTest(revision=revision, repository=repository), \
                    contextlib.redirect_stdout(io.StringIO()) as printed:
                self.assertEqual(audit.wait_for_push(self.MAIN, self.MIRROR, revision, repository,
                                                     api=self.api, sleep=self.sleep), "unknown")
                self.assertIn("::warning title=Map of this push not checked::", printed.getvalue())
        self.assertEqual((self.calls, self.pauses), ([], []))
        for urls in (("http://ct-atlas.com", self.MIRROR), (self.MAIN, "")):
            with self.subTest(urls=urls), self.assertRaises(ValueError):
                audit.wait_for_push(*urls, self.PUSHED, self.REPOSITORY, api=self.api, sleep=self.sleep)

    def test_the_sites_are_read_at_the_urls_users_fetch(self):
        # As the live check reads them, through the CDN cache: the wait ends when the
        # check can see the new manifest, not merely when the deploy is done.
        requests = []
        def opened(request, timeout):
            requests.append(request)
            return io.BytesIO(json.dumps({"source_revision": self.PUSHED}).encode())
        with patch.object(audit.urllib.request, "urlopen", side_effect=opened):
            self.assertEqual(audit.live_revision("https://ct-atlas.com/"), self.PUSHED)
        self.assertEqual([request.full_url for request in requests], ["https://ct-atlas.com/publication-manifest.json"])
        for body in (b"{}", b"[]", b"not json", json.dumps({"source_revision": "HEAD"}).encode(),
                     json.dumps({"source_revision": self.PUSHED.upper()}).encode()):
            with self.subTest(body=body), patch.object(audit.urllib.request, "urlopen", return_value=io.BytesIO(body)):
                self.assertIsNone(audit.live_revision(self.MAIN))
        with patch.object(audit.urllib.request, "urlopen", side_effect=OSError("offline")):
            self.assertIsNone(audit.live_revision(self.MAIN))

    def test_the_api_gets_the_job_token_in_a_header_only(self):
        requests = []
        def opened(request, timeout):
            requests.append(request)
            return io.BytesIO(b'{"status": "ahead"}')
        with patch.object(audit.urllib.request, "urlopen", side_effect=opened):
            with patch.dict(os.environ, {"GH_TOKEN": "job-token", "GITHUB_API_URL": "https://api.github.com"}):
                self.assertEqual(audit.github_api(f"repos/pro-map/CT-Atlas/compare/{self.PUSHED}...{self.LATER}"),
                                 {"status": "ahead"})
            # A try from a laptop asks the public API with no token.
            with patch.dict(os.environ, {"GH_TOKEN": ""}):
                audit.github_api(self.RUNS)
        self.assertEqual(requests[0].full_url,
                         f"https://api.github.com/repos/pro-map/CT-Atlas/compare/{self.PUSHED}...{self.LATER}")
        self.assertEqual(requests[0].get_header("Authorization"), "Bearer job-token")
        self.assertNotIn("job-token", requests[0].full_url)
        self.assertIsNone(requests[1].get_header("Authorization"))

    def test_the_mode_waits_for_the_revision_given_in_the_runs_repository(self):
        argv = ["daily_publication_audit.py", "wait-for-push", "--revision", self.PUSHED,
                "--url", self.MAIN, "--mirror-url", self.MIRROR]
        with patch.object(sys, "argv", argv), patch.dict(os.environ, {"GITHUB_REPOSITORY": self.REPOSITORY}), \
                patch.object(audit, "wait_for_push") as waited:
            audit.main()
        waited.assert_called_once_with(self.MAIN, self.MIRROR, self.PUSHED, self.REPOSITORY)


if __name__ == "__main__":
    unittest.main()
