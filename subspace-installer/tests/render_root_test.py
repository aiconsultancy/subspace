"""runtime.py render --root (lib/render_root.py): a preview render into a directory, never onto the host."""

import hashlib
import hmac
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

TESTS = Path(__file__).resolve().parent
INSTALLER = TESTS.parent
sys.path.insert(0, str(TESTS))
sys.path.insert(0, str(INSTALLER / "lib"))
import render_root  # noqa: E402
import sessions_test  # noqa: E402

MANIFEST = ".render.json"
GOLDEN = json.loads((TESTS / "golden/default-render.json").read_text())
# The golden fixture's own generation, which the preview's --stargate checkout stands in for.
GENERATION = ("/opt/subspace-fleet/src/stargate-9e99375e94ca858f136aaec3af888f2e39ede340-"
              "9ba0e117cfd97ae9071e24059455bdca86350a621abed947b329f308b8a11515-fixture")
# The golden harness's flat layout, and where each directory installs.
LAYOUT = {"etc/": "etc/subspace-fleet/", "state/": "var/lib/subspace-fleet/", "systemd/": "etc/systemd/system/",
          "tmpfiles.d/": "etc/tmpfiles.d/"}
PATHS = (("<root>/etc/", "/etc/subspace-fleet/"), ("<root>/state", "/var/lib/subspace-fleet"),
         ("<root>/systemd", "/etc/systemd/system"), ("<root>/tmpfiles.d", "/etc/tmpfiles.d"),
         ("<root>/etc", "/etc/subspace-fleet"))
# Golden entries render does not write: the harness's inputs and its record of subprocess calls, and commissioning's
# session record (golden records the tree after runtime.commission).
NOT_RENDERED = {"subprocess calls", "etc/fleet.json", "etc/secrets.json", "etc/extra-secrets.json",
                "etc/sessions/ouzel.json"}
# Files commissioning rewrites once the captain with crew (ouzel) is pinned: before it, the gateway does not serve
# it and its OpenCode has no crew plugin. A preview is the render before commissioning, as an install's is.
COMMISSIONED = {"etc/gateway.json", "etc/stargate.json", "etc/opencode-ouzel.json",
                "systemd/subspace-fleet-gateway.service"}
# The golden harness stubs maintenance_units; the preview renders the maintenance timers, which the unit roster
# (etc/units) lists too.
STUBBED = {"etc/units"}
MAINTENANCE = {"subspace-fleet-mirrors", "subspace-fleet-tools", "subspace-fleet-prune"}
SEED = "00" * 32
# Private files that name the Stargate checkout, by name prefix.
CHECKOUT_NAMED = ("gateway", "opencode-", "stargate-")
# The golden harness's seams: Stargate capability checks are off for its empty fixture generation
# (setup_stubs.OfflineStargateTest).
CHILD = ("import sys; sys.path.insert(0, sys.argv.pop(1)); import runtime; "
         "runtime.require_stargate_capabilities = lambda *_: None; import render_root; render_root.main(sys.argv[1:])")
# CHILD with a seam: the statements in the argument after the library run before the render.
SEAM = CHILD.replace("render_root.main(", "import os, subprocess; exec(sys.argv.pop(1)); render_root.main(")
# A render that fails part-way, after the seed and the first files are written.
FAILING = "runtime.render_mockups = {}"
# A parent of DIR replaced by a link to another directory just before the step named, render or publish.
REPLACE = """
def replace(function):
    def replaced(*args, **kwargs):
        if not os.path.islink({parent!r}):
            os.rename({parent!r}, {parent!r} + "-moved")
            os.symlink({elsewhere!r}, {parent!r})
        return function(*args, **kwargs)
    return replaced
render_root.{step} = replace(render_root.{step})
"""


def keyed(text, secrets):
    """A private file's HMAC, keyed as render_root.private_key derives it from SEED and the secret inputs (preview's
    secrets and its default extra)."""
    extra = {"tokens": sessions_test.MANAGEMENT_KEY, "cloud": {}}
    inputs = hashlib.sha256(json.dumps([secrets, extra], sort_keys=True).encode()).digest()
    key = hmac.new(bytes.fromhex(SEED), render_root.HMAC_LABEL + inputs, "sha256").digest()
    return hmac.new(key, text.encode(), "sha256")


def secret_values(value):
    """The strings of 8 or more characters in value, a secrets file."""
    if isinstance(value, dict):
        return [text for item in value.values() for text in secret_values(item)]
    if isinstance(value, list):
        return [text for item in value for text in secret_values(item)]
    return [value] if isinstance(value, str) and len(value) >= 8 else []


def stargate(directory):
    """A committed, empty Stargate checkout with a generation's own Bun and build receipt, as golden's fixture."""
    directory.mkdir()
    git = ["git", "-C", str(directory), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"]
    subprocess.run(["git", "init", "-q", str(directory)], check=True)
    subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "Fixture"], check=True)
    (directory / ".git/subspace-bun").write_text("fixture Bun\n")
    (directory / ".git/subspace-bun").chmod(0o755)
    (directory / ".git/subspace-build.json").write_text("{}\n")
    return directory


class RenderRootTest(unittest.TestCase):
    def setUp(self):
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.stargate = stargate(self.work / "stargate")
        self.fleets = sessions_test.InstalledFleet("test_the_default_modes_render_byte_for_byte_as_before").fleets()

    def preview(self, mode, root, *, seed=SEED, entry=None, umask=0o022, joined=False, tokens=None, checkout=None,
                popen=False):
        """Render mode into root, under umask (by default Ubuntu's, which would leave unmoded files world-readable):
        the finished process, or with popen the running one."""
        config, secrets = self.fleets[mode]
        inputs = self.work / f"inputs-{mode}"
        inputs.mkdir(exist_ok=True)
        for name, value in (("fleet.json", config), ("secrets.json", secrets),
                            ("extra.json", {"tokens": tokens or sessions_test.MANAGEMENT_KEY, "cloud": {}})):
            (inputs / name).write_text(json.dumps(value))
        argv = ["--root", str(root), "--config", str(inputs / "fleet.json"), "--secrets", str(inputs / "secrets.json"),
                "--extra", str(inputs / "extra.json"), "--stargate", str(checkout or self.stargate),
                *(("--seed", seed) if seed else ())]
        argv[:2] = [f"--root={root}"] if joined else argv[:2]
        command = entry or [sys.executable, "-B", "-c", CHILD, str(INSTALLER / "lib")]
        options = {"text": True, "env": {**os.environ, "HOME": str(self.work)}, "preexec_fn": lambda: os.umask(umask)}
        if popen:
            return subprocess.Popen([*command, *argv], stdout=subprocess.PIPE, stderr=subprocess.PIPE, **options)
        return subprocess.run([*command, *argv], capture_output=True, timeout=300, **options)

    def rendered(self, mode, name="out", umask=0o022):
        root = self.work / name
        result = self.preview(mode, root, umask=umask)
        self.assertEqual(result.returncode, 0, result.stderr)
        return root, json.loads((root / ".render.json").read_text())

    def test_preview_renders_the_engineer_without_host_identity_or_sudo(self):
        config, _ = self.fleets["no-api"]
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        root, manifest = self.rendered("no-api")
        for action in ("engineer.identity", "engineer.bootstrap", "engineer.sudo", "engineer.ircCredential"):
            self.assertIn(action, manifest["actions"])
        self.assertIn("/etc/subspace-fleet/engineer.json", manifest["paths"])
        self.assertFalse((root / "etc/sudoers.d").exists())

    def test_certificate_irc_needs_no_live_bundle_or_openssl(self):
        config, secrets = self.fleets["no-api"]
        config["irc"].update(auth="certificate", tls=True)
        secrets["ircPasswords"] = {}
        root, manifest = self.rendered("no-api")
        self.assertIn("irc.clientCertificates", manifest["actions"])
        paths = [name for name in manifest["paths"] if name.startswith("/etc/subspace-fleet/irc-certs/")
                 and name.endswith(".pem")]
        self.assertEqual(len(paths), 1 + len(config["captains"]))
        for name in paths:
            self.assertTrue((root / name.lstrip("/")).read_text().startswith("hmac-sha256:"))

    def test_validate_captain_merge_targets_in_preview(self):
        config, _ = self.fleets["no-api"]
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        targets = {"example/project": "release/main"}
        config["githubPolicy"] = {"captainMergeTargets": targets}
        self.rendered("no-api")
        targets["example/project"] = "release/*"
        result = self.preview("no-api", self.work / "bad-ref")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must name exact Git branches", result.stderr)

    def test_sites_render_without_host_secrets_or_caddy(self):
        config, _ = self.fleets["no-api"]
        config["officerCode"] = {"address": "10.20.0.8", "domain": "code.fleet.example.com",
                                 "fleetId": sessions_test.FLEET_UUID, "apiOrigin": "https://api.example.com",
                                 "tlsCertificate": "/absent/site.crt", "tlsPrivateKey": "/absent/site.key"}
        view = {"name": "sessions", "hosts": ["sessions.fleet.example.com"], "address": "10.20.0.6",
                "upstream": "agentsview", "certificate": "fleet.crt", "key": "fleet.key",
                "allow": ["10.20.1.5/32", "10.20.0.6/32"],
                "readGateway": {"sources": ["10.20.0.6/32"], "credential": "view-token"}}
        panel = {"name": "cpa", "hosts": ["cpa.fleet.example.com"], "address": "10.20.0.7", "port": 8443,
                 "upstream": "cliproxy", "certificate": "fleet.crt", "key": "fleet.key", "allow": ["10.20.1.5/32"],
                 "management": {"fleetId": sessions_test.FLEET_UUID, "apiOrigin": "https://api.example.com"}}
        config["sites"] = [view, panel]
        root, manifest = self.rendered("no-api")
        self.assertIn("web.adapt", manifest["actions"])
        self.assertIn("web.management_hash", manifest["actions"])
        listeners = (root / "etc/subspace-fleet/web-listeners").read_text()
        self.assertIn("10.20.0.6 443", listeners)
        self.assertIn("10.20.0.7 8443", listeners)
        self.assertEqual(self.rendered("no-api", "second", 0o077)[1], manifest)
        self.assertIn("10.20.0.8 443", listeners)
        del config["officerCode"]
        other, changed = self.rendered("no-api", "without-officer")
        self.assertNotEqual(manifest, changed)
        self.assertNotIn("10.20.0.8 443", (other / "etc/subspace-fleet/web-listeners").read_text())
        view["hosts"] = ["other.fleet.example.com"]
        _, renamed = self.rendered("no-api", "renamed")
        caddy = "/etc/subspace-fleet/web/Caddyfile"
        self.assertNotEqual(changed["paths"][caddy], renamed["paths"][caddy])
        for path, entry in manifest["paths"].items():  # Certificates' private keys, as every private file: keyed.
            if path.endswith(".key"):
                self.assertEqual((sorted(entry).count("sha256"), (root / path[1:]).read_text()[:12]),
                                 (0, "hmac-sha256:"), path)

    def test_the_golden_fleets_render_as_golden(self):
        for mode, golden in GOLDEN.items():
            with self.subTest(mode):
                root, manifest = self.rendered(mode, mode)
                for name, text in golden.items():
                    if name in NOT_RENDERED | COMMISSIONED | STUBBED or name.startswith("app/"):
                        continue
                    prefix = next(prefix for prefix in LAYOUT if name.startswith(prefix))
                    target = LAYOUT[prefix] + name[len(prefix):]
                    for old, new in (*PATHS, (GENERATION, str(self.stargate))):
                        text = text.replace(old, new)
                    entry = manifest["paths"]["/" + target]
                    world = int(entry["mode"], 8) & 0o004
                    kind, value = (("sha256", hashlib.sha256(text.encode())) if world
                                   else ("hmac-sha256", keyed(text, self.fleets[mode][1])))
                    self.assertEqual(entry[kind], value.hexdigest(), f"{mode}: {name}")
                    self.assertEqual((root / target).read_text(), text if world else f"hmac-sha256:{entry[kind]}\n")
                self.assertEqual(manifest["paths"]["/var/lib/subspace-fleet/engine.seed"]["owner"], "root:root")
                self.assertTrue(any(path.startswith("/etc/systemd/system/" + unit) for unit in MAINTENANCE
                                    for path in manifest["paths"]))
                self.assertIn("render_firewall", manifest["actions"])

    def test_a_known_seed_alone_does_not_key_the_private_files(self):
        config, secrets = self.fleets["no-api"]
        config["irc"] = {**{key: value for key, value in config["irc"].items() if key not in ("host", "port")},
                         "mode": "local", "compose": {"operator": "ircop", "ref": "0" * 40}}
        secrets["ircOperatorPassword"] = "hunter2"
        password, seed = "/etc/subspace-fleet/irc/operator-password", "/var/lib/subspace-fleet/engine.seed"

        def private(name, **options):
            self.assertEqual(self.preview("no-api", self.work / name, **options).returncode, 0)
            paths = json.loads((self.work / name / MANIFEST).read_text())["paths"]
            return paths[password]["hmac-sha256"], paths[seed]["hmac-sha256"]

        first = private("first")
        # Another value of an unrelated long secret (a management token): every private HMAC changes.
        other = private("other-secret", tokens={**sessions_test.MANAGEMENT_KEY,
                                                "proxy-management-key": "f" * 64})
        self.assertNotEqual(other[0], first[0])
        # A change to the configuration only: the HMACs of unchanged private files stay the same.
        config["irc"]["compose"]["ref"] = "1" * 40
        self.assertEqual(private("other-config"), first)

    def test_a_second_render_into_the_same_root_is_refused_while_the_first_holds_it(self):
        root, go = self.work / "out", self.work / "go"
        code = (f"import time\nreal = runtime.render_mockups\ndef wait(*args, **kwargs):\n"
                f"    print('mid-render', flush=True)\n    while not os.path.exists({str(go)!r}):\n"
                f"        time.sleep(0.05)\n    return real(*args, **kwargs)\nruntime.render_mockups = wait\n")
        first = self.preview("local-api", root, entry=self.seam(code), popen=True)
        self.addCleanup(first.kill)
        self.assertEqual(first.stdout.readline().strip(), "mid-render")
        second = self.preview("local-api", root)
        self.assertNotEqual(second.returncode, 0)
        self.assertIn("Another render --root is publishing", second.stderr)
        go.touch()
        self.assertEqual(first.wait(timeout=120), 0, first.stderr.read())
        self.assertTrue((root / MANIFEST).is_file())
        self.assertEqual(list(self.work.glob(".render-*")), [], "no stage")

    def test_a_failed_move_removes_only_what_this_render_published(self):
        root = self.work / "out"
        # The third name is published by someone else first, so this render's move of it fails.
        code = ("moved = []\nreal = render_root.move\ndef move(name, source, target):\n    moved.append(name)\n"
                "    if len(moved) == 3:\n        os.mkdir(name, dir_fd=target)\n"
                "        raise FileExistsError(f'fixture: {name} is there')\n    real(name, source, target)\n"
                "render_root.move = move\n")
        result = self.preview("local-api", root, entry=self.seam(code))
        self.assertIn("fixture:", result.stderr)
        foreign = result.stderr.split("fixture: ")[1].split(" is there")[0]
        self.assertEqual([path.name for path in root.iterdir()], [foreign], "only the name it did not move is left")
        self.assertEqual(list(self.work.glob(".render-*")), [], "no stage")

    def test_a_fault_right_after_the_stage_is_made_removes_it(self):
        code = ("real = os.open\ndef fault(path, flags, *args, **kwargs):\n"
                "    if str(path).startswith('.render-') and flags & os.O_PATH:\n"
                "        raise OSError('fixture fault')\n    return real(path, flags, *args, **kwargs)\n"
                "os.open = fault\n")
        result = self.preview("local-api", self.work / "out", entry=self.seam(code))
        self.assertIn("fixture fault", result.stderr)
        self.assertEqual((list(self.work.glob(".render-*")), (self.work / "out").exists()), ([], False))

    def test_a_signal_during_publishing_leaves_the_tree_complete_or_the_root_as_it_was(self):
        code = ("moved = []\nreal = render_root.move\ndef move(*args):\n    moved.append(args[0])\n"
                "    if len(moved) == 2:\n        os.kill(os.getpid(), __import__('signal').SIGTERM)\n"
                "    if len(moved) == {fail}:\n        raise OSError('fixture failure')\n    real(*args)\n"
                "render_root.move = move\n")
        for fail, complete in ((0, True), (3, False)):
            with self.subTest(complete=complete):
                root = self.work / f"out-{fail}"
                result = self.preview("local-api", root, entry=self.seam(code.replace("{fail}", str(fail))))
                self.assertEqual(result.returncode, 128 + signal.SIGTERM, result.stderr)
                if complete:
                    paths = json.loads((root / MANIFEST).read_text())["paths"]
                    self.assertTrue(all((root / path[1:]).exists() or (root / path[1:]).is_symlink() for path in paths))
                else:
                    self.assertFalse(root.exists())
                self.assertEqual(list(self.work.glob(".render-*")), [], "no stage")
        self.assertNoSecret(self.work)

    def test_owners_and_modes_are_recorded_through_renames_and_short_secrets_are_not_hashed_plainly(self):
        config, secrets = self.fleets["no-api"]
        # Local IRC with a weak operator password, and a hosted API with the gateway's enrolment token.
        config["irc"] = {**{key: value for key, value in config["irc"].items() if key not in ("host", "port")},
                         "mode": "local", "compose": {"operator": "ircop", "ref": "0" * 40}}
        config["api"] = {"url": "https://subspace.example.com", "enrolment": True}
        secrets["ircOperatorPassword"] = "hunter2"
        root = self.work / "out"
        tokens = {**sessions_test.MANAGEMENT_KEY, "subspace-enrolment-token": "senr1." + "A" * 64}
        result = self.preview("no-api", root, tokens=tokens)
        self.assertEqual(result.returncode, 0, result.stderr)
        paths = json.loads((root / MANIFEST).read_text())["paths"]
        for path, mode, owner in (("/etc/subspace-fleet/stargate.json", "0640", "root:ss-fleet-gateway"),
                                  ("/etc/subspace-fleet/irc/operator-password", "0440", "root:10001"),
                                  ("/var/lib/subspace-fleet/gateway/subspace-enrolment-token", "0600",
                                   "ss-fleet-gateway:ss-fleet-gateway")):
            self.assertEqual((paths[path]["mode"], paths[path]["owner"]), (mode, owner), path)
        plain = {hashlib.sha256(text).hexdigest() for text in (b"hunter2", b"hunter2\n")}
        stub = (root / "etc/subspace-fleet/irc/operator-password").read_text()
        self.assertTrue(stub.startswith("hmac-sha256:"))
        self.assertFalse([value for value in plain if value in stub or value in (root / MANIFEST).read_text()])

    def test_owners_are_names_and_officer_files_are_the_officers(self):
        _, manifest = self.rendered("no-api")
        owners = {entry["owner"] for entry in manifest["paths"].values()}
        self.assertFalse([owner for owner in owners if any(part.isdigit() for part in owner.split(":"))], owners)
        role = manifest["paths"]["/var/lib/subspace-fleet/agents/ouzel/.config/opencode/AGENTS.md"]
        self.assertEqual(role["owner"], "ss-ouzel:ss-ouzel")

    def test_no_secret_value_is_written(self):
        root, _ = self.rendered("local-api")
        self.assertNoSecret(root)

    def assertNoSecret(self, root):
        secret = {*secret_values(self.fleets["local-api"][1]), *secret_values(sessions_test.MANAGEMENT_KEY), SEED}
        self.assertTrue(secret)
        for path in root.rglob("*"):
            if path.is_file() and "inputs-" not in str(path):
                text = path.read_text(errors="replace")
                self.assertFalse([value for value in secret if value in text], path)

    def test_a_failed_render_leaves_nothing(self):
        empty = self.work / "empty"
        empty.mkdir()
        for failure, why in (("lambda *_, **__: subprocess.run(['true'])", "refuses the host command: true"),
                             ("lambda *_, **__: 1 / 0", "ZeroDivisionError")):
            for root in (self.work / "absent", empty):
                with self.subTest(failure=failure, root=root):
                    result = self.preview("local-api", root, entry=self.seam(FAILING.format(failure)))
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(why, result.stderr)
                    self.assertEqual(list(root.iterdir()) if root.exists() else None, [] if root == empty else None)
        self.assertNoSecret(self.work)

    def seam(self, code):
        return [sys.executable, "-B", "-c", SEAM, str(INSTALLER / "lib"), code]

    def test_a_failed_publish_leaves_the_root_as_it_was(self):
        empty = self.work / "empty"
        empty.mkdir()
        code = ("moved = []\nreal = render_root.move\ndef move(*args):\n    moved.append(args[0])\n"
                "    if len(moved) == 3:\n        raise OSError(f'fixture failure after {moved}')\n    real(*args)\n"
                "render_root.move = move\n")
        # Removing the directory the preview made fails too: the render's own error is still the one reported.
        failing_rmdir = ("real_rmdir = os.rmdir\ndef rmdir(path, *args, **kwargs):\n"
                         "    if kwargs.get('dir_fd') is not None and path == 'absent':\n"
                         "        raise OSError('cleanup failure')\n    return real_rmdir(path, *args, **kwargs)\n"
                         "os.rmdir = rmdir\n")
        for root, extra in ((self.work / "absent", ""), (empty, ""), (self.work / "absent", failing_rmdir)):
            with self.subTest(root=root, cleanup_fails=bool(extra)):
                result = self.preview("local-api", root, entry=self.seam(code + extra))
                self.assertIn("fixture failure after", result.stderr)
                self.assertNotIn("cleanup failure", result.stderr)
                self.assertNotIn(MANIFEST, result.stderr.partition("fixture failure after")[2], "the manifest last")
                self.assertEqual(list(root.iterdir()) if root.exists() else None,
                                 [] if root == empty or extra else None)
        self.assertEqual(sorted(path.name for path in self.work.iterdir()),
                         ["absent", "empty", "inputs-local-api", "stargate"], "no staging directory is left")
        self.assertNoSecret(self.work)

    def test_a_sigterm_mid_render_removes_the_stage(self):
        root = self.work / "out"
        code = ("import time\ndef slow(*_, **__):\n    print('mid-render', flush=True)\n    time.sleep(60)\n"
                "runtime.render_mockups = slow\n")
        process = self.preview("local-api", root, entry=self.seam(code), popen=True)
        self.addCleanup(process.kill)
        self.assertEqual(process.stdout.readline().strip(), "mid-render")
        stage = next(self.work.glob(".render-*"))
        self.assertTrue((stage / "var/lib/subspace-fleet/engine.seed").is_file(), "the seed is written by now")
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(timeout=60), 128 + signal.SIGTERM, process.stderr.read())
        self.assertFalse(root.exists() or stage.exists())
        self.assertNoSecret(self.work)

    def test_runtime_forwards_a_signal_to_the_preview_and_waits_for_it(self):
        import runtime
        sent, handlers = [], {signum: signal.getsignal(signum) for signum in (signal.SIGINT, signal.SIGTERM)}
        self.addCleanup(lambda: [signal.signal(signum, handler) for signum, handler in handlers.items()])

        class Child:
            def __init__(self, command):
                self.command = command

            def send_signal(self, number):
                sent.append(number)

            def wait(self):
                signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)  # SIGTERM arrives while the parent waits.
                return 128 + signal.SIGTERM

        with patch.object(runtime.subprocess, "Popen", Child), self.assertRaises(SystemExit) as exit:
            runtime.main(["render", "--root=/nonexistent"])
        self.assertEqual((sent, exit.exception.code), ([signal.SIGTERM], 128 + signal.SIGTERM))

    def test_the_default_seed_follows_the_commit_not_the_checkout_path(self):
        moved = self.work / "elsewhere"
        subprocess.run(["git", "clone", "-q", str(self.stargate), str(moved)], check=True)
        for name in ("subspace-bun", "subspace-build.json"):
            shutil.copy2(self.stargate / ".git" / name, moved / ".git" / name)

        def manifest(checkout, name):
            root = self.work / name
            self.assertEqual(self.preview("plain-names", root, seed=None, checkout=checkout).returncode, 0)
            # Files that name the checkout differ with its path, as they would for a different generation: public ones
            # by their text, private ones (written only as their HMAC) by name.
            def names_checkout(path, entry):
                if "hmac-sha256" in entry:
                    return Path(path).name.startswith(CHECKOUT_NAMED)
                return "sha256" in entry and any(str(place) in (root / path[1:]).read_text()
                                                 for place in (self.stargate, moved))

            return {path: entry for path, entry in json.loads((root / MANIFEST).read_text())["paths"].items()
                    if not names_checkout(path, entry)}

        here, there = manifest(self.stargate, "here"), manifest(moved, "there")
        self.assertEqual(here, there)
        self.assertIn("/etc/subspace-fleet/engine-atlas.json", here, "a file derived from the seed is compared")
        git = ["git", "-C", str(moved), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"]
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "Another"], check=True)
        seed = "/var/lib/subspace-fleet/engine.seed"
        self.assertNotEqual(manifest(moved, "another")[seed], here[seed], "another commit, another seed")

    def test_unsafe_parents_are_refused(self):
        shared = self.work / "shared"
        shared.mkdir()
        shared.chmod(0o777)
        with self.assertRaisesRegex(render_root.Refused, "writable by its group or by others"):
            render_root.checked_root(shared / "out")
        mine = self.work / "mine"
        mine.mkdir()
        # A privileged preview below a directory of another account's: only root is trusted, not the caller.
        with patch.object(render_root, "trusted_uids", lambda: {0}), \
                self.assertRaisesRegex(render_root.Refused, "not a trusted account"):
            render_root.checked_root(mine / "out")
        self.assertEqual([list(shared.iterdir()), list(mine.iterdir())], [[], []])
        # An existing DIR others can write, or of another account's: refused, and left as it was.
        (mine / "open").mkdir()
        (mine / "open").chmod(0o777)
        with self.assertRaisesRegex(render_root.Refused, "only it can write"):
            render_root.checked_root(mine / "open")
        (mine / "theirs").mkdir()
        me = os.geteuid()
        with patch.object(render_root, "trusted_uids", lambda: {0, me, me + 1}), \
                patch.object(render_root.os, "geteuid", lambda: me + 1), \
                self.assertRaisesRegex(render_root.Refused, "of this account's"):
            render_root.checked_root(mine / "theirs")
        self.assertEqual(sorted(path.name for path in mine.iterdir()), ["open", "theirs"])

    def test_a_parent_replaced_after_the_check_redirects_nothing(self):
        for step, succeeds in (("render_stage", False), ("move", True)):
            with self.subTest(step):
                parent, elsewhere = self.work / f"parent-{step}", self.work / f"elsewhere-{step}"
                parent.mkdir()
                elsewhere.mkdir()
                code = REPLACE.format(parent=str(parent), elsewhere=str(elsewhere), step=step)
                result = self.preview("local-api", parent / "out", entry=self.seam(code))
                self.assertEqual(result.returncode == 0, succeeds, result.stderr)
                self.assertEqual(list(elsewhere.iterdir()), [], "nothing is written through the link")
                moved = Path(f"{parent}-moved")
                self.assertEqual(sorted(path.name for path in moved.iterdir()), ["out"] if succeeds else [])
                if succeeds:
                    self.assertTrue((moved / "out/.render.json").is_file())
        self.assertNoSecret(self.work)

    def test_the_staging_path_is_removed_only_where_it_names_a_path(self):
        stage = Path("/tmp/out/.render-ab")
        data = (b'"/tmp/out/.render-ab/etc" /tmp/out/.render-ab /tmp/out/.render-abc /tmp/out/.render-ab-1 '
                b'/a/tmp/out/.render-ab/b')
        self.assertEqual(render_root.unprefixed(data, stage),
                         b'"/etc" / /tmp/out/.render-abc /tmp/out/.render-ab-1 /a/tmp/out/.render-ab/b')

    def test_the_same_inputs_render_the_same_manifest(self):
        _, first = self.rendered("plain-names", "first")
        _, second = self.rendered("plain-names", "second")
        self.assertEqual(first, second)
        third = self.work / "third"
        self.assertEqual(self.preview("plain-names", third, seed="11" * 32).returncode, 0)
        self.assertNotEqual(json.loads((third / ".render.json").read_text()), first, "the seed keys the secrets")

    def test_the_callers_umask_changes_nothing(self):
        manifests = {}
        for umask in (0o022, 0o077):
            root, manifests[umask] = self.rendered("local-api", f"umask-{umask:03o}", umask)
            seed = manifests[umask]["paths"]["/var/lib/subspace-fleet/engine.seed"]
            self.assertEqual(seed["mode"], "0600")
            self.assertEqual((root / "var/lib/subspace-fleet/engine.seed").read_text(),
                             f"hmac-sha256:{seed['hmac-sha256']}\n")
            self.assertEqual(manifests[umask]["paths"]["/etc/subspace-fleet"]["mode"], "0711")
        self.assertEqual(manifests[0o022], manifests[0o077])

    def test_nothing_outside_the_root_changes(self):
        before = sorted(path for path in self.work.rglob("*") if "inputs-" not in str(path))
        root, _ = self.rendered("no-api")
        after = sorted(path for path in self.work.rglob("*")
                       if "inputs-" not in str(path) and not path.is_relative_to(root))
        self.assertEqual(after, before)
        # The guard itself: writes, directories and commands outside the root are refused, not made.
        probe = self.work / "probe"
        probe.mkdir()
        outside, out = self.work / "outside", self.work / "outdir"
        out.mkdir()
        (out / "victim").write_text("kept")
        (out / "victim").chmod(0o600)
        (probe / "esc").symlink_to(out)
        (probe / "esclink").symlink_to(out / "victim")
        script = f"""
import io, os, subprocess, sys
from pathlib import Path
sys.path.insert(0, {str(INSTALLER / "lib")!r})
import render_root
outside_fd = os.open({str(out)!r}, os.O_RDONLY)
render_root.confine(Path({str(probe)!r}), {{}}, {{}}, lambda *_: False)
for attempt in (lambda: open({str(outside)!r}, "w"), lambda: os.mkdir({str(outside)!r}),
                lambda: Path({str(outside)!r}).write_text("x"), lambda: subprocess.run(["true"]),
                lambda: os.replace({str(probe / "a")!r}, {str(outside)!r}),
                # .. out of the root, a link in the root as a parent or as the target, and a directory outside it.
                lambda: open({str(probe)!r} + "/../escape", "w"), lambda: open({str(probe / "esc/new")!r}, "w"),
                lambda: open({str(probe / "esclink")!r}, "w"), lambda: os.chmod({str(probe / "esclink")!r}, 0o777),
                lambda: os.unlink({str(probe / "esc/victim")!r}),
                lambda: os.open("new", os.O_WRONLY | os.O_CREAT, dir_fd=outside_fd),
                lambda: os.mkdir("new", dir_fd=outside_fd), lambda: os.unlink("victim", dir_fd=outside_fd),
                lambda: os.rename("victim", "moved", src_dir_fd=outside_fd, dst_dir_fd=outside_fd),
                # Each path given by keyword.
                lambda: os.open(path={str(outside)!r}, flags=os.O_WRONLY | os.O_CREAT),
                lambda: open(file={str(outside)!r}, mode="w"), lambda: io.open(file={str(outside)!r}, mode="w"),
                lambda: Path({str(outside)!r}).open("w"), lambda: Path({str(outside)!r}).write_bytes(b"x"),
                lambda: os.mkdir(path={str(outside)!r}), lambda: os.makedirs(name={str(outside)!r}),
                lambda: os.replace(src={str(probe / "a")!r}, dst={str(outside)!r}),
                lambda: os.chmod(path={str(out / "victim")!r}, mode=0o777),
                lambda: os.symlink(src={str(probe / "a")!r}, dst={str(outside)!r})):
    try:
        attempt()
    except render_root.Refused as error:
        print("refused", error)
open({str(probe / "inside")!r}, "w").write("ok")
"""
        result = subprocess.run([sys.executable, "-B", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(result.stdout.count("refused"), 24, result.stdout + result.stderr)
        self.assertFalse(outside.exists() or (self.work / "escape").exists())
        self.assertEqual([path.name for path in out.iterdir()], ["victim"])
        self.assertEqual(((out / "victim").read_text(), (out / "victim").stat().st_mode & 0o777), ("kept", 0o600))
        self.assertEqual((probe / "inside").read_text(), "ok")

    def test_unsafe_roots_are_refused(self):
        runtime = [sys.executable, "-B", str(INSTALLER / "lib/runtime.py"), "render"]
        full = self.work / "full"
        full.mkdir()
        (full / "file").write_text("x")
        link = self.work / "link"
        link.symlink_to(self.work / "empty-target", target_is_directory=True)
        (self.work / "empty-target").mkdir()
        for root, why in ((Path("/"), "inside a live system path"), (Path("/etc/subspace-preview"), "inside a live"),
                          (Path("/opt"), "inside a live"), (Path("/var/lib/subspace-fleet/preview"), "inside a live"),
                          (full, "not an empty directory"), (link, "symbolic link")):
            with self.subTest(root=root):
                for joined in (False, True):  # --root DIR and --root=DIR.
                    result = self.preview("no-api", root, entry=runtime, joined=joined)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(why, result.stderr)
        self.assertEqual(list(full.iterdir()), [full / "file"])


if __name__ == "__main__":
    unittest.main()
