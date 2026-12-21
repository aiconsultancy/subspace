"""The payload receiver on the VM (vm/receive-payload.sh) and the setup launcher it publishes (vm/setup-launcher.sh),
run against a fake VM in a temporary directory."""

import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import tarfile
import time
import unittest

from payload_fixtures import (INVALID_LISTS, LAUNCHER, LISTS, PATHS, RECEIVER, REPO, SHELL_LIST_ERRORS, PayloadFixture,
                              contract_paths, listed_paths, parse_manifest, patched, payload_text, receiver_tools)


class ReceiverTests(PayloadFixture):
    def real_setup_fixture(self):
        return patched((REPO / "subspace-installer/vm/setup.sh").read_text(), {
            "(( EUID == 0 )) || die 'Run with sudo.'": ": # fixture setup",
            ". /etc/os-release": "ID=ubuntu VERSION_ID=24.04", "apt-get ": "true ",
            "/usr/local/sbin/subspace-setup": str(self.public),
            "/opt/subspace/bootstrap.setup": str(self.installed.with_suffix(".setup"))})

    def test_manifest_lists_itself_as_required(self):
        manifest = REPO / "subspace-installer/lib/payload.list"
        self.assertIn(("lib/payload.list", "-", "-", False), parse_manifest(payload_text(manifest.parents[1])))

    @receiver_tools
    def test_both_manifest_readers_use_the_same_on_disk_grammar(self):
        base = self.root / "subspace-installer"
        path = base / "lib/payload.list"
        for data, accepted in ((b"# ignored\r\nlib/runtime.py - -\r\nlib/b.py lib/b.py 0644 optional", True),
                               (b"lib/runtime.py lib/runtime.py 0755", True), (b"lib/runtime.py - 0755", False),
                               (b"lib/runtime.py lib/runtime.py -", False), (b"lib/runtime.py - - unexpected", False),
                               (b"lib/runtime.py - - optional extra", False),
                               (b"lib/runtime.py - 0777", False), (b"lib/runtime.py -", False),
                               (b" # indented comment", False)):
            with self.subTest(data=data):
                path.write_bytes(data)
                result = self.receive("grammar", self.archive())
                if accepted:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(parse_manifest(payload_text(base))[0][0], "lib/runtime.py")
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(b"Malformed installer payload list", result.stderr)
                    with self.assertRaises(ValueError):
                        parse_manifest(payload_text(base))

    @receiver_tools
    def test_receiver_refuses_the_same_invalid_list_bytes_as_the_packers(self):
        self.archive(publish=True)
        before = self.installed_files()
        manifest = self.root / "subspace-installer/lib/payload.list"
        for data, kind in INVALID_LISTS.items():
            with self.subTest(data=data):
                # The host packs this file without reading it as a list; it is the receiver that must refuse it.
                manifest.write_bytes(data + b"\nlib/runtime.py - -\n")
                with self.assertRaises(ValueError):
                    parse_manifest(payload_text(manifest.parents[1]))
                result = self.receive("grammar", self.archive())
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(b"Malformed installer payload list", result.stderr)
                self.assertIn(SHELL_LIST_ERRORS[kind], result.stderr)
                self.assertEqual(self.installed_files(), before)
                self.assert_no_staging()

    @receiver_tools
    def test_the_receiver_replaces_the_payload_only_after_every_step(self):
        self.init()
        good = self.archive(publish=True)
        self.assertEqual(self.receiver.read_text(), RECEIVER)
        before = self.installed_files()
        record = b'{"repo":null,"commit":null,"localChanges":null}\n'
        for archive, source in ((good[: len(good) // 2], record), (good, None)):
            with self.subTest(size=len(archive), source=source):
                result = subprocess.run(self.receiver_argv(source, archive),
                                        capture_output=True, env={**os.environ, "PATH": self.vm_path})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.installed_files(), before)
                self.assert_no_staging()

    @receiver_tools
    def test_a_failed_rename_puts_the_live_payload_back(self):
        good = self.archive(publish=True)
        before = self.installed_files()
        launcher = self.installed.with_suffix(".setup")
        old_launcher = launcher.read_bytes()
        next_launcher = self.setup.with_name("setup-launcher.sh")
        next_launcher.write_text(next_launcher.read_text() + "# Replacement launcher.\n")
        self.installed.with_name("bootstrap.new.stale").mkdir()
        self.vm_mv(f"[[ ${{@: -1}} != {shlex.quote(str(self.installed))} || $3 != *.new.* ]] || exit 72")
        result = self.receive("replacement", self.archive())
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"could not move the payload", result.stderr)
        self.assertEqual(self.installed_files(), before)
        self.assertEqual(launcher.read_bytes(), old_launcher)
        self.assert_no_staging()
        # When even the restore fails, the receiver says so, and the next run restores the aside tree first.
        self.vm_mv(f"[[ ${{@: -1}} != {shlex.quote(str(self.installed))} || ( $3 != *.new.* && $3 != *.old.* ) ]] || exit 72")
        result = self.receive("replacement", good)
        self.assertIn(b"could not put the previous payload back", result.stderr)
        self.assertFalse(self.installed.exists())
        self.vm_mv("")
        self.assertNotEqual(self.receive("again", b"not an archive").returncode, 0)
        self.assertEqual(self.installed_files(), before)
        self.assert_no_staging()

    @receiver_tools
    def test_post_commit_cleanup_failure_still_acknowledges_publication(self):
        self.archive(publish=True)
        self.tracked.write_text("replacement\n")
        wrapper = self.work / "vm-bin/rm"
        wrapper.write_text(f'''#!/bin/sh
for path do
    case $path in *.old.*) [ ! -d "$path" ] || exit 72 ;; esac
done
exec {shlex.quote(shutil.which('rm'))} "$@"
''')
        wrapper.chmod(0o755)
        result = self.receive("new", self.archive())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b"could not clean up the previous payload", result.stderr)
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "replacement\n")
        wrapper.unlink()
        self.assertNotEqual(self.receive("again", b"not an archive").returncode, 0)
        self.assert_no_staging()

    @receiver_tools
    def test_a_hangup_between_renames_restores_the_live_payload(self):
        good = self.archive(publish=True)
        before = self.installed_files()
        self.vm_mv(f'''if [[ $3 == *.new.* && ${{@: -1}} == {shlex.quote(str(self.installed))} ]]; then
    kill -HUP "$PPID"
    exit 1
fi''')
        self.assertNotEqual(self.receive("hangup", good).returncode, 0)
        self.assertEqual(self.installed_files(), before)
        self.assert_no_staging()

    @receiver_tools
    def test_real_setup_launcher_waits_before_opening_the_promoted_tree(self):
        vm = self.setup.parent
        self.setup.write_text(self.real_setup_fixture())
        shutil.copyfile(REPO / "subspace-installer/vm/setup_inputs.py", vm / "setup_inputs.py")
        (vm / "fleet_setup.py").write_text(f'''
import fcntl
import os
from pathlib import Path
import setup_inputs
assert os.environ["SUBSPACE_SETUP_LOCK_FD"] == "8"
assert os.get_inheritable(8)
with setup_inputs.lock(Path({str(self.lock)!r}), lambda: print("unexpected second lock")):
    print((Path(__file__).parents[1] / "fixture.txt").read_text().strip())
assert setup_inputs.HELD == {{Path({str(self.lock)!r})}} and setup_inputs.INHERITED_LOCK == 8
assert "SUBSPACE_SETUP_LOCK_FD" not in os.environ
assert not os.get_inheritable(8)
# This second use must not re-open or recheck the descriptor.
setup_inputs.adopt_inherited_lock = lambda _: (_ for _ in ()).throw(AssertionError("adopted twice"))
with setup_inputs.lock(Path({str(self.lock)!r}), lambda: print("unexpected second lock")):
    pass
# The setup lock must not let this process bypass the separate installer lock.
other = Path({str(self.work / "installer.lock")!r})
with setup_inputs.lock(other, lambda: print("unexpected installer lock contention")), other.open("rb") as handle:
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError("the inherited setup lock bypassed the installer lock")
''')
        self.assertEqual(self.receive("original", self.archive()).returncode, 0)
        self.tracked.write_text("new payload\n")
        archive = self.work / "replacement.tgz"
        archive.write_bytes(self.archive())
        self.vm_mv(f'''if [[ $3 == *.new.* && ${{@: -1}} == {shlex.quote(str(self.installed))} ]]; then
    touch "$ARRIVED"
    for ((i=0; i<200; i++)); do [[ ! -e $RELEASE ]] || break; sleep .025; done
    [[ -e $RELEASE ]] || exit 73
fi''')
        arrived, release = self.work / "arrived", self.work / "release"
        with subprocess.Popen(
            self.receiver_command("replacement", archive.read_bytes()),
            env={**os.environ, "PATH": self.vm_path, "ARRIVED": str(arrived), "RELEASE": str(release)},
        ) as receiver:
            try:
                deadline = time.monotonic() + 4
                while not arrived.exists() and receiver.poll() is None and time.monotonic() < deadline:
                    time.sleep(.025)
                self.assertTrue(arrived.exists())
                self.assertFalse(self.installed.exists())
                lockdown = self.launcher("lockdown", "status", timeout=1)
                self.assertEqual(lockdown.returncode, 0, lockdown.stderr)
                self.assertEqual(lockdown.stdout.strip(), "stable lockdown status")
                status = self.launcher("status", timeout=1)
                self.assertEqual(status.returncode, 0, status.stderr)
                self.assertIn("stable fleetctl memory", status.stdout)
                self.assertIn("stable lockdown status", status.stdout)
                token = self.launcher("stargate-token", timeout=1)
                self.assertEqual((token.returncode, token.stdout.strip()), (0, "stable fleetctl api-token"))
                with subprocess.Popen([self.installed.with_suffix(".setup")], stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) as setup:
                    try:
                        with self.assertRaises(subprocess.TimeoutExpired):
                            setup.communicate(timeout=.2)
                    finally:
                        release.touch()
                    try:
                        stdout, stderr = setup.communicate(timeout=6)
                    except subprocess.TimeoutExpired:
                        setup.kill()
                        raise
                    self.assertEqual(setup.returncode, 0, stderr)
                    self.assertIn("waiting for another subspace-setup run", stderr)
                    self.assertNotIn("unexpected second lock", stdout)
                    self.assertIn("new payload", stdout)
            finally:
                release.touch()
            self.assertEqual(receiver.wait(timeout=6), 0)
        self.assert_no_staging()

    @receiver_tools
    def test_the_live_payload_is_whole_until_it_is_moved_aside(self):
        old = self.archive(publish=True)
        self.tracked.write_text("new payload\n")
        new = self.archive()
        seen = self.work / "seen"
        installed = shlex.quote(str(self.installed))
        self.vm_mv(f'[[ $3 != {installed} ]] || ls {installed}/subspace-installer/vm/setup.sh > {shlex.quote(str(seen))}')
        result = self.receive("new", new)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(seen.read_text().strip(), "the old tree was live until it was moved aside")
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assert_no_staging()
        # Killed after unpacking, before the renames: the old tree stays live and the next run tidies up.
        self.vm_mv(f"[[ $3 != {installed} ]] || {{ kill -9 $PPID; exit 1; }}")
        self.receive("killed", old)
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assertTrue((self.installed / "source.json").is_file())
        # Killed between the two renames: the next run puts the previous tree back before anything else.
        self.vm_mv(f'''if [[ $3 == *.new.* && ${{@: -1}} == {installed} ]]; then
    kill -9 "$PPID"
    exit 1
fi''')
        self.assertNotEqual(self.receive("killed after moving aside", old).returncode, 0)
        aside, = (path for path in self.installed.parent.glob("bootstrap.old.*") if path.suffix != ".state")
        launch = self.launcher("secret", "irc-admin")
        self.assertNotEqual(launch.returncode, 0)
        self.assertIn("A payload upload stopped mid-swap. Rerun the upload", launch.stderr)
        self.assertTrue(aside.is_dir())
        self.assertFalse(self.installed.exists(), "the launcher must not attempt a repair")
        self.vm_mv("")
        self.assertNotEqual(self.receive("again", b"not an archive").returncode, 0)
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assert_no_staging()

    @receiver_tools
    def test_the_setup_lock_is_opened_safely(self):
        good = self.archive(publish=True)
        self.lock.unlink(missing_ok=True)
        self.lock.write_text("")
        self.lock.chmod(0o666)
        inode = self.lock.stat().st_ino
        result = subprocess.run(self.receiver_command("again", good), capture_output=True, timeout=5,
                                env={**os.environ, "PATH": self.vm_path})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((stat.S_IMODE(self.lock.stat().st_mode), self.lock.stat().st_ino), (0o600, inode))
        self.lock.unlink()
        self.lock.symlink_to(self.work / "elsewhere.lock")
        result = subprocess.run(self.receiver_command("linked", good), capture_output=True, timeout=5,
                                env={**os.environ, "PATH": self.vm_path})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"is a symbolic link", result.stderr)
        self.assertFalse((self.work / "elsewhere.lock").exists())
        self.assertIn("/again.git", json.loads(self.record.read_text())["repo"])

    @receiver_tools
    def test_receiver_serialises_overlapping_promotions(self):
        first_payload = self.archive(publish=True)
        self.tracked.write_text("second payload\n")
        second_payload = self.archive()
        first_archive = self.work / "first.tgz"
        first_archive.write_bytes(first_payload)
        self.vm_mv(f'''if [[ $3 == {shlex.quote(str(self.installed))} && ${{HOLD:-}} == yes ]]; then
    touch "$ARRIVED"
    for ((i=0; i<200; i++)); do [[ ! -e $RELEASE ]] || break; sleep .025; done
    [[ -e $RELEASE ]] || exit 73
fi''')
        arrived, release = self.work / "arrived", self.work / "release"
        env = {**os.environ, "PATH": self.vm_path}
        with subprocess.Popen(
            self.receiver_command("first", first_archive.read_bytes()),
            env={**env, "HOLD": "yes", "ARRIVED": str(arrived), "RELEASE": str(release)},
        ) as first:
            try:
                deadline = time.monotonic() + 4
                while not arrived.exists() and first.poll() is None and time.monotonic() < deadline:
                    time.sleep(.025)
                self.assertTrue(arrived.exists(), "first promotion reached its renames")
                # The destination stays unchanged by the second job until the first releases its lock.
                with subprocess.Popen(self.receiver_command("second", second_payload), env=env) as second:
                    try:
                        with self.assertRaises(subprocess.TimeoutExpired):
                            second.communicate(timeout=.2)
                    finally:
                        release.touch()
                    second.communicate(timeout=6)
                    self.assertEqual(second.returncode, 0)
            finally:
                release.touch()
            self.assertEqual(first.wait(timeout=6), 0)
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "second payload\n")
        self.assertIn("/second.git", json.loads(self.record.read_text())["repo"])
        self.assert_no_staging()

    @receiver_tools
    def test_locked_setup_reader_sees_the_old_payload_and_record_until_it_releases(self):
        self.archive(publish=True)
        before = self.installed_files()
        self.tracked.write_text("new payload\n")
        self.archive()
        with self.lock.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with subprocess.Popen(self.receiver_command("replacement", self.capture.read_bytes()), stderr=subprocess.PIPE,
                                  env={**os.environ, "PATH": self.vm_path}) as receiver:
                try:
                    with self.assertRaises(subprocess.TimeoutExpired):
                        receiver.wait(timeout=.2)
                    self.assertEqual(self.installed_files(), before)
                    self.assert_no_staging()
                finally:
                    fcntl.flock(lock, fcntl.LOCK_UN)
                self.assertEqual(receiver.wait(timeout=6), 0)
                self.assertIn(b"waiting for another subspace-setup run or payload publication", receiver.stderr.read())
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assertIn("/replacement.git", json.loads(self.record.read_text())["repo"])

    @receiver_tools
    def test_receiver_refuses_a_payload_outside_the_contract_before_changing_anything(self):
        self.archive(publish=True)
        before = self.installed_files()
        launcher = self.installed.with_suffix(".setup").read_bytes()
        for name, mode, message in (("vm/setup.sh", 0o644, "The payload's setup.sh is not executable."),
                                    ("vm/audit.sh", None, "The payload has no subspace-installer/vm/audit.sh."),
                                    ("vm/lockdown.sh", 0o644, "The payload's lockdown.sh is not executable."),
                                    ("install.sh", None, "The payload has no subspace-installer/install.sh."),
                                    ("vm/docker.sh", None, "The payload has no subspace-installer/vm/docker.sh."),
                                    ("lib/payload.py", None, "The payload has no subspace-installer/lib/payload.py."),
                                    ("lib/fleet_records.py", None, "The payload has no subspace-installer/lib/fleet_records.py.")):
            path = self.root / "subspace-installer" / name
            data, original = path.read_bytes(), stat.S_IMODE(path.stat().st_mode)
            with self.subTest(name=name):
                try:
                    path.unlink() if mode is None else path.chmod(mode)
                    self.assertIn(message, self.archive(publish=True, fails=True))
                    self.assertEqual(self.installed.with_suffix(".setup").read_bytes(), launcher)
                    self.assertEqual(self.installed_files(), before)
                    self.assert_no_staging()
                finally:
                    path.write_bytes(data)
                    path.chmod(original)

    @receiver_tools
    def test_the_launcher_s_entry_point_is_required_even_without_its_manifest_row(self):
        self.archive(publish=True)
        before, launcher = self.installed_files(), self.installed.with_suffix(".setup").read_bytes()
        run_by_path = self.root / "subspace-installer/host-payload/run-by-path"
        run_by_path.write_text("".join(line for line in run_by_path.read_text().splitlines(keepends=True)
                                       if line.strip() != "subspace-installer/vm/setup.sh"))
        self.setup.unlink()
        self.assertIn("The payload has no subspace-installer/vm/setup.sh.", self.archive(publish=True, fails=True))
        self.assertEqual(self.installed_files(), before)
        self.assertEqual(self.installed.with_suffix(".setup").read_bytes(), launcher)
        self.assert_no_staging()

    @receiver_tools
    def test_receiver_requires_a_regular_launcher_even_though_it_does_not_run_it(self):
        self.archive(publish=True)
        installed = self.installed_files()
        launcher = self.installed.with_suffix(".setup").read_bytes()
        candidate = self.setup.with_name("setup-launcher.sh")
        candidate.unlink()
        outside = self.work / "outside-launcher.sh"
        outside.write_text("#!/bin/bash\nexit 0\n")
        candidate.symlink_to(outside)
        self.assertIn("The payload has no subspace-installer/vm/setup-launcher.sh.", self.archive(publish=True, fails=True))
        self.assertEqual(self.installed_files(), installed)
        self.assertEqual(self.installed.with_suffix(".setup").read_bytes(), launcher)
        self.assert_no_staging()

    @receiver_tools
    def test_only_what_the_vm_runs_by_path_is_gated_on_its_execute_bit(self):
        """host-payload/executables normalises a Windows host's other archive modes; the VM neither needs nor reads
        it. host-payload/run-by-path is the one list of what the VM runs, which the receiver checks."""
        smoke = self.root / "subspace-installer/tests/smoke.sh"
        smoke.chmod(0o644)
        (self.root / "subspace-installer/host-payload/executables").unlink()
        self.archive(publish=True)
        self.assertFalse(os.access(self.installed / "subspace-installer/tests/smoke.sh", os.X_OK))
        for name in sorted(listed_paths(LISTS / "run-by-path")):
            with self.subTest(name=name):
                path = self.root / name
                path.chmod(0o644)
                self.assertIn(f"The payload's {path.name} is not executable.", self.archive(publish=True, fails=True))
                path.chmod(0o755)
        (self.root / "subspace-installer/host-payload/run-by-path").unlink()
        self.assertIn("The payload has no subspace-installer/host-payload/run-by-path.",
                      self.archive(publish=True, fails=True))

    def test_the_receiver_and_launcher_take_the_setup_lock_alike(self):
        body = re.compile(r"^take_setup_lock\(\) \{\n.*?^\}\n", re.MULTILINE | re.DOTALL)
        self.assertEqual(body.search(RECEIVER).group(), body.search(LAUNCHER).group())

    @receiver_tools
    def test_the_local_demo_helper_is_required_before_publication(self):
        self.archive(publish=True)
        before = self.installed_files()
        (self.root / "subspace-installer/vm/local-demo-network.sh").unlink()
        self.assertIn("The payload has no subspace-installer/vm/local-demo-network.sh.",
                      self.archive(publish=True, fails=True))
        self.assertEqual(self.installed_files(), before)

    @receiver_tools
    def test_both_python_entry_points_are_required_before_publication(self):
        # Only what the receiver's contract names stays in the tree, beside the host's packer: nothing seeded from
        # the Windows mode list.
        executables_only = set(listed_paths(LISTS / "executables")) - contract_paths() - {
            "subspace-installer/pack-payload.sh"}
        for name in executables_only:
            (self.root / name).unlink(missing_ok=True)
        self.archive(publish=True)
        before, launcher = self.installed_files(), self.installed.with_suffix(".setup").read_bytes()
        record = self.record.read_bytes()
        for name in ("vm/fleet_setup.py", "vm/irc_server.py"):
            with self.subTest(name=name):
                path = self.root / "subspace-installer" / name
                self.assertTrue(path.is_file(), "seeded from host-payload/required")
                kept = path.read_bytes()
                path.unlink()
                self.assertIn(f"The payload has no subspace-installer/{name}.", self.archive(publish=True, fails=True))
                self.assertEqual(self.installed_files(), before)
                self.assertEqual(self.installed.with_suffix(".setup").read_bytes(), launcher)
                self.assertEqual(self.record.read_bytes(), record)
                path.write_bytes(kept)

    def test_required_covers_the_compose_build_context_copy_sources(self):
        required = {line for line in (REPO / "subspace-installer/host-payload/required").read_text().splitlines()
                    if line and not line.startswith("#")}
        for component in ("subspace-api", "subspace-irc"):
            compose = (REPO / component / "compose.yaml").read_text()
            self.assertRegex(compose, r"(?m)^\s+context: \.$")
            contexts = {name: (REPO / component / path).resolve().relative_to(REPO).as_posix()
                        for name, path in re.findall(r"(?m)^\s+(\w+): (\.\./[\w-]+)$", compose)}
            self.assertIn(f"{component}/", required)
            dockerfile = (REPO / component / "Dockerfile").read_text()
            stages = set(re.findall(r"(?im)^FROM .+ AS ([\w-]+)$", dockerfile))
            for line in dockerfile.splitlines():
                if not line.startswith("COPY "):
                    continue
                args = shlex.split(line)[1:]
                origin = next((arg.split("=", 1)[1] for arg in args if arg.startswith("--from=")), None)
                if origin in stages:
                    continue
                context = contexts[origin] if origin else component
                for source in [arg for arg in args if not arg.startswith("--")][:-1]:
                    paths = list((REPO / context).glob(source)) if source != "." else [REPO / context]
                    if not any(char in source for char in "*?["):
                        self.assertTrue(paths, line)
                    for path in paths:
                        relative = path.relative_to(REPO).as_posix()
                        if path.is_dir():
                            self.assertIn(relative + "/", required)
                        else:
                            self.assertTrue(relative in required or any(parent.as_posix() != context
                                            and parent.as_posix() + "/" in required for parent in Path(relative).parents), line)

    @receiver_tools
    def test_an_empty_web_build_input_cannot_replace_the_previous_payload(self):
        self.archive(publish=True)
        before = self.installed_files()
        launcher = self.installed.with_suffix(".setup").read_bytes()
        (self.root / "subspace-web/src/build-input.fixture").unlink()
        self.assertIn("subspace-web/src directory is empty", self.archive(publish=True, fails=True))
        self.assertEqual(self.installed_files(), before, "including the previous source.json")
        self.assertEqual(self.installed.with_suffix(".setup").read_bytes(), launcher)
        self.assert_no_staging()

    @receiver_tools
    def test_failed_launcher_refresh_restores_the_tree_launcher_and_source(self):
        vm = self.setup.parent
        candidate = vm / "setup-launcher.sh"
        manifest = vm.parent / "lib/payload.list"
        common = manifest.read_text()
        manifest.write_text(common + "vm/old-only.py - -\n")
        (vm / "old-only.py").touch()
        self.assertEqual(self.receive("old", self.archive()).returncode, 0)
        launcher = self.installed.with_suffix(".setup")
        old = launcher.read_bytes()
        before = self.installed_files()
        old_source = self.record.read_bytes()

        (vm / "old-only.py").unlink()
        (vm / "new-only.py").touch()
        manifest.write_text(common + "vm/new-only.py - -\n")
        candidate.write_text(candidate.read_text() + "# New payload version.\n")
        self.vm_mv(f"[[ ${{@: -1}} != {shlex.quote(str(launcher))} ]] || exit 72")
        result = self.receive("new", self.archive())
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"could not publish the launcher", result.stderr)
        self.assertEqual(launcher.read_bytes(), old)
        self.assertEqual(self.record.read_bytes(), old_source)
        self.assertEqual(self.installed_files(), before)
        self.assert_no_staging()

    @receiver_tools
    def test_receiver_runs_the_archived_script_after_the_worktree_changes(self):
        self.init()
        script = self.root / "subspace-installer/vm/receive-payload.sh"
        git = shlex.quote(shutil.which("git"))
        shim = self.tools / "git"
        shim.write_text(f'''#!/bin/sh
for arg do
    if [ "$arg" = archive ]; then
        {git} "$@" || exit $?
        printf 'exit 71\\n' > {shlex.quote(str(script))}
        exit 0
    fi
done
exec {git} "$@"
''')
        shim.chmod(0o755)
        self.archive(publish=True)
        self.assertEqual(script.read_text(), "exit 71\n")
        self.assertEqual(self.receiver.read_text(), RECEIVER)
        self.assertTrue(self.record.is_file())

    def launcher(self, *args, timeout=5):
        """Run the published launcher as the public command does."""
        return subprocess.run([self.public if self.public.exists() else self.installed.with_suffix(".setup"), *args],
                              capture_output=True, text=True, timeout=timeout)

    @receiver_tools
    def test_lock_free_commands_bypass_the_setup_lock(self):
        seen = self.work / "seen"
        self.setup.write_text(f"#!/bin/sh\n[ -e /proc/$$/fd/8 ] && fd=held || fd=none\n"
                              f'echo "$1 ${{SUBSPACE_SETUP_LOCK_FD:-unset}} $fd" >> {shlex.quote(str(seen))}\n')
        self.assertEqual(self.receive("first", self.archive()).returncode, 0)
        recovery = re.search(r"(?m)^\s+([a-z|-]+)\) shift; stable_lockdown", LAUNCHER)[1].split("|")
        with self.lock.open("rb") as other:
            fcntl.flock(other, fcntl.LOCK_EX)
            for command in recovery:
                with self.subTest(command=command):
                    result = self.launcher("lockdown", command)
                    self.assertEqual((result.returncode, result.stdout.strip()), (0, f"stable lockdown {command}"))
            self.lockdown.unlink()
            absent = self.launcher("lockdown", "status")
            self.assertNotEqual(absent.returncode, 0)
            self.assertIn("Lockdown has never been applied on this VM.", absent.stderr)
            stable = self.launcher("providers", "status", timeout=1)
            self.assertEqual((stable.returncode, stable.stdout.strip()), (0, "stable providers status"), stable.stderr)
            self.providers.unlink()
            # Before the fleet is installed, the payload's helper runs, under the setup lock.
            with self.assertRaises(subprocess.TimeoutExpired):
                self.launcher("providers", "status", timeout=.2)
            for command in ("help", "--help", "-h"):
                result = self.launcher(command, timeout=1)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("subspace-setup providers", result.stdout)
            for command in ("irc-server", "secret", "token", "audit"):
                with self.subTest(command=command), self.assertRaises(subprocess.TimeoutExpired):
                    self.launcher(command, timeout=.2)
        self.assertEqual(self.launcher("providers", "status").returncode, 0)
        self.assertEqual(self.launcher("setup").returncode, 0)
        self.assertEqual(seen.read_text().splitlines(), ["setup 8 held", "providers 8 held", "setup 8 held"])

    @receiver_tools
    def test_first_link_migration_restores_the_legacy_tree_and_its_lock_boundary(self):
        installed = shlex.quote(str(self.installed))
        launcher = self.installed.with_suffix(".setup")
        legacy = self.installed / "subspace-installer/vm/setup.sh"
        self.setup.write_text('#!/bin/sh\nprintf "legacy setup\\n"\n')
        self.assertEqual(self.receive("old", self.archive()).returncode, 0)
        self.public.unlink()
        self.public.symlink_to(legacy)
        launcher.unlink()
        before = self.installed_files()
        self.setup.write_text('#!/bin/sh\ntest -e /proc/$$/fd/8 && printf "new setup under lock\\n"\n')
        replacement = self.archive()
        for step, destination in (("launcher", launcher), ("command", self.public), ("tree", self.installed)):
            with self.subTest(step=step):
                probe = self.work / "checked-boundary"
                probe.unlink(missing_ok=True)
                source = '&& $3 == *.new.*' if step == "tree" else ''
                self.vm_mv(f'''if [[ ${{@: -1}} == {shlex.quote(str(destination))} {source} ]]; then
    [[ ! -e {installed} ]] || exit 73
    touch {shlex.quote(str(probe))}
    exit 72
fi''')
                result = self.receive("new", replacement)
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(probe.exists(), "no staged tree was reachable through the legacy link")
                self.assertEqual(os.readlink(self.public), str(legacy))
                self.assertEqual(self.installed_files(), before)
                self.assertEqual(self.launcher("setup").stdout.strip(), "legacy setup")
        self.vm_mv("")
        self.assertEqual(self.receive("again", replacement).returncode, 0)
        self.assertEqual(os.readlink(self.public), str(launcher))
        self.assertEqual(self.launcher("setup").stdout.strip(), "new setup under lock")
        self.assert_no_staging()

    @receiver_tools
    def test_a_dry_run_gets_its_own_launcher_and_leaves_the_installed_command(self):
        self.assertEqual(self.receive("installed", self.archive()).returncode, 0)
        dry = self.work / "inputs/bootstrap"
        dry.parent.mkdir(mode=0o700)
        pending_link = self.public.with_suffix(".new")
        pending_link.symlink_to("fixture")
        result = self.receive("dry", self.archive(), mode="dry-run", dest=dry)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(os.readlink(pending_link), "fixture")
        self.assertEqual(os.readlink(self.public), str(self.installed.with_suffix(".setup")))
        self.assertTrue(os.access(dry.with_suffix(".setup"), os.X_OK))
        invalid = self.receiver_command("irc-dry-run", self.archive(), mode="dry-run", dest=dry,
                                        args=["irc-server", "setup", "--dry-run"])
        refused = subprocess.run(invalid, capture_output=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn(b"Expected a setup command.", refused.stderr)
        before = self.installed_files()
        launcher = self.installed.with_suffix(".setup")
        previous = launcher.stat()
        for flag in ("--dry-run", "--dry-ru", "--dry-run=true"):
            invalid = self.receiver_command("refused-dry-run", self.archive(), args=["setup", flag])
            refused = subprocess.run(invalid, capture_output=True)
            self.assertNotEqual(refused.returncode, 0, refused.stderr)
            self.assertEqual(self.installed_files(), before)
            self.assertTrue(os.path.samestat(launcher.stat(), previous))
            self.assertEqual(os.readlink(self.public), str(launcher))

    @receiver_tools
    def test_interrupted_first_migration_recovers_the_legacy_link_and_tree_together(self):
        self.assertEqual(self.receive("old", self.archive()).returncode, 0)
        legacy = self.installed / "subspace-installer/vm/setup.sh"
        self.public.unlink()
        self.public.symlink_to(legacy)
        self.installed.with_suffix(".setup").unlink()
        before = self.installed_files()
        self.vm_mv(f'''if [[ $3 == *.new.* && ${{@: -1}} == {shlex.quote(str(self.installed))} ]]; then
    kill -9 "$PPID"
    exit 1
fi''')
        self.assertNotEqual(self.receive("killed", self.archive()).returncode, 0)
        self.assertFalse(self.installed.exists())
        self.assertEqual(os.readlink(self.public), str(self.installed.with_suffix(".setup")))
        self.vm_mv("")
        self.assertNotEqual(self.receive("retry", b"not an archive").returncode, 0)
        self.assertEqual(os.readlink(self.public), str(legacy))
        self.assertEqual(self.installed_files(), before)

    @receiver_tools
    def test_a_merge_base_relink_still_routes_through_the_launcher(self):
        vm = self.setup.parent
        (vm / "fleet_setup.py").write_text(f'''
from pathlib import Path
import setup_inputs
with setup_inputs.lock(Path({str(self.lock)!r}), lambda: print("unexpected second lock")):
    assert setup_inputs.INHERITED_LOCK == 8
    print("configured through launcher")
''')
        live_setup = self.installed / "subspace-installer/vm/setup.sh"
        # The actual merge-base setup.sh relink stanza, with just its system path redirected to the fixture.
        relink = '''if ! "$dry_run" && [[ $(readlink /usr/local/sbin/subspace-setup 2>/dev/null) != "$here/setup.sh" ]]; then
    ln -sfnT "$here/setup.sh" /usr/local/sbin/subspace-setup
fi'''
        relink = patched(relink, {"/usr/local/sbin/subspace-setup": shlex.quote(str(self.public))})
        decoy = self.work / "unexpected/subspace-installer/vm"
        decoy.mkdir(parents=True)
        (decoy / "setup.sh").write_text("exit 88\n")
        self.setup.write_text(patched(self.real_setup_fixture(), {"set -euo pipefail": f'''set -euo pipefail
if [[ ${{SUBSPACE_SETUP_LAUNCHED:-}} != 1 ]]; then
    here={shlex.quote(str(decoy))}; dry_run=false
    {relink}
fi'''}))
        self.assertEqual(self.receive("new", self.archive()).returncode, 0)
        subprocess.run(["bash", "-ec", 'here=$1; dry_run=false\n' + relink, "legacy", str(live_setup.parent)], check=True)
        self.assertEqual(self.public.readlink(), live_setup)
        with self.lock.open("rb+") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertIn("stable fleetctl memory", self.launcher("status", timeout=1).stdout)
            subprocess.run(["ln", "-sfnT", live_setup, self.public], check=True)
            with subprocess.Popen(["bash", "-c", 'exec 8</dev/null; exec "$@"', "fixture", str(self.public)],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as setup:
                try:
                    with self.assertRaises(subprocess.TimeoutExpired):
                        setup.communicate(timeout=.2)
                    self.assertEqual(self.public.readlink(), decoy / "setup.sh", "relinked after Bash opened setup.sh")
                finally:
                    fcntl.flock(held, fcntl.LOCK_UN)
                stdout, stderr = setup.communicate(timeout=6)
        self.assertEqual((setup.returncode, stdout.strip()), (0, "configured through launcher"), stderr)

    @receiver_tools
    def test_a_later_upload_cannot_swap_the_payload_or_inputs_of_running_setup(self):
        self.setup.write_text(self.real_setup_fixture())
        live = self.work / "fleet"
        live.mkdir(mode=0o700)
        vm_library = REPO / "subspace-installer/vm"
        arrived, release = self.work / "setup-arrived", self.work / "setup-release"
        self.setup.with_name("fleet_setup.py").write_text(f'''
from pathlib import Path
import os, sys, time
sys.path.insert(0, {str(vm_library)!r})
import fleet_setup as setup
setup.SETUP_LOCK = Path({str(self.lock)!r})
setup.SECRET_OWNER = os.getuid()
setup.os.geteuid = lambda: 0
def configure(args, staging, host, uploads):
    assert setup.setup_inputs.INHERITED_LOCK == 8
    staged = Path(args.database_url_file)
    assert staged.is_relative_to(staging.scratch)
    Path({str(arrived)!r}).write_text(str(os.getpid()))
    until = time.monotonic() + 8
    while not Path({str(release)!r}).exists():
        assert time.monotonic() < until
        time.sleep(.025)
    assert (Path(__file__).parents[1] / "fixture.txt").read_text() == "payload\\n"
    staging.publish()
    assert Path(uploads.locations[str(staged)]).read_text() == staged.read_text()
    setup.INPUTS = staging.live
    setup.write_json(staging.live / "answers.json", {{"irc": "local", "admin": "example-admin"}})
    setup.write_json(staging.live / "generated-secrets.json", {{"irc-example-admin": staged.read_text().strip()}})
    setup.host_artifacts(host, args, {{"irc": "local"}}, False)
    host.add("audit.txt", "fixture audit\\n")
    host.add("audit.exit", "0\\n")
    values = {{"SUBSPACE_STARGATE_API": "0", "SUBSPACE_FLEET_NAME": "Fixture A"}}
    host.confirmation(None)
    host.finish(values)
setup.prepare_configuration = (lambda args, staging, _scratch, _checked, _installer, _post_apply, host, uploads:
                               configure(args, staging, host, uploads))
setup.guard_engineer_grant = lambda: None
setup.Scratch.capture_installed = lambda _self: None
setup.main(sys.argv[1:])
''')
        archive_a = self.archive()
        upload_a = self.work / "upload-a"
        upload_a.mkdir(mode=0o700)
        private = upload_a / "database-url"
        private.write_text("A's fixture URL\n")
        private.chmod(0o600)
        upload_b = self.work / "other-upload"
        upload_b.mkdir(mode=0o700)
        self.setup.write_text('#!/bin/sh\nexit 0\n')
        self.tracked.write_text("B's payload\n")
        archive_b = self.archive()
        args = ["setup", "--inputs", str(live), "--database-url-file", str(private)]
        env = {**os.environ, "PATH": self.vm_path}
        with subprocess.Popen(self.receiver_command("a", archive_a, args=args, upload=upload_a),
                              env=env, stderr=subprocess.PIPE) as first:
            try:
                until = time.monotonic() + 5
                while not arrived.exists() and first.poll() is None and time.monotonic() < until:
                    time.sleep(.025)
                if not arrived.exists():
                    self.fail(f"Setup did not arrive: {first.communicate(timeout=6)[1]!r}")
                self.assertEqual(int(arrived.read_text()), first.pid, "receiver, launcher and setup share the lock owner's PID")
                (upload_b / "database-url").write_text("B's fixture URL\n")
                # Another upload's input cannot change the run; even the former shared path can be replaced.
                # Write it before staging's final race check by using a path outside the target's live inputs.
                (self.work / "database-url").write_text("B's fixture URL\n")
                with subprocess.Popen(self.receiver_command("b", archive_b, upload=upload_b), env=env) as second:
                    try:
                        with self.assertRaises(subprocess.TimeoutExpired):
                            second.wait(timeout=.2)
                        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "payload\n")
                    finally:
                        release.touch()
                    self.assertEqual(second.wait(timeout=6), 0)
                _, stderr = first.communicate(timeout=6)
                self.assertEqual(first.returncode, 0, stderr)
            finally:
                release.touch()
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "B's payload\n")
        self.assertEqual(stat.S_IMODE((upload_a / "result.tgz").stat().st_mode), 0o600)
        with tarfile.open(upload_a / "result.tgz") as result:
            self.assertEqual(result.extractfile("irc.password").read(), b"A's fixture URL\n")
            self.assertIn(b"SUBSPACE_FLEET_NAME=Fixture A", result.extractfile("summary.env").read())
        staged, = (live / "host-inputs").glob("*/database_url_file")
        self.assertEqual(staged.read_text(), "A's fixture URL\n")

        nested = upload_b / "nested"
        nested.mkdir()
        unimported = ["setup", "--inputs", str(live), "--database-ca-file", str(nested / "ca.pem")]
        failed = subprocess.run(self.receiver_command("bad", archive_a, args=unimported, upload=upload_b),
                                env=env, capture_output=True, timeout=6)
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn(b"still names a path in the host upload", failed.stderr)

    @receiver_tools
    def test_a_slow_archive_upload_does_not_hold_the_setup_lock(self):
        started, release = self.work / "spool-arrived", self.work / "spool-release"
        command, env = self.archive_command(publish=True)
        env.update(FIXTURE_SPOOL_STARTED=str(started), FIXTURE_SPOOL_RELEASE=str(release))
        with subprocess.Popen(command, cwd=self.work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as host:
            try:
                until = time.monotonic() + 5
                while not started.exists() and host.poll() is None and time.monotonic() < until:
                    time.sleep(.025)
                self.assertTrue(started.exists())
                with self.lock.open("ab") as test_lock:
                    fcntl.flock(test_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                release.touch()
            _, stderr = host.communicate(timeout=8)
            self.assertEqual(host.returncode, 0, stderr)

    @receiver_tools
    def test_missing_tracker_skill_leaves_the_previous_publication(self):
        self.archive(publish=True)
        before = self.installed_files()
        launcher = self.installed.with_suffix(".setup").read_bytes()
        (self.root / "agent-skills/opencode/subspace-tracker/SKILL.md").unlink()
        self.assertIn("The payload has no agent-skills/opencode/subspace-tracker/SKILL.md.",
                      self.archive(publish=True, fails=True))
        self.assertEqual(self.installed_files(), before)
        self.assertEqual(self.installed.with_suffix(".setup").read_bytes(), launcher)


if __name__ == "__main__":
    unittest.main()
