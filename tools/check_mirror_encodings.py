#!/usr/bin/env python3
"""Download the mirror's chunked publication files as browsers do, and compare every byte.

tools/mirror-worker.mjs streams a publication file that outgrew the 25 MiB asset cap
from byte chunks. Browsers ask for a compressed response, which has no Content-Length,
so a body cut short ends like a whole one. On 27 Nov 2026, 7 of 15 downloads of the
mirror's events.json were cut short, each with HTTP 200: 4 of 10 compressed ones, and
3 of 5 identity ones, which had no Content-Length either. The publication audit asks
for identity only and retries a file that does not parse, so it never saw them.

For each file the mirror serves from chunks, this makes N downloads with each
Accept-Encoding, lets curl decode them, and compares the decoded size and SHA-256
with the publication manifest. zstd is among them: Chrome, Edge and Firefox accept it,
and the mirror then answers with it. Any difference exits with status 1; status 2
means the check could not start. GET requests only.

A deploy takes time to reach every server. On 8 Dec 2026 (run 48126300740) two of 20
downloads, 39 and 67 s after the deploy, were the whole events.json of the version it
replaced, and the check failed them as cut short. --previous names the manifest the
mirror served before the deploy: a body with exactly the bytes it lists for that file
(size and SHA-256) is not counted and is downloaded again after a pause, for up to
PREVIOUS_WINDOW seconds after the check began; past that it fails the check. Nothing
else is ever downloaded again, because retries hid the cuts of 27 Nov. A cut body
cannot pass for the previous file: compacted JSON holds one raw newline, its last
byte, so no shorter piece of the new file can end like a whole file. --staged names
the deploy's staging folder: the files it staged as chunks are downloaded even while
the mirror still answers with the previous version, which served them whole.

  python3 tools/check_mirror_encodings.py --url https://ct-atlas-mirror.fairpeace.workers.dev
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from compact_mirror_json import CHUNKED_FILES, SHARD_FORMAT, shard_manifest_name

DOWNLOADS = 5
# Chrome, Edge and Firefox send "gzip, deflate, br, zstd", and the mirror answers them
# with zstd; without zstd it answers with br (both measured on 28 Nov 2026).
ENCODINGS = ("gzip", "br", "zstd", "identity")
# The feature curl --version lists when it can decode each encoding.
DECODERS = {"gzip": "libz", "br": "brotli", "zstd": "zstd", "identity": None}
TIMEOUT_SECONDS = 300
MANIFEST_LIMIT = 1024 * 1024
# Plain HTTP only reaches a server on this machine, such as a test's.
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")
USER_AGENT = "CT-Atlas-Encoding-Check/1.0"
# Before 8 Dec 2026 the verify step's first request got the previous events.json after
# 6 of 33 deploys, each time on a request sent right after the deploy; on 8 Dec the check
# got it on requests sent 39 and 67 s after wrangler exited. Cloudflare documents "up to
# a few seconds". Later than this after the check began, the previous publication fails
# the check. The window bounds only the answers seen while the check downloads: a server
# still on the previous version after the last download is not seen.
PREVIOUS_WINDOW = 300
# Seconds before an answer of the previous publication is asked for again.
PREVIOUS_PAUSE = 15


def check_url(url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    if (parts.scheme == "https" and parts.hostname) or (parts.scheme == "http" and parts.hostname in LOOPBACK_HOSTS):
        return url.rstrip("/")
    raise ValueError("An HTTPS mirror URL is required (plain HTTP only on this machine)")


def read_json(url: str, timeout: float = 30) -> dict | None:
    """A small JSON file as the mirror serves it now; None when it answers 404."""
    request = urllib.request.Request(f"{url}?integrity={time.time_ns()}", headers={
        "Accept-Encoding": "identity", "Cache-Control": "no-cache", "User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            content = response.read(MANIFEST_LIMIT + 1)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise
    if len(content) > MANIFEST_LIMIT:
        raise ValueError("larger than a manifest can be")
    document = json.loads(content)
    if not isinstance(document, dict):
        raise ValueError("not a JSON object")
    return document


def curl_version(curl: str) -> tuple[str, set[str]] | None:
    """The first line and the features curl --version lists; None when that curl does not run."""
    try:
        result = subprocess.run([curl, "--version"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode or not result.stdout.strip():
        return None
    lines = result.stdout.splitlines()
    features = next((line for line in lines if line.startswith("Features:")), "")
    return lines[0].strip(), set(features.split()[1:])


def missing_decoders(features: set[str], encodings) -> list[str]:
    return [encoding for encoding in encodings if DECODERS[encoding] and DECODERS[encoding] not in features]


def response_headers(path: Path) -> dict[str, str]:
    """The headers of the last response curl saved, by lower-case name."""
    if not path.is_file():
        return {}
    blocks = path.read_text(encoding="latin-1").replace("\r\n", "\n").strip().split("\n\n")
    headers = {}
    for line in blocks[-1].splitlines()[1:]:
        name, _, value = line.partition(":")
        headers[name.strip().lower()] = value.strip()
    return headers


def download(curl: str, url: str, encoding: str, timeout: float) -> dict:
    """One GET from a client that accepts only this encoding, decoded by curl."""
    with tempfile.TemporaryDirectory(prefix="mirror-encodings-") as folder:
        body, head = Path(folder, "body"), Path(folder, "headers")
        started = time.monotonic()
        try:
            result = subprocess.run(
                [curl, "--silent", "--show-error", "--compressed", "--max-time", str(timeout),
                 "--user-agent", USER_AGENT, "--header", "Accept-Encoding: " + encoding,
                 "--header", "Cache-Control: no-cache", "--dump-header", str(head), "--output", str(body),
                 "--write-out", "%{http_code} %{size_download}", f"{url}?integrity={time.time_ns()}"],
                capture_output=True, text=True, timeout=timeout + 30)
            exit_code, message, written = result.returncode, result.stderr.strip(), result.stdout.split()
        except subprocess.TimeoutExpired:
            exit_code, message, written = None, f"no end after {timeout + 30:.0f} s", []
        seconds = time.monotonic() - started
        digest, size = hashlib.sha256(), 0
        if body.is_file():
            with body.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
                    size += len(block)
        headers = response_headers(head)
    numbers = [int(value) if value.isdecimal() else 0 for value in written[:2]] + [0, 0]
    return {"encoding": encoding, "status": numbers[0], "wire_bytes": numbers[1],
            "content_encoding": headers.get("content-encoding", ""), "content_length": headers.get("content-length"),
            "etag": headers.get("etag"), "cf_ray": headers.get("cf-ray"), "decoded_bytes": size,
            "sha256": digest.hexdigest(), "curl_exit": exit_code, "curl_error": message, "seconds": seconds}


def problem(result: dict, expected: dict) -> str | None:
    """Why a download is not the published file; None when it is."""
    if result["curl_exit"] is None:
        return result["curl_error"]
    if result["curl_exit"] and not result["status"]:
        return "no response: " + (result["curl_error"] or f"curl exit {result['curl_exit']}")
    if result["status"] != 200:
        return f"HTTP {result['status']}"
    if result["curl_exit"]:
        return f"curl exit {result['curl_exit']} ({result['curl_error'] or 'no message'})"
    missing = expected["size_bytes"] - result["decoded_bytes"]
    if missing > 0:
        return f"cut short, {missing:,} bytes missing"
    if missing < 0:
        return f"{-missing:,} bytes too long"
    if result["sha256"] != expected["sha256_bytes"]:
        return "the right size but other bytes"
    return None


def same_bytes(result: dict, entry: dict | None) -> bool:
    """A download that ended cleanly with exactly the bytes a manifest entry lists."""
    return (entry is not None and result["curl_exit"] == 0 and result["status"] == 200
            and result["decoded_bytes"] == entry["size_bytes"] and result["sha256"] == entry["sha256_bytes"])


def describe(name: str, index: int, downloads: int, result: dict) -> str:
    received = result["content_encoding"] or "identity"
    sent = received if received == result["encoding"] else f"{received} (asked {result['encoding']})"
    length = result["content_length"]
    if length is None:
        length = "no Content-Length"
    elif length.isdecimal():
        length = f"Content-Length {int(length):,}"
    else:
        length = f"Content-Length {length}"
    status = f"HTTP {result['status']}" if result["status"] else "no HTTP status"
    verdict = result.get("note") or result["problem"] or "whole"
    # What a body that is not the new file was: its SHA-256; the ETag, which for a file the
    # Worker streams names the bytes of the shard manifest it read (a file served whole has
    # Cloudflare's own); and the CF-Ray, which ends with the code of the location that answered.
    detail = "" if verdict == "whole" else \
        f"; sha256 {result['sha256'][:16]}, ETag {result.get('etag') or 'none'}, " \
        f"CF-Ray {result.get('cf_ray') or 'none'}"
    return (f"{name} {result['encoding']} {index}/{downloads}: {status}, {sent}, {length}, "
            f"{result['wire_bytes']:,} bytes received, {result['decoded_bytes']:,} decoded: "
            f"{verdict} ({result['seconds']:.1f} s{detail})")


def expected_file(publication: dict, name: str) -> dict | None:
    files = publication.get("files")
    entry = files.get(name) if isinstance(files, dict) else None
    if (isinstance(entry, dict) and isinstance(entry.get("sha256_bytes"), str)
            and re.fullmatch(r"[0-9a-f]{64}", entry["sha256_bytes"])
            and isinstance(entry.get("size_bytes"), int) and not isinstance(entry["size_bytes"], bool)
            and entry["size_bytes"] > 0):
        return entry
    return None


def shard_key(shards: dict | None, name: str, entry: dict | None) -> bool:
    """Whether a shard manifest lists the bytes a publication manifest entry names."""
    return shards is not None and entry is not None and \
        (shards.get("format"), shards.get("filename"), shards.get("sha256"), shards.get("size_bytes")) == \
        (SHARD_FORMAT, name, entry["sha256_bytes"], entry["size_bytes"])


def chunked_files(url: str, publication: dict, *, previous: dict | None = None, staged: Path | None = None,
                  started: float | None = None) -> tuple[list[tuple[str, dict]], list[str]]:
    """The files the mirror serves from chunks, with their expected bytes, and any problem.
    Until PREVIOUS_WINDOW ends, the previous publication's shard manifest is read again.
    With staged, exactly the files the deploy staged as chunks, and a 404 is read again too."""
    found, problems = [], []
    started = time.monotonic() if started is None else started
    for name in CHUNKED_FILES:
        index = shard_manifest_name(name)
        if staged is not None and not (staged / index).is_file():
            print(f"{name}: staged whole, as a static asset; not downloaded")
            continue
        expected, before = expected_file(publication, name), expected_file(previous or {}, name)
        while True:
            try:
                shards = read_json(f"{url}/{index}")
            except Exception as error:  # Any unreadable manifest is a failed check, not a crash.
                problems.append(f"{name}: {index} could not be read ({type(error).__name__}: {error})")
                break
            if shards is None and staged is None:
                print(f"{name}: served whole, as a static asset; not downloaded")
                break
            if expected is None:
                problems.append(f"{name}: the publication manifest gives no size and SHA-256 for it")
                break
            if shard_key(shards, name, expected):
                parts = shards.get("parts")
                print(f"{name}: served from {len(parts) if isinstance(parts, list) else '?'} chunks, "
                      f"{expected['size_bytes']:,} bytes, sha256 {expected['sha256_bytes']}")
                found.append((name, expected))
                break
            # While the deploy reaches every server, the version it replaced answers with
            # its own shard manifest, or with none if it served the file whole.
            if shards is None:
                waiting = f"this deploy staged {index}, but the mirror answers 404 for it"
            elif shard_key(shards, name, before):
                waiting = f"the mirror serves the previous publication's {index}"
            else:
                problems.append(f"{name}: {index} names other bytes than the publication manifest")
                break
            late = time.monotonic() - started
            if late >= PREVIOUS_WINDOW:
                problems.append(f"{name}: {waiting}, still {late:.1f} s after the check began "
                                f"({PREVIOUS_WINDOW} s allowed)")
                break
            print(f"{name}: {waiting}, {late:.1f} s after the check began; reading it again in {PREVIOUS_PAUSE} s",
                  flush=True)
            time.sleep(PREVIOUS_PAUSE)
    return found, problems


def check(url: str, publication: dict, *, downloads: int, encodings, curl: str, timeout: float,
          previous: dict | None = None, staged: Path | None = None) -> list[str]:
    """Download every chunked file with every encoding; the problems found, if any."""
    started = time.monotonic()
    files, problems = chunked_files(url, publication, previous=previous, staged=staged, started=started)
    if not files and not problems:
        print("No publication file is served from chunks; nothing to download.")
    for name, expected in files:
        before = expected_file(previous or {}, name)
        if before is not None and before["sha256_bytes"] == expected["sha256_bytes"]:
            before = None  # The deploy left these bytes as they were: any version sends them.
        results = {encoding: [] for encoding in encodings}
        # Each answer of the previous publication: its round, how late it came, and whether
        # the window had ended, so that it fails the check.
        stale = []
        # Encodings take turns, so a slow or bad spell of the mirror hits each of them.
        for index in range(1, downloads + 1):
            for encoding in encodings:
                while True:
                    result = download(curl, f"{url}/{name}", encoding, timeout)
                    result["problem"] = problem(result, expected)
                    late = time.monotonic() - started
                    if result["problem"] and same_bytes(result, before):
                        stale.append((index, late, late >= PREVIOUS_WINDOW))
                        if late >= PREVIOUS_WINDOW:
                            result["problem"] = (f"still the previous publication {late:.1f} s after the check "
                                                 f"began ({PREVIOUS_WINDOW} s allowed)")
                        else:
                            # Not counted: this slot is downloaded again.
                            result["note"] = (f"the whole previous publication, {late:.1f} s after the check "
                                              f"began; downloading again in {PREVIOUS_PAUSE} s")
                            print(describe(name, index, downloads, result), flush=True)
                            time.sleep(PREVIOUS_PAUSE)
                            continue
                    results[encoding].append(result)
                    print(describe(name, index, downloads, result), flush=True)
                    break
        for encoding, done in results.items():
            whole = sum(result["problem"] is None for result in done)
            sizes = ", ".join(f"{result['decoded_bytes']:,}" for result in done)
            print(f"{name} {encoding}: {whole} of {len(done)} whole; decoded sizes {sizes} "
                  f"(published {expected['size_bytes']:,})")
            if whole < len(done):
                problems.append(f"{name}: {len(done) - whole} of {len(done)} {encoding} downloads differ "
                                f"from the published {expected['size_bytes']:,} bytes (decoded sizes {sizes})")
        if stale:
            last_round, last_late, _ = stale[-1]
            failed = sum(ended for _, _, ended in stale)
            message = (f"{name}: the whole previous publication (sha256 {before['sha256_bytes'][:16]}) answered "
                       f"{len(stale)} time{'s' * (len(stale) > 1)}, the last {last_late:.1f} s after the check "
                       "began: the deploy had not yet reached every server.")
            message += f" {failed} came after the {PREVIOUS_WINDOW} s window and failed the check." if failed else \
                " Each answer was downloaded again and not counted."
            # The window bounds only the answers seen while the check downloads: after one in
            # the final round, few or no downloads show that the deploy reached every server.
            if last_round == downloads:
                message += (" The last one came in the final round: the deploy may not have reached every server "
                            "when the check ended.")
            level = "warning" if failed or last_round == downloads else "notice"
            print(f"::{level} title=Mirror download check::{message}")
    return problems


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", required=True, help="the mirror, such as https://ct-atlas-mirror.fairpeace.workers.dev")
    parser.add_argument("--expected", type=Path,
                        help="a local publication manifest to compare with (default: the one the mirror serves)")
    parser.add_argument("--previous", type=Path,
                        help="the publication manifest the mirror served before the deploy: a whole copy of a file "
                             f"it lists is downloaded again, for up to {PREVIOUS_WINDOW} s (missing or unreadable: "
                             "every download must be the new file)")
    parser.add_argument("--staged", type=Path,
                        help="the deploy's staging folder: download exactly the files it staged as chunks")
    parser.add_argument("--downloads", type=int, default=DOWNLOADS,
                        help=f"downloads of each file with each encoding (default {DOWNLOADS})")
    parser.add_argument("--encodings", default=",".join(ENCODINGS),
                        help="Accept-Encoding values, comma separated: gzip, br, zstd, identity "
                             f"(default {','.join(ENCODINGS)})")
    parser.add_argument("--curl", default="curl", help="the curl that downloads and decodes (default: curl)")
    parser.add_argument("--timeout", type=float, default=TIMEOUT_SECONDS,
                        help=f"seconds allowed for each download (default {TIMEOUT_SECONDS})")
    args = parser.parse_args(argv)
    try:
        url = check_url(args.url)
    except ValueError as error:
        parser.error(str(error))
    encodings = [value.strip() for value in args.encodings.split(",") if value.strip()]
    if not encodings or any(encoding not in DECODERS for encoding in encodings):
        parser.error("--encodings takes " + ", ".join(DECODERS))
    if args.downloads < 1 or args.timeout <= 0:
        parser.error("--downloads and --timeout must be positive")
    # The first curl on PATH. Windows would otherwise start its own before PATH is searched,
    # and that one has no brotli.
    curl = shutil.which(args.curl) or args.curl
    version = curl_version(curl)
    if version is None:
        parser.error(f"{curl} --version did not run")
    missing = missing_decoders(version[1], encodings)
    if missing:
        parser.error(f"{curl} cannot decode {', '.join(missing)}: pass --curl with a curl built with it")
    print(f"Downloads by {curl}: {version[0]}")
    if args.expected is not None:
        try:
            publication = json.loads(args.expected.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            parser.error(f"{args.expected}: {error}")
        print(f"Expected bytes: {args.expected}")
    else:
        try:
            publication = read_json(url + "/publication-manifest.json")
        except Exception as error:  # Reported like any other failed check.
            publication = None
            print(f"publication-manifest.json could not be read: {type(error).__name__}: {error}")
        if publication is None:
            print("::error title=Mirror download check::The mirror serves no readable publication-manifest.json")
            return 1
        print(f"Expected bytes: the mirror's publication manifest of {publication.get('created_at')}, "
              f"revision {publication.get('source_revision')}")
    if not isinstance(publication, dict):
        parser.error("the publication manifest is not a JSON object")
    if args.staged is not None:
        if not args.staged.is_dir():
            parser.error(f"{args.staged} is not a folder")
        # The wrong folder would otherwise skip every file, and the check would pass.
        if not any((args.staged / shard_manifest_name(name)).is_file() for name in CHUNKED_FILES):
            parser.error(f"{args.staged} holds no shard manifest: no file was staged as chunks")
    previous = None
    if args.previous is not None:
        try:
            previous = json.loads(args.previous.read_text(encoding="utf-8"))
            if not isinstance(previous, dict):
                raise ValueError("not a JSON object")
        except (OSError, ValueError, RecursionError) as error:
            previous = None
            print(f"No previous publication ({args.previous}: {type(error).__name__}: {error}): "
                  "every download must be the new file.")
        else:
            listed = ", ".join(name for name in CHUNKED_FILES if expected_file(previous, name))
            print(f"Previous publication: {args.previous}, revision {previous.get('source_revision')} of "
                  f"{previous.get('created_at')}; " +
                  (f"a whole copy of its {listed} is downloaded again for up to {PREVIOUS_WINDOW} s." if listed else
                   "it lists no size and SHA-256 for these files: every download must be the new file."))
    problems = check(url, publication, downloads=args.downloads, encodings=encodings,
                     curl=curl, timeout=args.timeout, previous=previous, staged=args.staged)
    if problems:
        for text in problems:
            print("::error title=Mirror download check::" + text)
        return 1
    print("Every download matched the publication manifest.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
