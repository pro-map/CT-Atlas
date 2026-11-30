"""CI gates in front of the scheduled collection, and no workflow left pointing
at a deleted script. Reads the workflow files only; nothing is dispatched."""
import ast
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
COMPOSITE = "./.github/actions/build-events-lite"
# Their deploy jobs run on ubuntu-24.04, like the UI, status and OFAC deploys.
PINNED_DATA_DEPLOYS = ("update-map.yml", "reconcile-daily-integrity.yml", "repair-map-evidence.yml")


def read(name):
    return (WORKFLOWS / name).read_text(encoding="utf-8")


def steps(source):
    return re.split(r"(?m)^      - (?=name: )", source)[1:]


def step_name(step):
    return step.split("\n", 1)[0][len("name: "):].strip()


def trigger_paths(source, event):
    block = source.split("\n  " + event + ":\n", 1)[1]
    block = re.split(r"(?m)^  \S", block, 1)[0]
    return re.findall(r'(?m)^      - "([^"]+)"', block)


def jobs(source):
    """{job: its lines}. Every line two spaces in starts a job, however its key is written."""
    body = re.split(r"(?m)^jobs:[ \t]*(?:#.*)?\n", source, maxsplit=1)[1]
    blocks = re.split(r"(?m)^  (?=[^\s#])", body)[1:]
    # A job missed here would pass under the setup of the job above it.
    assert len(blocks) == len(re.findall(r"(?m)^ +runs-on:", body)), "not one runs-on per job"
    return {block.split(":", 1)[0].strip("\"' "): block for block in blocks}


def action_source(path):
    return (ROOT / path / "action.yml").read_text(encoding="utf-8")


def run_order(block):
    """The steps of a job or composite as the runner meets them: the unnamed ones
    too, and a local composite's own steps in its place, under the call's condition."""
    body = re.split(r"(?m)^ *steps:\n", block, maxsplit=1)[1]
    indent = re.search(r"(?m)^( *)- ", body)[1]
    order = []
    for step in re.split(rf"(?m)^{indent}- ", body)[1:]:
        local = re.search(r"(?m)^ *uses: (\./\S+)", step)
        condition = re.findall(r"(?m)^ *if:.*$", step)
        order += ["\n".join(condition + [inner]) for inner in run_order(action_source(local[1]))] if local else [step]
    return order


# The Node suite counts, whatever its options: several of its tests spawn python3 themselves.
PYTHON = re.compile(r"(?<![\w.-])python3?(?:\.\d+)?(?![\w.-])|\bnode --test(?: --[\w=-]+)* tests/\*\.test\.cjs")


def python_commands(step):
    shell = re.search(r"(?m)^ *shell:.*", step)
    if shell and PYTHON.search(shell[0]):
        return [shell[0].strip()]
    # Comments do not count: one that matched got python-tests.yml pinned for nothing.
    script = re.split(r"(?m)^ *run: ?", step, maxsplit=1)[1:]
    return [line.strip() for text in script for line in text.splitlines()
            if PYTHON.search(line) and not line.lstrip().startswith("#")]


def pinned(block):
    """Only a numbered image is pinned: any other runs-on counts as the moving label."""
    image = re.search(r"(?m)^    runs-on:(.*)$", block)
    return image and re.fullmatch(r"ubuntu-\d+\.\d+", image[1].split("#")[0].strip(" \"'"))


def undeclared_python(source):
    """{job: commands that reach the image's Python where they must not}. That
    Python is allowed on a pinned image, in a job that never sets up another. A
    setup under a condition may not run, so it declares nothing, yet it is another."""
    found = {}
    for name, block in jobs(source).items():
        commands, declared, another = [], False, False
        for step in run_order(block):
            setup = re.search(r"(?m)^ *uses: actions/setup-python@", step)
            another = another or bool(setup)
            declared = declared or bool(setup and not re.search(r"(?m)^ *if:", step))
            if not declared:
                commands += python_commands(step)
        if commands and (another or not pinned(block)):
            found[name] = commands
    return found


def workflow(runner, *job_steps):
    return f"on: push\njobs:\n  check:\n    runs-on: {runner}\n    steps:\n" + \
        "".join(f"      - {step}\n" for step in job_steps)


LOCAL = {**{p.stem: p for p in (ROOT / "tools").glob("*.py")}, **{p.stem: p for p in ROOT.glob("*.py")}}


def local_imports(path):
    """(import-time, mid-run) repository modules a file imports. Importing the
    file loads only the first set; the second is imported inside functions."""
    tree = ast.parse(path.read_text(encoding="utf-8"))

    def names(nodes):
        found = set()
        for node in nodes:
            if isinstance(node, ast.Import):
                found |= {alias.name.split(".")[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
                found.add(node.module.split(".")[0])
        return found & set(LOCAL)

    top = []
    pending = list(tree.body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        top.append(node)
        for field in ("body", "orelse", "finalbody", "handlers"):
            pending.extend(getattr(node, field, []) or [])
    return names(top), names(ast.walk(tree)) - names(top)


def loaded_by_importing(modules):
    loaded, pending = set(), list(modules)
    while pending:
        name = pending.pop()
        if name not in loaded and name in LOCAL:
            loaded.add(name)
            pending.extend(local_imports(LOCAL[name])[0])
    return loaded


class RunnerImageTests(unittest.TestCase):
    def test_every_workflow_running_the_node_tests_declares_node_24(self):
        # ubuntu-24.04 ships Node 22 and ubuntu-26.04 Node 24, and the image must not
        # choose which Node runs the suite: the same commit passed in one job and
        # failed in another.
        for path in WORKFLOWS.glob("*.yml"):
            source = path.read_text(encoding="utf-8")
            suite = re.search(r"(?m)^[^#\n]*\bnode --test\b", source)
            with self.subTest(workflow=path.name):
                if suite:
                    setup = re.search(r'actions/setup-node@v\d+\s+with:\s+node-version: "24"', source)
                    self.assertIsNotNone(setup)
                    self.assertLess(setup.start(), suite.start())

    def test_no_job_on_the_system_python_rides_the_moving_label(self):
        # During a migration ubuntu-latest changes image job by job: one commit would
        # meet two system python3 versions. A pinned image is fine, but Python run before
        # a later setup, such as the composite's, would give one job two versions.
        for path in WORKFLOWS.glob("*.yml"):
            with self.subTest(workflow=path.name):
                self.assertEqual(undeclared_python(path.read_text(encoding="utf-8")), {})

    def test_the_publication_composite_first_declares_the_python_ci_tests_on(self):
        first = run_order(action_source(COMPOSITE))[0]
        self.assertIn("uses: actions/setup-python@v6", first)
        version = r'python-version: "([\d.]+)"'
        self.assertEqual(re.search(version, first)[1], re.search(version, read("python-tests.yml"))[1])

    def test_a_composite_without_setup_python_fails_the_deploy_jobs(self):
        stripped = re.sub(r"(?s)    - name: Set up Python\n.*?(?=    - name: Build events-lite)", "",
                          action_source(COMPOSITE))
        self.assertNotIn("setup-python", stripped)
        with mock.patch(__name__ + ".action_source", return_value=stripped):
            # Its deploy job still rides the moving label.
            commands = undeclared_python(read("cleanup-events.yml"))["deploy"]
            self.assertIn("if python3 tools/build_events_lite.py; then", commands)
            for name in PINNED_DATA_DEPLOYS:
                with self.subTest(workflow=name):
                    # On the moving label they would meet whichever Python it carries.
                    moving = re.sub(r"(?m)^    runs-on: ubuntu-24\.04", "    runs-on: ubuntu-latest", read(name))
                    commands = undeclared_python(moving)["deploy"]
                    self.assertIn("if python3 tools/build_events_lite.py; then", commands)

    def test_the_data_deploys_ride_the_image_of_the_other_publishers(self):
        # ubuntu-latest became ubuntu-26.04 while the UI, status and OFAC deploys stayed on
        # 24.04 (67783e9): one site was published from two images.
        for name in PINNED_DATA_DEPLOYS:
            with self.subTest(workflow=name):
                self.assertTrue(pinned(jobs(read(name))["deploy"]))

    def test_the_scan_fails_a_job_on_the_system_python(self):
        setup = "uses: actions/setup-python@v6"
        command = "python3 tools/check.py"
        self.assertEqual(undeclared_python(workflow("ubuntu-latest", "run: " + command)), {"check": [command]})
        self.assertIn("check", undeclared_python(workflow("ubuntu-latest", "run: python -u tools/check.py", setup)))
        self.assertIn("check", undeclared_python(workflow("ubuntu-24.04", "run: " + command, "uses: " + COMPOSITE)))
        # What a scan per file could not see: another job's setup says nothing about this one.
        deploy = f"  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: {command}\n"
        self.assertEqual(undeclared_python(workflow("ubuntu-latest", setup) + deploy), {"deploy": [command]})

    def test_the_scan_sees_every_way_of_calling_python(self):
        for command in ("python3 <<'PY'", 'python3 "tools/check.py"', "python3 $RUNNER_TEMP/check.py",
                        "python3.12 tools/check.py", "/usr/bin/python3 -V", "node --test tests/*.test.cjs",
                        "node --test --test-force-exit --test-reporter=tap tests/*.test.cjs > suite.txt"):
            with self.subTest(command=command):
                self.assertEqual(undeclared_python(workflow("ubuntu-latest", "run: " + command)), {"check": [command]})
        shell = workflow("ubuntu-latest", "shell: python\n        run: print(1)")
        self.assertEqual(undeclared_python(shell), {"check": ["shell: python"]})

    def test_the_ui_deploy_needs_python_before_its_node_suite(self):
        # The composite comes after the suite, so its setup would leave the job two Pythons.
        source = read("deploy-current-ct-atlas-ui.yml")
        stripped = re.sub(r"(?s)      - name: Set up Python\n.*?(?=      - name: )", "", source)
        self.assertNotEqual(stripped, source)
        for edited in (stripped, stripped.replace("runs-on: ubuntu-24.04", "runs-on: ubuntu-latest")):
            self.assertEqual(undeclared_python(edited),
                             {"deploy": ["python3 events_store.py materialize",
                                         "node --test --test-force-exit tests/*.test.cjs",
                                         "node --test --test-force-exit --test-reporter=tap tests/*.test.cjs "
                                         "> node-suite.txt 2>&1 || true"]})

    def test_the_scan_treats_any_runner_but_a_numbered_image_as_moving(self):
        command = "run: python3 tools/check.py"
        for runner in ('"ubuntu-latest"', "ubuntu-latest # moving", "[ubuntu-latest]", "\n      - ubuntu-latest",
                       "${{ matrix.os }}"):
            with self.subTest(runner=runner):
                self.assertIn("check", undeclared_python(workflow(runner, command)))
        for runner in ('"ubuntu-24.04"', "ubuntu-24.04 # pinned"):
            with self.subTest(runner=runner):
                self.assertEqual(undeclared_python(workflow(runner, command)), {})

    def test_the_scan_separates_jobs_however_their_keys_are_written(self):
        first = workflow("ubuntu-latest", "uses: actions/setup-python@v6")
        for key in ("deploy: # publishes", '"deploy":', "'deploy':", "deploy: "):
            second = f"  {key}\n    runs-on: ubuntu-latest\n    steps:\n      - run: python3 tools/check.py\n"
            with self.subTest(key=key):
                self.assertEqual(undeclared_python(first + second), {"deploy": ["python3 tools/check.py"]})

    def test_the_scan_refuses_jobs_it_cannot_separate(self):
        wider = "jobs:\n    check:\n        runs-on: ubuntu-latest\n        steps:\n            - run: python3 x.py\n"
        with self.assertRaises(AssertionError):
            undeclared_python(wider)

    def test_a_setup_under_a_condition_declares_nothing(self):
        command = "run: python3 tools/check.py"
        for runner in ("ubuntu-latest", "ubuntu-24.04"):
            for setup in ("actions/setup-python@v6", COMPOSITE):
                with self.subTest(runner=runner, setup=setup):
                    source = workflow(runner, f"uses: {setup}\n        if: github.ref == 'refs/heads/main'", command)
                    self.assertIn("python3 tools/check.py", undeclared_python(source)["check"])

    def test_the_scan_accepts_a_declared_python_and_a_pinned_image(self):
        command = "run: python3 tools/check.py"
        for source in (workflow("ubuntu-latest", "uses: actions/setup-python@v6", command),
                       workflow("ubuntu-latest", "uses: " + COMPOSITE, command),
                       workflow("ubuntu-24.04", command),
                       workflow("ubuntu-24.04", "run: node --test tests/*.test.cjs"),
                       workflow("ubuntu-latest", "run: node --test tests/crypto.test.cjs"),
                       workflow("ubuntu-latest", "run: cat .python-version python-tests.log tools/python3.py"),
                       workflow("ubuntu-latest", "run: |\n          # python3 tools/check.py\n          true")):
            with self.subTest(source=source):
                self.assertEqual(undeclared_python(source), {})

    def test_the_worker_deploy_names_the_failing_stage(self):
        names = [step_name(step) for step in steps(read("deploy-report-worker.yml"))]
        for name in ("Validate Worker JavaScript", "Run the Node regression suite",
                     "Run the Python release checks"):
            self.assertLess(names.index(name), names.index("Deploy Worker"))


# It tars the whole checkout, hidden files aside.
PAGES_UPLOAD = re.compile(r"(?m)^ *(?:- )?uses: actions/upload-pages-artifact@")
# The composite's removal of Python's bytecode from the checkout.
BYTECODE_REMOVAL = re.compile(r"(?m)^ *find \. [^\n]*-name __pycache__[^\n]* -exec rm -rf \{\} \+[ \t]*$")


def step_conditions(step):
    return sorted(line.strip() for line in re.findall(r"(?m)^ *if:.*$", step))


def published_bytecode(block):
    """The Python commands whose bytecode a job's upload of the site would carry: those
    run since the last removal of it, in the order the runner meets the steps, a local
    composite's own included. A removal under a condition the upload does not share may
    not run before it, so it removes nothing. None for a job that uploads no site."""
    order = run_order(block)
    for index, upload in enumerate(order):
        if PAGES_UPLOAD.search(upload):
            since = []
            for step in order[:index]:
                commands = python_commands(step)
                removal = BYTECODE_REMOVAL.search(step)
                if removal and step_conditions(step) in ([], step_conditions(upload)):
                    since = [command for command in commands if step.rindex(command) > removal.start()]
                else:
                    since += commands
            return since
    return None


class PagesBytecodeTests(unittest.TestCase):
    """Each python3 run leaves bytecode next to the repository modules it imports, and
    on 29 Nov ct-atlas.com served __pycache__/*.cpython-312.pyc and
    tools/__pycache__/*.pyc: the publication composite's own builders write them in
    every deploy job, the UI deploy's Node suite and the status refresh's tests more."""

    def test_no_pages_upload_carries_python_bytecode(self):
        checked = 0
        for path in sorted(WORKFLOWS.glob("*.yml")):
            for name, block in jobs(path.read_text(encoding="utf-8")).items():
                if PAGES_UPLOAD.search(block):
                    checked += 1
                    with self.subTest(workflow=path.name, job=name):
                        self.assertEqual(published_bytecode(block), [])
                        # pytest, one Node test file or a script that starts python3 write
                        # bytecode too, and the scan above sees none of them: the removal
                        # must be the step right before the upload, under its condition or none.
                        order = run_order(block)
                        upload = next(index for index, step in enumerate(order) if PAGES_UPLOAD.search(step))
                        self.assertRegex(order[upload - 1], BYTECODE_REMOVAL)
                        self.assertIn(step_conditions(order[upload - 1]), ([], step_conditions(order[upload])))
        self.assertGreaterEqual(checked, 8, "the upload scan found too few jobs to be trusted")

    def test_the_removal_deletes_the_bytecode_and_nothing_the_site_serves(self):
        [step] = [step for step in run_order(action_source(COMPOSITE)) if BYTECODE_REMOVAL.search(step)]
        script = textwrap.dedent(step.split("run: |\n", 1)[1])
        kept = ["index.html", "attack_points.py", "tools/build_events_map.py", "tests/finalize_daily_status_test.py",
                "vendor/leaflet-1.9.4/leaflet.js", "events-map.json"]
        removed = ["__pycache__/attack_points.cpython-312.pyc", "tools/__pycache__/build_events_map.cpython-312.pyc",
                   "tests/__pycache__/finalize_daily_status_test.cpython-312.pyc", "legacy_module.pyc"]
        with tempfile.TemporaryDirectory() as temp:
            tree = Path(temp)
            for name in kept + removed:
                (tree / name).parent.mkdir(parents=True, exist_ok=True)
                (tree / name).write_bytes(b"x")
            # bash as GitHub runs a step: -e and pipefail on.
            result = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script], cwd=tree,
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            left = sorted(path.relative_to(tree).as_posix() for path in tree.rglob("*") if path.is_file())
            self.assertEqual(left, sorted(kept))
            self.assertEqual(list(tree.rglob("__pycache__")), [])

    def test_the_scan_sees_python_run_after_the_removal(self):
        upload, build = "uses: actions/upload-pages-artifact@v5", "uses: " + COMPOSITE
        command, suite = "run: python3 tools/check.py", "run: node --test --test-force-exit tests/*.test.cjs"

        def published(*job_steps):
            return published_bytecode(jobs(workflow("ubuntu-24.04", *job_steps))["check"])

        self.assertEqual(published(command, suite, build, upload), [])
        self.assertEqual(published(build, command, upload), ["python3 tools/check.py"])
        self.assertEqual(published(suite, upload), ["node --test --test-force-exit tests/*.test.cjs"])
        removal = "run: |\n          find . -name __pycache__ -prune -exec rm -rf {} +\n"
        self.assertEqual(published(command, removal + "          python3 tools/later.py", upload),
                         ["python3 tools/later.py"])
        self.assertEqual(published(command, removal + "          true", upload), [])
        # A composite that may be skipped while the upload runs: the status refresh
        # guards both with the same condition.
        pushed = "\n        if: github.event_name == 'push'"
        self.assertIn("python3 tools/check.py", published(command, build + pushed, upload))
        self.assertEqual(published(command, build + pushed, upload + pushed), [])
        self.assertIsNone(published(command, build))


def lock_block(indent):
    """A concurrency: block at this indent that takes the data lock, its keys in any order."""
    return re.compile(rf"(?m)^{indent}concurrency:[ \t]*(?:#.*)?\n(?:(?:{indent}  [\w-]+:.*|[ \t]*#.*)\n)*?"
                      rf"{indent}  group: [\"']?ct-map-update-main[\"']?[ \t]*(?:#.*)?$")


WORKFLOW_LOCK, JOB_LOCK = lock_block(""), lock_block("    ")


def lock_holders(source):
    """{job: its lines} for the jobs in the data lock: every job of a workflow that
    declares it, and a job that declares it for itself."""
    everyone = WORKFLOW_LOCK.search(source)
    return {name: block for name, block in jobs(source).items() if everyone or JOB_LOCK.search(block)}


# A finished one-off migration that only runs by hand, left as it is for the owner.
UNBOUNDED_LEFT_TO_OWNER = {("retire-judicial.yml", "deploy")}
# The whole Node suite, whatever its options.
SUITE = re.compile(r"\bnode --test\b[^\n]*\btests/\*\.test\.cjs")


def job_limit(block):
    match = re.search(r"(?m)^    timeout-minutes: (\d+)[ \t]*$", block)
    return int(match[1]) if match else None


class LockHolderTimeoutTests(unittest.TestCase):
    """While a job of the ct-map-update-main lock runs, every map slot, status refresh
    and OFAC run queued behind it waits, and GitHub stops a job with no limit only
    after 360 minutes."""

    def lock_jobs(self):
        found = {}
        for path in sorted(WORKFLOWS.glob("*.yml")):
            found.update({(path.name, name): block
                          for name, block in lock_holders(path.read_text(encoding="utf-8")).items()})
        self.assertGreater(len(found), 15, "the lock scan found too few jobs to be trusted")
        return found

    def test_the_scan_finds_the_lock_for_a_workflow_or_for_one_job(self):
        # deploy-report-worker.yml declares its own lock on one job: the data lock can
        # be taken that way too.
        source = ("on: push\njobs:\n"
                  "  build:\n    runs-on: ubuntu-24.04\n    steps: []\n"
                  "  deploy:\n    runs-on: ubuntu-24.04\n    concurrency:  # The data lock.\n      # Shared with the data writers.\n"
                  "      queue: max\n      group: ct-map-update-main\n      cancel-in-progress: false\n    steps: []\n"
                  "  worker:\n    runs-on: ubuntu-24.04\n    concurrency:\n"
                  "      group: ct-atlas-shared-worker-deployment\n    steps: []\n")
        self.assertEqual(set(lock_holders(source)), {"deploy"})
        whole = source.replace("jobs:\n", "concurrency:\n  group: \"ct-map-update-main\"\n  queue: max\njobs:\n", 1)
        self.assertEqual(set(lock_holders(whole)), {"build", "deploy", "worker"})
        other = source.replace("group: ct-map-update-main", "group: ct-map-update-main-preview")
        self.assertEqual(lock_holders(other), {})

    def test_no_job_in_the_data_lock_can_hold_it_for_hours(self):
        unbounded = sorted(key for key, block in self.lock_jobs().items() if job_limit(block) is None)
        self.assertEqual(unbounded, sorted(UNBOUNDED_LEFT_TO_OWNER))

    def test_a_job_that_deploys_pages_leaves_room_for_its_second_attempt(self):
        # .github/actions/deploy-pages tries twice, 30 s apart, and deploy-pages itself
        # gives up after 10 minutes. Two status refreshes did stall that long (10 min 15 s
        # and 10 min 23 s): their 15-minute job leaves no time for a second attempt.
        checked = 0
        for key, block in self.lock_jobs().items():
            if "uses: ./.github/actions/deploy-pages" in block and key not in UNBOUNDED_LEFT_TO_OWNER:
                checked += 1
                with self.subTest(job=key):
                    self.assertGreaterEqual(job_limit(block), 25)
        self.assertGreaterEqual(checked, 8)

    def test_a_job_that_checks_its_pages_deploy_leaves_room_for_the_whole_check(self):
        # tools/daily_publication_audit.py verify checks for VERIFY_WINDOW seconds, then may
        # finish one more pause of 60 s and one more attempt of three reads, 60 s each when
        # Pages does not answer (the timeout bounds each wait for data, not a download).
        # Before it come about 2 min of setup and deploy-pages' two attempts.
        window = re.search(r"(?m)^VERIFY_WINDOW = (\d+)$",
                           (ROOT / "tools/daily_publication_audit.py").read_text(encoding="utf-8"))
        self.assertIsNotNone(window, "the publication check names its window")
        needed = 2 + 20.5 + (int(window[1]) + 60 + 3 * 60) / 60
        checked = 0
        for key, block in self.lock_jobs().items():
            if "daily_publication_audit.py verify" in block and "uses: ./.github/actions/deploy-pages" in block:
                checked += 1
                with self.subTest(job=key):
                    self.assertGreaterEqual(job_limit(block), needed)
        self.assertGreaterEqual(checked, 7)

    def test_a_job_that_checks_nothing_out_gets_minutes_not_hours(self):
        small = {key: job_limit(block) for key, block in self.lock_jobs().items()
                 if "actions/checkout@" not in block}
        self.assertLessEqual({("update-map.yml", name) for name in ("validate_mode", "recovery", "health")},
                             set(small))
        for key, limit in small.items():
            with self.subTest(job=key):
                self.assertLessEqual(limit, 5)

    def test_every_run_of_the_whole_node_suite_ends_when_its_tests_do(self):
        # A test that leaves a timer or a socket open keeps node --test running for good
        # (reproduced), and the UI deploy runs the suite inside the lock. --test-force-exit
        # ends the run once every test is done; the step limit stops one that never ends.
        found = 0
        for path in sorted(WORKFLOWS.glob("*.yml")):
            for step in steps(path.read_text(encoding="utf-8")):
                for line in step.splitlines():
                    if SUITE.search(line) and not line.lstrip().startswith("#"):
                        found += 1
                        with self.subTest(workflow=path.name, step=step_name(step)):
                            self.assertIn("--test-force-exit", line)
                            limit = re.search(r"(?m)^        timeout-minutes: (\d+)[ \t]*$", step)
                            self.assertIsNotNone(limit, "the step has no limit of its own")
                            self.assertLessEqual(int(limit[1]), 10)
        # The UI deploy and the Worker deploy, each with its failure re-run, and the preflight.
        self.assertGreaterEqual(found, 5)


class WorkerSecretGateTests(unittest.TestCase):
    def check(self, secrets, switch):
        step = next(step for step in steps(read("deploy-report-worker.yml"))
                    if step_name(step) == "Verify required auth secret")
        script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        toml = (ROOT / "cloudflare-worker/wrangler.toml").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as temp:
            (Path(temp) / "cloudflare-worker").mkdir()
            (Path(temp) / "cloudflare-worker/wrangler.toml").write_text(
                re.sub(r'(?m)^SCHEDULE_DISPATCH_ENABLED = ".*"$', f'SCHEDULE_DISPATCH_ENABLED = "{switch}"', toml),
                encoding="utf-8", newline="\n")
            stub = "python3() { printf '%s' \"$SECRETS\"; }\n"
            return subprocess.run(["bash", "-c", stub + script], cwd=temp, capture_output=True, text=True,
                                  env={**os.environ, "SECRETS": json.dumps([{"name": name} for name in secrets])},
                                  check=False)

    def test_the_switched_on_dispatcher_cannot_ship_without_its_token(self):
        # The workflows have no schedule of their own: a Worker without the token
        # would start no map update at all, so its deploy goes red at once.
        self.assertIn('SCHEDULE_DISPATCH_ENABLED = "true"',
                      (ROOT / "cloudflare-worker/wrangler.toml").read_text(encoding="utf-8"))
        cases = {
            "both secrets": (["AUTH_USERS_JSON", "GITHUB_DISPATCH_TOKEN"], "true", True),
            "no dispatch token": (["AUTH_USERS_JSON", "AUTH_USERS_EXTRA_JSON"], "true", False),
            "no dispatch token, switch off": (["AUTH_USERS_JSON"], "false", True),
            "no auth secret": (["GITHUB_DISPATCH_TOKEN"], "true", False),
        }
        for name, (secrets, switch, accepted) in cases.items():
            with self.subTest(case=name):
                result = self.check(secrets, switch)
                self.assertEqual(result.returncode == 0, accepted, result.stdout + result.stderr)
                if name == "no dispatch token":
                    self.assertIn("::error::Cloudflare secret GITHUB_DISPATCH_TOKEN is missing", result.stdout)


class DeployGateTriggerTests(unittest.TestCase):
    def test_a_test_only_fix_reruns_the_deploys_the_node_suite_blocked(self):
        # On 2026-11-07 the fix touched a test alone: the Worker redeployed and the
        # page stayed on the release the suite had stopped.
        for name in ("deploy-current-ct-atlas-ui.yml", "deploy-report-worker.yml"):
            with self.subTest(workflow=name):
                self.assertIn("tests/**", trigger_paths(read(name), "push"))


class PythonTestTriggerTests(unittest.TestCase):
    def test_python_ci_runs_for_every_root_module_json_and_workflow_change(self):
        # collector.py imports daily_pipeline, daily_source_retry,
        # map_evidence_integrity and retired_categories, geolocate.py imports
        # daily_reliability: none of them used to trigger the Python tests.
        source = read("python-tests.yml")
        for event in ("push", "pull_request"):
            with self.subTest(event=event):
                paths = trigger_paths(source, event)
                for glob in ("*.py", "*.json", ".github/workflows/**", ".github/actions/**",
                             "tools/**", "tests/**", "requirements.txt"):
                    self.assertIn(glob, paths)

    def test_a_branch_commit_runs_them_once_through_its_pull_request(self):
        # A push to a pull request's branch started them twice, once per event.
        source = read("python-tests.yml")
        push = source.split("\n  push:\n", 1)[1].split("\n  pull_request:\n", 1)[0]
        self.assertIn("    branches: [main]\n", push)
        pull = source.split("\n  pull_request:\n", 1)[1].split("\n  workflow_dispatch:", 1)[0]
        self.assertNotIn("branches", pull, "a pull request into any branch still runs them")

    def test_a_workflow_edit_is_checked_against_the_dispatcher(self):
        # GitHub answers 422 to every timed run of a workflow whose inputs or run-name
        # no longer match the dispatcher. Only the Worker deploy ran this test, and a
        # change to a workflow alone does not start that deploy.
        source = read("python-tests.yml")
        [check] = [step for step in steps(source) if "node --test tests/schedule-dispatcher.test.cjs" in step]
        self.assertIn("if: ${{ !cancelled() }}", check, "a failing Python test must not hide it")
        self.assertTrue((ROOT / "tests/schedule-dispatcher.test.cjs").is_file())
        for event in ("push", "pull_request"):
            with self.subTest(event=event):
                self.assertIn(".github/workflows/**", trigger_paths(source, event))


def events(source):
    """The events under the top-level on: block."""
    block = re.search(r"(?m)^on:\n((?:[ \t].*\n|\n)+)", source)[1]
    return re.findall(r"(?m)^  ([\w-]+):", block)


def github_paths_match(path, pattern):
    """GitHub's paths filter: * stops at a slash, ** does not."""
    return re.fullmatch(re.escape(pattern).replace(r"\*\*", ".*").replace(r"\*", "[^/]*"), path) is not None


class PushTriggerTests(unittest.TestCase):
    """A merge queues every workflow whose push paths it touches, and in the data lock
    first in, first out. These push runs only repeated what a timed run or the
    Python tests already do."""

    def test_jobs_a_slot_or_the_tests_already_cover_start_only_when_dispatched(self):
        # Consolidation watched its own files, never the rule version in collector.py,
        # and queued a Gemini run after plumbing edits. The RadNuc push job re-ran one
        # test of python-tests. Every map update runs reconcile's category repair itself;
        # only its one-record known-geography fix is left to a manual run.
        for name in ("consolidate-incidents.yml", "daily-radnuc-background.yml", "reconcile-daily-integrity.yml"):
            with self.subTest(workflow=name):
                source = read(name)
                self.assertEqual(events(source), ["workflow_dispatch"])
                self.assertNotIn("github.event_name == 'push'", source, "a branch left for a push that never comes")
        self.assertIn("tools/daily_publication_audit.py repair --apply", read("update-map.yml"))

    def test_the_evidence_repair_keeps_its_push_trigger(self):
        # Five of its November push runs committed real corrections.
        self.assertEqual(events(read("repair-map-evidence.yml")), ["push", "workflow_dispatch"])

    def test_python_tests_run_on_every_push_the_radnuc_job_watched(self):
        paths = trigger_paths(read("python-tests.yml"), "push")
        for changed in ("radnuc_background.py", "radnuc_background_topics.py", "radnuc-background-keywords.json",
                        "tools/enrich_radnuc_background.py", "tools/news_search.py",
                        ".github/workflows/daily-radnuc-background.yml"):
            with self.subTest(path=changed):
                self.assertTrue(any(github_paths_match(changed, pattern) for pattern in paths))
        # pytest collects *_test.py.
        self.assertTrue((ROOT / "tests/radnuc_background_test.py").is_file())

    def test_the_paths_reading_follows_github(self):
        self.assertTrue(github_paths_match("tools/news_search.py", "tools/**"))
        self.assertFalse(github_paths_match("tools/news_search.py", "*.py"))
        self.assertTrue(github_paths_match("radnuc_background.py", "*.py"))


def expression(text, context):
    """The part of GitHub's expression syntax the conditions below use: || and && (each
    gives one of its operands), == and !=, parentheses, quoted strings, always() and
    context names. A missing name is empty, as in GitHub."""
    tokens = re.findall(r"\|\||&&|==|!=|\(|\)|'[^']*'|always\(\)|[\w.-]+", text)
    position = 0

    def take():
        nonlocal position
        position += 1
        return tokens[position - 1]

    def peek():
        return tokens[position] if position < len(tokens) else None

    def value():
        token = take()
        if token == "(":
            inner = either()
            take()
            return inner
        if token == "always()":
            return True
        return token[1:-1] if token.startswith("'") else context.get(token, "")

    def comparison():
        left = value()
        while peek() in ("==", "!="):
            operator, right = take(), value()
            left = left == right if operator == "==" else left != right
        return left

    def both():
        result = comparison()
        while peek() == "&&":
            take()
            right = comparison()
            result = right if result else result
        return result

    def either():
        result = both()
        while peek() == "||":
            take()
            right = both()
            result = result or right
        return result

    return either()


class BackgroundCorpusSyncTests(unittest.TestCase):
    def cleanup(self, **context):
        line = re.search(r"(?m)^      ARCHIVE_CLEANUP: \$\{\{ (.+) \}\}$", read("sync-background-corpus.yml"))[1]
        return expression(line, context)

    def test_a_push_only_plans_the_d1_deletions(self):
        # A merged dedup or sync rule deleted stored articles at once (up to 20,000 a
        # run) before anyone saw a plan. A timed run sends only its slot, so GitHub
        # fills in the default cleanup and it applies them; a manual run chooses.
        self.assertIn("push", events(read("sync-background-corpus.yml")))
        self.assertEqual(self.cleanup(**{"github.event_name": "push"}), "plan")
        self.assertEqual(self.cleanup(**{"github.event_name": "workflow_dispatch", "inputs.cleanup": "apply",
                                         "inputs.slot": "47 20 * * *"}), "apply")
        self.assertEqual(self.cleanup(**{"github.event_name": "workflow_dispatch", "inputs.cleanup": "plan"}), "plan")
        self.assertEqual(self.cleanup(**{"github.event_name": "workflow_dispatch"}), "apply")
        sync = (ROOT / "tools/sync_background_corpus.py").read_text(encoding="utf-8")
        self.assertIn('default=os.getenv("ARCHIVE_CLEANUP") or "plan"', sync, "the step's only switch")

    def test_the_expression_reading_follows_github(self):
        self.assertEqual(expression("a == 'x' && 'y' || 'z'", {"a": "x"}), "y")
        self.assertEqual(expression("a == 'x' && 'y' || 'z'", {"a": "w"}), "z")
        self.assertEqual(expression("b || 'z'", {}), "z")
        self.assertIs(expression("always() && (a != 'x' || b == 'y')", {"a": "x", "b": "y"}), True)
        self.assertIs(expression("always() && (a != 'x' || b == 'y')", {"a": "x"}), False)


# Each repair workflow and the report its repair writes, for run 7, attempt 1.
REPAIRS = {"reconcile-daily-integrity.yml": "archive/daily-integrity-repair-7-1.json",
           "repair-map-evidence.yml": "archive/map-evidence-repair-7-1.json"}


def repair_steps(name):
    """The steps of a repair workflow's repair job, unnamed ones included, in order."""
    return re.split(r"(?m)^      - ", job(read(name), "repair"))[1:]


def snapshot_condition(name):
    """The condition of the repair job's upload of the whole database."""
    [snapshot] = [step for step in repair_steps(name)
                  if "uses: actions/upload-artifact@" in step and "daily-before.json" in step]
    return re.search(r"(?m)^        if: \$\{\{ (.+) \}\}$", snapshot)[1]


class RepairSnapshotTests(unittest.TestCase):
    """Reconcile and repair upload the whole database as it was before their repair
    (about 20 MB zipped). 26 runs since 1 Nov changed nothing and still kept one."""

    def uploads(self, name):
        repair = repair_steps(name)
        uploads = [step for step in repair if "uses: actions/upload-artifact@" in step]
        [snapshot] = [step for step in uploads if "daily-before.json" in step]
        [evidence] = [step for step in uploads if "daily-before.json" not in step]
        [stage] = [step for step in repair if "id: stage\n" in step]
        [commit] = [step for step in repair if "id: commit\n" in step]
        # Its condition reads the stage step, and it goes up before the commit step pushes.
        self.assertLess(repair.index(stage), repair.index(snapshot))
        self.assertLess(repair.index(snapshot), repair.index(commit))
        return snapshot, evidence

    def test_a_repair_keeps_its_snapshot_only_when_it_changes_the_data_or_does_not_finish(self):
        for name in REPAIRS:
            _, evidence = self.uploads(name)
            condition = snapshot_condition(name)
            # The stage step's outcome, and whether it staged a change.
            for (outcome, changed), kept in {("success", "false"): False, ("success", "true"): True,
                                             ("failure", ""): True, ("skipped", ""): True,
                                             ("cancelled", ""): True}.items():
                with self.subTest(workflow=name, outcome=outcome, changed=changed):
                    context = {"steps.stage.outcome": outcome, "steps.stage.outputs.changed": changed}
                    self.assertIs(bool(expression(condition, context)), kept)
            with self.subTest(workflow=name, step="evidence"):
                self.assertIn("if: always()", evidence, "the small receipts are kept every time")
                self.assertIn("-repair-*.json", evidence)

    def test_nothing_after_the_push_can_fail_the_repair_job(self):
        # A red repair job skips the deploy, whose condition has no status function, and
        # the mirror follows only green runs. A step that failed after the push would leave
        # main corrected while ct-atlas.com and the mirror keep the old records until the
        # next deploy.
        for name in REPAIRS:
            with self.subTest(workflow=name):
                repair = repair_steps(name)
                pushing = [index for index, step in enumerate(repair) if "bash tools/push_data_commit.sh" in step]
                self.assertEqual(pushing, [len(repair) - 1], "the push is the last step of the job")


def database_bytes(value):
    """events.json as every writer formats it (events_store.canonical)."""
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


class RepairCommitTests(unittest.TestCase):
    """Each repair's stage step and then its commit step, run one after the other as
    the runner runs them, in a checkout of a store-mode main with the real
    events_store.py and size check. A stub stands in for the push script."""
    DATABASE = {"last_updated": "2026-11-28T00:00:00+00:00", "number_of_events": 2, "events": [
        {"id": "n1", "title": "Event n1", "published": "2026-11-20T10:00:00Z", "threat_categories": ["Attack"]},
        {"id": "o1", "title": "Event o1", "published": "2026-10-02T08:00:00Z", "threat_categories": ["Arrest"]}]}

    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.temp = Path(folder.name)
        # Who commits, for every Git command below, without one more command to configure it.
        cls.env = {**os.environ, "GITHUB_ACTIONS": "", "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.test",
                   "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.test",
                   "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "commit.gpgsign", "GIT_CONFIG_VALUE_0": "false"}
        main = cls.main = cls.temp / "main"
        (main / "tools").mkdir(parents=True)
        for name in ("events_store.py", ".gitattributes", "tools/check_committed_sizes.py"):
            (main / name).write_bytes((ROOT / name).read_bytes())
        (main / ".gitignore").write_text("/events.json.store-base\n", encoding="utf-8", newline="\n")
        (main / "events.json").write_bytes(database_bytes(cls.DATABASE))
        cls.git(main, "init", "--quiet", "--initial-branch=main")
        cls.git(main, "add", "--", ".")
        cls.git(main, "commit", "--quiet", "-m", "Seed")
        # The expand and the contract commits: since then data/events/ is the database.
        # The contract leaves events.json and the record of the store it was built
        # from, as materialize does after a checkout.
        for direction in ("expand", "contract"):
            cls.store(main, "migrate", direction)
            cls.git(main, "commit", "--quiet", "-m", direction.capitalize())

    @classmethod
    def git(cls, repo, *args):
        return subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True, text=True,
                              env=cls.env).stdout.strip()

    @classmethod
    def store(cls, repo, *args):
        result = subprocess.run([sys.executable, "events_store.py", *args], cwd=repo, capture_output=True, text=True,
                                env=cls.env)
        assert result.returncode == 0, result.stdout + result.stderr

    def checkout(self, name):
        """A copy of main's materialized checkout, as the repair job starts."""
        repo = self.temp / name
        shutil.copytree(self.main, repo)
        return repo

    def run_step(self, repo, name, step_id):
        """What the step wrote to GITHUB_OUTPUT, once it has passed."""
        [step] = [step for step in repair_steps(name) if f"id: {step_id}\n" in step]
        script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        output = self.temp / f"{repo.name}-{step_id}-output.txt"
        output.write_text("", encoding="utf-8")
        stubs = ('python3() { "' + Path(sys.executable).as_posix() + '" "$@"; }\n'
                 'bash() { echo "$*" >> "$PUSHES"; }\n')
        result = subprocess.run(["bash", "-e", "-c", stubs + script], cwd=repo, capture_output=True, text=True,
                                env={**self.env, "GITHUB_OUTPUT": output.as_posix(), "GITHUB_RUN_ID": "7",
                                     "GITHUB_RUN_ATTEMPT": "1", "PUSHES": self.pushes(repo).as_posix()})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return dict(line.split("=", 1) for line in output.read_text(encoding="utf-8").splitlines())

    def pushes(self, repo):
        return self.temp / f"{repo.name}-pushes.txt"

    def pushed(self, repo):
        path = self.pushes(repo)
        return path.read_text(encoding="utf-8").splitlines() if path.exists() else []

    @staticmethod
    def keeps_snapshot(name, staged):
        """Whether the upload of the whole database runs after this stage step."""
        context = {"steps.stage.outcome": "success", "steps.stage.outputs.changed": staged.get("changed", "")}
        return bool(expression(snapshot_condition(name), context))

    def test_a_repair_that_changes_the_data_is_staged_first_then_committed_and_pushed(self):
        for name, report in REPAIRS.items():
            with self.subTest(workflow=name):
                repo = self.checkout(Path(name).stem + "-changed")
                before = self.git(repo, "rev-parse", "HEAD")
                # The repair: another category on one record, and its report.
                value = json.loads((repo / "events.json").read_text(encoding="utf-8"))
                value["events"][1]["threat_categories"] = ["Attack"]
                (repo / "events.json").write_bytes(database_bytes(value))
                (repo / report).write_text("{}\n", encoding="utf-8")
                staged = self.run_step(repo, name, "stage")
                self.assertEqual(staged, {"changed": "true"})
                self.assertTrue(self.keeps_snapshot(name, staged))
                self.assertEqual(self.pushed(repo), [])
                # The commit step stages again, finds the same changes and commits them.
                committed = self.run_step(repo, name, "commit")
                head = self.git(repo, "rev-parse", "HEAD")
                self.assertEqual(committed, {"changed": "true", "data_sha": head})
                self.assertEqual(self.git(repo, "rev-parse", "HEAD^"), before)
                self.assertEqual(set(self.git(repo, "show", "--name-only", "--format=", "HEAD").split()),
                                 {"data/events/2026-10.jsonl", "data/events/meta.json", report})
                self.store(repo, "check")
                self.assertEqual(self.pushed(repo), ["tools/push_data_commit.sh"])

    def test_a_repair_with_nothing_to_change_neither_keeps_a_snapshot_nor_commits(self):
        for name, report in REPAIRS.items():
            with self.subTest(workflow=name):
                repo = self.checkout(Path(name).stem + "-unchanged")
                before = self.git(repo, "rev-parse", "HEAD")
                (repo / report).write_text("{}\n", encoding="utf-8")
                staged = self.run_step(repo, name, "stage")
                self.assertEqual(staged, {"changed": "false"})
                self.assertFalse(self.keeps_snapshot(name, staged))
                self.assertEqual(self.run_step(repo, name, "commit"), {"data_sha": before})
                self.assertEqual(self.git(repo, "rev-parse", "HEAD"), before)
                self.assertEqual(self.pushed(repo), [])


class CollectionFailFastTests(unittest.TestCase):
    def setUp(self):
        self.source = read("update-map.yml")
        self.steps = steps(self.source.split("\n  update:", 1)[1])
        self.names = [step_name(step) for step in self.steps]

    def smoke(self):
        return self.steps[self.names.index("Check the pipeline modules compile and import")]

    def test_compile_and_import_check_runs_after_the_snapshots_right_before_collection(self):
        # After the data snapshot and the preserve list, before the collection:
        # a module that no longer imports leaves the collection 'skipped', and
        # finalize, the audit and the commit still publish the failed status.
        index = self.names.index("Check the pipeline modules compile and import")
        self.assertEqual(self.names[index - 1], "Record already processed locations before collection")
        self.assertEqual(self.names[index + 1], "Collect multilingual and AI-select CT events")
        smoke = self.smoke()
        # A test subset here would let a flaky test skip a map update.
        self.assertNotIn("pytest", smoke)
        self.assertNotIn("unittest", smoke)
        self.assertNotIn("continue-on-error", smoke)
        self.assertNotIn("if:", smoke)

    def test_every_pipeline_module_is_compiled_and_imported(self):
        smoke = self.smoke()
        compiled = re.search(r"python -m py_compile ([^\n]+)", smoke)[1].split()
        imported = re.search(r'python -c "[^"]*?import ([\w, ]+)"', smoke)[1].replace(" ", "").split(",")
        expected = ["collector.py", "geolocate.py", "daily_pipeline.py", "daily_reliability.py",
                    "daily_source_retry.py", "map_evidence_integrity.py", "retired_categories.py",
                    "attack_points.py", "tools/run_collector_quota_safe.py"]
        self.assertEqual(compiled, expected)
        for path in compiled:
            self.assertTrue((ROOT / path).is_file(), path)
        self.assertEqual(imported, [Path(path).stem for path in compiled])
        loaded = loaded_by_importing(imported)
        for entry in ("collector.py", "geolocate.py", "tools/run_collector_quota_safe.py"):
            with self.subTest(entry=entry):
                missing = local_imports(ROOT / entry)[1] - loaded
                self.assertEqual(missing, set(), "imported mid-run only; add it to the fail-fast import")

    def test_geolocation_step_has_no_branch_for_the_rejected_backfill_mode(self):
        # validate_mode and the collect step reject backfill-new-sources.
        geolocate = self.steps[self.names.index("Gemini geolocation with existing-location protection")]
        self.assertNotIn("backfill-new-sources", geolocate)
        self.assertIn('if [ "$COLLECTION_MODE" = "resume-pending" ]; then', geolocate)
        self.assertEqual(geolocate.count("python -u geolocate.py"), 3)


def job(source, name):
    block = source.split(f"\n  {name}:\n", 1)[1]
    return re.split(r"(?m)^  \S", block, 1)[0]


class CheckpointSurvivalTests(unittest.TestCase):
    """The commit step's real Python block, in a throwaway Git repository."""

    def setUp(self):
        self.source = read("update-map.yml")
        update = job(self.source, "update")
        self.step = next(step for step in steps(update) if step_name(step) == "Commit database and checkpoints safely")
        self.script = textwrap.dedent(self.step.split("python - <<'PY'\n", 1)[1].split("\n          PY\n", 1)[0])
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.refusal = self.root.parent / (self.root.name + "-refusal.txt")
        self.addCleanup(lambda: self.refusal.unlink(missing_ok=True))
        self.git("init", "--quiet")
        self.git("config", "user.email", "test@example.test")
        self.git("config", "user.name", "Test")
        self.write(cache=0, queue=["reviewed", "waiting"], events=[])
        # The commit step stages the database through it (docs/STORAGE_MIGRATION.md).
        (self.root / "events_store.py").write_bytes((ROOT / "events_store.py").read_bytes())
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "Published snapshot")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True, text=True).stdout

    def write(self, *, cache, queue, events):
        (self.root / "ai_article_selection_cache.json").write_text(json.dumps(
            {"items": {}, "selection_quota_usage": {"calls": cache}}), encoding="utf-8")
        (self.root / "daily_candidate_queue.json").write_text(json.dumps(
            {"version": 1, "events": [{"id": key} for key in queue]}), encoding="utf-8")
        (self.root / "events.json").write_text(json.dumps(
            {"events": [{"id": key} for key in events], "collection_status": {"status": "partial"}}), encoding="utf-8")

    def commit_step(self, *, collect="success", reconcile="success", audit="success", status="success",
                    events=("reviewed",)):
        # After the run: 30 calls spent, "reviewed" published and out of the queue.
        self.write(cache=30, queue=["waiting"], events=list(events))
        result = subprocess.run([sys.executable, "-c", self.script], cwd=self.root, capture_output=True, text=True,
                                env={**os.environ, "COLLECT_OUTCOME": collect, "RECONCILE_OUTCOME": reconcile,
                                     "AUDIT_OUTCOME": audit, "STATUS_OUTCOME": status, "REFUSAL_FILE": str(self.refusal)})
        self.assertEqual(result.returncode, 0, result.stderr)
        return set(self.git("diff", "--cached", "--name-only").split()), \
            self.refusal.read_text(encoding="utf-8") if self.refusal.exists() else None

    def test_a_failed_geolocation_no_longer_skips_reconciliation(self):
        # The implicit success() skipped this step after a geolocation crash, and
        # the commit then refused the run: up to 55 calls of reviews, the queue
        # and the ledger were lost, so the next run overspent the daily cap.
        update = job(self.source, "update")
        step = next(step for step in steps(update) if step_name(step).startswith("Reconcile validated"))
        self.assertIn("if: ${{ !cancelled() && steps.collect.outcome == 'success' }}", step)

    def test_a_run_whose_geolocation_crashed_publishes_like_any_other(self):
        staged, refusal = self.commit_step()
        self.assertIsNone(refusal)
        self.assertEqual(staged, {"ai_article_selection_cache.json", "daily_candidate_queue.json", "events.json"})

    def test_a_refused_publication_keeps_the_ledger_and_the_reviews(self):
        for failure in ({"reconcile": "failure"}, {"reconcile": "skipped"}, {"audit": "failure"}, {"status": "failure"}):
            with self.subTest(failure=failure):
                self.git("reset", "--quiet", "--hard")
                self.refusal.unlink(missing_ok=True)
                staged, refusal = self.commit_step(**failure)
                self.assertTrue(refusal)
                self.assertEqual(staged, {"ai_article_selection_cache.json"},
                                 "this queue lost the reviewed articles the refused database carries")

    def test_a_database_events_store_refuses_keeps_the_ledger_and_the_reviews(self):
        # A duplicated id (or a sudden shrink) used to fail the whole step: the
        # cache and the ledger were lost with it, and the next run overspent.
        staged, refusal = self.commit_step(events=("reviewed", "reviewed"))
        self.assertIn("events_store.py refused the database", refusal)
        self.assertEqual(staged, {"ai_article_selection_cache.json"})

    def test_a_failed_collection_keeps_its_queue_too(self):
        # Its queue was saved before any review, so nothing can be lost by it.
        staged, refusal = self.commit_step(collect="failure", audit="failure")
        self.assertTrue(refusal)
        self.assertEqual(staged, {"ai_article_selection_cache.json", "daily_candidate_queue.json"})

    def test_the_refused_checkpoint_is_pushed_and_the_step_still_fails(self):
        self.assertIn('git commit -m "Keep the AI checkpoint of a run that could not publish"', self.step)
        self.assertIn("git checkout -- .", self.step, "git rebase refuses a dirty worktree")
        finish = self.step.split("finish() {", 1)[1].split("\n          }\n", 1)[0]
        self.assertIn('[ -s "$REFUSAL_FILE" ]', finish)
        self.assertIn("exit 1", finish)


class AutomaticRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.source = read("update-map.yml")
        self.job = job(self.source, "recovery")

    def test_recovery_follows_the_publication_and_needs_a_pushed_ledger(self):
        self.assertIn("needs: [update, deploy]", self.job)
        self.assertIn("needs.update.outputs.checkpoint_outcome == 'success'", self.job)
        self.assertIn("needs.update.outputs.recovery_wanted == 'true'", self.job)
        self.assertIn("recovery_wanted: ${{ steps.finalize_status.outputs.recovery_wanted }}", job(self.source, "update"))

    def test_only_a_timed_slot_dispatches_so_a_recovery_run_never_chains(self):
        condition = re.search(r"(?m)^    if: (.+)$", self.job).group(1)
        self.assertIn("github.event_name == 'schedule' || (inputs.mode == 'daily' && inputs.slot != '')", condition)
        self.assertNotIn("github.event_name == 'workflow_dispatch'", condition)
        self.assertNotIn("resume-pending", condition)
        self.assertIn("-f mode=resume-pending", self.job)
        self.assertNotIn("-f slot=", self.job, "a slot would make the recovery run look like a timed one")

    def test_only_the_recovery_job_can_write_to_actions(self):
        self.assertEqual(self.source.count("actions: write"), 1)
        self.assertIn("    permissions:\n      actions: write\n", self.job)
        self.assertIn("permissions:\n  actions: read\n", self.source)
        self.assertNotIn("actions/checkout", self.job, "no repository code runs with that permission")


class StarvedRunTests(unittest.TestCase):
    def setUp(self):
        self.source = read("update-map.yml")
        self.job = job(self.source, "health")

    def test_a_starved_run_fails_last_after_everything_is_published(self):
        # On 5 November both runs ended green and GitHub told nobody.
        self.assertIn("needs: [update, deploy, recovery]", self.job)
        self.assertIn("if: ${{ always() && needs.update.outputs.map_health == 'starved' }}", self.job)
        self.assertIn("exit 1", self.job)
        self.assertEqual(self.source.rindex("\n  health:\n") > self.source.rindex("\n  recovery:\n"), True)

    def test_the_gate_runs_no_repository_code_and_holds_no_permission(self):
        self.assertIn("permissions: {}", self.job)
        self.assertNotIn("actions/checkout", self.job)
        self.assertNotIn("secrets.", self.job)
        self.assertIn("SUMMARY: ${{ needs.update.outputs.map_health_summary }}", self.job,
                      "the text reaches the shell through the environment, never into the script")

    def test_a_red_run_still_reaches_the_mirror_through_the_status_refresh(self):
        refresh = read("refresh-daily-status.yml")
        self.assertIn('workflows: ["Daily CT Intelligence Map Update"]', refresh)
        self.assertIn("types: [completed]", refresh, "it runs after any conclusion, red included")
        # It republishes main when the red run's own deploy is missing, and stays green
        # without a deploy when the run published before its health job failed: the
        # mirror follows that green refresh either way.
        self.assertIn('[ "$TRIGGER_CONCLUSION" != "success" ]', refresh)
        self.assertIn("daily_publication_audit.py served-revision --url https://ct-atlas.com", refresh)
        mirror = read("deploy-cloudflare-mirror.yml")
        self.assertIn('- "Refresh daily collection status"', mirror)


def interactive_caps():
    """The Worker's daily caps on interactive Gemini use (report-gate.js), kept on one line."""
    gate = (ROOT / "cloudflare-worker/report-gate.js").read_text(encoding="utf-8")
    line = re.search(r"(?m)^const DEFAULT_INTERACTIVE_GEMINI_CAPS = Object\.freeze\((\{[^\n]*\})\);$", gate)
    return json.loads(line.group(1))


def env_default(path, name):
    """The default a Python file gives os.getenv(name, "<number>")."""
    source = (ROOT / path).read_text(encoding="utf-8")
    return int(re.search(rf'os\.getenv\(\s*"{name}",\s*"(\d+)"\s*,?\s*\)', source).group(1))


def uncommented(source):
    return "\n".join(line for line in source.splitlines() if not line.lstrip().startswith("#"))


def env_values(source, name):
    """Every value a workflow sets for name, quoted or not, outside comments."""
    return re.findall(rf'(?m)^ +{name}: "?([^"\s]+)"?$', uncommented(source))


class SelectionCapacityTests(unittest.TestCase):
    # A run's consolidation retries, which nothing counts: collector.call_gemini_json sends each
    # window up to 5 times (AI_SELECTION_ATTEMPTS). In the 41 collection runs since 9 Nov 2026,
    # 489 of 1,054 selection calls on 3.5 Flash Lite got a 503 (46%, temporary_failures in
    # daily-collection-status.json), so a run's 10 windows cost about 18 requests.
    CONSOLIDATION_RETRIES_PER_RUN = 8
    # The 06:17 slot is the last of its quota day. Its recovery queues behind consolidate-incidents.yml
    # (07:37, the same lock) and can start after the reset at 09:00 Paris: it then selects nothing
    # but still geolocates, on the next quota day.
    LATE_RECOVERIES = 1
    # Kept for differences between Google's count and ours.
    COUNTING_MARGIN = 3

    def setUp(self):
        self.source = read("update-map.yml")

    def value(self, name):
        return int(re.search(rf'(?m)^          {name}: "(\d+)"$', self.source).group(1))

    def slots(self):
        sys.path.insert(0, str(ROOT))
        from daily_reliability import SLOTS
        return len(SLOTS)

    def geolocation_per_run(self):
        # Retries and the fallback model included; update-map.yml leaves the default.
        self.assertNotIn("AI_GEO_MAX_CALLS_PER_RUN", uncommented(self.source))
        return env_default("geolocate.py", "AI_GEO_MAX_CALLS_PER_RUN")

    def test_one_run_can_clear_a_backlog_like_that_of_5_november(self):
        # About 2,500 reviews a day met about 2,600 arrivals, and 2,616 waiting
        # articles took 4 to 6 runs to clear. On 24 Nov a Gemini outage left 1,749
        # waiting with the day's quota spent: one run must clear both at once.
        per_run = self.value("AI_SELECTION_MAX_CALLS_PER_RUN") + self.value("AI_SELECTION_OVERFLOW_MAX_CALLS_PER_RUN")
        self.assertEqual((self.value("AI_SELECTION_BATCH_SIZE"), per_run), (40, 165))
        self.assertGreater(per_run * self.value("AI_SELECTION_BATCH_SIZE"), 2616 + 1749)

    def test_the_map_and_the_interactive_cap_fit_in_35_flash_lites_free_500(self):
        # Owner's decisions of 24 Nov 2026 (most of the model to the map) and 27 Nov 2026 (one
        # shared daily cap on the Worker's interactive use, admin included): on the map's worst
        # day the collection and the capped reports, searches and attribution together stay
        # within the model's free 500 a Pacific day.
        slots = self.slots()
        selection = self.value("AI_SELECTION_DAILY_CALL_BUDGET")
        geolocation = self.geolocation_per_run()
        collector = (ROOT / "collector.py").read_text(encoding="utf-8")
        consolidation = env_default("collector.py", "INCIDENT_CONSOLIDATION_MAX_CALLS")
        trend = int(re.search(r"(?m)^AI_TREND_ATTEMPTS = (\d+)$", collector).group(1))
        for name in ("INCIDENT_CONSOLIDATION_MAX_CALLS", "AI_TREND_ATTEMPTS", "AI_TREND_MODEL"):
            self.assertNotIn(name, uncommented(self.source), name)
        # All of these are spent on this model: the selection, the collector's consolidation and
        # trend brief (both follow AI_SELECTION_MODEL), and geolocation's first model.
        for name in ("AI_SELECTION_MODEL", "GEMINI_GEO_MODEL"):
            self.assertEqual(env_values(self.source, name), ["gemini-3.5-flash-lite"], name)
        consolidation_call = collector.split("\ndef call_gemini_json(", 1)[1].split("\ndef ", 1)[0]
        self.assertIn('"model": AI_SELECTION_MODEL,', consolidation_call)
        self.assertRegex(collector, r'(?m)^AI_TREND_MODEL = os\.getenv\(\s*"AI_TREND_MODEL",\s*AI_SELECTION_MODEL,?\s*\)')
        attempts = int(re.search(r"(?m)^AI_SELECTION_ATTEMPTS = (\d+)$", collector).group(1))
        self.assertEqual(attempts, 5, "CONSOLIDATION_RETRIES_PER_RUN was worked out for 5 attempts a window")
        # Only a timed slot starts a recovery, so there is at most one per slot.
        recovery = re.search(r"(?m)^    if: (.+)$", job(self.source, "recovery")).group(1)
        self.assertIn("inputs.slot != ''", recovery)
        timed_slots = slots * (geolocation + consolidation + trend)
        recoveries = (slots + self.LATE_RECOVERIES) * geolocation  # a recovery geolocates only
        retries = slots * self.CONSOLIDATION_RETRIES_PER_RUN
        cap = interactive_caps()["gemini-3.5-flash-lite"]
        self.assertLessEqual(selection + timed_slots + recoveries + retries + cap + self.COUNTING_MARGIN, 500)

    def test_the_wrapper_accepts_the_batch_size_as_set(self):
        wrapper = (ROOT / "tools/run_collector_quota_safe.py").read_text(encoding="utf-8")
        self.assertIn('BATCH=max(1,min(40,int(os.getenv("AI_SELECTION_BATCH_SIZE","25"))))', wrapper)

    def test_each_timed_slot_keeps_its_whole_reservation(self):
        sys.path.insert(0, str(ROOT))
        from daily_reliability import SLOTS
        self.assertEqual(len(SLOTS), 3)
        for run, day in (("AI_SELECTION_MAX_CALLS_PER_RUN", "AI_SELECTION_DAILY_CALL_BUDGET"),
                         ("AI_SELECTION_OVERFLOW_MAX_CALLS_PER_RUN", "AI_SELECTION_OVERFLOW_DAILY_CALL_BUDGET")):
            self.assertEqual(self.value(day), len(SLOTS) * self.value(run))

    def test_background_use_of_31_flash_lite_and_its_interactive_cap_fit_in_its_free_500(self):
        # The background jobs stay under 450 a day (since 24 Nov 2026; 400 before). The rest
        # is the Worker's last fallback, capped since 27 Nov 2026.
        self.assertFalse((WORKFLOWS / "enrich-archive.yml").exists())
        slots = self.slots()
        review, radnuc = (re.findall(r'(?m)^ +ARCHIVE_REVIEW_DAILY_CALLS: "(\d+)"$', read(name))
                          for name in ("review-archive-backlog.yml", "daily-radnuc-background.yml"))
        self.assertEqual((len(review), len(radnuc)), (1, 1))
        enrich = (ROOT / "tools/enrich_radnuc_background.py").read_text(encoding="utf-8")
        allocation = int(re.search(r"(?m)^DAILY_ALLOCATION = (\d+)\b", enrich).group(1))
        # The archive review and the RadNuc background share one ledger and one allocation,
        # so their requests are counted once.
        self.assertEqual({int(review[0]), int(radnuc[0]), allocation}, {allocation})
        self.assertIn("ledger_path('archive-review'", enrich)
        pending = (ROOT / "tools/review_pending_archive.py").read_text(encoding="utf-8")
        self.assertIn('ledger_path("archive-review"', pending)
        consolidation = env_default("tools/consolidate_incidents.py", "CONSOLIDATION_DAILY_CALLS")
        self.assertNotIn("CONSOLIDATION_DAILY_CALLS", uncommented(read("consolidate-incidents.yml")))
        # All of these are spent on this model: the overflow selection, geolocation's fallback, the
        # collector's consolidation as consolidate-incidents.yml runs it, and the archive-review ledger.
        for name in ("AI_SELECTION_OVERFLOW_MODEL", "GEMINI_GEO_FALLBACK_MODEL"):
            self.assertEqual(env_values(self.source, name), ["gemini-3.1-flash-lite"], name)
        self.assertEqual(env_values(read("consolidate-incidents.yml"), "AI_SELECTION_MODEL"), ["gemini-3.1-flash-lite"])
        archive = (ROOT / "tools/archive_review.py").read_text(encoding="utf-8")
        self.assertIn('REVIEW_MODEL = os.getenv("ARCHIVE_REVIEW_MODEL", "gemini-3.1-flash-lite")', archive)
        self.assertIn("REVIEW_MODEL = archive_review.REVIEW_MODEL", pending)
        self.assertIn("'model':archive_review.REVIEW_MODEL", enrich)
        archive_models = {model for path in sorted(WORKFLOWS.glob("*.yml"))
                          for model in env_values(path.read_text(encoding="utf-8"), "ARCHIVE_REVIEW_MODEL")}
        self.assertLessEqual(archive_models, {"gemini-3.1-flash-lite"})
        # geolocate.py's per-run cap covers both its models: the slots, their recoveries and the late one.
        geolocation_fallback = (2 * slots + self.LATE_RECOVERIES) * self.geolocation_per_run()
        background = (self.value("AI_SELECTION_OVERFLOW_DAILY_CALL_BUDGET") + allocation + consolidation
                      + geolocation_fallback)
        cap = interactive_caps()["gemini-3.1-flash-lite"]
        self.assertLess(background, 450)
        self.assertLessEqual(cap, 50)
        self.assertLessEqual(background + cap, 500)

    def test_no_batch_job_uses_36_flash_so_the_worker_keeps_its_cap_of_it(self):
        # Google gives 20 a day. The Worker's cap leaves 2 for the owner's checks in AI Studio
        # and for differences in counting. Deprecated gemini-3.5-flash (without -lite) redirects
        # to 3.6 Flash (geolocate.py), so it is searched too. tests/geolocate_rescue_test.py names
        # the model to assert its absence, so tests/ is not searched.
        self.assertLessEqual(interactive_caps()["gemini-3.6-flash"], 18)
        flash = re.compile(r"gemini-3\.6-flash|gemini-3\.5-flash(?!-lite)")
        named = [f"{path.relative_to(ROOT).as_posix()}: {line.strip()}"
                 for path in sorted(WORKFLOWS.glob("*.yml"))
                 for line in uncommented(path.read_text(encoding="utf-8")).splitlines()
                 if flash.search(line)]
        named += [path.relative_to(ROOT).as_posix()
                  for path in sorted([*ROOT.glob("*.py"), *(ROOT / "tools").glob("*.py")])
                  if flash.search(path.read_text(encoding="utf-8"))]
        self.assertEqual(named, [])

    def test_only_the_jobs_known_here_hold_the_gemini_key_and_the_uncounted_cleanup_stays_manual(self):
        # The sums above count these jobs, except cleanup-events.yml (3.5 Flash Lite, no ledger):
        # it spends the reserve, so it runs only when the owner starts it.
        holders = [path.name for path in sorted(WORKFLOWS.glob("*.yml"))
                   if "GEMINI_API_KEY" in uncommented(path.read_text(encoding="utf-8"))]
        self.assertEqual(holders, ["cleanup-events.yml", "consolidate-incidents.yml", "daily-radnuc-background.yml",
                                   "review-archive-backlog.yml", "update-map.yml"])
        actions = [path.name for path in sorted((ROOT / ".github/actions").rglob("*"))
                   if path.is_file() and "GEMINI_API_KEY" in path.read_text(encoding="utf-8")]
        self.assertEqual(actions, [])
        triggers = re.search(r"(?m)^on:\n((?:[ \t].*\n|\n)+)", read("cleanup-events.yml"))[1]
        self.assertEqual(re.findall(r"(?m)^  ([\w-]+):", triggers), ["workflow_dispatch"])
        dispatcher = (ROOT / "cloudflare-worker/schedule-dispatcher.js").read_text(encoding="utf-8")
        self.assertNotIn("cleanup-events.yml", dispatcher, "no timed slot starts it")

    def test_a_change_to_the_caps_alone_runs_these_checks(self):
        # The Worker deploy runs only the Node suite, so a commit that touches report-gate.js alone
        # must still start this contract.
        source = read("python-tests.yml")
        for event in ("push", "pull_request"):
            with self.subTest(event=event):
                self.assertIn("cloudflare-worker/report-gate.js", trigger_paths(source, event))

    def test_every_model_with_an_interactive_cap_has_its_check_here(self):
        # A cap for another model needs its own check against the batch jobs' use of it.
        self.assertEqual(set(interactive_caps()), {"gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.1-flash-lite"})

    def test_older_work_stays_a_share_of_the_run_not_of_the_reservation(self):
        self.assertEqual(self.value("AI_SELECTION_HISTORICAL_MAX_CALLS_PER_RUN"), 20)
        self.assertLess(self.value("AI_SELECTION_HISTORICAL_MAX_CALLS_PER_RUN"),
                        self.value("AI_SELECTION_MAX_CALLS_PER_RUN") + self.value("AI_SELECTION_OVERFLOW_MAX_CALLS_PER_RUN"))


class CollectionDispatchTests(unittest.TestCase):
    def test_daily_rejects_historical_dispatch_before_setup_and_accepts_daily_recovery(self):
        workflow = read("update-map.yml")
        validation = workflow.split("  validate_mode:", 1)[1].split("\n  update:", 1)[0]
        update = workflow.split("\n  update:", 1)[1]
        self.assertIn("needs: validate_mode", update)
        self.assertNotIn("secrets.", validation)
        self.assertNotIn("actions/checkout", validation)
        self.assertNotIn("pip install", validation)
        # The report Worker starts the 06:17, 12:17 and 18:17 Paris slots; GitHub's
        # own schedule would start each one a second time, hours late.
        self.assertNotIn("  schedule:", workflow.split("\npermissions:", 1)[0])
        dispatcher = (ROOT / "cloudflare-worker/schedule-dispatcher.js").read_text(encoding="utf-8")
        for hour in (6, 12, 18):
            self.assertIn(f'{{ workflow: "update-map.yml", hour: {hour}, minute: 17, inputs: {{ mode: "daily" }} }}',
                          dispatcher)
        options = workflow.split("        options:\n", 1)[1].split("      force_ai:", 1)[0]
        self.assertEqual([line.strip()[2:] for line in options.splitlines() if line.strip()],
                         ["daily", "resume-pending"])
        script = textwrap.dedent(validation.split("        run: |\n", 1)[1])
        for mode, accepted in (("daily", True), ("resume-pending", True),
                               ("backfill", False), ("backfill-new-sources", False),
                               ("unknown-mode", False)):
            with self.subTest(mode=mode):
                result = subprocess.run(["bash", "-c", script],
                                        env={**os.environ, "COLLECTION_MODE": mode},
                                        capture_output=True, text=True, check=False)
                self.assertEqual(result.returncode == 0, accepted, result.stdout + result.stderr)

    def test_empty_review_queue_has_no_schedule(self):
        # The review queue has been empty since 2026-10-05: its daily run was
        # a no-op in the RadNuc job's concurrency group, so it is manual only.
        review = read("review-archive-backlog.yml")
        self.assertNotIn("  schedule:", review)
        self.assertNotIn("cron:", review)
        self.assertIn("  workflow_dispatch:", review)
        self.assertIn("tools/review_pending_archive.py", review)


class WorkflowScriptReferenceTests(unittest.TestCase):
    def test_every_script_a_workflow_runs_exists(self):
        # Obsolete one-off workflows were deleted with their scripts on
        # 2026-11-04; no remaining workflow may point at a removed file.
        missing = []
        for path in sorted(WORKFLOWS.glob("*.yml")):
            for script in re.findall(r"\bpython3? (?:-u )?((?:tools|experiments)/[\w/.-]+\.py)\b",
                                     path.read_text(encoding="utf-8")):
                if not (ROOT / script).is_file():
                    missing.append(f"{path.name}: {script}")
        self.assertEqual(missing, [])

    def test_obsolete_one_off_workflows_stay_removed(self):
        for name in ("repair-source-geolocation.yml", "chinese-backfill-feed-smoke.yml",
                     "apply-ct-atlas-label-cleanup.yml", "apply-deep-search-all-languages.yml",
                     "groq-free-backfill.yml", "enrich-radnuc.yml", "enrich-chinese-gemini.yml",
                     "enrich-archive.yml", "backfill-gdelt-acled.yml", "backfill-actor-group.yml",
                     "recategorize-ct-action.yml", "backfill-record-integrity.yml"):
            self.assertFalse((WORKFLOWS / name).exists(), name)


if __name__ == "__main__":
    unittest.main()
