"""host_capabilities' probes, with and without SUBSPACE_HOST_CAPABILITIES_REQUIRED. Runs anywhere: every host refusal
is simulated."""

import errno
import os
from pathlib import Path
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import host_capabilities as h

REFUSED_LOOPBACK = SimpleNamespace(returncode=1, stderr=f"bwrap: loopback: Failed {h.NO_LOOPBACK}\n")
OTHER_FAILURE = SimpleNamespace(returncode=1, stderr="bwrap: something else\n")
GRANTED = SimpleNamespace(returncode=0, stderr="")


def chmod_raising(code):
    def chmod(self, mode):
        raise PermissionError(code, os.strerror(code))
    return chmod


class Probes(unittest.TestCase):
    def required(self, value):
        environ = {key: item for key, item in os.environ.items() if key != h.REQUIRED}
        if value is not None:
            environ[h.REQUIRED] = value
        patcher = patch.dict(os.environ, environ, clear=True)  # not enterContext, which needs Python 3.11
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_unset_a_refusal_skips_and_any_other_failure_runs_the_test(self):
        self.required(None)
        with patch.object(Path, "chmod", chmod_raising(errno.EPERM)):
            self.assertFalse(h.setgid_directories())
        with patch.object(Path, "chmod", chmod_raising(errno.EACCES)):
            self.assertTrue(h.setgid_directories())
        for run, expected in (({"return_value": REFUSED_LOOPBACK}, False), ({"return_value": OTHER_FAILURE}, True),
                              ({"return_value": GRANTED}, True), ({"side_effect": OSError}, True),
                              ({"side_effect": subprocess.TimeoutExpired("bwrap", 30)}, True)):
            with self.subTest(run=run), patch.object(Path, "is_file", lambda path: True), \
                    patch.object(subprocess, "run", **run):
                self.assertIs(h.namespace_loopback(), expected)
        with patch.object(Path, "is_file", lambda path: False):
            self.assertTrue(h.namespace_loopback(), "the test's own bubblewrap skip applies")

    def test_required_every_refusal_or_unrun_probe_raises(self):
        self.required("1")
        with patch.object(Path, "chmod", chmod_raising(errno.EPERM)), \
                self.assertRaisesRegex(h.HostCapabilityRefused, f"^{h.SKIP_PREFIX}.*setgid directories"):
            h.setgid_directories()
        # Sol P2 on #668: any other chmod PermissionError proves nothing, so it raises too.
        with patch.object(Path, "chmod", chmod_raising(errno.EACCES)), \
                self.assertRaisesRegex(h.HostCapabilityRefused, "the probe failed: PermissionError EACCES"):
            h.setgid_directories()
        with patch.object(Path, "is_file", lambda path: False), \
                self.assertRaisesRegex(h.HostCapabilityRefused, "is missing"):
            h.namespace_loopback()
        for run in ({"return_value": REFUSED_LOOPBACK}, {"return_value": OTHER_FAILURE}, {"side_effect": OSError},
                    {"side_effect": subprocess.TimeoutExpired("bwrap", 30)}):
            with self.subTest(run=run), patch.object(Path, "is_file", lambda path: True), \
                    patch.object(subprocess, "run", **run), self.assertRaises(h.HostCapabilityRefused):
                h.namespace_loopback()
        with patch.object(Path, "is_file", lambda path: True), patch.object(subprocess, "run", return_value=GRANTED):
            self.assertTrue(h.namespace_loopback())

    def test_a_chown_failure_is_not_a_setgid_refusal(self):
        def chown(path, uid, gid):
            raise PermissionError(errno.EPERM, "chown")

        with patch.object(os, "getgid", return_value=os.getgid() + 1), patch.object(os, "chown", chown):
            self.required(None)
            self.assertTrue(h.setgid_directories(), "the test runs and shows the failure")
            self.required("1")
            with self.assertRaisesRegex(h.HostCapabilityRefused, "could not take this account's group: EPERM"):
                h.setgid_directories()

    def test_a_setgid_bit_cleared_after_a_successful_chmod_is_a_refusal(self):
        real = Path.chmod

        def clearing(path, mode):
            real(path, mode & ~stat.S_ISGID)

        with patch.object(Path, "chmod", clearing):
            self.required(None)
            self.assertFalse(h.setgid_directories())
            self.required("1")
            with self.assertRaisesRegex(h.HostCapabilityRefused, "the setgid bit was cleared"):
                h.setgid_directories()

    def test_an_unrelated_os_error_runs_the_test_and_raises_only_under_required(self):
        failures = ({"target": tempfile, "attribute": "TemporaryDirectory", "side_effect": OSError(errno.ENOSPC, "full")},
                    {"target": Path, "attribute": "chmod", "side_effect": OSError(errno.EROFS, "read-only")})
        for failure in failures:
            with self.subTest(failure=failure["attribute"]), patch.object(**failure):
                self.required(None)
                self.assertTrue(h.setgid_directories())
                self.required("1")
                with self.assertRaisesRegex(h.HostCapabilityRefused, "the probe failed: OSError"):
                    h.setgid_directories()

    def test_the_loopback_probe_reads_bubblewrap_in_the_c_locale_and_never_fails_to_decode(self):
        self.required(None)
        with patch.object(Path, "is_file", lambda path: True), \
                patch.object(subprocess, "run", return_value=REFUSED_LOOPBACK) as run:
            self.assertFalse(h.namespace_loopback())
        options = run.call_args.kwargs
        self.assertEqual((options["env"]["LC_ALL"], options["encoding"], options["errors"]), ("C", "utf-8", "replace"))

    def test_only_the_value_1_requires(self):
        self.required("0")
        with patch.object(Path, "chmod", chmod_raising(errno.EPERM)):
            self.assertFalse(h.setgid_directories())


if __name__ == "__main__":
    unittest.main()
