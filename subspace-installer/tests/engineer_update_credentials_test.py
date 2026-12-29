"""Check both systemd credential layouts and the ordinary GitHub App file boundary."""

import os
from pathlib import Path
import stat
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_update_credentials as credentials  # noqa: E402
from github_app import GitHubAppError, private_read  # noqa: E402


class CredentialTests(unittest.TestCase):
    def test_ordinary_file_stays_private_even_with_environment_override(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": directory}):
            key = Path(directory) / "key"
            key.write_bytes(b"fixture")
            key.chmod(0o600)
            self.assertEqual(credentials.service_credential_read(key), b"fixture")
            key.chmod(0o440)
            for read in (private_read, credentials.service_credential_read):
                with self.assertRaises(GitHubAppError):
                    read(key)

    def test_unit_layouts(self):
        unit = Path("/run/credentials/example.service")
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": str(unit)}):
            key = Path(directory) / "key"
            key.write_bytes(b"fixture")
            for uid, mode, owner, permission, group, valid in (
                    (123, 0o500, 123, 0o400, 0, True), (0, 0o550, 0, 0o440, 0, True),
                    (0, 0o550, 0, 0o440, 10, False), (123, 0o500, 123, 0o440, 0, False),
                    (0, 0o550, 0, 0o444, 0, False), (0, 0o550, 123, 0o440, 0, False),
                    (0, 0o750, 0, 0o440, 0, False), (0, 0o550, 0, 0o640, 0, False)):
                info = [SimpleNamespace(st_mode=stat.S_IFDIR | mode, st_uid=uid, st_gid=0),
                        SimpleNamespace(st_mode=stat.S_IFREG | permission, st_uid=owner, st_gid=group)]
                with (self.subTest(layout=info), patch.object(os, "geteuid", return_value=123),
                      patch.object(credentials, "walk", return_value=(os.open(directory, os.O_DIRECTORY), None)),
                      patch.object(os, "fstat", side_effect=info)):
                    if valid:
                        self.assertEqual(credentials.service_credential_read(unit / "key"), b"fixture")
                    else:
                        with self.assertRaises(GitHubAppError):
                            credentials.service_credential_read(unit / "key")


if __name__ == "__main__":
    unittest.main()
