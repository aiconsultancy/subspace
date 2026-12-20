"""Local Engineer admission and the install boundary that narrows or publishes it."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from engineer_install_test import enabled
import engineer_admission as admission
import engineer_grant as grant
import engineer_install
from fixture import passwd
from policy_test import example_config, officer_secrets
import people
import runtime
from runtime import Invalid

GRANT_TEXT = '{\n  "0": "root",\n  "1700": "maintainer"\n}\n'
LIB = Path(runtime.__file__).parent
INSTALLER = LIB.parent / "install.sh"


def fresh_requests(cfg):
    settings = cfg["engineer"]
    return admission.fresh(frozenset(settings["requestUsers"]) if settings else None)


def fresh_humans(cfg):
    return people.human_uids(cfg, fresh_requests(cfg))


def write_json(path, data):
    path.write_text(json.dumps(data))
    path.chmod(0o600)


class GrantTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.path = self.root / grant.FILENAME
        self.config = self.root / "fleet.json"
        self.secrets = self.root / "secrets.json"
        self.enterContext(patch.multiple(runtime, ETC=self.root, STATE=self.root))
        self.enterContext(patch.multiple(grant, PATH=self.path, OWNER=os.getuid()))
        self.enterContext(patch.object(os, "fchown"))

    def test_request_policy_names_canonical_accounts(self):
        cfg = enabled(requestUsers=["maintainer"])
        self.assertEqual(cfg["engineer"]["requestUsers"], ["maintainer"])
        pwd = admission.pwd
        with patch.object(pwd, "getpwuid", side_effect=KeyError(0)), \
                self.assertRaisesRegex(Invalid, "Cannot resolve root's passwd name"):
            fresh_requests(cfg)
        with passwd({"maintainer": 1700}), patch.object(pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=1700)), \
                self.assertRaisesRegex(Invalid, "Root's passwd name must name UID 0"):
            fresh_requests(cfg)
        with passwd({"maintainer": 1700}):
            self.assertEqual(fresh_humans(cfg), people.HumanUids(set(), {0: "root", 1700: "maintainer"}, set()))
        with passwd({"old-name": 1700, "maintainer": 1700}), self.assertRaisesRegex(Invalid, "shares its UID"):
            fresh_requests(cfg)
        with passwd({}), self.assertRaisesRegex(Invalid, "must name an existing Linux account"):
            fresh_requests(cfg)
        self.assertEqual(admission.fresh(None), {})
        for users, message in (("maintainer", "must be an array"), (["ss-service"], "cannot name fleet service users"),
                               (["bad name"], "Linux username"), ([True], "Linux username")):
            with self.subTest(users=users), self.assertRaisesRegex(Invalid, message):
                enabled(requestUsers=users)

    def test_narrow_can_run_without_the_runtime_or_a_passwd_lookup(self):
        isolated = self.root / "minimal"
        isolated.mkdir()
        for name in ("engineer_admission.py", "engineer_grant.py", "fleet_validate.py"):
            shutil.copyfile(LIB / name, isolated / name)
        runner = """
import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import engineer_admission as admission
import engineer_grant as grant
grant.PATH, grant.OWNER = Path(sys.argv[2]), os.getuid()
def unexpected(*_):
    raise AssertionError('narrowing looked up an account')
admission.pwd.getpwnam = admission.pwd.getpwuid = unexpected
sys.exit(admission.main(['narrow', sys.argv[3]]))
"""
        for content, code, expected in (
            (b'{"engineer":{"enabled":true,"requestUsers":[],"anotherTypo":true}}', 0, {0: "root"}),
            (b'{"engineer":{"enabled":true,"requestUsers":["Bad Name"]}}', 2, {0: "root"}),
            (b'{"engineer":{"enabled":"yes"}}', 2, {0: "root"}),
            (b'{"engineer":[]}', 2, {0: "root"}),
            (b'[[[' * 5000, 2, {0: "root"}), (b'{"other":' + b"1" * 5000 + b'}', 2, {0: "root"}),
            (b'\xff', 2, {0: "root"}), (b'{"engineer":{"enabled":false}}', 0, None),
        ):
            with self.subTest(code=code, prefix=content[:60]):
                self.path.write_text(GRANT_TEXT)
                self.config.write_bytes(content)
                result = subprocess.run([sys.executable, "-B", "-c", runner, isolated, self.path, self.config],
                                        capture_output=True, timeout=10)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(grant.load(self.path), expected)

    def test_publishing_checks_registered_and_overlay_service_uids(self):
        cfg = enabled(requestUsers=["maintainer"])
        identity = self.root / "identity"
        identity.mkdir()
        sites = [{"name": "fixture", "overlayUser": "overlay-node"}]
        with passwd({"maintainer": 1700, "overlay-node": 1700}):
            with self.assertRaisesRegex(Invalid, "overlayUser overlay-node shares a UID"):
                runtime.check_hosts({**cfg, "sites": sites}, fresh_requests(cfg), strict=True)
            operator = {**cfg, "sites": sites, "operators": ["maintainer"], "engineer": None}
            self.assertEqual(runtime.check_hosts(operator, fresh_requests(operator), strict=True).operators, {1700})
            (identity / "gateway").write_text("1700\n")
            with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be"):
                runtime.check_hosts(cfg, fresh_requests(cfg), strict=True)
        with passwd({"maintainer": 1700, "viewer-alias": 1700}), \
                patch.object(admission.pwd, "getpwuid", side_effect=AssertionError("dashboard only needs UIDs")):
            off = {**cfg, "operators": ["viewer-alias"], "engineer": None}
            self.assertEqual(fresh_humans(off), people.HumanUids({1700}, {}, set()))

    def test_proxy_and_loopback_gateway_are_not_requesters(self):
        cfg = enabled(requestUsers=["maintainer"])
        proxy = {"modelProxyUser": "proxy-account"}
        members = [{**cfg["members"][0], "slack": {"participants": proxy}}]
        with passwd({"maintainer": 1700, "proxy-account": 1800}):
            self.assertEqual(people.slack_model_proxy_uids({**cfg, "members": members}, ()), {1800})
            with self.assertRaisesRegex(Invalid, "modelProxyUser must be its dedicated service account"):
                people.slack_model_proxy_uids({**cfg, "members": members}, ["proxy-account"])
        with passwd({"proxy-account": 1700}):
            humans = people.HumanUids(set(), {1700: "maintainer"}, {1700})
            with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be"):
                people.check_people(humans, set())
            with self.assertRaisesRegex(Invalid, "separate from operators and fleet services"):
                runtime.web.gateway_uid({"user": "proxy-account", "port": 1}, [],
                                        people.gateway_protected(humans, set(), humans.requests))

    def test_identity_registry_is_strict_except_on_a_plan(self):
        self.assertEqual(people.fleet_service_uids(self.root, strict=True), set())
        (self.root / "slug").write_text("example-fleet\n")
        self.assertEqual(people.fleet_service_uids(self.root, strict=False), set())
        with self.assertRaisesRegex(Invalid, "identity registry is missing"):
            people.fleet_service_uids(self.root, strict=True)
        (self.root / "identity").mkdir()
        (self.root / "identity/ss-gateway").write_text("not a UID")
        with self.assertRaisesRegex(Invalid, "identity registry is unreadable"):
            people.fleet_service_uids(self.root, strict=True)

    def test_render_resolves_only_firewall_people_and_maintenance_resolves_none(self):
        cfg = enabled(requestUsers=["departed"])
        with (patch.object(admission, "fresh", side_effect=AssertionError("resolved a requester")),
              patch.object(runtime, "check_engineer_identity"), patch.object(engineer_install, "check_sudo"),
              patch.object(engineer_install, "grant_sudo"), patch.object(runtime, "render_fleet") as rendered):
            runtime.render(cfg, {})
            self.assertEqual(rendered.call_args.kwargs["firewall"], people.FirewallPeople(set(), set()))
            with patch.object(people, "firewall_uids", side_effect=AssertionError("resolved firewall people")):
                runtime.render(cfg, {}, install=False)
            self.assertIsNone(rendered.call_args.kwargs["firewall"])

    def test_publication_is_checked_and_uses_runtime_etc(self):
        config = {**example_config(), "engineer": {"enabled": True, "account": "example-engineer", "requestUsers": ["maintainer"]}}
        write_json(self.config, config)
        write_json(self.secrets, officer_secrets())
        self.path.write_bytes(b"\xff")
        self.assertEqual(admission.read(), {})
        with passwd({"maintainer": 1700}), patch.object(grant, "PATH", self.root / "listener.json"):
            runtime.main(["grant-requests"])
            self.assertEqual(self.path.read_text(), GRANT_TEXT)
            self.assertFalse(grant.PATH.exists())
            with patch.object(grant, "LIMIT", 20), self.assertRaisesRegex(Invalid, "it must fit 20 bytes"):
                runtime.main(["grant-requests"])
            self.assertEqual(self.path.read_text(), GRANT_TEXT)
            write_json(self.config, {**config, "engineer": {"enabled": False}})
            runtime.main(["grant-requests"])
            self.assertFalse(self.path.exists())
        for invalid in ({1700: "Bad Name"}, {2**32 - 1: "maintainer"}, {"1700": "maintainer"},
                        {uid: "a" * 32 for uid in range(1, 3000)}):
            with self.assertRaisesRegex(ValueError, "Malformed local request grant"):
                grant.encode(invalid)


class LifecycleTests(unittest.TestCase):
    def test_snapshot_and_real_grant_commands_across_install_failures_and_reapply(self):
        script = INSTALLER.read_text()
        start = script.index("fail_closed_request_grant() {")
        snapshot = script[start:script.index('\nif ! "$no_systemd"; then', start)]
        prepare = script[script.index('grant_options=()'):script.index('install -d -m 0755 "$app"')]
        finish = script[script.index('python3 "$app/lib/runtime.py" render'):]
        for failure, reapply in (("bootstrap", False), ("check", False), ("activation", False),
                                 ("reader", False), ("installed-reader", False), ("malformed", False),
                                 ("commission", False), ("grant", False), ("none", False), ("none", True)):
            with self.subTest(failure=failure, reapply=reapply), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                etc = root / "etc"
                etc.mkdir()
                (root / "identity").mkdir()
                source = root / "source.json"
                config = {**example_config(), "repositories": [], "usageGuard": {"enabled": False}, "screenshots": False,
                          "engineer": {"enabled": True, "account": "example-engineer", "requestUsers": ["kept", "added"]}}
                write_json(source, config)
                if failure == "malformed":
                    source.write_text("[" * 5000)
                write_json(root / "edited.json", {**config, "engineer": {**config["engineer"], "requestUsers": ["removed"]}})
                write_json(etc / "fleet.json", config)
                write_json(etc / "secrets.json", officer_secrets())
                supplied = root / "supplied/engineer"
                supplied.mkdir(mode=0o700, parents=True)
                password = supplied / "irc-password"
                password.write_text("fixture-engineer-password\n")
                password.chmod(0o600)
                path = etc / grant.FILENAME
                path.write_text(grant.encode({0: "root", 1700: "kept", 1703: "removed"}))
                (root / "pending").touch()
                helper = root / "fixture.py"
                helper.write_text(f'''import os
import runpy
import sys
from pathlib import Path
from unittest.mock import patch
sys.path[:0] = [{str(LIB)!r}, {str(Path(__file__).parent)!r}]
import engineer_grant as grant
import runtime
from fixture import passwd
etc, root, failure = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
script, command, *args = sys.argv[4:]
accounts = {{"kept": 1700, "removed": 1703}}
if "--reapply" not in args:
    accounts["added"] = 1702
with (patch.multiple(runtime, ETC=etc, STATE=root, APP=root, SESSIONS=root / "sessions"),
      patch.multiple(grant, PATH=etc / grant.FILENAME, OWNER=os.getuid()), patch.object(os, "fchown"),
      passwd(accounts), patch.object(runtime, "engineer_preflight")):
    if command == "narrow":
        if failure in ("reader", "installed-reader") and Path(script).parent != root / "lib":
            sys.exit(1)
        sys.argv = [script, command, *args]
        runpy.run_path(script, run_name="__main__")
    elif command in ("prepare", "grant-requests"):
        if command == "grant-requests" and failure == "grant":
            (root / "identity/fixture-service").write_text("1702\\n")
        runtime.main([command, *args])
    elif command == "commission" and args[-1] != "existing" and failure == "commission":
        sys.exit(8)
    elif command == "check" and failure == "check":
        sys.exit(7)
''')
                shell = f'''
here=$1 state=$2 failure=$3 app=$state etc=$state/etc runtime=$here/lib/runtime.py action=upgrade
export TMPDIR=$state
config=$state/source.json secrets=$etc/secrets.json app_secrets=$state/supplied
prune_secrets=false no_systemd=false verify_toolchains=false reapply={str(reapply).lower()} source=("" "" remote)
acquire_install_lock() {{ exec 9>"$state/install.lock"; flock 9; }}
python3() {{
    [[ $1 != -B ]] || shift
    local script=$1 command=$2
    "$PYTHON" "$state/fixture.py" "$etc" "$state" "$failure" "$@" || return
    if [[ $command == narrow ]]; then cp "$state/edited.json" "$state/source.json"; fi
}}
start_services() {{ [[ $failure != activation ]]; }}
check_secrets_directory() {{ :; }}
revoke_engineer_sudo() {{ :; }}
die() {{ exit 9; }}
'''
                (root / "lib").mkdir()
                if failure == "installed-reader":
                    shutil.copyfile(LIB / "engineer_admission.py", root / "lib/engineer_admission.py")
                register = root / "lib/fleetctl.py"
                register.write_text("#!/bin/sh\nexit 0\n")
                register.chmod(0o755)
                install_inputs = '''
[[ $failure != bootstrap ]] || exit 6
'''
                publish_inputs = '''
install -m 0600 "$scratch/fleet.json" "$etc/fleet.json"
install -m 0600 "$scratch/secrets.json" "$etc/secrets.json"
'''
                result = subprocess.run(["bash", "-euc", shell + snapshot + install_inputs + prepare + publish_inputs + finish,
                                         "fixture", LIB.parent, root, failure],
                                        env={**os.environ, "PYTHON": sys.executable}, capture_output=True, timeout=15)
                self.assertEqual(result.returncode == 0, failure == "none", result.stderr)
                expected = {0: "root", 1700: "kept"}
                if failure in ("malformed", "installed-reader"):
                    expected = {0: "root"}
                if failure == "reader":
                    expected = None
                if failure == "none" and not reapply:
                    expected[1702] = "added"
                with patch.object(grant, "OWNER", os.getuid()):
                    self.assertEqual(grant.load(path), expected, result.stderr)
                self.assertEqual(json.loads((etc / "fleet.json").read_text())["engineer"]["requestUsers"], ["kept", "added"])
                self.assertEqual((root / "pending").exists(), failure != "none")


if __name__ == "__main__":
    unittest.main()
