#!/usr/bin/env python3
"""Offline tests for scripts/agent-kit.py, against a throwaway upstream repository."""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parent / "agent-kit.py"
spec = importlib.util.spec_from_file_location("agent_kit", SCRIPT)
kit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kit)
SETTINGS = {"api_url": "https://api.example.com"}
HELPERS = ("subspace_token.mjs", "subspace_irc.mjs", "subspace_fleets.mjs", "subspace_workos.mjs",
           "subspace_evidence.mjs")


def git(*args, cwd):
    subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
                    *args], cwd=cwd, check=True, capture_output=True)


class AgentKitTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name)
        self.upstream, self.root, self.home = base / "upstream", base / "repo", base / "home"
        for source in (*kit.FILES.values(), *kit.EVIDENCE_FILES.values(),
                       *(f"agent-skills/bin/{name}" for name in HELPERS)):
            path = self.upstream / source
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f"upstream {source}\n")
        git("init", "-q", cwd=self.upstream)
        git("config", "uploadpack.allowAnySHA1InWant", "true", cwd=self.upstream)
        git("add", ".", cwd=self.upstream)
        git("commit", "-q", "-m", "upstream", cwd=self.upstream)
        self.commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.upstream, capture_output=True,
                                     text=True, check=True).stdout.strip()
        self.write_pin(self.commit)
        (self.root / "agent-kit").mkdir(parents=True)
        (self.root / "agent-kit" / "agent.json").write_text(json.dumps(SETTINGS))
        environment = {key: value for key, value in os.environ.items() if key != "SUBSPACE_HOME"}
        environment.update(SUBSPACE_HOME=str(self.home), AGENT_KIT_UPSTREAM_URL=self.upstream.as_uri())
        for fixture in (patch.object(kit, "ROOT", self.root), patch.dict(os.environ, environment, clear=True)):
            fixture.start()
            self.addCleanup(fixture.stop)

    def write_pin(self, commit):
        pin = self.root / kit.PIN_FILE
        pin.parent.mkdir(parents=True, exist_ok=True)
        value = {"repository": "example/subspace", "branch": "main", "commit": commit}
        pin.write_text(json.dumps({kit.PIN_KEY: value} if kit.PIN_KEY else value))

    def run_kit(self, *args):
        output, errors = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["agent-kit.py", *args]), contextlib.redirect_stdout(output), \
                contextlib.redirect_stderr(errors):
            try:
                kit.main()
                code = 0
            except SystemExit as exit:
                code = exit.code
        return code, output.getvalue(), errors.getvalue()

    def test_sync_copies_the_pinned_files_and_check_catches_a_hand_edit(self):
        code, _, _ = self.run_kit("check", "--source", str(self.upstream))
        self.assertIn("does not match the pin", str(code))
        self.assertEqual(self.run_kit("sync", "--source", str(self.upstream))[0], 0)
        for destination, source in {**kit.FILES, **kit.EVIDENCE_FILES}.items():
            self.assertEqual((self.root / destination).read_text(), f"upstream {source}\n")
        for name in HELPERS:
            self.assertEqual((self.root / "agent-kit/bin" / name).read_text(), f"upstream agent-skills/bin/{name}\n")
        helper = self.root / "agent-kit/bin/subspace_irc.mjs"
        if os.name != "nt":
            self.assertTrue(helper.stat().st_mode & stat.S_IXUSR)
        self.assertEqual(self.run_kit("check")[0], 0)  # a fresh fetch of the pin, not the given clone
        (self.root / ".claude/skills/subspace-irc/SKILL.md").write_text("edited here\n")
        code, _, errors = self.run_kit("check", "--source", str(self.upstream))
        self.assertIn("does not match the pin", str(code))
        self.assertIn(".claude/skills/subspace-irc/SKILL.md differs", errors)

    def pin_upstream_without(self, *paths):
        for path in paths:
            git("rm", "-q", path, cwd=self.upstream)
        git("commit", "-q", "-m", "older", cwd=self.upstream)
        older = subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.upstream, capture_output=True, text=True,
                               check=True).stdout.strip()
        self.write_pin(older)

    def test_a_pin_from_before_the_evidence_skill_syncs_and_checks_without_it(self):
        self.pin_upstream_without(kit.EVIDENCE_SKILL, f"agent-skills/bin/{kit.EVIDENCE_HELPER}")
        self.assertEqual(self.run_kit("sync", "--source", str(self.upstream))[0], 0)
        for destination in kit.FILES:
            self.assertTrue((self.root / destination).is_file())
        for destination in kit.EVIDENCE_FILES:
            self.assertFalse((self.root / destination).exists())
        self.assertFalse((self.root / "agent-kit/bin" / kit.EVIDENCE_HELPER).exists())
        self.assertEqual(self.run_kit("check", "--source", str(self.upstream))[0], 0)
        # A newer pin brings the skill and its helper together.
        self.write_pin(self.commit)
        self.assertIn("does not match the pin", str(self.run_kit("check", "--source", str(self.upstream))[0]))
        self.assertEqual(self.run_kit("sync", "--source", str(self.upstream))[0], 0)
        for destination in (*kit.EVIDENCE_FILES, f"agent-kit/bin/{kit.EVIDENCE_HELPER}"):
            self.assertTrue((self.root / destination).is_file())
        self.assertEqual(self.run_kit("check", "--source", str(self.upstream))[0], 0)

    def test_the_evidence_skill_and_helper_ship_together(self):
        self.pin_upstream_without(f"agent-skills/bin/{kit.EVIDENCE_HELPER}")
        self.assertIn("they ship together", str(self.run_kit("sync", "--source", str(self.upstream))[0]))

    def test_the_pin_must_name_a_full_commit_that_the_source_has(self):
        self.write_pin(self.commit[:12])
        self.assertIn("full 40-character", str(self.run_kit("sync", "--source", str(self.upstream))[0]))
        self.write_pin("0" * 40)
        self.assertIn("does not have the pinned commit", str(self.run_kit("sync", "--source", str(self.upstream))[0]))

    def test_setup_installs_the_helpers_settings_and_name_and_keeps_another_apis_settings(self):
        self.run_kit("sync", "--source", str(self.upstream))
        self.home.mkdir()
        (self.home / "agents.env").write_text("SUBSPACE_TARGET=example-fleet\n")
        code, output, _ = self.run_kit("setup", "--name", "George", "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn("would write", output)
        self.assertFalse((self.home / "agent.json").exists())
        self.assertEqual(self.run_kit("setup", "--name", "George")[0], 0)
        self.assertEqual(json.loads((self.home / "agent.json").read_text()), SETTINGS)
        for name in HELPERS:
            self.assertEqual((self.home / "bin" / name).read_text(), f"upstream agent-skills/bin/{name}\n")
        self.assertEqual((self.home / "agents.env").read_text(), "SUBSPACE_TARGET=example-fleet\nSUBSPACE_HUMAN_NAME=George\n")
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE((self.home / "agent.json").stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE((self.home / "bin/subspace_irc.mjs").stat().st_mode), 0o755)
        code, output, _ = self.run_kit("setup")
        self.assertIn("already set up", output)
        self.assertIn("node agent-kit/bin/subspace_token.mjs --config agent-kit/agent.json --login", output)
        # The sign-in the token helper's --setup chose for the same API is kept.
        chosen = {**SETTINGS, "identity_provider": "pairing", "paired_profile": "/example/profile"}
        (self.home / "agent.json").write_text(json.dumps(chosen))
        self.assertIn("already set up", self.run_kit("setup")[1])
        self.assertEqual(json.loads((self.home / "agent.json").read_text()), chosen)
        self.assertIn("pass --name", str(self.run_kit("setup", "--name", " ")[0]))

    def test_setup_keeps_another_apis_settings_and_differing_helpers_unless_forced(self):
        self.run_kit("sync", "--source", str(self.upstream))
        self.run_kit("setup", "--name", "George")
        other = {**SETTINGS, "api_url": "https://other.example.com"}
        (self.home / "agent.json").write_text(json.dumps(other))
        newer = self.home / "bin/subspace_irc.mjs"
        newer.write_text("a newer helper\nfrom another deployment\n")
        code, output, _ = self.run_kit("setup", "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn(f"would keep: {self.home / 'agent.json'}, which is set up for another API or sign-in: "
                      "api_url 'https://other.example.com' there, 'https://api.example.com' here", output)
        self.assertIn(f"would keep: {newer}, which differs from this repository's copy by +1 -2 lines; see: diff -u",
                      output)
        self.assertIn("WARNING: setup would leave these as they are", output)
        code, output, _ = self.run_kit("setup")
        self.assertEqual(code, 0)
        self.assertIn(f"kept: {newer}", output)
        # The warning is the last thing setup says.
        warning = output[output.index("\nWARNING: setup left these as they are"):]
        self.assertIn(f"  {newer}, which differs", warning)
        self.assertIn(f"  {self.home / 'agent.json'}, which is set up for another API", warning)
        self.assertTrue(warning.rstrip().endswith("a copy of each is kept."))
        self.assertNotIn("Next,", warning)
        self.assertEqual(json.loads((self.home / "agent.json").read_text()), other)
        self.assertEqual(newer.read_text(), "a newer helper\nfrom another deployment\n")
        self.assertIn("would replace helper", self.run_kit("setup", "--force", "--dry-run")[1])
        self.assertEqual(self.run_kit("setup", "--force")[0], 0)
        self.assertEqual(json.loads((self.home / "agent.json").read_text()), SETTINGS)
        self.assertEqual(newer.read_text(), "upstream agent-skills/bin/subspace_irc.mjs\n")
        self.assertEqual(len(list(self.home.glob("agent.json.bak-*"))), 1)
        self.assertEqual([path.read_text() for path in (self.home / "bin").glob("subspace_irc.mjs.bak-*")],
                         ["a newer helper\nfrom another deployment\n"])

if __name__ == "__main__":
    unittest.main()
