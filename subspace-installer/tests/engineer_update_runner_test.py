"""Exercise the installed update adapter without touching the fleet or running a real unit."""

from io import StringIO
from contextlib import redirect_stderr
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_update_entry import UPDATE_ENABLED  # noqa: E402
from engineer_pair import _plan_etc  # noqa: E402
from engineer_update_runner import base_from_inventory, check_installation, with_settings  # noqa: E402
from engineer_updates import main  # noqa: E402


class RunnerTest(unittest.TestCase):
    def test_fork_base_keeps_upstream_and_private_commit_separate(self):
        repo = "https://github.com/example-org/subspace.git"
        gateway = "https://github.com/example-org/stargate.git"
        upstream, private, stargate = "1" * 40, "2" * 40, "3" * 40
        inventory = {"components": {
            "subspace": {"status": "match", "desiredPin": {"repo": repo, "commit": private},
                         "deployedSource": {"commit": private, "localChanges": False}, "sourceModel": "private-fork",
                         "incorporatedUpstream": upstream, "organisationRepository": repo},
            "stargate": {"status": "match", "desiredPin": {"repo": gateway, "commit": stargate},
                          "runningRevision": {"commit": stargate}, "sourceModel": "oss"},
        }}
        base = base_from_inventory(inventory, "digest")
        self.assertEqual(base["forks"], {"subspace": repo})
        self.assertEqual(base["components"]["subspace"]["commit"], private)
        self.assertEqual(base["components"]["subspace"]["incorporatedUpstream"], upstream)
        # A claimed ancestry hash is not a fallback for an unobserved fork commit.
        inventory["components"]["subspace"]["deployedSource"]["commit"] = upstream
        with self.assertRaisesRegex(ValueError, "revision is not proved"):
            base_from_inventory(inventory, "digest")

    def test_check_entry_is_explicitly_disabled_and_starts_no_services(self):
        self.assertFalse(UPDATE_ENABLED)
        with patch("engineer_update_runner.privileged", side_effect=AssertionError("systemd was touched")):
            with self.assertRaisesRegex(ValueError, "disabled"):
                check_installation(Path("/etc/subspace-fleet/engineer.json"))
            with redirect_stderr(StringIO()) as stderr, self.assertRaises(SystemExit) as failure:
                main(["check", "--config", "/etc/subspace-fleet/engineer.json"])
            self.assertEqual(failure.exception.code, 1)
            self.assertIn("unavailable", stderr.getvalue())

    def test_preserved_settings_apply_only_to_the_pair_projection(self):
        original = {"stargate": {"setting": 5}}
        self.assertEqual(with_settings(original, {"stargate.setting": 9}), {"stargate": {"setting": 9}})
        self.assertEqual(original, {"stargate": {"setting": 5}})

    def test_named_requesters_get_synthetic_unprivileged_accounts(self):
        with TemporaryDirectory() as temp:
            etc = Path(temp) / "etc"
            _plan_etc(etc, {"engineer": {"requestUsers": ["root", "fixture-reviewer", "fixture-admin"]}})
            passwd = (etc / "passwd").read_text().splitlines()
            self.assertEqual([row.split(":")[:4] for row in passwd], [
                ["root", "x", "0", "0"], ["fixture-admin", "x", "40000", "40000"],
                ["fixture-reviewer", "x", "40001", "40001"],
            ])
            self.assertEqual(list((etc / "sudoers.d").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
