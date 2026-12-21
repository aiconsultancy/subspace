"""Verify project routing without running application builds."""

from contextlib import redirect_stderr, redirect_stdout
import io
import os
from pathlib import Path
import runpy
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("check-push.py")
HOOK = runpy.run_path(str(SCRIPT))
FLEET_JOB = Path(__file__).resolve().parents[1] / "subspace-installer" / "lib" / "fleet_job.py"
DOCS = ("mise", "run", "--skip-tools", "board-docs", ":::", "docs-index")


class CheckPush(unittest.TestCase):
    def checks(self, *paths):
        return list(HOOK["project_checks"](paths))

    def test_markdown_only(self):
        self.assertEqual(self.checks(
            "AGENTS.md", ".github/pull_request_template.md", "subspace-api/README.md",
            "subspace-desktop/docs/change.md", "subspace-framework/docs/guide.MD",
            "subspace-web/README.md",
        ), [("subspace-framework", DOCS), ("subspace-desktop", DOCS)])

    def test_mixed_api_and_desktop_docs(self):
        result = self.checks("subspace-api/src/main.ts", "subspace-desktop/docs/guide.md")
        self.assertEqual([project for project, _ in result],
                         ["subspace-desktop", "subspace-api", "subspace-api", "subspace-api",
                          "subspace-api", "subspace-api"])
        self.assertEqual(result[0][1], DOCS)
        self.assertEqual([command[5:] for _, command in result[1:]],
                         [("install", "--frozen-lockfile"), ("run", "typecheck"),
                          ("run", "lint"), ("test",), ("run", "test:tear")])

    def test_desktop_rust(self):
        self.assertEqual(self.checks("subspace-desktop/example.rs", "subspace-desktop/README.md"), [
            ("subspace-desktop", ("mise", "run", "check")),
            ("subspace-desktop", ("mise", "run", "quality")),
            ("subspace-desktop", ("mise", "run", "tear")),
        ])

    def test_docs_evidence_runs_only_the_documentation_checks(self):
        self.assertEqual(self.checks(
            "subspace-desktop/docs/changes/subspace-ios/evidence/iphone-pair.png",
            "subspace-desktop/docs/changes/subspace-ios/evidence/review.json",
            "subspace-framework/docs/assets/diagram.svg",
        ), [("subspace-framework", DOCS), ("subspace-desktop", DOCS)])

    def test_docs_beside_code_still_run_the_project_check(self):
        result = self.checks("subspace-desktop/docs/changes/x/evidence/a.png", "subspace-desktop/scripts/check.py")
        self.assertEqual(result, [("subspace-desktop", ("mise", "run", "check")),
                                  ("subspace-desktop", ("mise", "run", "tear"))])

    def test_desktop_docs_run_no_tear_models(self):
        self.assertNotIn(("subspace-desktop", ("mise", "run", "tear")),
                         self.checks("subspace-desktop/docs/guide.md"))

    def test_framework_manifest(self):
        self.assertEqual(self.checks("subspace-framework/Cargo.toml"), [
            ("subspace-framework", ("mise", "run", "check")),
        ])

    def test_agent_skills(self):
        self.assertEqual(self.checks("agent-skills/bin/subspace_token.mjs", "agent-skills/README.md"), [
            ("agent-skills", ("mise", "exec", "node@22", "--", "node", "--test", "tests/*.test.mjs")),
        ])
        self.assertEqual(self.checks("agent-skills/README.md", "agent-skills/skills/example/SKILL.MD"), [])

    def test_web_app(self):
        web = [("subspace-web", ("mise", "run", "deps")), ("subspace-web", ("mise", "run", "check"))]
        self.assertEqual(self.checks("subspace-web/src/main.tsx", "subspace-web/README.md"), web)
        self.assertEqual(self.checks("subspace-web/pnpm-lock.yaml"), web)
        self.assertEqual(self.checks("subspace-web/README.md", "subspace-web/docs/guide.MD"), [])
        self.assertEqual(self.checks("subspace-web/prek.toml"), [])

    def test_openapi_change_checks_the_web_app_types(self):
        result = self.checks("subspace-api/openapi.json")
        self.assertEqual([project for project, _ in result],
                         ["subspace-api", "subspace-api", "subspace-api", "subspace-api",
                          "subspace-api", "subspace-web", "subspace-web"])
        self.assertEqual(result[5:], [("subspace-web", ("mise", "run", "deps")),
                                      ("subspace-web", ("mise", "run", "check"))])
        # Other API changes leave the web app alone.
        self.assertNotIn("subspace-web", [project for project, _ in self.checks("subspace-api/src/main.ts")])

    def test_hook_only(self):
        self.assertEqual(self.checks("prek.toml", "scripts/check-push.py",
                                     "subspace-framework/prek.toml", "subspace-desktop/prek.toml",
                                     "subspace-web/prek.toml", "subspace-ios/prek.toml"), [])

    def test_ios_core_paths_run_tear_models(self):
        self.assertEqual(self.checks("subspace-ios/core/examples/tear_channels.rs"), [
            ("subspace-ios", ("make", "lint-checks")),
            ("subspace-ios", ("make", "core-tear")),
        ])
        self.assertNotIn(("subspace-ios", ("make", "core-tear")),
                         self.checks("subspace-ios/Subspace/App/RootView.swift"))

    def test_ios_paths_run_non_xcode_checks(self):
        result = self.checks("subspace-ios/Subspace/App/RootView.swift")
        self.assertEqual(result, [("subspace-ios", ("make", "lint-checks"))])
        for project, command in result:
            if command[0] == "make":
                subprocess.run(
                    ["make", "-n", command[-1]],
                    cwd=Path(HOOK["ROOT"]) / project,
                    check=True,
                    capture_output=True,
                    text=True,
                )


class Blocked(BaseException):
    """A step that blocked: not an Exception, so that report_step cannot take it for a failure to write."""


class Unwritable(io.StringIO):
    def write(self, text):
        raise OSError("standard error is gone")


class StepEvents(unittest.TestCase):
    """The steps check-push.py reports to fleet-job through FLEET_JOB_EVENTS, in fleet-job's own events file:
    <FLEET_JOB_ID>.events in a 0700 directory."""

    JOB = "20261221T000000Z-0123abcd"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name)
        self.private = self.base / "fleet-jobs"
        self.private.mkdir()
        self.private.chmod(0o700)
        self.events = self.private / f"{self.JOB}.events"
        self.events.touch(mode=0o600)

    def run_checks(self, events, job=JOB, stderr=None):
        """main() over two projects' checks, each a command that copies the events file, when it is a regular
        file, as it is when the command starts, all within ten seconds; returns the copies and standard error."""
        seen = self.base / "seen"
        seen.unlink(missing_ok=True)
        copy = f'[ -f "$FLEET_JOB_EVENTS" ] && cat "$FLEET_JOB_EVENTS" >> "{seen}"; echo --- >> "{seen}"'
        checks = [(project, ("sh", "-c", copy)) for project in ("subspace-api", "subspace-api", "subspace-web")]
        environment = {key: value for key, value in os.environ.items() if key not in (HOOK["EVENTS"], "FLEET_JOB_ID")}
        if events is not None:
            environment[HOOK["EVENTS"]] = str(events)
        if job is not None:
            environment["FLEET_JOB_ID"] = job
        stderr = stderr or io.StringIO()
        routed = {"project_checks": lambda paths: checks, "changed_paths": lambda: []}

        def blocked(*_):
            raise Blocked()

        previous = signal.signal(signal.SIGALRM, blocked)
        signal.alarm(10)
        try:
            with patch.dict(HOOK["main"].__globals__, routed), patch.dict(os.environ, environment, clear=True), \
                    redirect_stderr(stderr), redirect_stdout(io.StringIO()):
                HOOK["main"]()
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)
        return seen.read_text().split("---\n")[:-1], stderr.getvalue() if isinstance(stderr, io.StringIO) else ""

    def assert_refused(self, events, job=JOB):
        """Every check runs, with no step written to events (if it is a file) and one warning."""
        before = events.read_bytes() if events.is_file() else None
        seen, stderr = self.run_checks(events, job)
        self.assertEqual(len(seen), 3)
        self.assertEqual(stderr.count("check-push: cannot record"), 1, stderr)
        if before is not None:
            self.assertEqual(events.read_bytes(), before)

    def test_each_check_is_reported_before_its_command_runs(self):
        seen, stderr = self.run_checks(self.events)
        self.assertEqual(seen, ["check:subspace-api\n", "check:subspace-api\n" * 2,
                                "check:subspace-api\n" * 2 + "check:subspace-web\n"])
        self.assertEqual(stderr, "")
        self.assertRegex(self.events.read_text().splitlines()[0], r"\A[a-z0-9][a-z0-9._:/-]{0,79}\Z")
        self.assertRegex(self.JOB, HOOK["JOB"])

    def test_nothing_is_written_without_the_variable(self):
        for events in (None, ""):
            with self.subTest(events=events):
                seen, stderr = self.run_checks(events)
                self.assertEqual(seen, ["", "", ""])
                self.assertEqual((self.events.read_text(), stderr), ("", ""))

    def test_a_file_not_named_for_the_job_is_refused(self):
        stray = self.private / "package.json"
        stray.write_text('{"name": "example"}\n')
        self.assert_refused(stray)

    def test_a_missing_or_malformed_job_id_is_refused(self):
        for job in (None, "", f"{self.JOB}x", "../" + self.JOB):
            with self.subTest(job=job):
                self.assert_refused(self.events, job)
        # A file named for an ID that is not one of fleet-job's.
        named = self.private / "package.events"
        named.write_text("")
        self.assert_refused(named, "package")

    def test_a_directory_others_can_enter_is_refused(self):
        self.private.chmod(0o750)
        self.assert_refused(self.events)

    def test_a_directory_reached_through_a_symbolic_link_is_refused(self):
        link = self.base / "linked"
        link.symlink_to(self.private)
        self.assert_refused(link / self.events.name)
        self.assertEqual(self.events.read_text(), "")

    def test_a_step_that_cannot_be_written_warns_once_and_the_checks_still_run(self):
        target = self.private / "elsewhere"
        target.write_text("")
        self.events.unlink()
        self.events.symlink_to(target)
        self.assert_refused(self.events)
        self.assertEqual(target.read_text(), "")
        self.events.unlink()
        self.events.mkdir()
        self.assert_refused(self.events)
        self.assert_refused(self.base / "missing" / self.events.name)

    def test_a_fifo_never_blocks_and_is_never_written(self):
        self.events.unlink()
        os.mkfifo(self.events)
        for reader in (False, True):
            with self.subTest(reader=reader):
                read_end = os.open(self.events, os.O_RDONLY | os.O_NONBLOCK) if reader else None
                try:
                    self.assert_refused(self.events)
                    written = os.read(read_end, 4096) if reader else b""
                except BlockingIOError:
                    written = b""
                finally:
                    if read_end is not None:
                        os.close(read_end)
                self.assertEqual(written, b"")

    def test_a_file_with_another_link_is_refused(self):
        other = self.base / "other"
        os.link(self.events, other)
        self.assert_refused(self.events)
        self.assertEqual(other.read_text(), "")

    def test_the_job_id_pattern_is_fleet_jobs_own(self):
        self.assertEqual(HOOK["JOB"].pattern, runpy.run_path(str(FLEET_JOB))["JOB"].pattern)

    def run_with_failing_close(self, write_fails):
        """run_checks() with os.close failing for the events file, and os.write too if write_fails; returns the
        copies, standard error and how many times the events file was closed."""
        real_close, real_write = os.close, os.write
        globals_ = HOOK["main"].__globals__
        real_open = globals_["open_events"]
        opened, closes = [], []

        def recording_open(path, job):
            opened.append(real_open(path, job))
            return opened[-1]

        def failing_close(fd):
            real_close(fd)
            if fd in opened:
                opened.remove(fd)  # Its number may be reused once closed.
                closes.append(fd)
                raise OSError(5, "Input/output error")

        def failing_write(fd, data):
            if write_fails and fd in opened:
                raise OSError(28, "No space left on device")
            return real_write(fd, data)

        with patch.dict(globals_, open_events=recording_open), patch.object(os, "close", failing_close), \
                patch.object(os, "write", failing_write):
            seen, stderr = self.run_checks(self.events)
        return seen, stderr, len(closes)

    def test_a_close_that_fails_after_the_checks_does_not_fail_the_push(self):
        seen, stderr, closes = self.run_with_failing_close(write_fails=False)
        self.assertEqual((len(seen), closes, stderr), (3, 1, ""))
        self.assertEqual(seen[-1], "check:subspace-api\n" * 2 + "check:subspace-web\n")

    def test_a_close_that_fails_after_a_write_failed_does_not_stop_the_checks(self):
        seen, stderr, closes = self.run_with_failing_close(write_fails=True)
        self.assertEqual((len(seen), closes, stderr.count("check-push: cannot record")), (3, 1, 1), stderr)

    def test_a_standard_error_that_fails_does_not_stop_the_checks(self):
        self.private.chmod(0o750)
        seen, _ = self.run_checks(self.events, stderr=Unwritable())
        self.assertEqual(seen, ["", "", ""])


class PushHistory(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(("GIT_", "PRE_COMMIT_"))}
        self.env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        self.git("init", "-q", "-b", "main", "--template=")
        self.git("commit", "-qm", "Base", "--allow-empty")

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", *args],
            cwd=self.root, env=self.env, text=True, stderr=subprocess.PIPE,
        ).strip()

    def commit(self, path, text="example\n"):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)
        self.git("add", "--", path)
        self.git("commit", "-qm", f"Update {path}")
        return self.git("rev-parse", "HEAD")

    def paths(self, before, *argv):
        env = dict(self.env, PRE_COMMIT_TO_REF=self.git("rev-parse", "HEAD"))
        if before is not None:
            env["PRE_COMMIT_FROM_REF"] = before
        with patch.dict(HOOK["changed_paths"].__globals__, {"ROOT": self.root}), patch.dict(
            os.environ, env, clear=True
        ), patch("sys.argv", [str(SCRIPT), *argv]):
            return HOOK["changed_paths"]()

    def merge_main(self, branch_path, *, origin="fresh", main_path="subspace-desktop/fixture.rs"):
        self.git("switch", "-qc", "feature")
        before = self.commit(branch_path)
        self.git("switch", "-q", "main")
        if origin == "stale":
            self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit(main_path)
        if origin == "fresh":
            self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")
        return before, main_path

    def test_installer_branch_does_not_run_desktop_checks_after_merging_main(self):
        installer = "subspace-installer/fixture.sh"
        before, _ = self.merge_main(installer)
        paths = self.paths(before)
        self.assertEqual(paths, [installer])
        # Installer checks are run separately, not by the project router.
        self.assertEqual(list(HOOK["project_checks"](paths)), [])

    def test_branch_checks_only_its_projects_after_merging_main(self):
        web = "subspace-web/fixture.ts"
        before, _ = self.merge_main(web)
        paths = self.paths(before)
        self.assertEqual(paths, [web])
        self.assertEqual(list(HOOK["project_checks"](paths)), [
            ("subspace-web", ("mise", "run", "deps")),
            ("subspace-web", ("mise", "run", "check")),
        ])

    def test_framework_rename_checks_a_desktop_caller_brought_in_from_main(self):
        framework = "subspace-framework/src/lib.rs"
        desktop = "subspace-desktop/x.rs"
        self.commit(framework, "pub fn foo() {}\n")
        self.git("switch", "-qc", "feature")
        before = self.commit(framework, "pub fn renamed() {}\n")
        self.git("switch", "-q", "main")
        self.commit(desktop, "pub fn call() { subspace_framework::foo(); }\n")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")

        paths = self.paths(before)
        self.assertCountEqual(paths, [framework, desktop])
        self.assertEqual(list(HOOK["project_checks"](paths)), [
            ("subspace-framework", ("mise", "run", "check")),
            ("subspace-framework", ("mise", "run", "quality")),
            ("subspace-desktop", ("mise", "run", "check")),
            ("subspace-desktop", ("mise", "run", "quality")),
            ("subspace-desktop", ("mise", "run", "tear")),
        ])

    def test_desktop_change_checks_ios_core_changes_brought_in_from_main(self):
        desktop = "subspace-desktop/clients/subspace-api/src/lib.rs"
        before, ios = self.merge_main(desktop, main_path="subspace-ios/core/fixture.rs")
        paths = self.paths(before)
        self.assertCountEqual(paths, [desktop, ios])
        self.assertIn(("subspace-ios", ("make", "core-tear")), list(HOOK["project_checks"](paths)))

    def assert_ios_link_target_deletion_routes_docs(self, target):
        self.commit(target, "# Link target\n")
        self.git("switch", "-qc", "feature")
        self.git("rm", "--", target)
        self.git("commit", "-qm", "Remove the link target")
        before = self.git("rev-parse", "HEAD")
        self.git("switch", "-q", "main")
        ios = "subspace-ios/docs/x.md"
        self.commit(ios, f"[Link target](../../{target})\n")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")

        paths = self.paths(before)
        self.assertCountEqual(paths, [target, ios])
        self.assertEqual(list(HOOK["project_checks"](paths)), [("subspace-ios", ("make", "lint-checks"))])

    def test_removed_skill_keeps_ios_link_checks(self):
        self.assert_ios_link_target_deletion_routes_docs("agent-skills/skills/example/SKILL.md")

    def test_removed_root_agent_guidance_keeps_ios_link_checks(self):
        self.assert_ios_link_target_deletion_routes_docs("AGENTS.md")

    def test_removed_repository_docs_keep_ios_link_checks(self):
        self.assert_ios_link_target_deletion_routes_docs("docs/changes/subspace-ios/acceptance-matrix.md")

    def test_removed_capture_tool_guide_keeps_ios_link_checks(self):
        self.assert_ios_link_target_deletion_routes_docs("tools/capn/README.md")

    def test_skill_markdown_keeps_api_checks_when_main_changes_the_tool_catalogue(self):
        skill = "agent-skills/skills/subspace-evidence/SKILL.md"
        api = "subspace-api/src/mcp-tools.ts"
        self.commit(skill, "# Evidence\n")
        self.commit(api, "export const mcpTools = { subspace_old_tool: {} };\n")
        self.git("switch", "-qc", "feature")
        before = self.commit(skill, "# Evidence\n\nUse `subspace_old_tool`.\n")
        self.git("switch", "-q", "main")
        self.commit(api, "export const mcpTools = { subspace_renamed_tool: {} };\n")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")

        paths = self.paths(before)
        self.assertCountEqual(paths, [skill, api])
        checks = list(HOOK["project_checks"](paths))
        self.assertEqual(checks, list(HOOK["project_checks"]([api])))
        self.assertIn(("subspace-api", ("bun", "test")), [(project, cmd[-2:]) for project, cmd in checks])

    def test_api_change_keeps_web_type_paths_brought_in_from_main(self):
        api = "subspace-api/openapi.json"
        before, web = self.merge_main(api, main_path="subspace-web/src/lib/api/generated/schema.d.ts")
        paths = self.paths(before)
        self.assertCountEqual(paths, [api, web])
        self.assertIn(("subspace-web", ("mise", "run", "check")), list(HOOK["project_checks"](paths)))

    def test_main_merge_keeps_pushed_edits_that_cancel_out(self):
        web = "subspace-web/fixture.ts"
        before, _ = self.merge_main(web, main_path="agent-skills/bin/fixture.mjs")
        file = "subspace-framework/fixture.rs"
        self.commit(file)
        self.git("rm", "--", file)
        self.git("commit", "-qm", "Revert the fixture change")
        self.assertCountEqual(self.paths(before), [web, file])

    def test_multi_commit_push_keeps_a_conflict_resolved_to_the_main_version(self):
        file = "subspace-framework/fixture.rs"
        web = "subspace-web/fixture.ts"
        ios = "subspace-ios/fixture.swift"
        installer = "subspace-installer/fixture.sh"
        self.commit(file, "original version\n")
        self.git("switch", "-qc", "feature")
        before = self.commit(installer)
        self.commit(file, "feature version\n")
        before_merge = self.commit(web)
        self.git("switch", "-q", "main")
        self.commit(file, "main version\n")
        self.commit("agent-skills/bin/fixture.mjs")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        with self.assertRaises(subprocess.CalledProcessError):
            self.git("merge", "-q", "--no-edit", "main")
        self.git("checkout", "--theirs", "--", file)
        self.git("add", "--", file)
        self.git("commit", "-qm", "Resolve the main merge")
        self.commit(web, "updated\n")
        self.commit(ios)

        for start in (before_merge, before):
            with self.subTest(start=start):
                paths = self.paths(start)
                self.assertCountEqual(paths, [installer, web, ios, file])
                self.assertEqual(list(HOOK["project_checks"](paths)), [
                    ("subspace-ios", ("make", "lint-checks")),
                    ("subspace-framework", ("mise", "run", "check")),
                    ("subspace-framework", ("mise", "run", "quality")),
                    ("subspace-web", ("mise", "run", "deps")),
                    ("subspace-web", ("mise", "run", "check")),
                ])

    def test_empty_git_path_fields_do_not_reach_project_checks(self):
        before = self.git("rev-parse", "HEAD")
        with patch.dict(HOOK["changed_paths"].__globals__, {
            "merged_main_paths": lambda *_: b"subspace-framework/guide.md\0\0subspace-web/main.ts\0",
        }):
            paths = self.paths(before)
        self.assertEqual(paths, ["subspace-framework/guide.md", "subspace-web/main.ts"])
        self.assertEqual(list(HOOK["project_checks"](paths)), [
            ("subspace-framework", DOCS),
            ("subspace-web", ("mise", "run", "deps")),
            ("subspace-web", ("mise", "run", "check")),
        ])

    def merge_modify_delete(self, deleted, *, other=None):
        self.commit(deleted, "original version\n")
        self.git("switch", "-qc", "feature")
        before_delete = self.git("rev-parse", "HEAD")
        if other is not None:
            self.commit(other)
        self.git("rm", "--", deleted)
        self.git("commit", "-qm", "Delete the fixture")
        pushed_delete = self.commit("subspace-installer/fixture.sh")

        self.git("switch", "-q", "main")
        self.commit(deleted, "main version\n")
        self.commit("subspace-desktop/inherited.rs")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        with self.assertRaises(subprocess.CalledProcessError):
            self.git("merge", "-q", "--no-edit", "main")
        self.assertEqual(self.git("status", "--porcelain", "--", deleted), f"DU {deleted}")
        self.git("checkout", "--theirs", "--", deleted)
        self.git("add", "--", deleted)
        self.git("commit", "-qm", "Restore the main version")
        self.assertEqual(self.git("diff", "--name-only", "main", "HEAD", "--", deleted), "")
        return before_delete, pushed_delete

    def assert_modify_delete_selections(self, *, other=None):
        deleted = "subspace-framework/deleted.rs"
        before_delete, pushed_delete = self.merge_modify_delete(deleted, other=other)
        checks = [
            ("subspace-framework", ("mise", "run", "check")),
            ("subspace-framework", ("mise", "run", "quality")),
            ("subspace-desktop", ("mise", "run", "check")),
            ("subspace-desktop", ("mise", "run", "quality")),
            ("subspace-desktop", ("mise", "run", "tear")),
        ]
        for shape, start in (("one push", before_delete), ("two pushes", pushed_delete)):
            with self.subTest(shape=shape):
                paths = self.paths(start)
                expected_paths = ["subspace-installer/fixture.sh", deleted, "subspace-desktop/inherited.rs"]
                if other is not None:
                    expected_paths.append(other)
                self.assertCountEqual(paths, expected_paths)
                self.assertEqual(list(HOOK["project_checks"](paths)), checks)

    def test_modify_delete_merge_keeps_other_changes_in_the_project(self):
        self.assert_modify_delete_selections(other="subspace-framework/other.rs")

    def test_modify_delete_merge_with_no_other_changes_in_the_project(self):
        self.assert_modify_delete_selections()

    def test_merge_only_push_routes_a_restored_api_file_not_inherited_desktop(self):
        deleted = "subspace-api/src/fixture.ts"
        _, pushed_delete = self.merge_modify_delete(deleted)
        paths = self.paths(pushed_delete)
        self.assertCountEqual(paths, ["subspace-installer/fixture.sh", deleted])
        self.assertEqual([project for project, _ in HOOK["project_checks"](paths)], ["subspace-api"] * 5)

    def test_failed_merge_tree_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts")
        real_git = HOOK["git"]

        def git(*args, **kwargs):
            if args[0] == "merge-tree":
                raise subprocess.CalledProcessError(129, args)
            return real_git(*args, **kwargs)

        with patch.dict(HOOK["changed_paths"].__globals__, {"git": git}):
            self.assertEqual(self.paths(before), [main_path])

    def test_missing_origin_main_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts", origin="missing")
        self.assertEqual(self.paths(before), [main_path])

    def test_stale_origin_main_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts", origin="stale")
        self.assertEqual(self.paths(before), [main_path])

    def test_unrelated_origin_main_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts")
        unrelated = self.git("commit-tree", "HEAD^{tree}", "-m", "Unrelated main")
        self.git("update-ref", "refs/remotes/origin/main", unrelated)
        self.assertEqual(self.paths(before), [main_path])

    def test_no_merge_keeps_the_pushed_diff(self):
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-qc", "feature")
        before = self.commit("subspace-web/old.ts")
        after = "subspace-framework/new.rs"
        self.commit(after)
        self.assertEqual(self.paths(before), [after])

    def test_new_branch_uses_the_supplied_paths(self):
        paths = ["subspace-web/fixture.ts", "subspace-desktop/docs/guide.md"]
        self.assertEqual(self.paths(None, *paths), paths)
        with patch.dict(os.environ, self.env, clear=True), patch("sys.argv", [str(SCRIPT), *paths]):
            self.assertEqual(HOOK["changed_paths"](), paths)

    def test_pushed_diff_keeps_deleted_paths_and_both_sides_of_rename(self):
        deleted = "subspace-api/tests/removed.ts"
        deleted_ios = "subspace-ios/docs/removed.md"
        moved = "subspace-framework/guide.md"
        destination = "subspace-desktop/guide.md"
        for path in (deleted, deleted_ios, moved):
            self.commit(path)
        before = self.git("rev-parse", "HEAD")
        for path in (deleted, deleted_ios):
            (self.root / path).unlink()
        (self.root / destination).parent.mkdir()
        (self.root / moved).rename(self.root / destination)
        self.git("add", "-A")
        self.git("commit", "-qm", "After")
        paths = self.paths(before)
        self.assertCountEqual(paths, [deleted, deleted_ios, moved, destination])
        self.assertIn(("subspace-ios", ("make", "lint-checks")),
                      list(HOOK["project_checks"](paths)))


if __name__ == "__main__":
    unittest.main()
