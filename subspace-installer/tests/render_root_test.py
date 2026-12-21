"""runtime.py render --root (lib/render_root.py): a preview render into a directory, never onto the host."""

import hashlib
import hmac
import json
import os
from pathlib import Path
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


def keyed(text):
    """A private file's HMAC, keyed as render_root.finish derives it from SEED."""
    key = hmac.new(bytes.fromhex(SEED), b"subspace render --root private file", "sha256").digest()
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

    def preview(self, mode, root, *, seed=SEED, entry=None, umask=0o022, joined=False, tokens=None):
        """Render mode into root, under umask (by default Ubuntu's, which would leave unmoded files world-readable)."""
        config, secrets = self.fleets[mode]
        inputs = self.work / f"inputs-{mode}"
        inputs.mkdir(exist_ok=True)
        for name, value in (("fleet.json", config), ("secrets.json", secrets),
                            ("extra.json", {"tokens": tokens or sessions_test.MANAGEMENT_KEY, "cloud": {}})):
            (inputs / name).write_text(json.dumps(value))
        argv = ["--root", str(root), "--config", str(inputs / "fleet.json"), "--secrets", str(inputs / "secrets.json"),
                "--extra", str(inputs / "extra.json"), "--stargate", str(self.stargate), "--seed", seed]
        argv[:2] = [f"--root={root}"] if joined else argv[:2]
        command = entry or [sys.executable, "-B", "-c", CHILD, str(INSTALLER / "lib")]
        return subprocess.run([*command, *argv], capture_output=True, text=True, timeout=300,
                              env={**os.environ, "HOME": str(self.work)}, preexec_fn=lambda: os.umask(umask))

    def rendered(self, mode, name="out", umask=0o022):
        root = self.work / name
        result = self.preview(mode, root, umask=umask)
        self.assertEqual(result.returncode, 0, result.stderr)
        return root, json.loads((root / ".render.json").read_text())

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
        self.assertNotEqual(changed["paths"][caddy]["sha256"], renamed["paths"][caddy]["sha256"])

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
                    kind, value = ("sha256", hashlib.sha256(text.encode())) if world else ("hmac-sha256", keyed(text))
                    self.assertEqual(entry[kind], value.hexdigest(), f"{mode}: {name}")
                    self.assertEqual((root / target).read_text(), text if world else f"hmac-sha256:{entry[kind]}\n")
                self.assertEqual(manifest["paths"]["/var/lib/subspace-fleet/engine.seed"]["owner"], "root:root")
                self.assertTrue(any(path.startswith("/etc/systemd/system/" + unit) for unit in MAINTENANCE
                                    for path in manifest["paths"]))
                self.assertIn("render_firewall", manifest["actions"])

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
        code = ("moved = []\nreal = render_root.move\ndef move(*args):\n    moved.append(args)\n"
                "    if len(moved) == 3:\n        raise OSError('fixture failure')\n    real(*args)\n"
                "render_root.move = move")
        for root in (self.work / "absent", empty):
            with self.subTest(root=root):
                result = self.preview("local-api", root, entry=self.seam(code))
                self.assertIn("fixture failure", result.stderr)
                self.assertEqual(list(root.iterdir()) if root.exists() else None, [] if root == empty else None)
        self.assertEqual(sorted(path.name for path in self.work.iterdir()),
                         ["empty", "inputs-local-api", "stargate"], "no staging directory is left")
        self.assertNoSecret(self.work)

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
