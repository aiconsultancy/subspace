"""Verify project routing without running application builds."""

import contextlib
import io
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("check-push.py")
HOOK = runpy.run_path(str(SCRIPT))
DOCS = ("mise", "run", "--skip-tools", "board-docs", ":::", "docs-index")
SAMPLE_DATA = ("subspace-desktop", ("python3", "-I", "scripts/test-sample-data.py"))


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

    def test_sample_data_change_compares_the_desktop_captures(self):
        checks = [
            ("subspace-web", ("mise", "run", "deps")),
            SAMPLE_DATA,
            ("subspace-web", ("mise", "run", "check")),
        ]
        for path in ("subspace-web/src/mocks/fixtures/fleets.ts", "subspace-web/scripts/serve-mock-api.ts"):
            with self.subTest(path=path):
                self.assertEqual(self.checks(path), checks)
        # The desktop's documentation checks do not compare the two.
        self.assertEqual(self.checks("subspace-web/src/mocks/clock.ts", "subspace-desktop/docs/capture.md"),
                         [("subspace-desktop", DOCS), *checks])
        # Nor does the Framework's full check.
        self.assertIn(SAMPLE_DATA, self.checks("subspace-web/src/mocks/clock.ts", "subspace-framework/Cargo.toml"))
        self.assertTrue((HOOK["ROOT"] / SAMPLE_DATA[0] / SAMPLE_DATA[1][-1]).is_file())

    def test_other_web_changes_do_not_compare_the_desktop_captures(self):
        for path in ("subspace-web/src/main.tsx", "subspace-web/scripts/serve-mock-api.test.ts",
                     "subspace-web/src/mocks/README.md", "subspace-api/openapi.json"):
            with self.subTest(path=path):
                self.assertNotIn(SAMPLE_DATA, self.checks(path))

    def test_desktop_check_already_compares_the_sample_data(self):
        self.assertEqual(self.checks("subspace-web/src/mocks/clock.ts", "subspace-desktop/scripts/capture.sh"), [
            ("subspace-desktop", ("mise", "run", "check")),
            ("subspace-desktop", ("mise", "run", "tear")),
            ("subspace-web", ("mise", "run", "deps")),
            ("subspace-web", ("mise", "run", "check")),
        ])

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
        # Nothing compiles the core's documentation.
        self.assertEqual(self.checks("subspace-ios/core/README.md"), [("subspace-ios", ("make", "lint-checks"))])

    def test_inputs_are_path_prefixes(self):
        dependents = HOOK["dependents"]
        self.assertEqual(dependents(["subspace-desktop/clients/irc/src/lib.rs"]), {"subspace-ios"})
        self.assertEqual(dependents(["subspace-desktop/Cargo.toml"]), {"subspace-ios"})
        self.assertEqual(dependents(["subspace-framework/src/lib.rs"]), {"subspace-desktop", "subspace-ios"})
        self.assertEqual(dependents([".github/workflows/ios.yml"]), {"subspace-ios"})
        # Not below a prefix, documentation of a Cargo input, or not read at all.
        for path in ("subspace-desktop/clients/irc-extra/src/lib.rs", "subspace-desktop/Cargo.lock",
                     "subspace-desktop/clients/irc/README.md", "subspace-desktop/scripts/capture.py",
                     "subspace-web/src/main.tsx", "subspace-web/docs/sample-data.md",
                     ".github/actions/ios-setup/action.yml"):
            with self.subTest(path=path):
                self.assertEqual(dependents([path]), set())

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

    def paths(self, before, *argv, remote=None):
        """The paths the hook routes for a push from `before` to HEAD; self.rule
        is the line it prints about the rule that chose them."""
        env = dict(self.env, PRE_COMMIT_TO_REF=self.git("rev-parse", "HEAD"))
        if before is not None:
            env["PRE_COMMIT_FROM_REF"] = before
        if remote is not None:
            env["PRE_COMMIT_REMOTE_NAME"] = remote
        output = io.StringIO()
        with patch.dict(HOOK["changed_paths"].__globals__, {"ROOT": self.root}), patch.dict(
            os.environ, env, clear=True
        ), patch("sys.argv", [str(SCRIPT), *argv]), contextlib.redirect_stdout(output):
            paths = HOOK["changed_paths"]()
        self.rule = output.getvalue()
        return paths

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
        main = self.git("rev-parse", "--short=12", "origin/main")
        self.assertEqual(self.rule, f"check-push: paths from the branch's own changes since main at {main}, "
                                    "because it brings in main\n")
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

    def test_framework_docs_do_not_check_what_builds_against_the_framework(self):
        # The Cargo edges count a project's code, not its documentation.
        guide = "subspace-framework/docs/guide.md"
        before, _ = self.merge_main(guide)
        self.git("switch", "-q", "main")
        self.commit("subspace-ios/core/fixture.rs")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")
        self.assertEqual(self.paths(before), [guide])
        self.assertEqual(list(HOOK["project_checks"]([guide])), [("subspace-framework", DOCS)])

    def test_desktop_change_outside_the_mobile_core_leaves_ios_alone(self):
        desktop = "subspace-desktop/scripts/capture.py"
        before, _ = self.merge_main(desktop, main_path="subspace-ios/core/fixture.rs")
        self.assertEqual(self.paths(before), [desktop])

    def test_web_branch_leaves_ios_alone(self):
        web = "subspace-web/src/main.tsx"
        before, _ = self.merge_main(web, main_path="subspace-ios/core/fixture.rs")
        self.assertEqual(self.paths(before), [web])
        self.assertEqual([project for project, _ in HOOK["project_checks"]([web])], ["subspace-web"] * 2)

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

    def test_removed_web_sample_data_guide_keeps_ios_link_checks(self):
        self.assert_ios_link_target_deletion_routes_docs("subspace-web/docs/sample-data.md")

    def test_removed_framework_guide_keeps_desktop_documentation_checks(self):
        guide = "subspace-framework/docs/guide.md"
        self.commit(guide, "# Guide\n")
        self.git("switch", "-qc", "feature")
        self.git("rm", "-q", "--", guide)
        self.git("commit", "-qm", "Remove the guide")
        before = self.git("rev-parse", "HEAD")
        self.git("switch", "-q", "main")
        page = "subspace-desktop/docs/page.md"
        self.commit(page, "[Guide](../../subspace-framework/docs/guide.md)\n")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")
        paths = self.paths(before)
        self.assertEqual(paths, [page, guide])
        self.assertEqual(list(HOOK["project_checks"](paths)),
                         [("subspace-framework", DOCS), ("subspace-desktop", DOCS)])

    def test_code_branch_inherits_no_documentation(self):
        web = "subspace-web/src/main.tsx"
        before, _ = self.merge_main(web, main_path="subspace-ios/docs/guide.md")
        self.assertEqual(self.paths(before), [web])

    def test_edited_documentation_inherits_none(self):
        # Only a removed target breaks a link: the project whose page changed
        # checks its own documentation anyway.
        guide = "subspace-framework/docs/guide.md"
        self.commit(guide)
        before, _ = self.merge_main("subspace-framework/docs/other.md", main_path="subspace-ios/docs/guide.md")
        self.assertEqual(self.paths(before), ["subspace-framework/docs/other.md"])

    def test_removed_link_target_that_is_not_documentation_keeps_ios_link_checks(self):
        self.assert_ios_link_target_deletion_routes_docs("tools/capn/capn.py")

    def test_removing_a_page_that_main_added_keeps_its_links_checked(self):
        page = "subspace-framework/docs/new.md"
        self.git("switch", "-qc", "feature")
        before = self.commit("subspace-installer/fixture.sh")
        self.git("switch", "-q", "main")
        self.commit(page)
        self.commit("subspace-ios/docs/guide.md", "[New](../../subspace-framework/docs/new.md)\n")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")
        self.git("rm", "-q", "--", page)
        self.git("commit", "-qm", "Remove the page")
        self.assertEqual(self.paths(before), [page, "subspace-installer/fixture.sh", "subspace-ios/docs/guide.md"])

    def test_inherited_documentation_starts_no_expensive_check(self):
        guide = "subspace-framework/docs/guide.md"
        self.commit(guide)
        self.git("switch", "-qc", "feature")
        before = self.commit("subspace-framework/docs/other.md")
        self.git("switch", "-q", "main")
        inherited = ["subspace-desktop/docs/evidence/after.png", "subspace-framework/README.md",
                     "subspace-ios/core/README.md"]
        # Code, and documentation that no documentation check reads, stay main's.
        for path in [*inherited, "subspace-api/docs/evidence/a.png", "subspace-web/docs/evidence/b.png",
                     "subspace-ios/Subspace/App/RootView.swift", "subspace-desktop/src/main.rs"]:
            self.commit(path)
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("rm", "-q", "--", guide)
        self.git("commit", "-qm", "Remove the guide")
        self.git("merge", "-q", "--no-edit", "main")
        paths = self.paths(before)
        self.assertEqual(paths, sorted([guide, "subspace-framework/docs/other.md", *inherited]))
        self.assertEqual(list(HOOK["project_checks"](paths)), [
            ("subspace-ios", ("make", "lint-checks")),
            ("subspace-framework", DOCS),
            ("subspace-desktop", DOCS),
        ])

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

    def test_empty_git_path_fields_are_not_paths(self):
        self.assertEqual(HOOK["path_set"](b"subspace-framework/guide.md\0\0subspace-web/main.ts\0"),
                         {"subspace-framework/guide.md", "subspace-web/main.ts"})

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

    def test_routing_runs_no_merge_or_diff_driver(self):
        before, _ = self.merge_main("subspace-web/fixture.ts")
        sentinel = self.root.parent / f"{self.root.name}-driver-ran"
        (self.root / ".git/info").mkdir(exist_ok=True)
        (self.root / ".git/info/attributes").write_text("* merge=sentinel diff=sentinel\n")
        for key in ("merge.sentinel.driver", "diff.sentinel.command", "diff.sentinel.textconv"):
            self.git("config", key, f"touch {sentinel}")
        self.assertEqual(self.paths(before), ["subspace-web/fixture.ts"])
        self.assertFalse(sentinel.exists())

    def test_missing_origin_main_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts", origin="missing")
        self.assertEqual(self.paths(before), [main_path])
        self.assertIn("no origin/main", self.rule)

    def test_stale_origin_main_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts", origin="stale")
        self.assertEqual(self.paths(before), [main_path])
        self.assertIn("no newer main", self.rule)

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

    def test_push_to_another_remote_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts")
        self.assertEqual(self.paths(before, remote="downstream"), [main_path])
        self.assertIn("another remote than origin", self.rule)
        # A push to origin, or a run by hand, which names no remote, uses origin/main.
        self.assertEqual(self.paths(before, remote="origin"), ["subspace-web/fixture.ts"])

    def test_newer_origin_main_than_the_branch_merged(self):
        web = "subspace-web/fixture.ts"
        before, _ = self.merge_main(web)
        self.git("switch", "-q", "main")
        self.commit("subspace-api/newer.ts")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.assertEqual(self.paths(before), [web])

    def test_rebase_onto_a_newer_main(self):
        web = "subspace-web/fixture.ts"
        self.git("switch", "-qc", "feature")
        before = self.commit(web)
        self.git("switch", "-q", "main")
        self.commit("subspace-desktop/fixture.rs")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("rebase", "-q", "main")
        self.assertEqual(self.paths(before), [web])

    def test_rebase_that_drops_an_edit_keeps_its_path(self):
        web, api = "subspace-web/fixture.ts", "subspace-api/fixture.ts"
        self.git("switch", "-qc", "feature")
        kept = self.commit(web)
        before = self.commit(api)
        self.git("switch", "-q", "main")
        self.commit("subspace-desktop/fixture.rs")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("reset", "-q", "--hard", kept)
        self.git("rebase", "-q", "main")
        self.assertEqual(self.paths(before), [api, web])

    def test_branch_moved_to_an_older_main_keeps_the_pushed_diff(self):
        older = self.git("rev-parse", "HEAD")
        main_path = "subspace-desktop/fixture.rs"
        self.commit(main_path)
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-qc", "feature")
        before = self.commit("subspace-web/fixture.ts")
        self.git("reset", "-q", "--hard", older)
        self.commit("subspace-web/fixture.ts")
        # Main's newer change leaves the branch: that is a change to check.
        self.assertEqual(self.paths(before), [main_path])
        self.assertIn("no newer main", self.rule)

    def test_child_of_a_branch_that_merged_main(self):
        # A stacked branch merges its parent, which had merged main: both
        # branches' own changes count, not main's.
        self.git("switch", "-qc", "parent")
        self.commit("subspace-api/parent.ts")
        self.git("switch", "-qc", "child")
        before = self.commit("subspace-web/child.ts")
        self.git("switch", "-q", "main")
        self.commit("subspace-desktop/fixture.rs")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "parent")
        self.git("merge", "-q", "--no-edit", "main")
        self.commit("subspace-api/parent.ts", "parent, updated\n")
        self.git("switch", "-q", "child")
        self.git("merge", "-q", "--no-edit", "parent")
        self.assertEqual(self.paths(before), ["subspace-api/parent.ts", "subspace-web/child.ts"])

    def test_topic_merged_into_main_and_reverted_there_keeps_its_checks(self):
        # The topic reaches main only through a merge that main then reverts,
        # so it is not main's: the branch that merges it runs its checks.
        topic = "subspace-api/topic.ts"
        self.git("switch", "-qc", "topic")
        self.commit(topic)
        self.git("switch", "-q", "main")
        self.git("switch", "-qc", "feature")
        before = self.commit("subspace-installer/fixture.sh")
        self.git("switch", "-q", "main")
        self.git("merge", "-q", "--no-ff", "--no-edit", "topic")
        self.git("revert", "--no-edit", "-m", "1", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "topic")
        self.assertEqual(self.paths(before), [topic])
        # Merging main as well applies its revert, so only the branch's own change is left.
        self.git("merge", "-q", "--no-edit", "main")
        self.assertEqual(self.paths(before), ["subspace-installer/fixture.sh"])

    def test_orphan_branch_keeps_the_pushed_diff(self):
        main_path = "subspace-desktop/fixture.rs"
        self.commit(main_path)
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "--orphan", "orphan")
        before = self.commit("subspace-web/fixture.ts")
        self.git("merge", "-q", "--no-edit", "--allow-unrelated-histories", "main")
        self.assertEqual(self.paths(before), [main_path])
        # And a branch replaced by an unrelated history.
        self.git("switch", "-q", "main")
        self.git("switch", "-qc", "replaced")
        before = self.commit("subspace-api/fixture.ts")
        self.git("reset", "-q", "--hard", "orphan")
        self.assertEqual(self.paths(before), ["subspace-api/fixture.ts", "subspace-web/fixture.ts"])
        self.assertIn("no newer main", self.rule)

    def test_main_renames_a_file_the_branch_edited_into_another_project(self):
        framework, desktop = "subspace-framework/src/moved.rs", "subspace-desktop/src/moved.rs"
        self.commit(framework, "pub fn moved() {}\n" * 20)
        self.git("switch", "-qc", "feature")
        before = self.commit(framework, "pub fn moved() {}\n" * 20 + "pub fn edited() {}\n")
        self.git("switch", "-q", "main")
        (self.root / desktop).parent.mkdir(parents=True)
        self.git("mv", framework, desktop)
        self.git("commit", "-qm", "Move the file")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")
        self.assertIn("pub fn edited", (self.root / desktop).read_text())
        # The edit moved with the file, and the branch's old path left its
        # project: both projects run their checks.
        paths = self.paths(before)
        self.assertEqual(paths, [desktop, framework])
        self.assertEqual(list(HOOK["project_checks"](paths)), [
            ("subspace-framework", ("mise", "run", "check")),
            ("subspace-framework", ("mise", "run", "quality")),
            ("subspace-desktop", ("mise", "run", "check")),
            ("subspace-desktop", ("mise", "run", "quality")),
            ("subspace-desktop", ("mise", "run", "tear")),
        ])

    def test_origin_main_between_the_old_base_and_the_merged_main(self):
        # origin/main is older than the main the branch merged, but newer
        # than the branch's old base: main's changes after it count as the
        # branch's own, and the changes before it as main's.
        self.git("switch", "-qc", "feature")
        before = self.commit("subspace-web/fixture.ts")
        self.git("switch", "-q", "main")
        self.commit("subspace-api/fetched.ts")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit("subspace-desktop/not-fetched.rs")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main")
        self.assertEqual(self.paths(before), ["subspace-desktop/not-fetched.rs", "subspace-web/fixture.ts"])
        self.assertIn("since main at", self.rule)

    def test_octopus_merge_of_main_and_a_topic(self):
        self.git("switch", "-qc", "topic")
        self.commit("subspace-api/topic.ts")
        self.git("switch", "-q", "main")
        self.git("switch", "-qc", "feature")
        before = self.commit("subspace-web/fixture.ts")
        self.git("switch", "-q", "main")
        self.commit("subspace-desktop/fixture.rs")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "main", "topic")
        self.assertEqual(len(self.git("rev-list", "--parents", "-n", "1", "HEAD").split()), 4)
        self.assertEqual(self.paths(before), ["subspace-api/topic.ts", "subspace-web/fixture.ts"])

    def test_shallow_clone_keeps_the_pushed_diff(self):
        before, main_path = self.merge_main("subspace-web/fixture.ts")
        clone = self.root.parent / f"{self.root.name}-shallow"
        self.addCleanup(subprocess.run, ["rm", "-rf", str(clone)])
        subprocess.run(["git", "clone", "-q", "--depth", "2", "--no-single-branch", "--branch", "feature",
                        f"file://{self.root}", str(clone)], env=self.env, check=True)
        self.root = clone
        self.assertEqual(self.git("rev-parse", "--is-shallow-repository"), "true")
        # Main's chain ends at the shallow boundary, so the old base is unknown.
        self.assertEqual(self.paths(before), [main_path])
        self.assertIn("no newer main", self.rule)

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
