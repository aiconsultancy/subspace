"""Local deployment materialisation, separate from the fetched survey."""

import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_installed_pins as pins  # noqa: E402
from engineer_installed_pins import (  # noqa: E402
    Installed, LocalPins, SubspaceVersion, capture, install, installed_subspace, read, restore, tree_digest)
import installer_io  # noqa: E402
import payload  # noqa: E402

REPO = "https://github.com/example/fleet"
INPUT = {name: {"repository": f"example/{name}", "commit": char * 40, "release": ""}
         for name, char in (("subspace", "a"), ("stargate", "b"))}
OBSERVED = {name: ("https://github.com/" + pin["repository"], pin["commit"]) for name, pin in INPUT.items()}
# A synthetic payload: three entries the installer reads where they are, two installed elsewhere than their source,
# and an optional sibling source.
LIST = """install.sh - -
lib/payload.list - -
lib/releases.tsv - -
lib/a.py lib/a.py 0644
lib/run.py lib/run.py 0755
vm/postgres_check.py lib/postgres_check.py 0644
vm/providers.sh lib/providers.sh 0755
../agent-skills/opencode/x/SKILL.md lib/agent-skills/x/SKILL.md 0644 optional
"""
FILES = {"install.sh": "#!/bin/bash\n", "lib/releases.tsv": "", "lib/a.py": "A = 1\n",
         "lib/run.py": "#!/usr/bin/env python3\n", "vm/postgres_check.py": "CHECK = 1\n",
         "vm/providers.sh": "#!/bin/sh\n",
         "../agent-skills/opencode/x/SKILL.md": "# Skill\n"}


class Payloads:
    """Synthetic commit trees and an installed application directory under one protected temporary root, as the
    installer's owner seam (installer_io.ROOT_UID, ROOT_DIRECTORY) sees this account."""

    def __init__(self, case):
        directory = tempfile.TemporaryDirectory()
        case.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.root.chmod(0o755)
        seam = patch.multiple(installer_io, ROOT_UID=os.getuid(), ROOT_DIRECTORY=self.root)
        seam.start()
        case.addCleanup(seam.stop)
        self.app, self.trees = self.root / "app", 0
        self.directory(self.app)

    def directory(self, path):
        path.mkdir(parents=True, exist_ok=True)
        for made in (path, *path.parents):
            if made == self.root:
                break
            made.chmod(0o755)

    def tree(self, files=FILES, listing=LIST):
        """A commit's tree with the payload list listing and files, and its SubspaceVersion from tree_digest."""
        self.trees += 1
        tree = self.root / f"tree-{self.trees}"
        for name, text in {**files, "lib/payload.list": listing}.items():
            path = tree / "subspace-installer" / name
            self.directory(path.parent)
            path.write_text(text)
        manifest = self.plan(tree)[2]
        return tree, SubspaceVersion(tree_digest(tree), manifest, listing.encode())

    def plan(self, tree):
        """What install.sh installs from tree: the rows in its order, the sources and the manifest text."""
        sources = payload.read_payload(tree / "subspace-installer", optional=True)
        entries = payload.parse(sources["lib/payload.list"].decode())
        rows = [(source, path, mode, sources[source] is not None) for source, path, mode, _ in entries]
        return rows, sources, payload.manifest_text(sources)

    def steps(self, tree):
        """install_payload_files then install_payload_manifest, one installed path at a time."""
        rows, sources, manifest = self.plan(tree)
        for source, path, mode, present in rows:
            if path == "-":
                continue
            installed = self.app / path
            if present:
                yield lambda installed=installed, data=sources[source], mode=mode: self.write(installed, data, mode)
            else:
                yield lambda installed=installed: installed.unlink(missing_ok=True)
        yield lambda: self.write(self.app / "lib" / payload.MANIFEST, manifest.encode(), "0644")

    def write(self, path, data, mode):
        self.directory(path.parent)
        staged = path.with_name(path.name + ".Xy3kP9qa")  # As install.sh's replace_file: mktemp "$2.XXXXXXXX".
        staged.write_bytes(data)
        staged.chmod(int(mode, 8))
        staged.replace(path)

    def install(self, tree):
        for step in self.steps(tree):
            step()


class InstalledPins(unittest.TestCase):
    def setUp(self):
        self.payloads = Payloads(self)
        tree, self.version = self.payloads.tree()
        self.payloads.install(tree)
        record = self.payloads.root / "etc"
        record.mkdir(mode=0o755)
        self.path = record / "installed-deployment.json"

    def install(self, *args, version=None, **kwargs):
        version = version or self.version
        return install(*args, manifest=version.digest, listing=version.listing, app=self.payloads.app, path=self.path,
                       **kwargs)

    def read(self):
        return read(path=self.path, owners={0, os.getuid()})

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_only_the_local_materialisation_counts(self):
        self.assertIsNone(self.read())
        self.install(REPO + ".git", "c" * 40, json.dumps(INPUT), OBSERVED)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o644)
        expected = LocalPins(REPO, "c" * 40, OBSERVED, self.version.digest)
        self.assertEqual(self.read(), expected)
        for different in (("https://github.com/other/subspace", "a" * 40), (OBSERVED["subspace"][0], "d" * 40)):
            observed = {**OBSERVED, "subspace": different}
            with self.assertRaises(ValueError):
                self.install(REPO, "e" * 40, json.dumps(INPUT), observed)
            self.assertEqual(self.read(), expected)
        self.install(REPO, "e" * 40, json.dumps(INPUT), OBSERVED)
        self.assertEqual(self.read(), expected._replace(commit="e" * 40))

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_reject_untrusted_or_malformed_local_files(self):
        self.install(REPO, "c" * 40, json.dumps(INPUT), OBSERVED)
        valid = self.path.read_text()
        self.path.chmod(0o666)
        self.assertIsNone(self.read())
        other = self.path.with_name("survey")
        self.path.rename(other)
        other.chmod(0o600)
        self.path.symlink_to(other)
        self.assertIsNone(self.read())
        self.path.unlink()
        for data in ("{}", "null", "{", valid.replace('"commit":', '"commit":null,"commit":'),
                     valid.replace("c" * 40, "main"), valid.replace("example/subspace", "nonexistent")):
            self.path.write_text(data)
            self.assertIsNone(self.read())

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_restore_only_the_expected_revision_or_absence(self):
        params = dict(path=self.path, owners={0, os.getuid()})
        self.assertIsNone(capture(**params))
        self.install(REPO, "a" * 40, json.dumps(INPUT), OBSERVED)
        before = capture(**params)
        new = {**INPUT, "subspace": {**INPUT["subspace"], "commit": "f" * 40}}
        observed = {**OBSERVED, "subspace": (OBSERVED["subspace"][0], "f" * 40)}
        self.install(REPO, "b" * 40, json.dumps(new), observed)
        applied = capture(**params)
        for previous, target, actual in (
                (before, applied, observed),
                (before._replace(repository=REPO + "2"), applied, OBSERVED),
                (None, applied._replace(commit="d" * 40), OBSERVED),
                (None, applied._replace(repository=REPO + "2"), OBSERVED)):
            with self.assertRaises(ValueError):
                restore(REPO, previous, target, actual, **params)
            self.assertEqual(self.read(), applied)
        for _ in range(2):
            restore(REPO + ".git", before, applied, OBSERVED, **params)
            self.assertEqual(self.read(), before)
        with patch("engineer_installed_pins.sync_directory", side_effect=OSError), self.assertRaises(OSError):
            restore(REPO, None, before, OBSERVED, **params)
        self.assertFalse(self.path.exists())
        with patch("engineer_installed_pins.sync_directory") as sync:
            restore(REPO, None, before, OBSERVED, **params)
            sync.assert_called_once_with(self.path.parent)
        with self.assertRaises(ValueError):
            restore(REPO, before, applied, OBSERVED, **params)

    def pair(self):
        """(before, applied): two receipts, applied the one on disk."""
        params = dict(path=self.path, owners={0, os.getuid()})
        self.install(REPO, "a" * 40, json.dumps(INPUT), OBSERVED)
        before = capture(**params)
        new = {**INPUT, "subspace": {**INPUT["subspace"], "commit": "f" * 40}}
        self.install(REPO, "b" * 40, json.dumps(new), {**OBSERVED, "subspace": (OBSERVED["subspace"][0], "f" * 40)})
        return before, capture(**params), params

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_a_replacement_whose_sync_was_lost_is_retried_without_a_rewrite(self):
        before, applied, params = self.pair()
        with patch("durable_file.sync_directory", side_effect=OSError), self.assertRaises(OSError):
            restore(REPO, before, applied, OBSERVED, **params)  # Replaced, but the directory sync was lost.
        self.assertEqual(self.read(), before)
        written, info = self.path.read_bytes(), self.path.stat()
        with patch("engineer_installed_pins.sync_directory") as sync, \
                patch("engineer_installed_pins.persist", side_effect=AssertionError("rewritten")):
            restore(REPO, before, applied, OBSERVED, **params)
            sync.assert_called_once_with(self.path.parent)
        after = self.path.stat()
        self.assertEqual((self.path.read_bytes(), after.st_ino, after.st_mtime_ns),
                         (written, info.st_ino, info.st_mtime_ns), "only the directory is synced again")

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_receipt_values_cannot_be_changed_and_are_written_as_before(self):
        _, applied, _ = self.pair()
        with self.assertRaises(TypeError):
            applied.components["subspace"] = ("https://github.com/example/other", "0" * 40)
        self.assertEqual(applied, applied._replace(components=dict(applied.components)), "equality by value")
        self.assertEqual(pins.record(applied), pins.record(applied._replace(components=dict(applied.components))))
        self.assertEqual(pins.decode(pins.record(applied)), applied)
        self.assertEqual(self.path.read_text(), json.dumps(pins.record(applied), sort_keys=True) + "\n",
                         "the bytes on disk are the record's")

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_never_capture_a_broken_receipt_as_absent(self):
        owners = {0, os.getuid()}
        with self.assertRaises(ValueError):
            capture(path=self.path / "missing", owners=owners)
        self.path.parent.chmod(0o1777)
        with self.assertRaises(ValueError):
            capture(path=self.path, owners=owners)
        self.path.parent.chmod(0o700)
        self.path.write_text("invalid")
        with self.assertRaises(ValueError):
            capture(path=self.path, owners=owners)
        self.path.unlink()
        self.path.symlink_to("missing")
        with self.assertRaises(ValueError):
            capture(path=self.path, owners=owners)

    def test_wrong_input_never_writes(self):
        for repo, commit in (("https://example.com/a/b", "c" * 40), ("bad", "c" * 40), (REPO, "main")):
            with self.assertRaises(ValueError):
                self.install(repo, commit, json.dumps(INPUT), OBSERVED)
        for entries in ({}, {**INPUT, "extra": {}}, {**INPUT, "subspace": {}}, {**INPUT, "stargate": None}):
            with self.assertRaises(ValueError):
                self.install(REPO, "c" * 40, json.dumps(entries), OBSERVED)
            self.assertFalse(self.path.exists())


LIST2 = LIST + "lib/new/b.py lib/new/b.py 0644\n"
FILES2 = {**{name: text for name, text in FILES.items() if not name.startswith("../")},
          "lib/a.py": "A = 2\n", "vm/postgres_check.py": "CHECK = 2\n", "lib/new/b.py": "B = 1\n"}
CHANGED = {"lib/a.py", "lib/postgres_check.py", "lib/agent-skills/x/SKILL.md", "lib/new/b.py"}


@unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
class SubspaceOnDisk(unittest.TestCase):
    """installed_subspace and install's file checks over two synthetic versions: version 2 changes two files (one
    installed elsewhere than its source), drops the optional one and adds a file in a new directory."""

    def setUp(self):
        self.payloads = Payloads(self)
        (self.tree1, self.v1), (self.tree2, self.v2) = self.payloads.tree(), self.payloads.tree(FILES2, LIST2)
        self.app = self.payloads.app

    def answer(self, captured=None, applied=None):
        return installed_subspace(captured or self.v1, applied or self.v2, app=self.app)

    def manifest(self, version):
        self.payloads.write(self.app / "lib" / payload.MANIFEST, version.manifest.encode(), "0644")

    def test_the_digest_from_a_tree_is_the_installed_manifests(self):
        self.payloads.install(self.tree1)
        installed = (self.app / "lib" / payload.MANIFEST).read_bytes()
        self.assertEqual(hashlib.sha256(installed).hexdigest(), self.v1.digest)
        self.assertEqual(installed.decode(), self.v1.manifest)
        same, version = self.payloads.tree()  # Another commit with the same payload: the same digest.
        self.assertEqual(version, self.v1)
        self.assertNotEqual(self.v1.digest, self.v2.digest)

    def test_each_whole_version_and_one_digest_for_both(self):
        self.payloads.install(self.tree1)
        self.assertIs(self.answer(), Installed.CAPTURED)  # The optional source present.
        self.assertIs(self.answer(self.v2, self.v1), Installed.APPLIED)
        self.assertIs(self.answer(self.v1, self.v1), Installed.INDISTINCT)
        self.assertIs(self.answer(self.v2, self.v2), Installed.UNKNOWN)
        self.payloads.install(self.tree2)  # Version 2 lists the optional source absent, so it is removed.
        self.assertFalse((self.app / "lib/agent-skills/x/SKILL.md").exists())
        self.assertIs(self.answer(), Installed.APPLIED)  # The optional source absent.

    def test_an_update_interrupted_after_each_file_is_mixed_with_either_manifest(self):
        for first, second, start, end in ((1, 2, Installed.CAPTURED, Installed.APPLIED),
                                          (2, 1, Installed.APPLIED, Installed.CAPTURED)):
            with self.subTest(direction=f"{first} to {second}"):
                self.setUp()
                trees, versions = {1: self.tree1, 2: self.tree2}, {1: self.v1, 2: self.v2}
                self.payloads.install(trees[first])
                rows = [path for _, path, _, _ in self.payloads.plan(trees[second])[0] if path != "-"]
                written, steps = set(), list(self.payloads.steps(trees[second]))
                for path, step in zip(rows + ["manifest"], steps):
                    step()
                    written.add(path)
                    if path == "manifest":
                        self.assertIs(self.answer(), end)
                        continue
                    expected = Installed.MIXED if written & CHANGED else start
                    self.assertIs(self.answer(), expected, path)
                    self.manifest(versions[second])  # The manifest file may be either version's.
                    self.assertIs(self.answer(), end if CHANGED & set(rows) <= written else Installed.MIXED, path)
                    self.manifest(versions[first])
                if first == 2:  # Version 2's added file is left behind: not version 1's, and no answer changes.
                    self.assertTrue((self.app / "lib/new/b.py").exists())

    def test_one_foreign_byte_mode_owner_or_entry_in_a_mixed_or_whole_tree_is_unknown(self):
        def mixed():
            self.payloads.install(self.tree1)
            self.payloads.write(self.app / "lib/a.py", b"A = 2\n", "0644")
            self.assertIs(self.answer(), Installed.MIXED)
        lstat = Path.lstat

        def foreign_owner(path):
            info = lstat(path)
            if path == self.app / "lib/run.py":
                fields = {name: getattr(info, name) for name in dir(info) if name.startswith("st_")}
                return SimpleNamespace(**{**fields, "st_uid": info.st_uid + 1})
            return info
        changes = {
            "byte": lambda: (self.app / "lib/providers.sh").write_text("#!/bin/sh\n#\n"),  # installed elsewhere
            "mode": lambda: (self.app / "lib/postgres_check.py").chmod(0o600),
            "link": lambda: ((self.app / "lib/run.py").unlink(), (self.app / "lib/run.py").symlink_to("a.py")),
            "directory": lambda: ((self.app / "lib/run.py").unlink(), (self.app / "lib/run.py").mkdir()),
            "missing": lambda: (self.app / "lib/run.py").unlink(),
            "manifest": lambda: (self.app / "lib" / payload.MANIFEST).chmod(0o600),
        }
        for state in ("whole", "mixed"):
            for name, change in changes.items():
                with self.subTest(state=state, change=name):
                    self.setUp()
                    mixed() if state == "mixed" else self.payloads.install(self.tree1)
                    change()
                    self.assertIs(self.answer(), Installed.UNKNOWN)
            with self.subTest(state=state, change="owner"):
                self.setUp()
                mixed() if state == "mixed" else self.payloads.install(self.tree1)
                with patch.object(Path, "lstat", foreign_owner):
                    self.assertIs(self.answer(), Installed.UNKNOWN)

    def test_a_leftover_at_a_path_the_update_adds_never_blocks_a_restore(self):
        """A rollback leaves an older file at a path version 2 adds (the installer never removes what its list does
        not name); an update to version 2 interrupted at every step is still captured, mixed or applied."""
        self.payloads.install(self.tree1)
        self.payloads.write(self.app / "lib/new/b.py", b"B = 0\n", "0644")  # From an older version.
        self.assertIs(self.answer(), Installed.CAPTURED)
        steps = list(self.payloads.steps(self.tree2))
        for number, step in enumerate(steps, 1):
            step()
            with self.subTest(step=number):
                expected = Installed.APPLIED if number == len(steps) else Installed.MIXED
                self.assertIs(self.answer(), expected)

    def test_a_damaged_file_or_link_at_a_path_only_the_update_adds_does_not_change_the_answer(self):
        for name, damage in (("truncated", lambda path: self.payloads.write(path, b"", "0644")),
                             ("link", lambda path: (path.unlink(missing_ok=True), path.symlink_to("../a.py")))):
            for mixed in (False, True):
                with self.subTest(damage=name, mixed=mixed):
                    self.setUp()
                    self.payloads.install(self.tree1)
                    if mixed:
                        self.payloads.write(self.app / "lib/a.py", b"A = 2\n", "0644")
                    self.payloads.directory(self.app / "lib/new")
                    damage(self.app / "lib/new/b.py")
                    self.assertIs(self.answer(), Installed.MIXED if mixed else Installed.CAPTURED)

    def test_a_foreign_file_at_a_path_the_captured_version_lists_stays_unknown_in_a_mixed_tree(self):
        self.payloads.install(self.tree1)
        self.payloads.write(self.app / "lib/a.py", b"A = 2\n", "0644")
        self.assertIs(self.answer(), Installed.MIXED)
        self.payloads.write(self.app / "lib/run.py", b"#!/usr/bin/env python3\n# foreign\n", "0755")
        self.assertIs(self.answer(), Installed.UNKNOWN)

    def test_mixed_needs_the_installed_manifest_to_be_one_of_the_two(self):
        _, third = self.payloads.tree({**FILES, "lib/a.py": "A = 3\n"})
        self.payloads.install(self.tree1)
        self.payloads.write(self.app / "lib/a.py", b"A = 2\n", "0644")
        self.assertIs(self.answer(), Installed.MIXED)
        self.manifest(third)  # Trusted, but neither version's.
        self.assertIs(self.answer(), Installed.UNKNOWN)

    def test_a_saved_list_or_manifest_that_is_not_its_versions_is_unknown(self):
        self.payloads.install(self.tree1)
        for captured in (self.v1._replace(listing=self.v2.listing),  # a list from the wrong version
                         self.v1._replace(listing=self.v1.listing + b"# changed\n"),  # a changed list, right digest
                         self.v1._replace(manifest=self.v2.manifest)):
            with self.subTest(captured=captured):
                self.assertIs(self.answer(captured), Installed.UNKNOWN)
        # A saved manifest that is not its digest's, even with the disk forged to match it.
        forged = self.v1.manifest.replace(*(hashlib.sha256(text).hexdigest() for text in (b"A = 1\n", b"A = 9\n")))
        self.payloads.write(self.app / "lib/a.py", b"A = 9\n", "0644")
        self.payloads.write(self.app / "lib" / payload.MANIFEST, forged.encode(), "0644")
        self.assertIs(self.answer(self.v1._replace(manifest=forged)), Installed.UNKNOWN)
        self.payloads.install(self.tree1)
        # Never a guess from the other version, even when the disk holds that one.
        self.assertIs(self.answer(self.v1, self.v2._replace(listing=self.v1.listing)), Installed.UNKNOWN)

    def test_a_leftover_temporary_file_changes_no_answer(self):
        self.payloads.install(self.tree1)
        (self.app / "lib/a.py.Ab12Cd34").write_text("A = 2\n")
        self.assertIs(self.answer(), Installed.CAPTURED)
        self.payloads.write(self.app / "lib/a.py", b"A = 2\n", "0644")
        self.assertIs(self.answer(), Installed.MIXED)

    def test_a_file_that_changes_while_it_is_read_is_unknown(self):
        self.payloads.install(self.tree1)
        installed_as, changed = payload.installed_as, []

        def changing(destination, path, mode, digest):
            if not changed:
                changed.append(path)
                target = self.app / "lib/run.py"
                self.payloads.write(target, target.read_bytes(), "0755")  # The same bytes, a new file.
            return installed_as(destination, path, mode, digest)
        with patch.object(payload, "installed_as", changing):
            self.assertIs(self.answer(), Installed.UNKNOWN)
        self.assertIs(self.answer(), Installed.CAPTURED)

    def test_install_writes_only_over_one_whole_matching_version(self):
        self.payloads.install(self.tree1)
        record = self.payloads.root / "etc"
        record.mkdir(mode=0o755)
        path = record / "installed-deployment.json"

        def write(version, commit="c" * 40):
            install(REPO, commit, json.dumps(INPUT), OBSERVED, manifest=version.digest, listing=version.listing,
                    app=self.app, path=path)
        write(self.v1)
        kept = path.read_bytes()
        write(self.v1)  # A lost reply retried: the same record.
        self.assertEqual(path.read_bytes(), kept)
        self.assertEqual(json.loads(kept)["manifest"], self.v1.digest)
        refusals = {
            "another version": lambda: write(self.v2),
            "a list from the wrong version": lambda: write(self.v1._replace(listing=self.v2.listing)),
            "a changed file": lambda: ((self.app / "lib/a.py").chmod(0o755), write(self.v1)),
            "a mixed tree": lambda: (self.payloads.write(self.app / "lib/a.py", b"A = 2\n", "0644"), write(self.v1)),
            "a mixed tree, the new manifest": lambda: (self.payloads.write(self.app / "lib/a.py", b"A = 2\n", "0644"),
                                                        self.manifest(self.v2), write(self.v2)),
            "no manifest": lambda: ((self.app / "lib" / payload.MANIFEST).unlink(), write(self.v1)),
        }
        for name, refused in refusals.items():
            with self.subTest(refusal=name):
                self.payloads.install(self.tree1)
                with self.assertRaises((ValueError, OSError)):
                    refused()
                self.assertEqual(path.read_bytes(), kept, "the existing record, byte for byte")
        self.payloads.install(self.tree1)
        write(self.v1, "d" * 40)  # Two commits with one payload: one digest, two records.
        self.assertNotEqual(path.read_bytes(), kept)
        self.assertEqual(json.loads(path.read_bytes())["manifest"], json.loads(kept)["manifest"])

    def test_an_old_shape_record_is_unreadable_never_absent(self):
        record = self.payloads.root / "etc"
        record.mkdir(mode=0o755)
        path = record / "installed-deployment.json"
        current = pins.record(pins.selection(REPO, "c" * 40, INPUT, "a" * 64))
        old = {key: value for key, value in current.items() if key != "manifest"}
        for row in (old, {**old, "manifest": "a" * 64, "extra": 1}, {**old, "manifest": "A" * 64},
                    {**old, "manifest": None}):
            with self.subTest(row=row):
                path.write_text(json.dumps(row, sort_keys=True) + "\n")
                path.chmod(0o644)
                with self.assertRaises(ValueError):
                    capture(path=path, owners={0, os.getuid()})
                self.assertIsNone(read(path=path, owners={0, os.getuid()}))
        path.write_text(json.dumps({**old, "manifest": "a" * 64}, sort_keys=True) + "\n")
        self.assertEqual(capture(path=path, owners={0, os.getuid()}).manifest, "a" * 64)


if __name__ == "__main__":
    unittest.main()
