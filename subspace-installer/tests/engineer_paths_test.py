#!/usr/bin/env python3
"""The descriptor-held path walker: links, special files and hard links never redirect a read, write or removal."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_paths import (Absent, Obstructed, Parent, UnsafePath, check_regular_tree, create_new,  # noqa: E402
                            open_existing, parent, remove)


class WalkerTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "tree"
        (self.root / "real" / "deeper").mkdir(parents=True)
        (self.root / "real" / "plain").write_text("text")
        self.outside = Path(folder.name) / "outside"
        self.outside.mkdir()
        (self.outside / "secret").write_text("not the tree's")

    def read(self, relative):
        fd = open_existing(self.root, relative, os.O_RDONLY)
        if not isinstance(fd, int):
            return fd
        with os.fdopen(fd, "rb") as stream:
            return stream.read()

    def test_a_path_resolves_through_held_directories(self):
        self.assertEqual(self.read("real/plain"), b"text")
        self.assertEqual(self.read("real/absent"), Absent())
        self.assertEqual(self.read("absent/deeper/file"), Absent())
        self.assertEqual(self.read("real/plain/below"), Obstructed("real/plain", False))
        self.assertEqual(self.read("real/deeper"), Obstructed("real/deeper", False))
        with parent(self.root, "real/deeper/file") as found:
            self.assertIsInstance(found, Parent)
            self.assertEqual(found.name, "file")

    def test_check_sees_the_root_and_every_step(self):
        seen = []
        with parent(self.root, "real/deeper/file", check=lambda where, info: seen.append(where)):
            pass
        self.assertEqual(seen, [self.root, self.root / "real", self.root / "real" / "deeper"])

    def test_a_link_anywhere_is_refused(self):
        (self.root / "step").symlink_to(self.outside)
        (self.root / "real" / "file").symlink_to(self.outside / "secret")
        (self.root.parent / "linked").symlink_to(self.root)
        for relative in ("step/secret", "real/file"):
            with self.subTest(relative=relative), self.assertRaisesRegex(UnsafePath, "passes through a link"):
                open_existing(self.root, relative, os.O_RDONLY)
        self.assertEqual(parent(self.root, "step/secret"), Obstructed("step", True))
        with self.assertRaisesRegex(UnsafePath, "passes through a link"):
            open_existing(self.root.parent / "linked", "real/plain", os.O_RDONLY)
        for relative in ("step/new", "real/file"):
            with self.subTest(relative=relative), self.assertRaises(UnsafePath):
                create_new(self.root, relative, 0o644)
        with self.assertRaisesRegex(UnsafePath, "passes through a link"):
            remove(self.root, "step/secret")
        with self.assertRaisesRegex(UnsafePath, "not a regular file"):
            remove(self.root, "real/file")
        self.assertTrue((self.outside / "secret").exists())
        self.assertTrue((self.root / "real" / "file").is_symlink())

    def test_a_path_leaving_the_root_is_refused(self):
        for relative in ("../outside/secret", "/etc/passwd", "", "real/../plain"):
            with self.subTest(relative=relative), self.assertRaisesRegex(UnsafePath, "not a path inside"):
                parent(self.root, relative)

    def test_a_special_file_is_never_opened(self):
        os.mkfifo(self.root / "real" / "pipe")
        with self.assertRaisesRegex(UnsafePath, "not a regular file"):
            open_existing(self.root, "real/pipe", os.O_WRONLY)
        with self.assertRaisesRegex(UnsafePath, "not a regular file"):
            remove(self.root, "real/pipe")
        with self.assertRaisesRegex(UnsafePath, "already exists"):
            create_new(self.root, "real/pipe", 0o644)

    def test_a_hard_link_is_refused_for_writing_and_in_a_tree(self):
        os.link(self.outside / "secret", self.root / "real" / "linked")
        fd = open_existing(self.root, "real/linked", os.O_RDONLY)
        os.close(fd)
        with self.assertRaisesRegex(UnsafePath, "another hard link"):
            open_existing(self.root, "real/linked", os.O_WRONLY)
        with self.assertRaisesRegex(UnsafePath, "real/linked has another hard link"):
            check_regular_tree(self.root)
        self.assertEqual((self.outside / "secret").read_text(), "not the tree's")

    def test_create_new_makes_directories_and_refuses_what_exists(self):
        fd = create_new(self.root, "made/below/new.txt", 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(b"new")
        self.assertEqual((self.root / "made" / "below" / "new.txt").read_bytes(), b"new")
        with self.assertRaisesRegex(UnsafePath, "already exists"):
            create_new(self.root, "real/plain", 0o644)
        with self.assertRaisesRegex(UnsafePath, "real/plain is not a directory"):
            create_new(self.root, "real/plain/below", 0o644)

    def test_remove_unlinks_only_a_regular_file(self):
        remove(self.root, "real/plain")
        self.assertFalse((self.root / "real" / "plain").exists())
        with self.assertRaisesRegex(UnsafePath, "not a regular file"):
            remove(self.root, "real/deeper")
        with self.assertRaisesRegex(UnsafePath, "not a file that can be removed"):
            remove(self.root, "absent/file")

    def test_a_tree_of_directories_and_regular_files_passes(self):
        check_regular_tree(self.root)
        (self.root / "real" / "link").symlink_to("plain")
        with self.assertRaisesRegex(UnsafePath, "real/link is not a regular file"):
            check_regular_tree(self.root)

    def test_importing_works_without_o_path_and_a_walk_refuses(self):
        # install.sh --help runs the installer's Python on macOS, which has no O_PATH; only a walk needs it.
        probe = ("import os, sys\n"
                 "del os.O_PATH\n"
                 f"sys.path.insert(0, {str(Path(__file__).resolve().parents[1] / 'lib')!r})\n"
                 "import runtime, engineer_git, engineer_paths\n"
                 "try:\n"
                 f"    engineer_paths.parent({str(self.root)!r}, 'real/plain')\n"
                 "except engineer_paths.UnsafePath as error:\n"
                 "    print(error)\n")
        done = subprocess.run((sys.executable, "-B", "-c", probe), capture_output=True, text=True, timeout=60)
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        self.assertIn("needs O_PATH", done.stdout)


if __name__ == "__main__":
    unittest.main()
