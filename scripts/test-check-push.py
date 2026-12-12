"""Verify project routing without running application builds."""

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

    def test_pushed_diff_keeps_deleted_paths_and_both_sides_of_rename(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}

            def git(*args):
                return subprocess.check_output(
                    ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                     "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
                    cwd=root, env=env, text=True,
                ).strip()

            git("init", "-q")
            deleted = root / "subspace-api" / "tests" / "removed.ts"
            deleted_ios = root / "subspace-ios" / "docs" / "removed.md"
            moved = root / "subspace-framework" / "guide.md"
            destination = root / "subspace-desktop" / "guide.md"
            for file in (deleted, deleted_ios, moved, destination):
                file.parent.mkdir(parents=True, exist_ok=True)
            deleted.write_text("export const removed = true;\n")
            deleted_ios.write_text("# Removed iOS guide\n")
            moved.write_text("# Guide\n")
            git("add", ".")
            git("commit", "-qm", "Before")
            before = git("rev-parse", "HEAD")
            deleted.unlink()
            deleted_ios.unlink()
            moved.rename(destination)
            git("add", "-A")
            git("commit", "-qm", "After")
            after = git("rev-parse", "HEAD")
            env.update(PRE_COMMIT_FROM_REF=before, PRE_COMMIT_TO_REF=after)
            with patch.dict(HOOK["changed_paths"].__globals__, {"ROOT": root}), patch.dict(
                os.environ, env, clear=True
            ):
                paths = HOOK["changed_paths"]()
            self.assertCountEqual(paths, [
                "subspace-api/tests/removed.ts", "subspace-ios/docs/removed.md",
                "subspace-framework/guide.md",
                "subspace-desktop/guide.md",
            ])
            self.assertIn(
                ("subspace-ios", ("make", "lint-checks")),
                self.checks(*paths),
            )


if __name__ == "__main__":
    unittest.main()
