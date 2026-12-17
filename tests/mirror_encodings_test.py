"""The compressed-download check of the mirror's chunked files, against a mirror on this
machine; the mirror workflow step that runs it; and the notice and the warning a deploy
gives before and when a derived file is first chunked.

No network: the fake mirror listens on 127.0.0.1, and curl downloads from it."""
import contextlib
import gzip
import hashlib
import http.server
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
import urllib.parse
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import check_mirror_encodings as checker
import compact_mirror_json as mirror

CURL = shutil.which("curl")
VERSION = checker.curl_version(CURL) if CURL else None
FEATURES = VERSION[1] if VERSION else None


def brotli_stored(data: bytes) -> bytes:
    """A valid brotli stream that stores the data in uncompressed meta-blocks (RFC 7932,
    section 9.2), so that the fake mirror needs no brotli package."""
    out, bits, count = bytearray(), 0, 0

    def put(value, width):
        nonlocal bits, count
        bits |= value << count
        count += width
        while count >= 8:
            out.append(bits & 0xFF)
            bits >>= 8
            count -= 8

    def align():
        nonlocal bits, count
        if count:
            out.append(bits & 0xFF)
            bits = count = 0

    put(0, 1)  # a window of 2^16 bytes
    for start in range(0, len(data), 1 << 14):
        block = data[start:start + (1 << 14)]
        put(0, 1)  # not the last meta-block
        put(0, 2)  # its length takes four nibbles
        put(len(block) - 1, 16)
        put(1, 1)  # stored uncompressed, from the next byte boundary
        align()
        out += block
    put(1, 1)  # the last meta-block,
    put(1, 1)  # and an empty one
    align()
    return bytes(out)


def zstd_raw(data: bytes) -> bytes:
    """A valid zstd frame that stores the data in raw blocks (RFC 8878, section 3.1),
    so that the fake mirror needs no zstd package."""
    out = bytearray(b"\x28\xb5\x2f\xfd")  # the magic number
    out += bytes([0, 6 << 3])  # no content size, checksum or dictionary; a window of 2^16 bytes
    blocks = [data[start:start + (1 << 16)] for start in range(0, len(data), 1 << 16)] or [b""]
    for index, block in enumerate(blocks):
        last = int(index == len(blocks) - 1)
        out += (last | len(block) << 3).to_bytes(3, "little")  # a raw block, stored as it is
        out += block
    return bytes(out)


ENCODERS = {"gzip": gzip.compress, "br": brotli_stored, "zstd": zstd_raw, "identity": bytes}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        site = self.server.site
        path = urllib.parse.urlsplit(self.path).path
        asked = self.headers.get("Accept-Encoding", "")
        site.requests.append((path, asked))
        # A document planned for the next reads of a path, such as the previous version's
        # shard manifest, or "404" for a version that has none.
        if site.document_plans.get(path):
            document = site.document_plans[path].pop(0)
            if document == "404":
                return self.reply(404, b"Not Found", {"Content-Type": "text/plain"})
            return self.reply(200, json.dumps(document).encode(), {"Content-Type": "application/json"})
        if path in site.documents:
            return self.reply(200, json.dumps(site.documents[path]).encode(), {"Content-Type": "application/json"})
        if path not in ("/events.json", "/events-lite.json"):
            return self.reply(404, b"Not Found", {"Content-Type": "text/plain"})
        # events-lite.json has its own plans and bytes, for a deploy that stages it as chunks.
        lite = path == "/events-lite.json"
        plans = site.lite_plans if lite else site.plans
        outcome = plans.get(asked, []).pop(0) if plans.get(asked) else "whole"
        if outcome == "503":
            return self.reply(503, b"Full dataset temporarily unavailable", {"Content-Type": "text/plain"})
        encoding = "identity" if outcome == "plain" else asked
        new, previous = ((site.lite_payload, site.lite_previous_payload) if lite
                         else (site.payload, site.previous_payload))
        # "previous": the whole file of the version a deploy replaced, as it answered on
        # 8 Dec 2026 while the deploy reached every server; "previous-cut": that one cut short;
        # "older": the whole file of the version before it.
        source = previous if outcome.startswith("previous") else site.older_payload if outcome == "older" else new
        payload = source[:len(source) // 3] if outcome in ("cut", "previous-cut") else source
        if outcome == "cut-at-previous":  # the new file, cut exactly where the previous one ends
            payload = source[:len(previous)]
        body = ENCODERS[encoding](payload)
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if encoding != "identity":
            self.send_header("Content-Encoding", encoding)
        # As the Worker does, from the shard manifest it read; Cloudflare weakens it when it compresses.
        etag = '"sha256-' + hashlib.sha256(source).hexdigest() + '"'
        if lite and outcome == "previous":
            # The previous version served events-lite.json whole, as a static asset: Cloudflare's own ETag.
            etag = '"' + hashlib.md5(source).hexdigest() + '"'
        self.send_header("ETag", etag if encoding == "identity" else "W/" + etag)
        self.send_header("CF-Ray", site.ray)
        # As Cloudflare does: a length for identity only, unless the body ends cleanly
        # short, as the cut replies of 27 Nov did. Then only the framing's end is seen.
        if encoding == "identity" and outcome in ("whole", "plain", "reset", "previous", "older"):
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body[:len(body) // 2] if outcome == "reset" else body)
        else:
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            sent = body[:len(body) // 2] if outcome == "reset" else body
            for start in range(0, len(sent), 8192):
                piece = sent[start:start + 8192]
                self.wfile.write(b"%x\r\n" % len(piece) + piece + b"\r\n")
            if outcome != "reset":
                self.wfile.write(b"0\r\n\r\n")
        # A reset leaves the body unfinished: the connection closes under it.
        self.close_connection = outcome == "reset"

    def reply(self, status, body, headers):
        self.send_response(status)
        for name, value in {**headers, "Content-Length": str(len(body))}.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)


def compacted(events) -> bytes:
    """A database as the mirror publishes it: compacted JSON whose one raw newline ends it."""
    return (json.dumps({"events": events}, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


class FakeMirror:
    """events.json served from chunks, events-lite.json and events-map.json whole."""

    def __init__(self):
        events = [{"id": f"{index:016x}", "title": f"عملية أمنية {index} 警方 😀", "summary": "quote\"d " * 20}
                  for index in range(400)]
        self.payload = compacted(events)
        self.sha256 = hashlib.sha256(self.payload).hexdigest()
        # The publication the deploy replaced: a few records fewer, as on 8 Dec, when its
        # events.json was 308,518 bytes smaller; and the one before it.
        self.previous_payload, self.older_payload = compacted(events[:390]), compacted(events[:380])
        # events-lite.json keeps fewer fields. It is downloaded once chunk_lite() stages it as chunks.
        lite = [{"id": event["id"], "title": event["title"]} for event in events]
        self.lite_payload, self.lite_previous_payload = compacted(lite), compacted(lite[:390])
        self.requests, self.plans, self.lite_plans, self.document_plans = [], {}, {}, {}
        # The CF-Ray of every download: Cloudflare ends it with the code of the location that answered.
        self.ray = "8f1e2d3c4b5a6978-CDG"
        whole = {"sha256_bytes": "0" * 64, "size_bytes": 10, "record_count": 1}
        self.publication = {"created_at": "2026-11-27T12:04:59+00:00", "source_revision": "a" * 40, "files": {
            "events.json": {"sha256_bytes": self.sha256, "size_bytes": len(self.payload), "record_count": 400},
            "events-lite.json": whole, "events-map.json": whole}}
        self.previous_publication = {"created_at": "2026-11-27T06:04:59+00:00", "source_revision": "b" * 40,
                                     "files": {**self.publication["files"], "events.json": {
                                         "sha256_bytes": hashlib.sha256(self.previous_payload).hexdigest(),
                                         "size_bytes": len(self.previous_payload), "record_count": 390}}}
        self.shards = {"format": mirror.SHARD_FORMAT, "filename": "events.json", "size_bytes": len(self.payload),
                       "sha256": self.sha256, "parts": [{"path": "_events/one.bin"}, {"path": "_events/two.bin"}]}
        self.previous_shards = {**self.shards, "size_bytes": len(self.previous_payload),
                                "sha256": self.previous_publication["files"]["events.json"]["sha256_bytes"]}
        self.documents = {"/publication-manifest.json": self.publication, "/events-shards.json": self.shards}
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.site = self
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def downloads(self, path="/events.json"):
        return [asked for requested, asked in self.requests if requested == path]

    def shrink(self):
        """A deploy after a retention cut: the publication it replaced is the larger one."""
        self.payload, self.previous_payload = self.previous_payload, self.payload
        files, before = self.publication["files"], self.previous_publication["files"]
        files["events.json"], before["events.json"] = before["events.json"], files["events.json"]
        self.sha256 = files["events.json"]["sha256_bytes"]
        self.shards, self.previous_shards = self.previous_shards, self.shards
        self.documents["/events-shards.json"] = self.shards

    def chunk_lite(self):
        """The first deploy that stages events-lite.json as chunks: the version it replaced
        served it whole, as a static asset."""
        for publication, payload, count in ((self.publication, self.lite_payload, 400),
                                            (self.previous_publication, self.lite_previous_payload, 390)):
            publication["files"]["events-lite.json"] = {"sha256_bytes": hashlib.sha256(payload).hexdigest(),
                                                        "size_bytes": len(payload), "record_count": count}
        lite = self.publication["files"]["events-lite.json"]
        self.documents["/events-lite-shards.json"] = {
            "format": mirror.SHARD_FORMAT, "filename": "events-lite.json", "size_bytes": lite["size_bytes"],
            "sha256": lite["sha256_bytes"], "parts": [{"path": "_events/lite-1.bin"}, {"path": "_events/lite-2.bin"}]}


class FakeMirrorCase(unittest.TestCase):
    # Every encoding this machine's curl decodes; CI's curl decodes them all.
    ENCODINGS = [encoding for encoding in checker.ENCODINGS
                 if not checker.missing_decoders(FEATURES or set(), [encoding])]

    def setUp(self):
        self.site = FakeMirror()
        self.addCleanup(self.site.close)

    def check(self, *extra, downloads=2, default_encodings=False):
        printed = io.StringIO()
        chosen = [] if default_encodings else ["--encodings", ",".join(self.ENCODINGS)]
        with contextlib.redirect_stdout(printed):
            status = checker.main(["--url", self.site.url, "--curl", CURL, "--downloads", str(downloads),
                                   *chosen, "--timeout", "60", *extra])
        return status, printed.getvalue()


@unittest.skipIf(FEATURES is None, "curl is not installed")
class CompressedDownloadCheckTests(FakeMirrorCase):
    def test_a_sound_mirror_passes_with_each_encoding_and_says_what_it_downloaded(self):
        self.assertIn("gzip", self.ENCODINGS)
        status, printed = self.check()
        self.assertEqual(status, 0, printed)
        self.assertEqual(self.site.downloads(), self.ENCODINGS * 2, "the encodings take turns")
        size = len(self.site.payload)
        for encoding in self.ENCODINGS:
            self.assertIn(f"events.json {encoding}: 2 of 2 whole; decoded sizes {size:,}, {size:,}", printed)
        self.assertIn(f"Content-Length {size:,}", printed)
        self.assertIn("Every download matched the publication manifest.", printed)

    def test_compressed_bodies_cut_short_with_a_clean_end_fail_and_show_their_sizes(self):
        # What the mirror did on 27 Nov: HTTP 200, a whole compressed stream, a third of the file.
        for encoding in self.ENCODINGS:
            if encoding != "identity":
                self.site.plans[encoding] = ["whole", "cut"]
        status, printed = self.check()
        self.assertEqual(status, 1, printed)
        size, cut = len(self.site.payload), len(self.site.payload) // 3
        self.assertIn(f"{cut:,} decoded: cut short, {size - cut:,} bytes missing", printed)
        self.assertIn(f"events.json gzip: 1 of 2 whole; decoded sizes {size:,}, {cut:,}", printed)
        self.assertIn("events.json identity: 2 of 2 whole", printed)
        self.assertIn("::error title=Mirror download check::events.json: 1 of 2 gzip downloads differ", printed)
        self.assertNotIn("Every download matched", printed)

    def test_by_default_it_also_downloads_zstd_the_encoding_chrome_edge_and_firefox_get(self):
        # They send "gzip, deflate, br, zstd", and the mirror answers them with zstd.
        missing = checker.missing_decoders(FEATURES, checker.ENCODINGS)
        if missing:
            self.skipTest(f"this curl cannot decode {', '.join(missing)}")
        self.site.plans["zstd"] = ["cut"]
        status, printed = self.check(downloads=1, default_encodings=True)
        self.assertEqual(status, 1, printed)
        self.assertIn("zstd", self.site.downloads())
        size, cut = len(self.site.payload), len(self.site.payload) // 3
        self.assertIn("events.json zstd 1/1: HTTP 200, zstd, no Content-Length", printed)
        self.assertIn(f"events.json zstd: 0 of 1 whole; decoded sizes {cut:,} (published {size:,})", printed)
        self.assertIn("::error title=Mirror download check::events.json: 1 of 1 zstd downloads differ", printed)
        for encoding in ("gzip", "br", "identity"):
            self.assertIn(f"events.json {encoding}: 1 of 1 whole", printed)

    def test_an_identity_body_that_ends_cleanly_short_fails_too(self):
        self.site.plans["identity"] = ["cut"]
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertIn("events.json identity 1/1: HTTP 200, identity, no Content-Length", printed)
        self.assertIn("cut short", printed)

    def test_a_connection_closed_under_the_body_fails(self):
        self.site.plans = {encoding: ["reset"] for encoding in self.ENCODINGS}
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 1, printed)
        for encoding in self.ENCODINGS:
            self.assertIn(f"events.json {encoding}: 0 of 1 whole", printed)
        self.assertIn("curl exit", printed)

    def test_an_error_status_fails(self):
        self.site.plans["gzip"] = ["503"]
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertIn("events.json gzip 1/1: HTTP 503", printed)

    def test_a_body_the_mirror_did_not_compress_counts_when_it_is_whole(self):
        self.site.plans["gzip"] = ["plain"]
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 0, printed)
        self.assertIn("events.json gzip 1/1: HTTP 200, identity (asked gzip)", printed)

    def test_only_the_files_served_from_chunks_are_downloaded(self):
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 0, printed)
        paths = {path for path, _ in self.site.requests}
        self.assertEqual(paths, {"/publication-manifest.json", "/events-shards.json", "/events-lite-shards.json",
                                 "/events-map-shards.json", "/events.json"})
        self.assertIn("events-lite.json: served whole, as a static asset; not downloaded", printed)
        self.assertIn("events-map.json: served whole, as a static asset; not downloaded", printed)

    def test_a_shard_manifest_for_other_bytes_fails_without_a_download(self):
        self.site.shards["sha256"] = "f" * 64
        status, printed = self.check()
        self.assertEqual(status, 1, printed)
        self.assertIn("events.json: events-shards.json names other bytes than the publication manifest", printed)
        self.assertEqual(self.site.downloads(), [])

    def test_a_local_manifest_replaces_the_one_the_mirror_serves(self):
        # The workflow compares with the manifest it has just deployed, not with what is served.
        with tempfile.TemporaryDirectory() as folder:
            expected = Path(folder) / "publication-manifest.json"
            local = json.loads(json.dumps(self.site.publication))
            local["files"]["events.json"]["sha256_bytes"] = "e" * 64
            expected.write_text(json.dumps(local), encoding="utf-8")
            status, printed = self.check("--expected", str(expected))
        self.assertEqual(status, 1, printed)
        self.assertNotIn("/publication-manifest.json", [path for path, _ in self.site.requests])
        self.assertIn("names other bytes than the publication manifest", printed)

    def test_a_mirror_with_nothing_in_chunks_passes_without_a_download(self):
        del self.site.documents["/events-shards.json"]
        status, printed = self.check()
        self.assertEqual(status, 0, printed)
        self.assertIn("No publication file is served from chunks; nothing to download.", printed)
        self.assertEqual(self.site.downloads(), [])

    def test_a_mirror_without_a_publication_manifest_fails(self):
        del self.site.documents["/publication-manifest.json"]
        status, printed = self.check()
        self.assertEqual(status, 1, printed)
        self.assertIn("The mirror serves no readable publication-manifest.json", printed)
        self.assertEqual(self.site.downloads(), [])


@unittest.skipIf(FEATURES is None, "curl is not installed")
class DeployRolloutTests(FakeMirrorCase):
    """While a deploy reaches every server, some requests still get the version it replaced.
    On 8 Dec 2026 (run 48126300740) two of 20 downloads, 39 and 67 s after the deploy, were the
    whole previous events.json, and the check failed them as cut short."""

    def setUp(self):
        super().setUp()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.before = self.folder / "mirror-publication-before.json"
        self.record()
        for name, value in (("PREVIOUS_PAUSE", 0), ("PREVIOUS_WINDOW", 300)):
            patcher = patch.object(checker, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def record(self):
        """What the workflow saves before the deploy: the publication the mirror then served."""
        self.before.write_text(json.dumps(self.site.previous_publication), encoding="utf-8")

    @contextlib.contextmanager
    def clock(self, seconds):
        """The real window and pause, on a clock that each pause moves on by these seconds;
        gives the pauses taken."""
        real_sleep, real_monotonic, pauses = time.sleep, time.monotonic, []

        def sleep(wanted):
            if wanted != 15:  # subprocess sleeps too while it waits for curl
                return real_sleep(wanted)
            pauses.append(wanted)

        with patch.object(checker, "PREVIOUS_PAUSE", 15), patch.object(checker.time, "sleep", sleep), \
                patch.object(checker.time, "monotonic", lambda: real_monotonic() + seconds * len(pauses)):
            yield pauses

    def staged(self, *names):
        staging = self.folder / "_pages_mirror"
        staging.mkdir(exist_ok=True)
        for name in names:
            (staging / name).write_text("{}", encoding="utf-8")
        return staging

    def test_the_whole_previous_publication_is_downloaded_again_and_not_counted(self):
        first, last = self.ENCODINGS[0], self.ENCODINGS[-1]
        self.site.plans = {first: ["previous"], last: ["whole", "previous"]}
        status, printed = self.check("--previous", str(self.before))
        self.assertEqual(status, 0, printed)
        size, before = len(self.site.payload), len(self.site.previous_payload)
        self.assertIn(f"{before:,} decoded: the whole previous publication, ", printed)
        self.assertIn(f"events.json {first} 1/2: HTTP 200, {first}", printed)
        for encoding in self.ENCODINGS:
            self.assertIn(f"events.json {encoding}: 2 of 2 whole; decoded sizes {size:,}, {size:,}", printed)
        self.assertEqual(len(self.site.downloads()), 2 * len(self.ENCODINGS) + 2, "each slot downloaded again once")
        sha = self.site.previous_publication["files"]["events.json"]["sha256_bytes"]
        # The last of them came in the final round: a warning, not a notice.
        self.assertIn(f"::warning title=Mirror download check::events.json: the whole previous publication "
                      f"(sha256 {sha[:16]}) answered 2 times", printed)
        self.assertIn(f"sha256 {sha[:16]}, ETag ", printed)
        self.assertIn("Every download matched the publication manifest.", printed)

    def test_the_previous_publication_fails_once_the_window_has_ended(self):
        self.site.plans = {self.ENCODINGS[0]: ["previous"]}
        with patch.object(checker, "PREVIOUS_WINDOW", 0):
            status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertRegex(printed, r"decoded: still the previous publication \d+\.\d s after the check began "
                                  r"\(0 s allowed\)")
        self.assertEqual(len(self.site.downloads()), len(self.ENCODINGS), "nothing downloaded again")
        self.assertIn(f"::error title=Mirror download check::events.json: 1 of 1 {self.ENCODINGS[0]} downloads differ",
                      printed)

    def test_a_cut_body_still_fails_at_once_and_is_never_downloaded_again(self):
        # What the check is for (27 Nov 2026). The previous manifest excuses its own whole
        # bytes only: not a cut new file, not a cut previous file, not an error status.
        first, last = self.ENCODINGS[0], self.ENCODINGS[-1]
        self.site.plans = {first: ["cut"], last: ["previous-cut"]}
        if len(self.ENCODINGS) > 2:
            self.site.plans[self.ENCODINGS[1]] = ["503"]
        status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertEqual(len(self.site.downloads()), len(self.ENCODINGS), "nothing downloaded again")
        size = len(self.site.payload)
        self.assertIn(f"{size // 3:,} decoded: cut short, {size - size // 3:,} bytes missing", printed)
        self.assertIn(f"events.json {first}: 0 of 1 whole", printed)
        self.assertIn(f"events.json {last}: 0 of 1 whole", printed)
        self.assertNotIn("previous publication", printed.split("Previous publication:", 1)[1])

    def test_without_a_previous_manifest_the_check_stays_strict_and_shows_what_it_got(self):
        unusable = []
        for name, text in (("list.json", "[1]"), ("deep.json", "[" * 100_000), ("cut.json", '{"files":')):
            (self.folder / name).write_text(text, encoding="utf-8")
            unusable.append(["--previous", str(self.folder / name)])
        for extra in ([], ["--previous", str(self.folder / "missing.json")], *unusable):
            with self.subTest(extra=extra):
                self.site.plans = {self.ENCODINGS[0]: ["previous"]}
                self.site.requests.clear()
                status, printed = self.check(*extra, downloads=1)
                self.assertEqual(status, 1, printed)
                missing = len(self.site.payload) - len(self.site.previous_payload)
                self.assertIn(f"cut short, {missing:,} bytes missing", printed)
                sha = self.site.previous_publication["files"]["events.json"]["sha256_bytes"]
                self.assertIn(f"sha256 {sha[:16]}, ETag ", printed, "a later reader can tell it from a cut")
                if extra:
                    self.assertRegex(printed, r"No previous publication \(.*: \w+: .*\): every download must be")

    def test_a_previous_manifest_that_lists_none_of_the_files_says_it_excuses_nothing(self):
        for files in (None, [], {"events.json": {"sha256_bytes": "ab" * 32, "size_bytes": True}}):
            with self.subTest(files=files):
                self.before.write_text(json.dumps({"source_revision": "b" * 40, "files": files}), encoding="utf-8")
                status, printed = self.check("--previous", str(self.before), downloads=1)
                self.assertEqual(status, 0, printed)
                self.assertIn("it lists no size and SHA-256 for these files: every download must be the new file.",
                              printed)
        self.record()
        status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertIn("; a whole copy of its events.json, ", printed)

    def test_each_answer_of_the_previous_version_is_asked_for_again_after_the_pause(self):
        self.site.document_plans["/events-shards.json"] = [self.site.previous_shards]
        self.site.plans = {self.ENCODINGS[0]: ["previous"]}
        with self.clock(0) as pauses:
            status, printed = self.check("--previous", str(self.before))
        self.assertEqual(status, 0, printed)
        self.assertEqual(pauses, [15, 15], "one for the shard manifest, one for the download")

    def test_the_window_starts_once_with_the_check(self):
        # 160 s a pause: the second pause of the whole check ends the 300 s, whatever took the first.
        first, staging = self.ENCODINGS[0], self.staged("events-shards.json", "events-lite-shards.json")
        options = ("--previous", str(self.before), "--staged", str(staging))
        with self.subTest(first_pause="the shard manifest"):
            self.site.document_plans["/events-shards.json"] = [self.site.previous_shards]
            self.site.plans = {first: ["previous", "previous"]}
            with self.clock(160) as pauses:
                status, printed = self.check("--previous", str(self.before), downloads=1)
            self.assertEqual((status, len(pauses)), (1, 2), printed)
        with self.subTest(first_pause="another file"):
            self.site.chunk_lite()
            self.record()
            self.site.plans, self.site.lite_plans = {first: ["previous"]}, {first: ["previous", "previous"]}
            with self.clock(160) as pauses:
                status, printed = self.check(*options, downloads=1)
            self.assertEqual((status, len(pauses)), (1, 2), printed)
            self.assertRegex(printed, rf"events-lite\.json {first} 1/1: .* still the previous publication 32\d\.\d s ")

    def test_answers_after_the_window_are_named_in_a_warning(self):
        # Otherwise the run shows only downloads that "differ", as it would for a cut.
        first = self.ENCODINGS[0]
        self.site.plans = {first: ["previous"] * 3}
        with self.clock(160):
            status, printed = self.check("--previous", str(self.before))
        self.assertEqual(status, 1, printed)
        self.assertIn(f"events.json {first}: 1 of 2 whole", printed)
        self.assertRegex(printed, r"(?m)^::warning title=Mirror download check::events\.json: the whole previous "
                                  r"publication .* answered 3 times, the last 32\d\.\d s after the check began: .* "
                                  r"1 came after the 300 s window and failed the check\.$")

    def test_a_staging_folder_without_chunks_stops_the_check(self):
        # The wrong folder would skip every file and pass.
        for folder in (self.staged(), self.folder / "missing"):
            refused = io.StringIO()
            with self.subTest(folder=folder), contextlib.redirect_stderr(refused), \
                    self.assertRaises(SystemExit) as stopped:
                self.check("--staged", str(folder))
            self.assertEqual(stopped.exception.code, 2, refused.getvalue())
        self.assertEqual(self.site.downloads(), [])

    def test_the_previous_shard_manifest_is_read_again_and_fails_once_the_window_has_ended(self):
        self.site.document_plans["/events-shards.json"] = [self.site.previous_shards]
        status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertEqual(status, 0, printed)
        self.assertIn("events.json: the mirror serves the previous publication's events-shards.json, ", printed)
        self.assertEqual([path for path, _ in self.site.requests].count("/events-shards.json"), 2)
        self.site.requests.clear()
        self.site.document_plans["/events-shards.json"] = [self.site.previous_shards]
        with patch.object(checker, "PREVIOUS_WINDOW", 0):
            status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertRegex(printed, r"events\.json: the mirror serves the previous publication's events-shards\.json, "
                                  r"still \d+\.\d s after the check began \(0 s allowed\)")
        self.assertEqual(self.site.downloads(), [])

    def test_a_file_staged_as_chunks_is_downloaded_even_while_the_previous_version_serves_it_whole(self):
        # The first deploy that chunks events-lite.json (late December 2026): the version it
        # replaces has no events-lite-shards.json, and its 404 made the check skip the file.
        self.site.document_plans["/events-shards.json"] = ["404"]
        status, printed = self.check("--staged", str(self.staged("events-shards.json")), downloads=1)
        self.assertEqual(status, 0, printed)
        self.assertIn("events.json: this deploy staged events-shards.json, but the mirror answers 404 for it, ", printed)
        self.assertEqual(len(self.site.downloads()), len(self.ENCODINGS))
        for name in ("events-lite.json", "events-map.json"):
            self.assertIn(f"{name}: staged whole, as a static asset; not downloaded", printed)
        self.assertNotIn("/events-lite-shards.json", {path for path, _ in self.site.requests})
        self.site.requests.clear()
        self.site.document_plans["/events-shards.json"] = ["404"]
        with patch.object(checker, "PREVIOUS_WINDOW", 0):
            status, printed = self.check("--staged", str(self.staged()), downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertRegex(printed, r"events\.json: this deploy staged events-shards\.json, but the mirror answers 404 "
                                  r"for it, still \d+\.\d s after the check began \(0 s allowed\)")
        self.assertEqual(self.site.downloads(), [])

    def test_without_staged_a_404_still_means_served_whole(self):
        # A check by hand knows no staging folder: as before, the mirror says which files are chunked.
        self.site.document_plans["/events-shards.json"] = ["404"]
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 0, printed)
        self.assertIn("events.json: served whole, as a static asset; not downloaded", printed)
        self.assertEqual(self.site.downloads(), [])

    def test_after_a_retention_cut_the_larger_previous_file_is_downloaded_again_too(self):
        # A deploy that drops old records publishes fewer bytes than the one it replaces,
        # so a whole previous file reads "too long", not "cut short".
        self.site.shrink()
        self.record()
        size, before = len(self.site.payload), len(self.site.previous_payload)
        self.site.plans = {self.ENCODINGS[0]: ["previous"]}
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertIn(f"{before:,} decoded: {before - size:,} bytes too long", printed)
        self.site.requests.clear()
        self.site.plans = {self.ENCODINGS[0]: ["previous"]}
        status, printed = self.check("--previous", str(self.before))
        self.assertEqual(status, 0, printed)
        self.assertIn(f"{before:,} decoded: the whole previous publication, ", printed)
        self.assertEqual(len(self.site.downloads()), 2 * len(self.ENCODINGS) + 1, "downloaded again once")
        for encoding in self.ENCODINGS:
            self.assertIn(f"events.json {encoding}: 2 of 2 whole; decoded sizes {size:,}, {size:,}", printed)
        self.assertIn("::notice title=Mirror download check::events.json: the whole previous publication ", printed)

    def test_the_new_file_cut_where_the_previous_one_ends_fails_at_once(self):
        # The previous file's size never excuses a body by itself: its bytes must match too.
        first, last = self.ENCODINGS[0], self.ENCODINGS[-1]
        self.site.plans = {first: ["cut-at-previous"], last: ["cut-at-previous"]}
        status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertEqual(len(self.site.downloads()), len(self.ENCODINGS), "nothing downloaded again")
        size, before = len(self.site.payload), len(self.site.previous_payload)
        self.assertEqual(printed.count(f"{before:,} decoded: cut short, {size - before:,} bytes missing"), 2, printed)
        for encoding in (first, last):
            self.assertIn(f"events.json {encoding}: 0 of 1 whole", printed)
        sha = self.site.previous_publication["files"]["events.json"]["sha256_bytes"]
        self.assertNotIn(sha[:16], printed, "never taken for the previous file")

    def test_with_a_window_an_endless_previous_publication_is_downloaded_again_then_fails(self):
        # A server that never takes the deploy: the window ends the downloads long before its answers run out.
        first = self.ENCODINGS[0]
        self.site.plans = {first: ["previous"] * 1000}
        started = time.monotonic()
        with patch.object(checker, "PREVIOUS_WINDOW", 2), patch.object(checker, "PREVIOUS_PAUSE", 0.2):
            status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertLess(time.monotonic() - started, 60, "the window ends the downloads")
        self.assertEqual(status, 1, printed)
        self.assertRegex(printed, r"decoded: still the previous publication \d+\.\d s after the check began "
                                  r"\(2 s allowed\)")
        self.assertGreater(self.site.downloads().count(first), 1, "downloaded again while the window lasted")
        self.assertIn(f"::error title=Mirror download check::events.json: 1 of 1 {first} downloads differ", printed)

    def test_with_a_window_an_endless_previous_shard_manifest_is_read_again_then_fails(self):
        self.site.document_plans["/events-shards.json"] = [self.site.previous_shards] * 1000
        started = time.monotonic()
        with patch.object(checker, "PREVIOUS_WINDOW", 2), patch.object(checker, "PREVIOUS_PAUSE", 0.2):
            status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertLess(time.monotonic() - started, 60, "the window ends the reads")
        self.assertEqual(status, 1, printed)
        self.assertRegex(printed, r"events\.json: the mirror serves the previous publication's events-shards\.json, "
                                  r"still \d+\.\d s after the check began \(2 s allowed\)")
        self.assertGreater([path for path, _ in self.site.requests].count("/events-shards.json"), 1,
                           "read again while the window lasted")
        self.assertEqual(self.site.downloads(), [])

    def test_the_first_chunked_events_lite_json_is_checked_while_the_previous_version_serves_it_whole(self):
        # Expected on 22-29 Dec 2026. The version the deploy replaces answers 404 for
        # events-lite-shards.json, and sends events-lite.json whole, as a static asset,
        # with Cloudflare's own ETag rather than the Worker's sha256 one.
        site = self.site
        site.chunk_lite()
        self.record()
        site.document_plans["/events-lite-shards.json"] = ["404"]
        site.lite_plans = {self.ENCODINGS[0]: ["previous"]}
        staging = self.staged("events-shards.json", "events-lite-shards.json")
        status, printed = self.check("--previous", str(self.before), "--staged", str(staging))
        self.assertEqual(status, 0, printed)
        self.assertIn("events-lite.json: this deploy staged events-lite-shards.json, but the mirror answers 404 "
                      "for it, ", printed)
        size, before = len(site.lite_payload), len(site.lite_previous_payload)
        self.assertIn(f"events-lite.json: served from 2 chunks, {size:,} bytes", printed)
        static = '"' + hashlib.md5(site.lite_previous_payload).hexdigest() + '"'
        self.assertRegex(printed, rf"events-lite\.json {self.ENCODINGS[0]} 1/2: .* {before:,} decoded: the whole "
                                  rf"previous publication, .*, ETag (W/)?{static}, CF-Ray ")
        for encoding in self.ENCODINGS:
            self.assertIn(f"events-lite.json {encoding}: 2 of 2 whole; decoded sizes {size:,}, {size:,}", printed)
        self.assertEqual(len(site.downloads("/events-lite.json")), 2 * len(self.ENCODINGS) + 1)
        sha = site.previous_publication["files"]["events-lite.json"]["sha256_bytes"]
        self.assertIn(f"::notice title=Mirror download check::events-lite.json: the whole previous publication "
                      f"(sha256 {sha[:16]}) answered 1 time, ", printed)
        self.assertIn("Every download matched the publication manifest.", printed)
        # A check by hand knows no staging folder: as before, the 404 means served whole.
        site.requests.clear()
        site.document_plans["/events-lite-shards.json"] = ["404"]
        status, printed = self.check("--previous", str(self.before))
        self.assertEqual(status, 0, printed)
        self.assertIn("events-lite.json: served whole, as a static asset; not downloaded", printed)
        self.assertEqual(site.downloads("/events-lite.json"), [])

    def test_an_answer_of_the_version_before_the_previous_one_fails_at_once(self):
        # Only the publication this deploy replaced is excused. An older one, as when two
        # deploys come minutes apart, fails like any other difference.
        self.site.plans = {self.ENCODINGS[0]: ["older"]}
        status, printed = self.check("--previous", str(self.before), downloads=1)
        self.assertEqual(status, 1, printed)
        self.assertEqual(len(self.site.downloads()), len(self.ENCODINGS), "nothing downloaded again")
        size, older = len(self.site.payload), len(self.site.older_payload)
        self.assertIn(f"{older:,} decoded: cut short, {size - older:,} bytes missing", printed)
        self.assertIn(f"sha256 {hashlib.sha256(self.site.older_payload).hexdigest()[:16]}, ETag ", printed)
        self.assertEqual(printed.count("::notice") + printed.count("::warning"), 0, printed)

    def test_a_previous_answer_in_the_final_round_raises_a_warning_instead_of_the_notice(self):
        # The window bounds only the answers seen while the check downloads: after one in the
        # final round, few or no downloads show that the deploy had reached every server.
        sha = self.site.previous_publication["files"]["events.json"]["sha256_bytes"]
        said = (rf"title=Mirror download check::events\.json: the whole previous publication \(sha256 {sha[:16]}\) "
                r"answered 1 time, the last \d+\.\d s after the check began: the deploy had not yet reached every "
                r"server\. Each answer was downloaded again and not counted\.")
        final = re.escape(" The last one came in the final round: the deploy may not have reached every server "
                          "when the check ended.")
        for answers, annotation, added in ((["previous"], "notice", ""), (["whole", "previous"], "warning", final)):
            with self.subTest(annotation=annotation):
                self.site.plans = {self.ENCODINGS[0]: answers}
                status, printed = self.check("--previous", str(self.before))
                self.assertEqual(status, 0, printed)
                self.assertRegex(printed, rf"(?m)^::{annotation} {said}{added}$")
                self.assertEqual(printed.count("::notice") + printed.count("::warning"), 1, printed)

    def test_a_line_that_is_not_whole_names_the_cloudflare_location_that_answered(self):
        # On 8 Dec 2026 no CF-Ray was kept, so where the previous version still answered is unknown.
        first, last = self.ENCODINGS[0], self.ENCODINGS[-1]
        self.site.plans = {first: ["cut"], last: ["503"]}
        status, printed = self.check(downloads=1)
        self.assertEqual(status, 1, printed)
        cut = hashlib.sha256(self.site.payload[:len(self.site.payload) // 3]).hexdigest()
        self.assertIn(f"; sha256 {cut[:16]}, ETag W/\"sha256-{self.site.sha256}\", CF-Ray {self.site.ray})", printed)
        # An answer without an ETag or a CF-Ray, such as the fake's 503, shows "none".
        unavailable = hashlib.sha256(b"Full dataset temporarily unavailable").hexdigest()
        self.assertIn(f"events.json {last} 1/1: HTTP 503, ", printed)
        self.assertIn(f"; sha256 {unavailable[:16]}, ETag none, CF-Ray none)", printed)
        whole = [line for line in printed.splitlines() if line.startswith("events.json ") and ": whole (" in line]
        self.assertEqual(len(whole), len(self.ENCODINGS) - 2, printed)
        self.assertEqual([line for line in whole if "CF-Ray" in line], [], "a whole line stays short")


class PreviousPublicationRuleTests(unittest.TestCase):
    """Only a clean, whole copy of the previous publication's bytes is ever downloaded again."""
    ENTRY = {"sha256_bytes": "ab" * 32, "size_bytes": 1000}

    def result(self, **change):
        return {"curl_exit": 0, "status": 200, "decoded_bytes": 1000, "sha256": "ab" * 32, **change}

    def test_the_rule(self):
        self.assertTrue(checker.same_bytes(self.result(), self.ENTRY))
        for change in ({"sha256": "cd" * 32}, {"decoded_bytes": 999}, {"curl_exit": 18}, {"curl_exit": None},
                       {"status": 206}, {"status": 503}):
            with self.subTest(change=change):
                self.assertFalse(checker.same_bytes(self.result(**change), self.ENTRY))
        self.assertFalse(checker.same_bytes(self.result(), None))

    def test_a_cut_body_cannot_end_like_a_whole_file(self):
        # Compaction keeps one raw newline, the last byte (JSON escapes the ones in strings),
        # so no shorter piece of a published file can equal another whole published file.
        raw = json.dumps({"events": [{"summary": "two\nlines", "title": "x"}]}, indent=2).encode()
        compact = mirror.compact_json_bytes(raw)
        self.assertEqual((compact.count(b"\n"), compact[-1:]), (1, b"\n"))

    def test_the_window_and_the_pause(self):
        self.assertEqual((checker.PREVIOUS_WINDOW, checker.PREVIOUS_PAUSE), (300, 15))


class CheckerSetupTests(unittest.TestCase):
    def test_plain_http_reaches_only_this_machine(self):
        self.assertEqual(checker.check_url("https://ct-atlas-mirror.fairpeace.workers.dev/"),
                         "https://ct-atlas-mirror.fairpeace.workers.dev")
        self.assertEqual(checker.check_url("http://127.0.0.1:8080"), "http://127.0.0.1:8080")
        for url in ("http://ct-atlas-mirror.fairpeace.workers.dev", "ftp://127.0.0.1/", "https://", "mirror"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                checker.check_url(url)

    def test_each_encoding_needs_its_decoder_in_curl(self):
        windows_curl = {"alt-svc", "AsynchDNS", "HSTS", "IPv6", "Largefile", "libz", "SSL", "UnixSockets"}
        self.assertEqual(checker.missing_decoders(windows_curl, ["gzip", "br", "zstd", "identity"]), ["br", "zstd"])
        self.assertEqual(checker.missing_decoders(windows_curl | {"brotli", "zstd"}, ["gzip", "br", "zstd"]), [])

    @unittest.skipUnless(os.environ.get("GITHUB_ACTIONS") == "true", "only on GitHub's runners")
    def test_the_runners_curl_decodes_every_default_encoding(self):
        # The mirror job runs the check with the defaults on the same Ubuntu image: a curl
        # without zstd there would stop it with status 2 after every deploy with chunks.
        self.assertIsNotNone(FEATURES, "curl is not installed")
        self.assertEqual(checker.missing_decoders(FEATURES, checker.ENCODINGS), [], VERSION and VERSION[0])

    def test_a_curl_that_cannot_decode_brotli_stops_the_check_before_any_request(self):
        refused = io.StringIO()
        with patch.object(checker, "curl_version", return_value=("curl 8.23.0 (Windows)", {"libz", "SSL"})), \
                patch.object(checker, "read_json") as read, \
                contextlib.redirect_stderr(refused), self.assertRaises(SystemExit) as stopped:
            checker.main(["--url", "https://ct-atlas-mirror.fairpeace.workers.dev"])
        self.assertEqual(stopped.exception.code, 2)
        self.assertIn("cannot decode br", refused.getvalue())
        read.assert_not_called()

    def test_the_defaults_are_five_downloads_with_gzip_br_zstd_and_identity(self):
        self.assertEqual((checker.DOWNLOADS, checker.ENCODINGS), (5, ("gzip", "br", "zstd", "identity")))


class MirrorWorkflowGateTests(unittest.TestCase):
    """After each deploy that staged a file as chunks, the mirror workflow downloads the
    chunked files as browsers do; the verify step before it asks for identity only."""
    SOURCE = (ROOT / ".github/workflows/deploy-cloudflare-mirror.yml").read_text(encoding="utf-8")
    NAME = "Check compressed downloads of the chunked files"
    COMMAND = ('python3 tools/check_mirror_encodings.py --url "https://ct-atlas-mirror.fairpeace.workers.dev" '
               '--expected _pages_mirror/publication-manifest.json --previous mirror-publication-before.json '
               '--staged _pages_mirror')
    RECORD = "Record the publication the mirror serves before the deploy"
    DEPLOY_IF = "        if: steps.cloudflare.outputs.configured == 'true' && steps.current.outputs.skip != 'true'\n"

    def steps(self):
        return re.split(r"(?m)^      - (?=name: )", self.SOURCE)[1:]

    def step(self, name=None):
        name = name or self.NAME
        found = [text for text in self.steps() if text.startswith(f"name: {name}\n")]
        self.assertEqual(len(found), 1, name)
        return found[0]

    def script(self, name=None):
        """The run: | block, as the runner's bash receives it."""
        lines = []
        for line in self.step(name).split("        run: |\n", 1)[1].splitlines():
            if line.strip() and not line.startswith("          "):
                break
            lines.append(line)
        return textwrap.dedent("\n".join(lines)) + "\n"

    def test_the_check_follows_the_verify_step_on_its_condition_and_can_turn_the_run_red(self):
        names = [text.split("\n", 1)[0][len("name: "):].strip() for text in self.steps()]
        self.assertEqual(names[names.index("Verify the data actually served by the mirror") + 1], self.NAME)
        step = self.step()
        self.assertIn("        if: steps.cloudflare.outputs.configured == 'true' && steps.current.outputs.skip != 'true'\n",
                      step)
        self.assertIn("        shell: bash\n", step)
        self.assertNotIn("continue-on-error", step)
        self.assertIn(self.COMMAND, step)

    def test_a_change_to_the_check_runs_the_workflow(self):
        self.assertIn('      - "tools/check_mirror_encodings.py"\n', self.SOURCE)

    @unittest.skipIf(shutil.which("bash") is None, "bash is not installed")
    def test_it_runs_only_when_the_deploy_staged_a_file_as_chunks_and_fails_with_the_check(self):
        def run(staged, answer):
            with tempfile.TemporaryDirectory() as folder:
                staging = Path(folder, "_pages_mirror")
                staging.mkdir()
                for name in staged:
                    (staging / name).write_text("{}", encoding="utf-8")
                stub = f'python3() {{ echo "ran: python3 $*"; return {answer}; }}\n'
                return subprocess.run([shutil.which("bash"), "-eo", "pipefail", "-c", stub + self.script()],
                                      cwd=folder, capture_output=True, text=True, check=False)

        whole = run(["events.json", "events-lite.json", "events-map.json"], 0)
        self.assertEqual((whole.returncode, whole.stdout.strip()),
                         (0, "No publication file is staged as chunks; nothing to check."), whole.stderr)
        chunked = run(["events-shards.json", "events-lite.json", "events-map.json"], 0)
        self.assertEqual((chunked.returncode, chunked.stdout.strip()), (0, "ran: " + self.COMMAND.replace('"', "")))
        failed = run(["events-shards.json", "events-lite-shards.json"], 1)
        self.assertEqual(failed.returncode, 1, "a failed check turns the run red")

    def test_the_publication_before_the_deploy_is_recorded_on_the_deploys_condition(self):
        names = [text.split("\n", 1)[0][len("name: "):].strip() for text in self.steps()]
        self.assertEqual(names.index(self.RECORD) + 1, names.index("Deploy identical static mirror"))
        self.assertLess(names.index("Skip a revision the mirror already serves"), names.index(self.RECORD))
        step = self.step(self.RECORD)
        self.assertIn(self.DEPLOY_IF, step)
        self.assertNotIn("continue-on-error", step)
        self.assertIn("https://ct-atlas-mirror.fairpeace.workers.dev/publication-manifest.json", step)
        self.assertIn("--output mirror-publication-before.json", step)
        # --fail leaves no error page as a record; --max-time is the step's only time bound.
        self.assertIn("--fail --max-time 30 ", step)
        proof = self.step("Retain mirror publication proof")
        self.assertIn("            mirror-publication-before.json\n", proof)

    @unittest.skipIf(shutil.which("bash") is None, "bash is not installed")
    def test_a_mirror_that_does_not_answer_before_the_deploy_leaves_no_record_and_no_failure(self):
        def run(stub):
            with tempfile.TemporaryDirectory() as folder:
                result = subprocess.run([shutil.which("bash"), "-eo", "pipefail", "-c", stub + self.script(self.RECORD)],
                                        cwd=folder, capture_output=True, text=True, check=False)
                return result, Path(folder, "mirror-publication-before.json").is_file()

        # curl --fail exits 22 on an HTTP error and may leave part of a body behind.
        failed, kept = run('curl() { echo partial > mirror-publication-before.json; return 22; }\n')
        self.assertEqual((failed.returncode, kept), (0, False), failed.stderr)
        self.assertIn("every download must be the new file", failed.stdout)
        answered, kept = run('curl() { echo "{}" > mirror-publication-before.json; }\n')
        self.assertEqual((answered.returncode, kept), (0, True), answered.stderr)


class ChunkSwitchVisibilityTests(unittest.TestCase):
    """events-lite.json and events-map.json cross the 25 MiB asset cap in late December:
    the run says so before, and when they first go through the Worker's chunk path."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.source = Path(self.tmp.name) / "source.json"
        self.source.write_text(json.dumps({"events": [{"id": "a", "summary": "x" * 200}]}), encoding="utf-8")
        self.size = len(mirror.compact_json_bytes(self.source.read_bytes()))

    def stage(self, name, *, limit, near):
        printed = io.StringIO()
        with patch.object(mirror, "NEAR_CAP_BYTES", near), contextlib.redirect_stdout(printed):
            report = mirror.write_mirror_copy(self.source, Path(self.tmp.name) / "staging" / name,
                                              limit=limit, chunk_bytes=64)
        return report, printed.getvalue()

    def test_a_derived_file_staged_as_chunks_raises_a_warning(self):
        for name in ("events-lite.json", "events-map.json"):
            with self.subTest(name=name):
                report, printed = self.stage(name, limit=self.size - 1, near=10)
                self.assertEqual(report["format"], mirror.SHARD_FORMAT)
                self.assertIn(f"::warning::{name} is {self.size:,} bytes, over the {self.size - 1:,}-byte asset cap", printed)
                self.assertIn(f"from {len(report['parts'])} chunks", printed)
                self.assertNotIn("::notice::", printed)

    def test_a_derived_file_near_the_cap_raises_a_notice(self):
        for name in ("events-lite.json", "events-map.json"):
            with self.subTest(name=name):
                report, printed = self.stage(name, limit=self.size, near=self.size - 1)
                self.assertEqual(report["format"], "single-json")
                self.assertIn(f"::notice::{name} is {self.size:,} bytes", printed)
                self.assertNotIn("::warning::", printed)

    def test_events_json_and_small_files_stay_quiet(self):
        _, chunked = self.stage("events.json", limit=self.size - 1, near=10)
        self.assertNotIn("::", chunked, "events.json is always chunked: that is no news")
        _, small = self.stage("events-lite.json", limit=self.size, near=self.size)
        self.assertNotIn("::", small)

    def test_the_notice_comes_three_mib_before_the_cap(self):
        self.assertEqual((mirror.NEAR_CAP_BYTES, mirror.MAX_ASSET_BYTES), (22 * 1024 * 1024, 25 * 1024 * 1024))


if __name__ == "__main__":
    unittest.main()
