"""The recovery store's writer and reader (engineer_recovery_store), on fixture directories only."""

import errno
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import durable_file  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
import engineer_recovery_store as store  # noqa: E402
import engineer_trust  # noqa: E402
from engineer_recovery_store import Refused, Source, State, StoreError  # noqa: E402

ENTRY = "0123456789abcdef"
OTHER = "fedcba9876543210"
PAYLOAD, CONFIG, RELEASE = b"payload bytes", b'{"fleet": "example"}', bytes(range(256)) * 20


class Crash(BaseException):
    """A process killed at this call: no cleanup of the module's own runs."""


def sources():
    """Fresh sources: one from bytes, one from an open file, one with its digest given."""
    return [Source("payload", PAYLOAD), Source("configuration", io.BytesIO(CONFIG)),
            Source("release", RELEASE, hashlib.sha256(RELEASE).hexdigest())]


@unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
class StoreFixture(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        # A child of the temporary directory: the store refuses a parent right under a world-writable /tmp.
        self.base = Path(directory.name).resolve() / "fixture"
        self.base.mkdir(mode=0o700)
        self.addCleanup(self.writable, self.base)
        os.chmod(self.base, 0o700)
        self.store = self.base / "store"
        # The existing ownership seam: the test's own account owns what the installer would.
        owners = patch.object(engineer_trust, "INSTALLER_OWNERS", frozenset({0, os.geteuid()}))
        owners.start()
        self.addCleanup(owners.stop)

    def writable(self, top):
        """Let the cleanup remove whatever a test made unreadable."""
        for path in (top, *top.rglob("*")):
            if path.is_dir() and not path.is_symlink():
                os.chmod(path, 0o700)

    def write(self, entry=ENTRY, items=None):
        return store.write(entry, sources() if items is None else items, store=self.store)

    def read(self, entry=ENTRY):
        return store.read(entry, store=self.store)

    @property
    def point(self):
        return self.store / f"p-{ENTRY}"

    def assertState(self, state, reason=None, entry=ENTRY):
        reading = self.read(entry)
        self.assertIs(reading.state, state, reading)
        if reason is not None:
            self.assertEqual(reading.reason, reason)
        return reading


class Writing(StoreFixture):
    def test_a_written_point_reads_back_verified_and_writing_it_again_gives_the_same_point(self):
        point = self.write()
        self.assertEqual(self.assertState(State.VERIFIED).point, point)
        self.assertEqual([(item.label, item.size) for item in point.items],
                         [("payload", len(PAYLOAD)), ("configuration", len(CONFIG)), ("release", len(RELEASE))])
        self.assertEqual(self.write(), point, "the same entry and contents: the same handle")
        self.assertEqual(sorted(os.listdir(self.store)), [f"p-{ENTRY}"])
        self.assertEqual(sorted(os.listdir(self.point)), ["00", "01", "02", "manifest", "prepared.json"])
        self.assertEqual((self.point / "prepared.json").read_bytes(), b"")
        for path in (self.store, self.point):
            self.assertEqual(path.stat().st_mode & 0o7777, 0o700)
        for path in self.point.iterdir():
            self.assertEqual((path.stat().st_mode & 0o7777, path.stat().st_nlink), (0o600, 1))
        self.assertEqual((self.point / "02").read_bytes(), RELEASE)
        self.assertState(State.NONE, entry=OTHER)

    def test_different_contents_or_a_point_that_is_not_verified_are_refused_and_never_replaced(self):
        point = self.write()
        before = {path.name: path.read_bytes() for path in self.point.iterdir()}
        for items in ([Source("payload", b"other")], [*sources()[:2], Source("release", RELEASE + b"x")],
                      [sources()[1], sources()[0], sources()[2]], [*sources(), Source("data", b"more")]):
            with self.subTest(items=[item.label for item in items]):
                with self.assertRaisesRegex(Refused, "^conflict$"):
                    self.write(items=items)
                self.assertEqual({path.name: path.read_bytes() for path in self.point.iterdir()}, before)
                self.assertEqual(self.assertState(State.VERIFIED).point, point)
        (self.point / "01").write_bytes(b"damaged")
        with self.assertRaisesRegex(Refused, "^existing$"):
            self.write()
        self.assertState(State.DAMAGED, "mismatch")
        self.assertEqual((self.point / "01").read_bytes(), b"damaged", "a damaged point is never rewritten")

    def test_the_callers_input_is_checked_before_anything_is_written(self):
        sha = hashlib.sha256(PAYLOAD).hexdigest()
        cases = {"entry": ("0123", sources()), "items": (ENTRY, []),
                 "label": (ENTRY, [Source("secrets", PAYLOAD)]),
                 "duplicate": (ENTRY, [Source("payload", PAYLOAD), Source("payload", PAYLOAD)]),
                 "digest": (ENTRY, [Source("payload", PAYLOAD, sha.upper())])}
        for code, (entry, items) in cases.items():
            with self.subTest(code=code):
                with self.assertRaisesRegex(Refused, f"^{code}$"):
                    store.write(entry, items, store=self.store)
                self.assertFalse(self.store.exists())
        with self.assertRaisesRegex(Refused, "^label$"):
            store.write(ENTRY, [("payload", PAYLOAD)], store=self.store)
        with self.assertRaisesRegex(Refused, "^entry$"):
            self.read("not-an-entry")

    def test_a_wrong_digest_or_an_unreadable_source_leaves_none(self):
        class Text(io.BytesIO):
            def read(self, size=-1):
                return "text"
        for items, code in (([Source("payload", PAYLOAD, "0" * 64)], "digest"),
                            ([Source("payload", PAYLOAD), Source("data", Text(b""))], "source")):
            with self.subTest(code=code):
                with self.assertRaisesRegex(Refused, f"^{code}$"):
                    self.write(items=items)
                self.assertState(State.NONE)
                self.assertEqual(os.listdir(self.store), [])
        self.write()
        self.assertState(State.VERIFIED)

    def test_ids_fit_the_executors_rule_and_give_nothing_away(self):
        self.assertEqual(store.ENTRY.pattern, executor.ENTRY.pattern)
        self.assertEqual(store.MAX_ITEMS, executor.ARTEFACTS)
        point = self.write()
        ids = [point.handle, *(item.id for item in point.items)]
        manifest = (self.point / "manifest").read_bytes()
        for value in ids:
            with self.subTest(value=value):
                self.assertRegex(value, executor.STORE_ID)
                self.assertRegex(value, r"\Ar[pi]-[0-9a-f]{61}\Z")
                for hidden in (ENTRY, str(self.base), "payload", "configuration", "release", "fleet", "example"):
                    self.assertNotIn(hidden, value)
        self.assertEqual(len(set(ids)), len(ids))
        for hidden in (str(self.base).encode(), PAYLOAD, CONFIG, b"example"):
            self.assertNotIn(hidden, manifest)
        self.store = self.base / "elsewhere"
        self.assertEqual(self.write(), point, "IDs depend on the entry and the items, never the location")
        self.assertNotEqual(self.write(OTHER).handle, point.handle)

    def test_the_default_store_is_root_s_beside_the_engineers_own_directory(self):
        import engineer_model
        self.assertEqual(store.STORE, engineer_model.STATE / "recovery")
        self.assertEqual(store.STORE, Path("/var/lib/subspace-fleet/recovery"))
        self.assertNotIn("engineer", store.STORE.parts)

    def test_errors_hold_a_fixed_code_only(self):
        self.store = self.base / "secret-name" / "store"
        (self.base / "secret-name").mkdir(mode=0o700)
        os.chmod(self.base / "secret-name", 0o777)
        for action in (self.write, self.read):
            with self.subTest(action=action.__name__):
                try:
                    reading = action()
                except StoreError as error:
                    self.assertEqual((str(error), error.__cause__), ("store", None))
                    self.assertTrue(error.__suppress_context__ or error.__context__ is None)
                    self.assertNotIn("secret", repr(error))
                else:
                    self.assertEqual((reading.state, reading.reason), (State.UNKNOWN, "store"))
        self.assertEqual(store.KINDS, ("payload", "payload-list", "payload-manifest", "configuration", "stargate",
                                       "release", "toolchains", "data"))
        with self.assertRaisesRegex(Refused, "^label$"):
            self.write(items=[Source("screenshots", b"x")])  # Out of scope: an install never fails without them.


class Rewound(StoreFixture):
    """Every pass over a file source starts at its beginning: a retry, a part-read file and an existing point."""

    def files(self):
        opened = []
        for name, data in (("config", CONFIG), ("release", RELEASE)):
            path = self.base / name
            path.write_bytes(data)
            opened.append(open(path, "rb"))
            self.addCleanup(opened[-1].close)
        return [Source("configuration", opened[0]), Source("release", opened[1])]

    def assertFull(self, point):
        self.assertEqual([(item.label, item.size) for item in point.items],
                         [("configuration", len(CONFIG)), ("release", len(RELEASE))])
        self.assertEqual((self.point / "01").read_bytes(), RELEASE)

    def test_a_retry_after_a_failed_write_with_the_same_open_files_gives_the_full_items(self):
        items = self.files()
        real, calls = os.fsync, []

        def failing(descriptor):
            calls.append(descriptor)
            if len(calls) == 2:  # The second item's flush: both files have been read to their end.
                raise OSError(errno.EIO, "Input/output error")
            return real(descriptor)
        with patch.object(os, "fsync", failing), self.assertRaisesRegex(StoreError, "^io$"):
            self.write(items=items)
        self.assertState(State.NONE)
        self.assertFull(self.write(items=items))
        self.assertState(State.VERIFIED)

    def test_a_file_handed_over_part_read_gives_the_full_item(self):
        items = self.files()
        items[1].data.read(4000)
        self.assertFull(self.write(items=items))

    def test_writing_an_existing_point_again_with_the_same_open_files_gives_the_same_point(self):
        items = self.files()
        point = self.write(items=items)
        self.assertEqual(self.write(items=items), point, "both files were at their end")
        items[0].data.read(3)
        self.assertEqual(self.write(items=items), point, "one part-read")

    def test_one_open_file_given_twice_gives_two_full_items(self):
        items = self.files()
        point = self.write(items=[items[1], Source("data", items[1].data)])
        self.assertEqual([item.size for item in point.items], [len(RELEASE)] * 2)

    def test_a_source_that_cannot_be_rewound_is_refused_and_leaves_nothing(self):
        class Unseekable(io.BytesIO):
            def seekable(self):
                return False

        reader, writer = os.pipe()
        os.write(writer, CONFIG)
        os.close(writer)
        pipe = open(reader, "rb")
        self.addCleanup(pipe.close)

        class ReadOnly:
            def read(self, size=-1):
                return b""
        closed = io.BytesIO(CONFIG)
        closed.close()
        for name, data in (("unseekable", Unseekable(CONFIG)), ("pipe", pipe), ("read only", ReadOnly()),
                           ("closed", closed), ("no file", object())):
            with self.subTest(name):
                with self.assertRaisesRegex(Refused, "^source$"):
                    self.write(items=[Source("payload", PAYLOAD), Source("configuration", data)])
                self.assertFalse(self.store.exists(), "refused before anything is created")


class Crashes(StoreFixture):
    EFFECTS = ("write", "fsync", "rename", "mkdir", "fchmod", "unlink", "rmdir")

    def crashing(self, at):
        """Patches os so that its at-th effect call (1-based) crashes instead of running; calls are recorded."""
        calls = []
        real = {name: getattr(os, name) for name in self.EFFECTS}

        def wrapped(name):
            def effect(*args, **kwargs):
                calls.append(name)
                if len(calls) == at:
                    raise Crash(name)
                return real[name](*args, **kwargs)
            return effect
        patches = [patch.object(os, name, wrapped(name)) for name in self.EFFECTS]
        return patches, calls

    def run_crashing(self, at):
        patches, calls = self.crashing(at)
        for item in patches:
            item.start()
        try:
            self.write()
            return calls, False
        except Crash:
            return calls, True
        finally:
            for item in patches:
                item.stop()

    def test_a_crash_at_any_write_flush_or_rename_leaves_none_a_stage_or_a_whole_point(self):
        calls, crashed = self.run_crashing(0)
        self.assertFalse(crashed)
        clean = self.read().point
        renamed = calls.index("rename") + 1
        self.assertGreater(len(calls), 10)
        stages = set()  # (prepared.json, manifest) in each stage a crash left
        for first in range(1, len(calls) + 1):
            for second in range(0, len(calls) + 1):
                with self.subTest(first=first, second=second):
                    shutil.rmtree(self.store, ignore_errors=True)
                    self.assertTrue(self.run_crashing(first)[1])
                    reading = self.read()
                    stage = self.store / f".stage-{ENTRY}"
                    if second == 0 and stage.is_dir():
                        stages.add(((stage / "prepared.json").exists(), (stage / "manifest").exists()))
                    if first <= renamed:  # Crashed at the rename or before it ran.
                        self.assertIn((reading.state, reading.reason), {(State.NONE, None), (State.UNKNOWN, "stage"),
                                                                        (State.UNKNOWN, "store")})
                    else:
                        self.assertEqual(reading.point, clean)
                    self.run_crashing(second)  # A retry, which may crash again.
                    self.assertIn(self.read().state, {State.NONE, State.UNKNOWN, State.VERIFIED})
                    self.assertEqual(self.write(), clean, "a retry afterwards ends verified")
                    self.assertEqual(sorted(os.listdir(self.store)), [f"p-{ENTRY}"])
        self.assertEqual(stages, {(False, False), (True, False), (True, True)},
                         "crashes before and after prepared.json, and after the manifest, were all covered")

    def test_items_are_flushed_before_the_manifest_and_the_stage_before_its_rename(self):
        events = []
        real_open, real_fsync, real_rename = os.open, os.fsync, os.rename

        def opening(path, flags, *args, **kwargs):
            descriptor = real_open(path, flags, *args, **kwargs)
            if flags & os.O_CREAT:
                events.append(("create", path))
            return descriptor

        def flushing(descriptor):
            events.append(("fsync", os.fstat(descriptor).st_ino))
            return real_fsync(descriptor)

        def renaming(*args, **kwargs):
            events.append(("rename", args[0]))
            return real_rename(*args, **kwargs)
        with patch.object(os, "open", opening), patch.object(os, "fsync", flushing), \
                patch.object(os, "rename", renaming):
            self.write()
        inode = {path.name: path.stat().st_ino for path in self.point.iterdir()}
        point, root = self.point.stat().st_ino, self.store.stat().st_ino
        manifest = events.index(("create", "manifest"))
        prepared = events.index(("create", "prepared.json"))
        rename = events.index(("rename", f".stage-{ENTRY}"))
        for name in ("00", "01", "02"):
            self.assertLess(events.index(("fsync", inode[name])), prepared, f"item {name} flushed first")
        self.assertLess(events.index(("fsync", inode["prepared.json"])), manifest, "prepared.json before the manifest")
        self.assertLess(events.index(("fsync", inode["manifest"])), rename)
        self.assertLess(events.index(("fsync", point)), rename, "the stage directory is flushed before the rename")
        self.assertIn(("fsync", root), events[rename + 1:], "the store is flushed after the rename")


class Damage(StoreFixture):
    def damaged(self, change, reason):
        self.setUp()
        point = self.write()
        change(point)
        self.assertState(State.DAMAGED, reason)

    def manifest(self, edit):
        def change(_):
            record = json.loads((self.point / "manifest").read_bytes())
            edit(record)
            (self.point / "manifest").write_bytes(json.dumps(record, sort_keys=True, separators=(",", ":")).encode())
        return change

    def test_every_kind_of_damage_is_damaged(self):
        def extra(_):
            (self.point / "03").write_bytes(b"extra")
            os.chmod(self.point / "03", 0o600)
        cases = {
            "manifest missing": (lambda _: (self.point / "manifest").unlink(), "manifest"),
            "manifest not JSON": (lambda _: (self.point / "manifest").write_bytes(b"{not json"), "manifest"),
            "manifest spaced": (lambda _: (self.point / "manifest").write_bytes(
                json.dumps(json.loads((self.point / "manifest").read_bytes())).encode()), "manifest"),
            "manifest too large": (lambda _: (self.point / "manifest").write_bytes(b" " * (store.MAX_MANIFEST + 1)),
                                   "manifest"),
            "another entry": (self.manifest(lambda record: record.update(entry=OTHER)), "manifest"),
            "another handle": (self.manifest(lambda record: record.update(handle="rp-" + "0" * 61)), "manifest"),
            "another size": (self.manifest(lambda record: record["items"][0].update(size=1)), "manifest"),
            "another digest": (self.manifest(lambda record: record["items"][0].update(sha256="0" * 64)), "manifest"),
            "an unknown field": (self.manifest(lambda record: record.update(extra=1)), "manifest"),
            "no items": (self.manifest(lambda record: record.update(items=[])), "manifest"),
            "item missing": (lambda _: (self.point / "01").unlink(), "missing"),
            "prepared.json missing": (lambda _: (self.point / "prepared.json").unlink(), "missing"),
            "prepared.json not empty": (lambda _: (self.point / "prepared.json").write_bytes(b"{}"), "mismatch"),
            "item truncated": (lambda _: (self.point / "02").write_bytes(RELEASE[:-1]), "mismatch"),
            "item changed": (lambda _: (self.point / "00").write_bytes(b"P" + PAYLOAD[1:]), "mismatch"),
            "item emptied": (lambda _: (self.point / "00").write_bytes(b""), "mismatch"),
            "extra file": (extra, "extra"),
        }
        for name, (change, reason) in cases.items():
            with self.subTest(name):
                self.damaged(change, reason)


class Unreadable(StoreFixture):
    def unknown(self, change, reason=None, *, write=True):
        self.setUp()
        if write:
            self.write()
        change()
        reading = self.assertState(State.UNKNOWN, reason)
        self.assertIsNone(reading.point)

    def copy_of_point(self):
        copy = self.base / "copy"
        shutil.copytree(self.point, copy)
        os.chmod(copy, 0o700)
        return copy

    def swap_for_link(self, path, target):
        path.rename(self.base / f"moved-{path.name}")
        path.symlink_to(target)

    def test_every_unreadable_or_untrusted_kind_is_unknown(self):
        def stage():
            (self.store / f".stage-{ENTRY}").mkdir(mode=0o700)
        cases = {
            "no store": (lambda: None, "store", False),
            "store is a link": (lambda: self.swap_for_link(self.store, self.base / f"moved-{self.store.name}"),
                                "store", True),
            "store mode 0755": (lambda: os.chmod(self.store, 0o755), "store", True),
            "store group-writable": (lambda: os.chmod(self.store, 0o770), "store", True),
            "writable parent": (lambda: os.chmod(self.base, 0o777), "store", True),
            "sticky parent": (lambda: os.chmod(self.base, 0o1777), "store", True),
            "leftover stage, no point": (lambda: (self.write(OTHER), stage()), "stage", False),
            "leftover stage beside a point": (stage, "stage", True),
            "stage is a link": (lambda: (self.store / f".stage-{ENTRY}").symlink_to(self.base), "stage", True),
            "point is a link": (lambda: self.swap_for_link(self.point, self.copy_of_point()), "untrusted", True),
            "point mode 0755": (lambda: os.chmod(self.point, 0o755), "untrusted", True),
            "point unreadable": (lambda: os.chmod(self.point, 0o000), "untrusted", True),
            "item is a link": (lambda: self.swap_for_link(self.point / "01", self.copy_of_point() / "01"),
                               "untrusted", True),
            "manifest is a link": (lambda: self.swap_for_link(self.point / "manifest",
                                                              self.copy_of_point() / "manifest"), "untrusted", True),
            "item is a FIFO": (lambda: ((self.point / "01").unlink(), os.mkfifo(self.point / "01", 0o600)),
                               "untrusted", True),
            "item is a directory": (lambda: ((self.point / "01").unlink(), (self.point / "01").mkdir(mode=0o700)),
                                    "untrusted", True),
            "hard link from outside": (lambda: os.link(self.point / "01", self.base / "outside"), "untrusted", True),
            "item mode 0644": (lambda: os.chmod(self.point / "02", 0o644), "untrusted", True),
            "prepared.json is a link": (lambda: self.swap_for_link(self.point / "prepared.json",
                                                                   self.copy_of_point() / "prepared.json"),
                                        "untrusted", True),
            "prepared.json is a directory": (lambda: ((self.point / "prepared.json").unlink(),
                                                      (self.point / "prepared.json").mkdir(mode=0o700)),
                                             "untrusted", True),
            "prepared.json mode 0644": (lambda: os.chmod(self.point / "prepared.json", 0o644), "untrusted", True),
            "item mode 0400": (lambda: os.chmod(self.point / "02", 0o400), "untrusted", True),
        }
        for name, (change, reason, write) in cases.items():
            with self.subTest(name):
                self.unknown(change, reason, write=write)

    @unittest.skipIf(os.geteuid() == 0, "root is an installer owner")
    def test_a_wrong_owner_is_unknown(self):
        self.write()
        with patch.object(engineer_trust, "INSTALLER_OWNERS", frozenset({0})):
            self.assertState(State.UNKNOWN, "store")
            with self.assertRaisesRegex(StoreError, "^store$"):
                self.write()

    def test_an_io_error_is_unknown(self):
        self.write()
        real = os.read

        def failing(descriptor, size):
            raise OSError(errno.EIO, "Input/output error")
        for target in ("listdir", "read", "stat"):
            with self.subTest(target=target), patch.object(os, target, failing if target == "read" else
                                                           lambda *args, **kwargs: failing(0, 0)):
                self.assertState(State.UNKNOWN)
        self.assertIs(os.read, real)
        self.assertState(State.VERIFIED)

    def during_read(self, action):
        """Run action once, at the read's first os.read."""
        real, done = os.read, []

        def reading(descriptor, size):
            if not done:
                done.append(True)
                action()
            return real(descriptor, size)
        return patch.object(os, "read", reading)

    def test_a_change_or_a_link_swapped_in_while_reading_is_unknown(self):
        def append():
            with open(self.point / "02", "ab") as stream:
                stream.write(b"x")

        def same_bytes_new_file():
            data = (self.point / "02").read_bytes()
            (self.point / "02").rename(self.base / "old-item")  # Kept, so its inode is not used again.
            (self.point / "02").write_bytes(data)
            os.chmod(self.point / "02", 0o600)
        cases = {
            "an item swapped for a link": lambda: self.swap_for_link(self.point / "02", self.copy_of_point() / "02"),
            "the point swapped for a link": lambda: self.swap_for_link(self.point, self.copy_of_point()),
            "the store swapped for a link": lambda: self.swap_for_link(self.store, self.base / "moved-store"),
            "an item grown": append,
            "an item replaced by the same bytes": same_bytes_new_file,
            "a stage made": lambda: (self.store / f".stage-{ENTRY}").mkdir(mode=0o700),
        }
        for name, action in cases.items():
            with self.subTest(name):
                self.setUp()
                self.write()
                with self.during_read(action):
                    self.assertState(State.UNKNOWN)

    def test_a_link_swapped_in_while_writing_is_never_written_through(self):
        elsewhere = self.base / "elsewhere"
        elsewhere.mkdir(mode=0o700)
        real, done = os.write, []

        def swap_stage(descriptor, data):
            if not done:
                done.append(True)
                self.swap_for_link(self.store / f".stage-{ENTRY}", elsewhere)
            return real(descriptor, data)
        with patch.object(os, "write", swap_stage), self.assertRaisesRegex(StoreError, "^changed$"):
            self.write()
        self.assertEqual(os.listdir(elsewhere), [], "nothing written through the link")
        self.assertState(State.UNKNOWN, "stage")
        with self.assertRaisesRegex(StoreError, "^stage$"):
            self.write()  # A stage that is not the store's own is never removed.
        self.assertTrue((self.store / f".stage-{ENTRY}").is_symlink())
        (self.store / f".stage-{ENTRY}").unlink()
        self.assertEqual(self.write(), self.read().point)

        self.setUp()
        copy = self.base / "copy"
        copy.mkdir(mode=0o700)
        self.write(OTHER)
        done.clear()

        def swap_store(descriptor, data):
            if not done:
                done.append(True)
                self.swap_for_link(self.store, copy)
            return real(descriptor, data)
        with patch.object(os, "write", swap_store), self.assertRaisesRegex(StoreError, "^unproved$"):
            self.write()
        self.assertEqual(os.listdir(copy), [], "nothing written through the link")
        self.assertState(State.UNKNOWN, "store")


class StargatePin(StoreFixture):
    def test_a_pin_naming_the_point_is_live_until_the_point_is_renamed_away(self):
        import stargate_source
        app = self.base / "app"
        (app / "src").mkdir(parents=True, mode=0o700)
        self.write()
        generation = app / "src" / "stargate-fixture"
        with stargate_source.pins_lock(app):
            stargate_source.pin(app, generation, self.point)
        name = stargate_source.pin_name(generation, self.point)
        self.assertEqual(stargate_source.pin_entries(app), ({name: True}, None))
        os.rename(self.point, self.base / "renamed-away")
        self.assertEqual(stargate_source.pin_entries(app), ({name: False}, None))


class Limits(StoreFixture):
    def test_a_large_file_is_read_in_chunks(self):
        size = 5 * store.CHUNK + 3
        path = self.base / "large"
        with open(path, "wb") as stream:
            for index in range(6):
                stream.write(bytes([index]) * (store.CHUNK if index < 5 else 3))
        asked = []
        real = os.read

        def reading(descriptor, length):
            asked.append(length)
            return real(descriptor, length)
        with open(path, "rb") as stream:
            point = self.write(items=[Source("release", stream)])
        self.assertEqual(point.items[0].size, size)
        with patch.object(os, "read", reading):
            self.assertState(State.VERIFIED)
        self.assertTrue(asked and max(asked) <= store.CHUNK, max(asked))

        class Counting(io.BytesIO):
            def read(self, length=-1):
                asked.append(length)
                return super().read(length)
        asked.clear()
        self.write(OTHER, [Source("release", Counting(path.read_bytes()))])
        self.assertTrue(asked and all(0 < length <= store.CHUNK for length in asked))

    def test_each_limit_at_its_edge_and_one_over(self):
        with patch.object(store, "MAX_ITEM_BYTES", 10), patch.object(store, "MAX_TOTAL_BYTES", 25):
            self.write("0" * 16, [Source("payload", b"x" * 10), Source("data", io.BytesIO(b"y" * 10)),
                                  Source("release", b"z" * 5)])
            self.assertState(State.VERIFIED, entry="0" * 16)
            for entry, items in (("1" * 16, [Source("payload", b"x" * 11)]),
                                 ("2" * 16, [Source("payload", io.BytesIO(b"x" * 11))]),
                                 ("3" * 16, [Source("payload", b"x" * 10), Source("data", b"y" * 10),
                                             Source("release", io.BytesIO(b"z" * 6))])):
                with self.subTest(entry=entry):
                    with self.assertRaisesRegex(Refused, "^limit$"):
                        self.write(entry, items)
                    self.assertState(State.NONE, entry=entry)
        most = [Source(f"release-{index:02d}", b"x") for index in range(1, 17)]
        point = self.write("4" * 16, most)
        self.assertEqual(len(point.items), store.MAX_ITEMS)
        with self.assertRaisesRegex(Refused, "^items$"):
            self.write("5" * 16, [Source("payload", b"x"), *most])
        with self.assertRaisesRegex(Refused, "^label$"):
            self.write("5" * 16, [Source("release-17", b"x")])
        longest = [Source(f"payload-manifest-{index:02d}", b"x") for index in range(1, 17)]
        self.write("6" * 16, longest)
        size = (self.store / f"p-{'6' * 16}" / "manifest").stat().st_size
        self.assertLessEqual(size * 4, store.MAX_MANIFEST, "the largest manifest, four times over, fits the limit")
        with patch.object(store, "MAX_MANIFEST", size):
            self.assertState(State.VERIFIED, entry="6" * 16)
        with patch.object(store, "MAX_MANIFEST", size - 1):
            self.assertState(State.DAMAGED, "manifest", entry="6" * 16)
        with patch.object(store, "MAX_ITEM_BYTES", 0):
            self.assertState(State.DAMAGED, "manifest", entry="4" * 16)


class SharedFlush(unittest.TestCase):
    def test_existing_callers_of_sync_directory_open_exactly_as_before(self):
        seen = []
        real = os.open

        def opening(path, flags, *args, **kwargs):
            seen.append((path, flags, kwargs.get("dir_fd")))
            return real(path, flags, *args, **kwargs)
        with tempfile.TemporaryDirectory() as directory, patch.object(os, "open", opening):
            durable_file.sync_directory(Path(directory))
            durable_file.sync_directory(directory)
            handle = real(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                durable_file.sync_directory(".", dir_fd=handle)
            finally:
                os.close(handle)
        self.assertEqual(seen, [(Path(directory), os.O_RDONLY | os.O_DIRECTORY, None),
                                (directory, os.O_RDONLY | os.O_DIRECTORY, None),
                                (".", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, handle)])


if __name__ == "__main__":
    unittest.main()
