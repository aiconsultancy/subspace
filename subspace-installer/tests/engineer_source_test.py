#!/usr/bin/env python3
"""lib/engineer_source.py against real files, with the test user standing in for root: whether a bootstrap may be
reapplied, as the installer and the Chief Engineer check it."""

import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_source  # noqa: E402
import installer_io  # noqa: E402
from payload import PACKAGE, read_payload, snapshot  # noqa: E402


def as_root(base, run=installer_io.run):
    """engineer_source's runner with this user counted as root: stat reports base's files as root's and the
    directories above base as root's 0755, and find looks for files that are not this user's."""
    def runner(*args, **options):
        if args[0] == "/usr/bin/find":
            args = tuple(str(os.getuid()) if arg == "0" and previous == "-uid" else arg
                         for previous, arg in zip(("",) + args, args))
        result = run(*args, **options)
        if args[0] == "/usr/bin/stat" and result.returncode == 0:
            paths = args[args.index("--") + 1:]
            rows = result.stdout.splitlines()
            result.stdout = "".join(f"0 {row.split()[1]}\n" if Path(path).is_relative_to(base) else "0 41ed\n"
                                    for path, row in zip(paths, rows))
        return result
    return runner


def copy_payload(tree):
    """tree/subspace-installer: the installer's required payload, as guided setup copies it to the bootstrap."""
    for source, data in read_payload(PACKAGE, optional=True).items():
        if data is None:
            continue
        target = tree / "subspace-installer" / source
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(PACKAGE / source, target)
    return tree


class SourceTests(unittest.TestCase):
    def setUp(self):
        self.umask = os.umask(0o022)
        self.addCleanup(os.umask, self.umask)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.tree = copy_payload(self.root / "bootstrap")
        self.manifest = self.root / "installer-payload.sha256"
        self.manifest.write_text(snapshot(tree=self.root / "staged/subspace-installer")[1])
        self.run = as_root(self.root)

    def problem(self, detail=True):
        return engineer_source.repair_source_problem(self.tree, self.manifest, self.run, detail=detail)

    def test_a_matching_protected_tree_may_be_reapplied(self):
        self.assertIsNone(self.problem())

    def test_an_extra_optional_file_is_refused_even_when_every_required_hash_matches(self):
        optional = Path("agent-skills/opencode/subspace-tracker/SKILL.md")
        extra = self.tree / optional
        extra.parent.mkdir(parents=True, exist_ok=True)
        extra.unlink(missing_ok=True)
        restaged = self.root / "restaged/subspace-installer"
        self.manifest.write_text(snapshot(self.tree / "subspace-installer", tree=restaged)[1])
        self.assertIsNone(self.problem())
        extra.write_text("Fixture skill\n")
        self.assertEqual(str(self.problem()), f"{engineer_source.mismatch()}: unexpected ../{optional}")
        self.assertEqual(self.problem().source, f"../{optional}", "callers act on the source, not the words")
        self.assertEqual(str(self.problem(detail=False)), engineer_source.mismatch())

    def test_a_mismatch_names_the_first_differing_file_only_for_the_installer(self):
        (self.tree / "subspace-installer/lib/web.py").write_text("# stale\n")
        self.assertEqual(str(self.problem()), f"{engineer_source.mismatch()}: lib/web.py differs")
        self.assertEqual(str(self.problem(detail=False)), engineer_source.mismatch())
        (self.tree / "subspace-installer/lib/web.py").unlink()
        self.assertEqual(str(self.problem()), f"{engineer_source.mismatch()}: lib/web.py differs")

    def test_install_sh_must_be_executable_as_the_reapply_runs_it(self):
        (self.tree / "subspace-installer/install.sh").chmod(0o644)
        self.assertEqual(str(self.problem()), engineer_source.NOT_EXECUTABLE)

    def test_a_tree_others_can_change_is_refused_before_its_contents(self):
        (self.tree / "subspace-installer/lib").chmod(0o777)
        self.assertEqual(str(self.problem()), engineer_source.UNPROTECTED)
        (self.tree / "subspace-installer/lib").chmod(0o755)
        (self.tree / "link").symlink_to("/etc/hostname")
        self.assertEqual(str(self.problem()), engineer_source.UNPROTECTED)
        self.assertEqual(engineer_source.repair_source_problem(self.root / "absent", self.manifest, self.run),
                         engineer_source.SourceProblem(engineer_source.UNPROTECTED))


if __name__ == "__main__":
    unittest.main()
