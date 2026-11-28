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
        if path in site.documents:
            return self.reply(200, json.dumps(site.documents[path]).encode(), {"Content-Type": "application/json"})
        if path != "/events.json":
            return self.reply(404, b"Not Found", {"Content-Type": "text/plain"})
        outcome = site.plans.get(asked, []).pop(0) if site.plans.get(asked) else "whole"
        if outcome == "503":
            return self.reply(503, b"Full dataset temporarily unavailable", {"Content-Type": "text/plain"})
        encoding = "identity" if outcome == "plain" else asked
        payload = site.payload[:len(site.payload) // 3] if outcome == "cut" else site.payload
        body = ENCODERS[encoding](payload)
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if encoding != "identity":
            self.send_header("Content-Encoding", encoding)
        # As Cloudflare does: a length for identity only, unless the body ends cleanly
        # short, as the cut replies of 27 Nov did. Then only the framing's end is seen.
        if encoding == "identity" and outcome in ("whole", "plain", "reset"):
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


class FakeMirror:
    """events.json served from chunks, events-lite.json and events-map.json whole."""

    def __init__(self):
        events = [{"id": f"{index:016x}", "title": f"عملية أمنية {index} 警方 😀", "summary": "quote\"d " * 20}
                  for index in range(400)]
        self.payload = (json.dumps({"events": events}, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        self.sha256 = hashlib.sha256(self.payload).hexdigest()
        self.requests, self.plans = [], {}
        whole = {"sha256_bytes": "0" * 64, "size_bytes": 10, "record_count": 1}
        self.publication = {"created_at": "2026-11-27T12:04:59+00:00", "source_revision": "a" * 40, "files": {
            "events.json": {"sha256_bytes": self.sha256, "size_bytes": len(self.payload), "record_count": 400},
            "events-lite.json": whole, "events-map.json": whole}}
        self.shards = {"format": mirror.SHARD_FORMAT, "filename": "events.json", "size_bytes": len(self.payload),
                       "sha256": self.sha256, "parts": [{"path": "_events/one.bin"}, {"path": "_events/two.bin"}]}
        self.documents = {"/publication-manifest.json": self.publication, "/events-shards.json": self.shards}
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.site = self
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def downloads(self):
        return [asked for path, asked in self.requests if path == "/events.json"]


@unittest.skipIf(FEATURES is None, "curl is not installed")
class CompressedDownloadCheckTests(unittest.TestCase):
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
        # What the mirror did on 27 Nov: HTTP 200, a whole gzip or brotli stream, a third of the file.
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
               '--expected _pages_mirror/publication-manifest.json')

    def steps(self):
        return re.split(r"(?m)^      - (?=name: )", self.SOURCE)[1:]

    def step(self):
        found = [text for text in self.steps() if text.startswith(f"name: {self.NAME}\n")]
        self.assertEqual(len(found), 1, self.NAME)
        return found[0]

    def script(self):
        """The run: | block, as the runner's bash receives it."""
        lines = []
        for line in self.step().split("        run: |\n", 1)[1].splitlines():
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
