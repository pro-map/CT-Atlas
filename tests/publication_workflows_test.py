"""Which runs republish the site, and that every Pages publisher reaches the mirror.

Offline text checks of the workflow files (no YAML dependency, no network). Some
steps' shell scripts also run here, with stubs in place of the network.
"""
import fnmatch
import os
import re
import subprocess
import tempfile
import textwrap
import unittest
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
MIRROR = "deploy-cloudflare-mirror.yml"
UI = "deploy-current-ct-atlas-ui.yml"
REFRESH = "refresh-daily-status.yml"
# Pages publishers the mirror must not follow (none since the one-shot usage
# upgrade workflow was deleted on 2026-11-11).
NOT_MIRRORED = set()
# Pages publishers whose commits change no file the mirror serves: following them
# only redeployed identical files. They must not be listed either, and
# test_a_publisher_the_mirror_skips_commits_nothing_it_serves holds them to that.
MIRROR_UNCHANGED = {"refresh-sanctions.yml"}
UI_GLOBS = {"*.html", "*.js", "*.css", "*.svg", "*.png"}


def read(name):
    return (WORKFLOWS / name).read_text(encoding="utf-8")


def workflow_name(source):
    match = re.search(r"(?m)^name:[ \t]*(.+?)[ \t]*$", source)
    return match[1].strip("\"'") if match else None


def trigger(source, event):
    """The indented lines of one event under the top-level on: block."""
    match = re.search(rf"(?m)^  {event}:[ \t]*\n((?:(?:    .*)?\n)*)", source)
    return match[1] if match else ""


def items(block, key):
    match = re.search(rf"(?m)^    {key}:[ \t]*\n((?:      - .*\n|[ \t]*#.*\n)*)", block)
    return [value.strip("\"'") for value in re.findall(r"(?m)^      - (.+?)[ \t]*$", match[1])] if match else []


def steps(source):
    return re.split(r"(?m)^      - ", source)[1:]


def step(source, name):
    found = [text for text in steps(source) if text.startswith(f"name: {name}\n")]
    if len(found) != 1:
        raise AssertionError(f"Expected one step named {name!r}, found {len(found)}")
    return found[0]


def step_if(text):
    match = re.search(r"(?m)^        if: (.+)$", text)
    return match[1].strip() if match else ""


def run_script(text):
    """A step's run: | block, as the runner's bash receives it."""
    lines = []
    for line in text.split("        run: |\n", 1)[1].splitlines():
        if line.strip() and not line.startswith("          "):
            break
        lines.append(line)
    return textwrap.dedent("\n".join(lines)) + "\n"


def runner_bash(script, env):
    """bash as GitHub runs a step: -e and pipefail on."""
    return subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script],
                          capture_output=True, text=True, check=False, env={**os.environ, **env})


def deploys_pages(source):
    # Directly, or through the local action that retries it once (.github/actions/deploy-pages).
    return re.search(r"(?m)^[ \t]*(?:- )?uses: (?:actions/deploy-pages@|\./\.github/actions/deploy-pages$)",
                     source) is not None


class MirrorTriggerTests(unittest.TestCase):
    def test_mirror_follows_exactly_the_workflows_that_deploy_pages(self):
        # The list named five workflows that no longer exist and missed six
        # manual Pages publishers, so their output never reached the mirror.
        names, deployers = {}, set()
        for path in sorted(WORKFLOWS.glob("*.yml")):
            source = path.read_text(encoding="utf-8")
            names[workflow_name(source)] = path.name
            if deploys_pages(source):
                deployers.add(path.name)
        listed = items(trigger(read(MIRROR), "workflow_run"), "workflows")
        self.assertGreaterEqual(len(listed), 6)
        self.assertEqual(len(listed), len(set(listed)), "Duplicate trigger names")
        self.assertEqual([name for name in listed if name not in names], [],
                         "These names match no workflow's name: and never trigger the mirror")
        files = {names[name] for name in listed}
        self.assertEqual(sorted(files - deployers), [], "Listed workflows that do not deploy Pages")
        self.assertEqual(sorted(deployers - NOT_MIRRORED - MIRROR_UNCHANGED - files), [],
                         "These workflows deploy Pages but the mirror does not follow them")
        self.assertEqual(files & NOT_MIRRORED, set())
        self.assertEqual(files & MIRROR_UNCHANGED, set(), "The mirror would redeploy identical files after these")
        self.assertLessEqual(MIRROR_UNCHANGED, deployers)

    def test_a_publisher_the_mirror_skips_commits_nothing_it_serves(self):
        script = (ROOT / "tools/deploy_mirror.sh").read_text(encoding="utf-8")
        for name in sorted(MIRROR_UNCHANGED):
            with self.subTest(workflow=name):
                adds = re.findall(r"git add[^\n]*", read(name))
                self.assertTrue(adds, "No commit found")
                for add in adds:
                    # A wider add could stage a file the mirror serves.
                    staged = re.fullmatch(r"git add -- ([\w.-]+)", add)
                    self.assertIsNotNone(staged, add)
                    self.assertNotIn(staged[1], script, f"The mirror serves {staged[1]}, so it must follow {name}")

    def test_mirror_runs_only_after_a_successful_trusted_trigger(self):
        source = read(MIRROR)
        self.assertIn("github.event.workflow_run.conclusion == 'success'", source)
        self.assertIn("Deploy current CT Atlas UI", items(trigger(source, "workflow_run"), "workflows"))

    def test_ui_files_reach_the_mirror_only_through_the_tested_ui_deploy(self):
        # Pushed UI files used to deploy the mirror directly, with no test run.
        mirror_paths = items(trigger(read(MIRROR), "push"), "paths")
        self.assertTrue(mirror_paths, "The mirror push trigger was not found")
        self.assertEqual(sorted(UI_GLOBS & set(mirror_paths)), [])
        # Only the database and the mirror's own tooling deploy it directly: any
        # other site file in a mixed push would ship the UI before its tests.
        site_files = [path for path in mirror_paths if "/" not in path
                      and not path.endswith(".py") and path != "events.json"]
        self.assertEqual(site_files, [])
        ui_paths = items(trigger(read(UI), "push"), "paths")
        script = (ROOT / "tools/deploy_mirror.sh").read_text(encoding="utf-8")
        block = re.search(r'cp index\.html[\s\S]*?"\$STAGING"/', script)[0]
        staged = re.findall(r"[\w-]+\.(?:html|json|js|css|svg|txt)\b", block)
        staged += re.findall(r'(?m)^cp ([\w.-]+\.png) "\$STAGING/', script)
        # The Worker files the Database panel imports, staged at their own paths.
        worker_block = re.search(r'(?m)^cp (cloudflare-worker/[^"]+) "\$STAGING/cloudflare-worker/"$', script)
        self.assertIsNotNone(worker_block, "The mirror must stage the Database panel's Worker modules")
        staged += worker_block[1].split()
        self.assertIn("privacy.html", staged)
        self.assertIn("CT-ATLAS.png", staged)
        self.assertIn("cloudflare-worker/database-query.js", staged)
        unwatched = [name for name in staged
                     if not any(fnmatch.fnmatchcase(name, pattern) for pattern in ui_paths + mirror_paths)]
        self.assertEqual(unwatched, [], "A push changing these files would reach neither Pages nor the mirror")

    def test_mirror_proof_names_identify_each_run_and_attempt(self):
        proof = re.search(r"(?m)^          name: (mirror-publication-proof-.+)$", read(MIRROR))[1]
        rendered = {proof.replace("${{ github.run_id }}", str(run)).replace("${{ github.run_attempt }}", str(attempt))
                    for run in (41350576341, 41350576342) for attempt in (1, 2)}
        self.assertEqual(len(rendered), 4, "A re-run must not reuse an earlier attempt's proof name")

    def test_mirror_skips_only_a_revision_it_already_serves(self):
        # A status refresh that commits nothing still completes successfully;
        # its mirror run must not redeploy the revision already served.
        source = read(MIRROR)
        check = step(source, "Skip a revision the mirror already serves")
        self.assertIn("id: current", check)
        self.assertIn("github.event_name == 'workflow_run'", step_if(check))
        self.assertIn("daily_publication_audit.py served-revision", check)
        self.assertIn('[ "$served" = "$(git rev-parse HEAD)" ]', check)
        self.assertIn('[ -n "$served" ]', check, "An unknown revision must deploy")
        order = [text.split("\n", 1)[0] for text in steps(source)]
        self.assertLess(order.index("name: Checkout the exact main revision"),
                        order.index("name: Skip a revision the mirror already serves"))
        for name in ("Record the publication the mirror serves before the deploy", "Deploy identical static mirror",
                     "Verify the data actually served by the mirror", "Check compressed downloads of the chunked files"):
            with self.subTest(step=name):
                self.assertIn("steps.current.outputs.skip != 'true'", step_if(step(source, name)))


class StatusRefreshPublicationTests(unittest.TestCase):
    def test_refresh_follows_the_map_update_and_not_the_radnuc_archive(self):
        # A timed RadNuc run ends before the next timed map update checks out main,
        # and that update publishes its row (finalize_daily_status.py reads it); a
        # RadNuc-triggered refresh would publish it by itself, with one more commit,
        # Pages deploy and mirror deploy.
        listed = items(trigger(read(REFRESH), "workflow_run"), "workflows")
        if not listed:
            listed = re.findall(r'"([^"]+)"', re.search(r"(?m)^    workflows: (\[.*\])", read(REFRESH))[1])
        self.assertEqual(listed, ["Daily CT Intelligence Map Update"])
        finalize = (ROOT / "tools/finalize_daily_status.py").read_text(encoding="utf-8")
        self.assertIn('default=ROOT / "archive/radnuc-background-status.json"', finalize)
        self.assertIn("archive/radnuc-background-status.json", read("daily-radnuc-background.yml"))
        self.assertIn("tools/finalize_daily_status.py", read("update-map.yml"))

    def test_commit_reports_a_change_only_after_its_push_succeeds(self):
        commit = step(read(REFRESH), "Commit verified progress")
        self.assertIn("id: commit", commit)
        self.assertEqual(commit.count('echo "changed=true" >> "$GITHUB_OUTPUT"'), 1)
        push = commit.index("if ! bash tools/push_data_commit.sh; then")
        self.assertIn("exit 1", commit[push:commit.index("          fi\n", push)], "a failed push stops here")
        self.assertLess(push, commit.index('echo "changed=true"'))
        self.assertLess(commit.index("if git diff --cached --quiet; then"), push)

    def test_pages_steps_run_only_for_a_change_or_a_safety_net(self):
        source = read(REFRESH)
        decision = step(source, "Decide whether GitHub Pages needs this refresh")
        self.assertIn("id: publish", decision)
        for condition in ('CHANGED: ${{ steps.commit.outputs.changed }}', '[ "$CHANGED" = "true" ]',
                          '[ "$EVENT" = "workflow_dispatch" ]', '[ "$TRIGGER_CONCLUSION" != "success" ]',
                          "daily_publication_audit.py served-revision --url https://ct-atlas.com"):
            self.assertIn(condition, decision)
        for name in ("Configure GitHub Pages", "Build active map and Database data", "Upload website",
                     "Deploy GitHub Pages", "Verify the data actually served by GitHub Pages",
                     "Retain Pages publication proof"):
            with self.subTest(step=name):
                self.assertIn("steps.publish.outputs.pages == 'true'", step_if(step(source, name)))

    def test_refresh_deploy_is_verified_like_the_map_update(self):
        source = read(REFRESH)
        order = [text.split("\n", 1)[0] for text in steps(source)]
        self.assertLess(order.index("name: Deploy GitHub Pages"),
                        order.index("name: Verify the data actually served by GitHub Pages"))
        verify = step(source, "Verify the data actually served by GitHub Pages")
        self.assertIn('tools/daily_publication_audit.py verify --url "${{ steps.deployment.outputs.page_url }}" '
                      '--expected publication-manifest.json', verify)


class StatusRefreshDecisionTests(unittest.TestCase):
    """The decision step's own script. Stubs answer for the revision ct-atlas.com
    serves and for main's, and record each time the script asks the site."""
    MAIN = "a" * 40

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = Path(folder.name) / "github-output.txt"
        self.asked = Path(folder.name) / "asked.txt"

    def decide(self, *, served, event="workflow_run", conclusion="failure", changed=""):
        """Whether the step sets pages=true, and what it asked the audit tool."""
        for path in (self.output, self.asked):
            path.write_text("", encoding="utf-8")
        # served=None: the audit tool fails before it prints anything.
        answer = "return 1" if served is None else f"echo '{served}'"
        stubs = (f'python3() {{ echo "$*" >> "{self.asked.as_posix()}"; {answer}; }}\n'
                 f'git() {{ if [ "$*" = "rev-parse HEAD" ]; then echo {self.MAIN}; fi; }}\n')
        script = run_script(step(read(REFRESH), "Decide whether GitHub Pages needs this refresh"))
        result = runner_bash(stubs + script, {"GITHUB_OUTPUT": self.output.as_posix(), "EVENT": event,
                                              "TRIGGER_CONCLUSION": conclusion, "CHANGED": changed})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return "pages=true\n" in self.output.read_text(encoding="utf-8"), self.asked.read_text(encoding="utf-8")

    def test_a_red_run_that_already_published_main_is_not_redeployed(self):
        # 25 Nov: run 45525549840 deployed, then went red in its health job. The
        # refresh redeployed the same revision, lost the Pages artifact race, and the
        # mirror, which follows only green runs, skipped both for 19 hours.
        for conclusion in ("failure", "cancelled", "timed_out"):
            with self.subTest(conclusion=conclusion):
                pages, asked = self.decide(served=self.MAIN, conclusion=conclusion)
                self.assertFalse(pages)
                self.assertEqual(asked, "tools/daily_publication_audit.py served-revision --url https://ct-atlas.com\n")

    def test_a_red_run_whose_deploy_is_missing_is_still_republished(self):
        cases = {"the site serves an older revision": "b" * 40, "the manifest cannot be read": "",
                 "the check itself fails": None}
        for name, served in cases.items():
            with self.subTest(case=name):
                pages, asked = self.decide(served=served)
                self.assertTrue(pages)
                self.assertIn("served-revision", asked)

    def test_a_new_status_or_a_manual_run_publishes_without_asking_the_site(self):
        cases = {"a new status after a green run": {"changed": "true", "conclusion": "success"},
                 "a new status after a red run": {"changed": "true"},
                 "a manual run": {"event": "workflow_dispatch", "conclusion": ""}}
        for name, case in cases.items():
            with self.subTest(case=name):
                pages, asked = self.decide(served=self.MAIN, **case)
                self.assertTrue(pages)
                self.assertEqual(asked, "")

    def test_nothing_new_after_a_green_run_or_a_push_neither_asks_nor_publishes(self):
        for name, case in {"a green map update": {"conclusion": "success"},
                           "a push": {"event": "push", "conclusion": ""}}.items():
            with self.subTest(case=name):
                pages, asked = self.decide(served="b" * 40, **case)
                self.assertFalse(pages)
                self.assertEqual(asked, "", "no fetch and no deploy where none happened before")


class DeliberateShrinkTests(unittest.TestCase):
    def test_only_the_workflows_that_shrink_on_purpose_may_skip_the_shrink_rule(self):
        skipping = {path.name for path in WORKFLOWS.glob("*.yml") if "ALLOW_SHRINK" in path.read_text(encoding="utf-8")}
        self.assertEqual(skipping, {"retire-judicial.yml", "cleanup-events.yml"})
        for path in (ROOT / ".github/actions").rglob("*.yml"):
            self.assertNotIn("ALLOW_SHRINK", path.read_text(encoding="utf-8"))

    def test_each_of_them_publishes_its_own_shrink(self):
        # cleanup-events.yml only committed: the next daily publication, which has no
        # ALLOW_SHRINK, would then have met the gate. The flag must sit on the job
        # that builds the manifest, and the mirror must follow that job.
        listed = items(trigger(read(MIRROR), "workflow_run"), "workflows")
        for name in ("retire-judicial.yml", "cleanup-events.yml"):
            with self.subTest(workflow=name):
                source = read(name)
                deploy = source[source.index("\n  deploy:\n"):]
                self.assertIn('ALLOW_SHRINK: "1"', deploy[:deploy.index("    steps:\n")])
                self.assertIn("uses: ./.github/actions/build-events-lite", deploy)
                self.assertTrue(deploys_pages(deploy))
                self.assertIn(workflow_name(source), listed)


class LiveMapAlarmTests(unittest.TestCase):
    def test_the_scheduled_smoke_run_checks_the_map_on_both_sites(self):
        # live-smoke ran green 51 of 51 times through the 7-day mirror failure and the
        # starved 5 Nov: it never fetched events-map.json or publication-manifest.json.
        source = read("live-smoke.yml")
        self.assertIn("schedule:", source)
        job = source[source.index("\n  map-publication:\n"):]
        self.assertNotRegex(job.split("    steps:\n")[0], r"(?m)^    if:", "The alarm must run on every smoke run")
        self.assertNotIn("continue-on-error", job, "A stale map must turn the run red")
        command = step(job, "Check the map served by ct-atlas.com and the mirror")
        self.assertIn('daily_publication_audit.py live --url "https://ct-atlas.com" '
                      '--mirror-url "https://ct-atlas-mirror.fairpeace.workers.dev"', command)

    def test_the_job_outlasts_its_retries(self):
        # Eleven minutes of retries cover Pages' max-age=600. On a push they come after
        # the wait for its map: a push run gets the minutes the other runs have for them
        # and the dispatcher check, past the longest wait.
        job = read("live-smoke.yml").split("\n  map-publication:\n")[1]
        limits = re.search(r"(?m)^    timeout-minutes: \$\{\{ github\.event_name == 'push' && (\d+) \|\| (\d+) \}\}$", job)
        self.assertIsNotNone(limits, "only a push run waits, so scheduled and manual runs keep their limit")
        push, other = int(limits[1]), int(limits[2])
        self.assertGreater(other, 12)
        wait = re.search(r"(?m)^PUSH_WAIT = (\d+)$", (ROOT / "tools/daily_publication_audit.py").read_text(encoding="utf-8"))
        self.assertIsNotNone(wait, "the wait for a push's map names its limit")
        self.assertGreaterEqual(push, int(wait[1]) / 60 + other)

    def test_a_scheduled_or_manual_run_cannot_cancel_a_push_run(self):
        # A push run waits for its map, and GitHub starts the scheduled runs hours late:
        # on 29 Nov one was created at 20:57:19, before the UI deploy of the push 7d2e392
        # ended at 20:57:51, and would have cancelled the push's run before its check.
        block = re.search(r"(?m)^concurrency:\n((?:  .*\n)+)", read("live-smoke.yml"))[1]
        groups = re.fullmatch(r"  group: \$\{\{ github\.event_name == 'push' && '([\w-]+)' \|\| '([\w-]+)' \}\}\n"
                              r"  cancel-in-progress: true\n", block)
        self.assertIsNotNone(groups, block)
        push, other = groups.groups()
        self.assertNotEqual(push, other)
        # Scheduled and manual runs keep their group, so they still replace each other.
        self.assertEqual(other, "ct-atlas-live-smoke")

    def test_the_wait_lists_the_runs_of_the_ui_deploy(self):
        # Under any other name the listing fails every round, and a push to the Worker
        # alone would wait 30 minutes for a map it never deploys.
        tool = (ROOT / "tools/daily_publication_audit.py").read_text(encoding="utf-8")
        self.assertEqual(re.search(r"(?m)^UI_DEPLOY = '([^']+)'$", tool)[1], UI)
        # The wait lists the runs a push to main started.
        self.assertEqual(items(trigger(read(UI), "push"), "branches"), ["main"])

    def test_a_push_is_checked_on_the_map_it_deployed(self):
        # On 1 Dec the check of the push 9019586 passed on the map that push replaced,
        # 90 s before Pages published the new one.
        job = read("live-smoke.yml").split("\n  map-publication:\n")[1]
        wait = step(job, "Wait for the map this push deployed")
        check = step(job, "Check the map served by ct-atlas.com and the mirror")
        order = [text.split("\n", 1)[0] for text in steps(job)]
        self.assertEqual(order.index("name: Wait for the map this push deployed") + 1,
                         order.index("name: Check the map served by ct-atlas.com and the mirror"))
        # Scheduled and manual runs check the map at once, as before.
        self.assertEqual(step_if(wait), "github.event_name == 'push'")
        self.assertEqual(step_if(check), "")
        self.assertIn('daily_publication_audit.py wait-for-push --revision "$GITHUB_SHA" ', wait)
        # It lists the push's UI deploy runs and compares commits with the job's token.
        self.assertIn("GH_TOKEN: ${{ github.token }}", wait)
        # It waits for the sites the check reads.
        sites = re.findall(r'--(?:mirror-)?url "([^"]+)"', check)
        self.assertEqual(len(sites), 2)
        self.assertEqual(re.findall(r'--(?:mirror-)?url "([^"]+)"', wait), sites)

    def test_the_worker_must_say_it_can_start_the_timed_runs(self):
        # Every timed workflow starts from the Worker's dispatcher; /health says whether it can.
        health = step(read("live-smoke.yml"), "Check Worker health")
        keys = re.search(r"for \(const key of (\[[^\]]*\])\)", health)[1]
        self.assertIn('"schedule_dispatcher_configured"', keys)
        self.assertIn('if (health[key] !== true) throw new Error("Worker health flag is not true: " + key);', health)


HEARTBEAT = "Check that the dispatcher started a timed run in the last 8 hours"
DISPATCHER = ROOT / "cloudflare-worker/schedule-dispatcher.js"


def dispatcher_slots(source):
    """(hour, minute, dispatch window in minutes) of every slot in SCHEDULE_SLOTS. A slot
    sets its own windowMinutes, gets it from a helper such as retriedLonger({ ... }), or
    keeps DISPATCH_WINDOW_MINUTES. A slot or a helper this cannot read fails the test."""
    numbers = {name: int(value) for name, value in re.findall(r"(?m)^const ([A-Z][A-Z0-9_]*) = (\d+);", source)}

    def minutes(word):
        if not word.isdigit() and word not in numbers:
            raise AssertionError(f"no number for the window {word}")
        return int(word) if word.isdigit() else numbers[word]

    helpers = {name: minutes(window) for name, window in re.findall(
        r"(?m)^const (\w+) = slot => \(\{ \.\.\.slot, windowMinutes: (\w+) \}\);$", source)}
    table = re.search(r"(?ms)^const SCHEDULE_SLOTS = Object\.freeze\(\[\n(.*?)^\]\);", source)[1]
    slots = []
    for helper, hour, minute, rest in re.findall(
            r'(?m)^[ \t]*(?:(\w+)\()?\{ workflow: "[^"]+", hour: (\d+), minute: (\d+)(.*)$', table):
        own = re.search(r"windowMinutes: (\w+)", rest)
        if helper and helper not in helpers:
            raise AssertionError(f"cannot read the window {helper}() gives a slot")
        window = minutes(own[1]) if own else helpers[helper] if helper else minutes("DISPATCH_WINDOW_MINUTES")
        slots.append((int(hour), int(minute), window))
    if len(slots) != table.count("workflow:"):
        raise AssertionError(f"read {len(slots)} of the {table.count('workflow:')} slots in SCHEDULE_SLOTS")
    return slots


class DispatcherHeartbeatTests(unittest.TestCase):
    """live-smoke's check that the report Worker still starts the timed runs. Its
    script runs here with gh replaced by a stub; nothing reaches GitHub."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.temp = Path(folder.name)
        source = read("live-smoke.yml")
        self.job = source[source.index("\n  map-publication:\n"):]

    def heartbeat(self, *answers):
        """Runs the step. Each gh call gets the next answer: its output, or "error"."""
        calls, sleeps, replies = (self.temp / name for name in ("calls.txt", "sleeps.txt", "answers.txt"))
        for path in (calls, sleeps):
            path.write_text("", encoding="utf-8")
        replies.write_text("".join(answer + "\n" for answer in answers), encoding="utf-8")
        stubs = ('gh() { printf "%s\\n" "$*" >> "$CALLS"; '
                 'answer="$(sed -n "$(( $(wc -l < "$CALLS") ))p" "$REPLIES")"; '
                 'if [ "$answer" = error ]; then echo "gh: HTTP 502" >&2; return 1; fi; echo "$answer"; }\n'
                 'sleep() { echo "$1" >> "$SLEEPS"; }\n')
        result = runner_bash(stubs + run_script(step(self.job, HEARTBEAT)),
                             {"CALLS": calls.as_posix(), "SLEEPS": sleeps.as_posix(), "REPLIES": replies.as_posix(),
                              "GITHUB_REPOSITORY": "pro-map/CT-Atlas"})
        return result, calls.read_text(encoding="utf-8").splitlines(), sleeps.read_text(encoding="utf-8").split()

    def test_a_timed_run_in_the_last_8_hours_passes(self):
        result, calls, sleeps = self.heartbeat("3")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("::", result.stdout)
        [call] = calls
        self.assertIn("api repos/pro-map/CT-Atlas/actions/runs?event=workflow_dispatch&per_page=100&created=>=", call)
        self.assertIn('select(.display_title | startswith("Slot "))', call)
        since = datetime.strptime(re.search(r"created=>=(\S+)", call)[1], "%Y-%m-%dT%H:%M:%SZ")
        hours = (datetime.now(timezone.utc).replace(tzinfo=None) - since).total_seconds() / 3600
        self.assertAlmostEqual(hours, 8, delta=0.1)
        self.assertEqual(sleeps, [])

    def test_no_timed_run_in_8_hours_fails_the_smoke_run_at_once(self):
        result, calls, _ = self.heartbeat("0")
        self.assertEqual(result.returncode, 1)
        self.assertIn("::error title=No timed run for 8 hours::", result.stdout)
        self.assertEqual(len(calls), 1, "a count of zero is an answer, not an error to retry")

    def test_an_api_that_gives_no_count_is_tried_three_times_then_only_warns(self):
        for name, answers in {"errors": ("error",) * 3, "no number": ("null", "", "null")}.items():
            with self.subTest(case=name):
                result, calls, sleeps = self.heartbeat(*answers)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("::warning title=Dispatcher not checked::", result.stdout)
                self.assertNotIn("::error", result.stdout)
                self.assertEqual(len(calls), 3)
                self.assertEqual(sleeps, ["15", "30"])

    def test_one_failed_call_is_retried(self):
        result, calls, sleeps = self.heartbeat("error", "2")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("::", result.stdout)
        self.assertEqual((len(calls), sleeps), (2, ["15"]))

    def test_it_runs_on_every_smoke_run_with_the_right_to_list_runs(self):
        check = step(self.job, HEARTBEAT)
        self.assertIn("if: ${{ !cancelled() }}", check, "a stale map must not hide a stopped dispatcher")
        self.assertIn("GH_TOKEN: ${{ github.token }}", check)
        self.assertRegex(self.job.split("    steps:\n")[0], r"(?m)^    permissions:\n      contents: read\n(?:.*\n)*?"
                                                            r"      actions: read\n")

    def test_the_window_outlasts_the_longest_wait_between_two_slots(self):
        # A slot's run is created within its dispatch window after the slot. If every
        # slot's window ends less than 8 hours after the slot before it, a working
        # dispatcher always created a run in the 8 hours before any smoke run.
        source = DISPATCHER.read_text(encoding="utf-8")
        self.assertRegex(source, r"const slotTitle = slot => `Slot \$\{", "the title the check looks for")
        slots = dispatcher_slots(source)
        self.assertGreaterEqual(len(slots), 10)
        window = timedelta(hours=int(re.search(r"-d '-(\d+) hours'", step(self.job, HEARTBEAT))[1]))
        paris = ZoneInfo("Europe/Paris")
        starts = sorted((datetime.combine(date(2026, 11, 1) + timedelta(days=day), time(hour, minute, tzinfo=paris))
                         .astimezone(timezone.utc), timedelta(minutes=late))
                        for day in range(400) for hour, minute, late in slots)
        waits = [later + late - earlier for (earlier, _), (later, late) in zip(starts, starts[1:])]
        self.assertGreaterEqual(max(waits), timedelta(hours=6), "the night's gap was not found")
        self.assertLess(max(waits), window)

    def test_the_timetable_reading_sees_every_slot_and_its_window(self):
        source = textwrap.dedent("""\
            const DISPATCH_WINDOW_MINUTES = 29;
            const LONGER_WINDOW_MINUTES = 89;
            const retriedLonger = slot => ({ ...slot, windowMinutes: LONGER_WINDOW_MINUTES });
            const SCHEDULE_SLOTS = Object.freeze([
              { workflow: "update-map.yml", hour: 6, minute: 17, inputs: { mode: "daily" } },
              retriedLonger({ workflow: "update-map.yml", hour: 12, minute: 17, inputs: { mode: "daily" } }),
              { workflow: "refresh-sanctions.yml", hour: 4, minute: 47, windowMinutes: 50 }
            ]);
            """)
        self.assertEqual(dispatcher_slots(source), [(6, 17, 29), (12, 17, 89), (4, 47, 50)])
        for name, edited in {"a helper it cannot read": source.replace("retriedLonger({", "retriedOnce({"),
                             "a slot written another way": source.replace('{ workflow: "refresh', '{workflow: "refresh'),
                             "a window with no number": source.replace("windowMinutes: 50", "windowMinutes: LATE")
                             }.items():
            with self.subTest(case=name), self.assertRaises(AssertionError):
                dispatcher_slots(edited)


if __name__ == "__main__":
    unittest.main()
