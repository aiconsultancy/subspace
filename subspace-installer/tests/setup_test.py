"""Offline checks that subspace-setup's generated inputs satisfy the installer.

Run with Python 3.10 or later: python3 -B subspace-installer/tests/setup_test.py
"""

import argparse
import base64
import contextlib
import fcntl
import hashlib
import io
import json
import os
import pwd
import re
import shlex
import shutil
import signal
import socket
import ssl
import stat
import subprocess
from pathlib import Path
import sys
import tarfile
import tempfile
import textwrap
import threading
import time
from types import SimpleNamespace
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import MagicMock, Mock, patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import fixture  # noqa: E402
from stargate_source_fixture import (feature, require_feature, stage_stargate, stargate_features,  # noqa: E402
                                     stargate_generation)
from install_ps1_fixture import posix_install_ps1  # noqa: E402
import fleet_records  # noqa: E402
import fleet_sections  # noqa: E402
import fleet_setup  # noqa: E402
import host_upload  # noqa: E402
import irc_accounts  # noqa: E402
import network  # noqa: E402
import roles  # noqa: E402
import runtime  # noqa: E402
from runtime import irc_officer, validate  # noqa: E402
import sessions  # noqa: E402
import setup_inputs  # noqa: E402
import setup_stubs  # noqa: E402
import stargate_source  # noqa: E402
from standard_channels import COMMAND_SUFFIX  # noqa: E402


# The real functions setup_stubs replaces while this module's tests run, for the tests of each one.
check_outbound = fleet_setup.check_outbound
agent_reader = fleet_setup.agent_reader
latest_stargate = fleet_setup.latest_stargate
require_capabilities = runtime.require_stargate_capabilities
git_stage = stargate_source.stage_stargate
real_preflight = fleet_setup.installer_inputs


def stage_fixture_source(repo, ref, directory, release=None):
    try:
        return stage_stargate(repo, ref, directory, release)
    except runtime.Invalid as error:
        raise fleet_setup.SetupError(str(error)) from None


def select(repo, ref, prior):
    return fleet_setup.resolve_stargate(fleet_setup.stargate_request(repo, ref, prior))


REAL_PRIVACY_AUDIT = host_upload.HostResults.privacy_audit  # setup_stubs replaces it for every other test.


def setUpModule():
    # Tests never reach the network (setup_stubs) nor the host: setup without private ingress removes the proxy and
    # retires the account its receipt records, never the host's; remove() runs systemctl and unlinks the proxy's
    # files itself, so it is a stub here, and nothing may reach the private network module's own command runner.
    setup_stubs.install(fleet_setup, *setup_stubs.STUBS)
    for target, attribute, value in (
            (stargate_source, "lookup_release", {"return_value": ""}),
            (fleet_setup.private_network, "ACCOUNT_RECEIPT", {"new": Path("/nonexistent/receipt")}),
            (fleet_setup.private_network, "remove", {}),
            (fleet_setup.private_network, "command",
             {"side_effect": AssertionError("a setup test ran a host command")})):
        patcher = patch.object(target, attribute, **value)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)


def fixture_plan(config, private, stargate):
    prior = runtime.installed_fleet_config(fleet_setup.FLEET_ETC / "fleet.json")
    try:
        checked = runtime.validate(config, private, installed=prior, check_files=False)
        runtime.require_stargate_capabilities(checked, runtime.stargate_features(stargate.path))
    except runtime.Invalid as error:
        raise fleet_setup.SetupError(str(error)) from None
    return runtime.plan_result(checked)


def fixture_preflight(config, private, before):
    return real_preflight(config, private, before)


def apply_irc_hook(environment, store, desired):
    """What api_up does with the checked hook settings: they replace any earlier ones, and their files are written."""
    for key in fleet_setup.API_IRC_HOOK_SETTINGS:
        environment.pop(key, None)
    environment.update(desired)
    return fleet_setup.irc_hook_files(desired, store)


class FinishedInputsTest(unittest.TestCase):
    def test_finished_inputs_re_roots_irc_files_from_the_checked_inputs(self):
        old_inputs = Path("/fixture/checked-inputs")
        new_inputs = Path("/fixture/live-inputs")
        config = {"irc": {"mode": "local", "caFile": "/etc/subspace-fleet/irc-files/caFile",
                          "compose": {"tlsCert": "/etc/subspace-fleet/irc-files/tlsCert"}}}
        prepared = SimpleNamespace(config=lambda: config, secrets=lambda: {}, extra=lambda: {"tokens": {}}, required_late=())
        checked = SimpleNamespace(prepared=prepared, config=config, inputs=old_inputs,
                                  file_paths={"caFile": str(old_inputs / "ca.pem"), "tlsCert": "/fixture/operator-cert.pem"})
        with patch.object(fleet_setup, "INPUTS", new_inputs):
            finished, _ = fleet_setup.finished_inputs(checked, {})
        self.assertEqual(finished["irc"]["caFile"], str(new_inputs / "ca.pem"))
        self.assertEqual(finished["irc"]["compose"]["tlsCert"], "/fixture/operator-cert.pem")
        self.assertEqual(checked.config["irc"]["caFile"], "/etc/subspace-fleet/irc-files/caFile")


def stop_after_prepare(_path, *, result=None, **_):
    if result is None:
        raise fleet_setup.SetupError("installed")


def plan_only(path, *, stargate, result=None, **_):
    plan = fixture_plan(json.loads(path.read_text()), json.loads(path.with_name("fleet.secrets.json").read_text()), stargate)
    if result:
        result.write_text(json.dumps(plan.wire()))


def fleet_installer(root, output=None):
    """subspace-setup's 'installer' as the fleet installer's checks, in this process, on a VM with nothing installed
    but what the test puts under root (etc, state, sessions): install.sh --dry-run runs 'runtime.py plan', and a
    real run's 'prepare' makes the same checks before it installs anything, which here it never does. Git's reading
    of public repositories and the fixture Stargate's feature checks are left out. Each run's (dry_run, quiet, plan
    text) goes to output."""
    def installer(config_path, dry_run=False, secrets_dir=None, quiet=False, *, stargate, prepare=None, result=None, **_):
        if result is None:
            if output is not None:
                output.append((dry_run, quiet, ""))
            return
        if secrets_dir is None and (beside := Path(config_path).with_name("fleet.secrets")).is_dir():
            secrets_dir = beside  # As install.sh takes the secrets directory beside the configuration.
        text = io.StringIO()
        with patch.object(runtime, "ETC", root / "etc"), patch.object(runtime, "STATE", root / "state"), \
                patch.object(runtime, "SESSIONS", root / "sessions"), patch.object(runtime, "IRC_CERTS", root / "certs"), \
                patch.object(runtime, "readable_without_credentials", return_value=True), \
                feature("usage_guard", True), \
                patch.object(runtime, "require_officer_tool_sources"), \
                feature("crew_names_free", True), contextlib.redirect_stdout(text):
            try:
                args = ["--plan-result", str(result)] if result else []
                args += ["--secrets-dir", str(secrets_dir)] if secrets_dir else []
                fixture.run_plan([*args, str(config_path), str(Path(config_path).with_name("fleet.secrets.json")), "false"])
            except runtime.Invalid as error:
                raise fleet_setup.SetupError(f"subspace-fleet: {error}") from None
        if output is not None:
            output.append((dry_run, quiet, text.getvalue()))
    return setup_stubs.patch_installer(fleet_setup, side_effect=installer)


def fake_api(api):
    """Send subspace-setup's API calls to the fixture's in-memory API."""
    return patch.object(fleet_setup, "api_call", side_effect=lambda _token, method, path, body=None: api.call(method, path, body))


def answers_for(argv):
    args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", *argv])
    with patch.object(fleet_setup.pwd, "getpwnam"):
        answers = fleet_setup.gather(args, {})
        rear, captains = fleet_setup.check_answers(answers)
    return answers, rear, captains


# A new fleet names every crew member: here the example captain's four, Claude-family first.
CREW = ["--crew-names", "Ouzel=Rigel,Deneb,Mira,Sirius"]
PRIVATE_STARGATE = "https://git.example.com/team/stargate.git"


def public_stargate(ref=runtime.STARGATE_REF, path=Path("/nonexistent")):
    return stargate_source.StagedStargate(runtime.STARGATE_REPO, ref, path)


def fixture_local_irc_tls(**_):
    tls = fleet_setup.INPUTS / "irc-tls"
    tls.mkdir(exist_ok=True)
    for name in ("cert.pem", "key.pem"):
        (tls / name).touch()


class UniverseAnswersTests(unittest.TestCase):
    def test_interactive_movies_prompts_for_officers_and_numbers_runners(self):
        args = fleet_setup.parse_args(["--operator", "operator", "--name", "Example Film", "--repositories",
                                       "https://github.com/example/project.git"])
        with tempfile.TemporaryDirectory() as root, patch.object(fleet_setup, "INPUTS", Path(root)), \
                patch.object(fleet_setup, "FLEET_ETC", Path(root)), \
                patch.object(fleet_setup.sys.stdin, "isatty", return_value=True), \
                patch.object(fleet_setup.pwd, "getpwnam"), \
                patch("builtins.input", side_effect=lambda label: "movies" if label.startswith("Fleet universe") else "") as ask:
            answers = fleet_setup.gather(args, {})
            fleet_setup.check_answers(answers)
        labels = [call.args[0] for call in ask.call_args_list]
        self.assertTrue(any(label.startswith("Director's name [Marlowe-e57527]") for label in labels))
        self.assertTrue(any(label.startswith("Actor names, comma-separated [Rowan-e57527,Vale-e57527,") for label in labels))
        self.assertFalse(any(label.startswith("Names for ") for label in labels))
        self.assertEqual(answers["crewNames"]["rowan-e57527"],
                         {"claude-1": "Claude-Runner-1", "claude-2": "Claude-Runner-2",
                          "codex-1": "Codex-Runner-1", "codex-2": "Codex-Runner-2"})
        self.assertEqual(answers["crewNames"]["vale-e57527"]["codex-1"], "Codex-Runner-3")

    def test_suggested_movie_officers_use_distinct_ids_for_different_fleets(self):
        _, director, actors = answers_for(["--name", "Example Film", "--universe", "movies"])
        _, next_director, next_actors = answers_for(["--name", "Example Sequel", "--universe", "movies"])
        self.assertTrue({director, *actors}.isdisjoint({next_director, *next_actors}))

    def test_business_suggests_leads_and_numbers_engineers(self):
        answers, head, leads = answers_for(["--name", "Example Engineering", "--universe", "business",
                                             "--repositories", "https://github.com/example/project.git"])
        self.assertTrue(head.startswith("morgan-"))
        self.assertEqual(len(leads), 4)
        self.assertEqual(answers["crewNames"][leads[0]]["claude-1"], "Claude-Engineer-1")
        self.assertEqual(answers["crewNames"][leads[1]]["codex-1"], "Codex-Engineer-3")

    def test_replacement_does_not_inherit_the_removed_teams_crew_identity(self):
        args = fleet_setup.parse_args(["--non-interactive", "--captains", "Casey", "--crew-claude", "1",
                                       "--crew-codex", "0", "--repositories", "https://github.com/example/project.git"])
        saved = {"slug": "example", "name": "Example", "universe": "business", "rearAdmiral": "Morgan",
                 "captains": ["Avery"], "crewNames": {"avery": {"claude-1": "Claude-Engineer-1"}}}
        installed = {"avery": {"claude-2": ("claude-engineer-2", "Legacy engineer")}}
        with patch.object(fleet_setup, "installed_crew", side_effect=installed.get):
            answers = fleet_setup.gather(args, saved)
        self.assertEqual(answers["crewNames"], {"casey": {"claude-1": "Claude-Engineer-3"}})

    def test_movies_skips_existing_names_and_preserves_installed_slots(self):
        args = fleet_setup.parse_args(["--non-interactive", "--universe", "movies", "--crew-claude", "2",
                                       "--crew-codex", "0", "--repositories", "https://github.com/example/project.git"])
        saved = {"slug": "example", "name": "Example", "rearAdmiral": "Claude-Runner-1",
                 "captains": ["Rowan", "Vale"], "crewNames": {"rowan": {"claude-1": "Claude-Runner-2"}}}
        installed = {"rowan": {"claude-1": ("claude-runner-2", "Claude-Runner-2")},
                     "vale": {"claude-1": ("claude-1", "Claude 1")}}
        with patch.object(fleet_setup, "installed_crew", side_effect=installed.get):
            answers = fleet_setup.gather(args, saved)
        self.assertEqual(answers["crewNames"], {"rowan": {"claude-1": "Claude-Runner-2", "claude-2": "Claude-Runner-3"},
                                               "vale": {"claude-2": "Claude-Runner-4"}})


def publish_and_drop_the_copy():
    """Publish as setup does, then remove the run's copy: from then on, a path into it fails."""
    publish = fleet_setup.setup_inputs.Staging.publish

    def publishing(staging):
        publish(staging)
        shutil.rmtree(staging.scratch)
    return patch.object(fleet_setup.setup_inputs.Staging, "publish", publishing)


def hook_of(answers):
    """The IRC hook a run plans, from its ApiMode."""
    return fleet_setup.planned_irc_hook(answers, fleet_setup.api_mode(answers))


def access(answers):
    """Isolation's (signed, listener) as a run resolves them: both from the run's one ApiMode, signed local access
    through the planned API block."""
    mode = fleet_setup.api_mode(answers)
    planned = fleet_setup.planned_api_block(answers, mode)
    signed = bool(answers.get("api")) and fleet_setup.local_signed_api({"api": planned})
    return signed, mode is not None and mode.listener


def installed_fleet():
    """The fleet configuration in the inputs, as setup passes the one it installed to summary()."""
    return fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json", {}) or {}


def inputs_snapshot(root):
    """Every file under root, with its bytes and mode."""
    return {str(path.relative_to(root)): (path.read_bytes(), stat.S_IMODE(path.stat().st_mode))
            for path in sorted(root.rglob("*")) if path.is_file()}


class StagingTests(unittest.TestCase):
    def test_key_vault_is_written_before_the_inputs_are_published(self):
        with tempfile.TemporaryDirectory() as root, patch.object(fleet_setup, "KeyVault") as vault:
            live, scratch = Path(root) / "live", Path(root) / "scratch"
            live.mkdir()
            (live / "generated-secrets.json").write_text("{}\n")
            before = inputs_snapshot(live)
            vault.return_value.get.return_value = None
            vault.return_value.set.side_effect = fleet_setup.SetupError("Key Vault refused the write.")
            staging = setup_inputs.Staging(live, scratch, publishing=True)
            self.enterContext(patch.object(fleet_setup, "INPUTS", scratch))
            store = fleet_setup.Secrets("example", "vault", defer=True)
            value = store.password("ergo-history")
            vault.return_value.set.assert_not_called()
            # Key Vault refuses: the run stops before publishing, and the live inputs are as they were.
            with self.assertRaisesRegex(fleet_setup.SetupError, "Key Vault refused"):
                store.flush()
            self.assertEqual(inputs_snapshot(live), before)
            # Key Vault takes it, then the publish is refused: the next run reads the value back from Key Vault.
            vault.return_value.set.side_effect = None
            store.pending = {"subspace-example-ergo-history": value}
            store.flush()
            vault.return_value.set.assert_called_with("subspace-example-ergo-history", value)
            (live / "fleet.json").write_text("{}\n")
            with self.assertRaises(setup_inputs.Changed):
                staging.publish()
            vault.return_value.get.side_effect = lambda name: value if name == "subspace-example-ergo-history" else None
            with patch.object(fleet_setup, "INPUTS", live):
                self.assertEqual(fleet_setup.Secrets("example", "vault", defer=True).password("ergo-history"), value)

    def test_links_in_the_inputs_are_refused_before_anything_is_copied(self):
        with tempfile.TemporaryDirectory() as root:
            live, elsewhere = Path(root) / "live", Path(root) / "elsewhere"
            live.mkdir()
            elsewhere.mkdir()
            (live / "fleet.secrets").symlink_to(elsewhere)
            with self.assertRaisesRegex(setup_inputs.Refused, f"{live / 'fleet.secrets'} is a symbolic link"):
                setup_inputs.Staging(live, Path(root) / "scratch", publishing=True)
            self.assertFalse((Path(root) / "scratch").exists())
            # Through setup, before anything is read or written (subspace-setup reports it as it does its own errors).
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", str(live), "--dry-run"])
            with patch.object(fleet_setup, "INPUTS", live), patch.object(fleet_setup, "configure") as configure, \
                    self.assertRaisesRegex(setup_inputs.Refused, "is a symbolic link"):
                fleet_setup.staged_configure(args)
            configure.assert_not_called()

    def test_refused_host_inputs_still_close_the_receipt(self):
        with tempfile.TemporaryDirectory() as root:
            live, upload = Path(root) / "live", Path(root) / "upload"
            live.mkdir()
            upload.mkdir(mode=0o700)
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", str(live)])
            refused = setup_inputs.Refused("The fleet inputs cannot be inside the upload.")
            with patch.object(fleet_setup, "INPUTS", live), patch.object(fleet_setup, "configure") as configure, \
                    patch.object(fleet_setup, "SECRET_OWNER", os.getuid()), \
                    patch.object(setup_inputs, "INHERITED_LOCK", 8), \
                    patch.dict(os.environ, {"SUBSPACE_SETUP_UPLOAD": str(upload)}), \
                    patch.object(host_upload, "HostInputs", side_effect=refused), \
                    self.assertRaisesRegex(setup_inputs.Refused, "inside the upload"):
                fleet_setup.staged_configure(args)
            configure.assert_not_called()
            self.assertEqual((upload / host_upload.RECEIPT).read_text(), f"{host_upload.NO_LOCKDOWN}\n")

    def test_a_publish_cut_short_changes_nothing_and_the_next_run_clears_what_it_left(self):
        for first in (False, True):
            with self.subTest(first_run=first), tempfile.TemporaryDirectory() as root:
                live, scratch = Path(root) / "fleet", Path(root) / "scratch"
                if not first:
                    live.mkdir()
                staging = setup_inputs.Staging(live, scratch, publishing=True)
                (scratch / "irc-tls").mkdir(parents=True, mode=0o700)
                for name in ("cert.pem", "key.pem"):
                    (scratch / "irc-tls" / name).write_text(name)
                copy = shutil.copy2

                def interrupted(source, target, **options):
                    if source.endswith("key.pem"):
                        raise KeyboardInterrupt
                    return copy(source, target, **options)
                copytree = shutil.copytree
                # copytree calls itself, positionally, for each folder inside.
                with patch.object(setup_inputs.shutil, "copytree", side_effect=lambda source, target, *_, **__:
                                  copytree(source, target, copy_function=interrupted)), \
                        self.assertRaises(KeyboardInterrupt):
                    staging.publish()
                # Killed while preparing: the live inputs are as they were; what it prepared is in setup's area.
                area = setup_inputs.area(live)
                self.assertEqual(live.exists(), not first)
                self.assertFalse((live / "irc-tls").exists())
                self.assertTrue((area / setup_inputs.AREA_MARKER).is_file())
                # A dry run leaves the area (it publishes nothing); the next real run clears it and publishes.
                setup_inputs.Staging(live, Path(root) / "dry", publishing=False)
                self.assertTrue(area.exists())
                staging = setup_inputs.Staging(live, Path(root) / "again", publishing=True)
                self.assertFalse(area.exists())
                shutil.copytree(scratch, Path(root) / "again", dirs_exist_ok=True)
                staging.publish()
                self.assertEqual(sorted(path.name for path in (live / "irc-tls").iterdir()), ["cert.pem", "key.pem"])
                self.assertEqual(stat.S_IMODE((live / "irc-tls").stat().st_mode), 0o700)
                self.assertFalse(area.exists())

    def test_a_folder_that_is_not_setups_is_never_cleared(self):
        with tempfile.TemporaryDirectory() as root:
            live = Path(root) / "fleet"
            live.mkdir()
            setup_inputs.area(live).mkdir()
            (setup_inputs.area(live) / "backup").write_text("the operator's\n")
            with self.assertRaisesRegex(setup_inputs.Refused, "is not subspace-setup's"):
                setup_inputs.Staging(live, Path(root) / "scratch", publishing=True)
            self.assertTrue((setup_inputs.area(live) / "backup").is_file())
            # The inputs' root itself may not be a link either.
            (Path(root) / "elsewhere").mkdir()
            linked = Path(root) / "linked"
            linked.symlink_to(Path(root) / "elsewhere")
            with self.assertRaisesRegex(setup_inputs.Refused, f"{linked} is a symbolic link"):
                setup_inputs.Staging(linked, Path(root) / "scratch", publishing=False)
            # Only an absent root is absent inputs: a file in its place is refused, never read as none.
            plain = Path(root) / "plain"
            plain.write_text("not a folder\n")
            with self.assertRaisesRegex(setup_inputs.Refused, f"{plain} is not a folder"):
                setup_inputs.tree(plain)
            self.assertEqual(setup_inputs.tree(Path(root) / "absent"), ({}, {}))

    def test_a_first_runs_inputs_are_published_as_one_new_folder(self):
        with tempfile.TemporaryDirectory() as root:
            live, scratch = Path(root) / "fleet", Path(root) / "scratch"
            staging = setup_inputs.Staging(live, scratch, publishing=True)
            (scratch / "fleet.secrets").mkdir(parents=True, mode=0o700)
            scratch.chmod(0o700)
            (scratch / "answers.json").write_text("{}\n")
            (scratch / "fleet.secrets" / "token").write_text("token\n")
            staging.publish()
            self.assertEqual(setup_inputs.tree(live), setup_inputs.tree(scratch))
            self.assertEqual([path.name for path in Path(root).iterdir() if path.name.startswith(".")], [])

    def test_a_change_found_at_the_last_look_leaves_every_live_file_untouched(self):
        with tempfile.TemporaryDirectory() as root:
            live, scratch = Path(root) / "live", Path(root) / "scratch"
            live.mkdir()
            for name in ("answers.json", "fleet.json", "old.json"):
                (live / name).write_text("old\n")
            staging = setup_inputs.Staging(live, scratch, publishing=True)
            (scratch / "answers.json").write_text("new\n")
            (scratch / "fleet.json").write_text("new\n")
            (scratch / "old.json").unlink()
            (scratch / "new.json").write_text("new\n")
            before = setup_inputs.Staging.require_unchanged
            looks = []

            def looking(staging):
                looks.append(staging)
                if len(looks) == 2:
                    # Everything is prepared: an operator saves a file just before the last look.
                    (live / "fleet.json").write_text("edited\n")
                return before(staging)
            with patch.object(setup_inputs.Staging, "require_unchanged", looking), \
                    self.assertRaisesRegex(setup_inputs.Changed, "refuses rather than overwrites"):
                staging.publish()
            self.assertEqual({path.name: path.read_text() for path in live.iterdir()},
                             {"answers.json": "old\n", "fleet.json": "edited\n", "old.json": "old\n"})

    def test_the_guard_follows_setups_own_writes_and_refuses_any_other_change(self):
        with tempfile.TemporaryDirectory() as root:
            live = Path(root)
            (live / "fleet.secrets").mkdir()
            (live / "fleet.json").write_text("{}\n")
            guard = setup_inputs.Guard(live, fleet_setup.INSTALL_INPUTS, setup_inputs.tree(live))
            # Through setup's reader and writer: its own writes are followed, unwatched files ignored.
            with patch.object(fleet_setup, "GUARD", guard):
                self.assertEqual(fleet_setup.read_json(live / "fleet.json"), {})
                fleet_setup.write_json(live / "fleet.json", {"setup": True})
                fleet_setup.write_json(live / "fleet.secrets.json", {})
                fleet_setup.write_private(live / "fleet.secrets" / runtime.ENROLMENT_TOKEN, "token\n")
                (live / "answers.json").write_text("not watched\n")
                guard.check()
                # A hand edit: refused when setup reads or replaces it, and before the install.
                (live / "fleet.json").write_text('{"by": "hand"}\n')
                for use in (lambda: fleet_setup.read_json(live / "fleet.json"),
                            lambda: fleet_setup.write_json(live / "fleet.json", {})):
                    with self.assertRaisesRegex(setup_inputs.Changed, "fleet.json changed after setup checked"):
                        use()
                self.assertEqual((live / "fleet.json").read_text(), '{"by": "hand"}\n')
            (live / "fleet.json").write_text('{"setup": true}\n')
            guard.wrote(live / "fleet.json")
            (live / "fleet.secrets" / "added").write_text("by hand\n")
            with self.assertRaisesRegex(setup_inputs.Changed, "added changed after setup checked"):
                guard.check()

    def test_a_run_publishes_only_its_own_changes_and_none_over_an_edit_made_meanwhile(self):
        with tempfile.TemporaryDirectory() as root:
            live, scratch = Path(root) / "live", Path(root) / "scratch"
            (live / "fleet.secrets").mkdir(parents=True)
            (live / "fleet.json").write_text("{}\n")
            (live / "answers.json").write_text('{"name": "Old"}\n')
            staging = setup_inputs.Staging(live, scratch, publishing=True)
            (scratch / "answers.json").write_text('{"name": "New"}\n')
            (scratch / "fleet.secrets" / "token").write_text("token\n")
            (scratch / "fleet.secrets" / "token").chmod(0o600)
            # An operator edits fleet.json while setup runs: nothing of this run's is published.
            (live / "fleet.json").write_text('{"edited": true}\n')
            with self.assertRaisesRegex(setup_inputs.Changed, "changed while setup ran"):
                staging.publish()
            self.assertEqual((live / "answers.json").read_text(), '{"name": "Old"}\n')
            self.assertFalse((live / "fleet.secrets" / "token").exists())
            (live / "fleet.json").write_text("{}\n")
            staging.publish()
            self.assertEqual((live / "answers.json").read_text(), '{"name": "New"}\n')
            self.assertEqual(stat.S_IMODE((live / "fleet.secrets" / "token").stat().st_mode), 0o600)
            self.assertEqual((live / "fleet.json").read_text(), "{}\n")

    def test_edit_opens_an_input_under_setups_own_lock(self):
        with tempfile.TemporaryDirectory() as root:
            inputs, lock = Path(root) / "fleet", Path(root) / "run" / "subspace-setup.lock"
            inputs.mkdir()
            lock.parent.mkdir()
            edited = []

            def editor(*command, **_):
                # The editor runs while setup's lock, made 0600 from nothing, is held.
                edited.append((command, stat.S_IMODE(lock.stat().st_mode), lock in setup_inputs.HELD))
            with patch.object(fleet_setup, "INPUTS", inputs), patch.object(fleet_setup, "SETUP_LOCK", lock), \
                    setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.dict(fleet_setup.os.environ, {"EDITOR": "fixture-editor --wait"}), \
                    setup_stubs.host_commands(fleet_setup, side_effect=editor):
                fleet_setup.main(["edit"])
                fleet_setup.main(["edit", "fleet.secrets/token"])
                with self.assertRaisesRegex(fleet_setup.SetupError, "opens a file in"):
                    fleet_setup.main(["edit", "../elsewhere"])
            self.assertEqual(edited, [
                (("fixture-editor", "--wait", inputs / "fleet.json"), 0o600, True),
                (("fixture-editor", "--wait", inputs / "fleet.secrets/token"), 0o600, True)])
            self.assertFalse(setup_inputs.HELD)

    def test_one_setup_runs_at_a_time_under_a_lock_only_its_account_holds(self):
        said, held = [], threading.Event()
        path = fleet_setup.SETUP_LOCK
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
        self.addCleanup(os.close, descriptor)
        fcntl.flock(descriptor, fcntl.LOCK_EX)

        def other():
            with setup_inputs.lock(path, lambda: said.append("waiting")):
                held.set()
        thread = threading.Thread(target=other)
        thread.start()
        self.assertFalse(held.wait(0.5))
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        thread.join(5)
        self.assertTrue(held.is_set())
        self.assertEqual(said, ["waiting"])
        self.assertFalse(setup_inputs.HELD)
        # Created 0600 whatever the umask; one another account made is refused, naming it.
        os.chmod(path, 0o644)
        with setup_inputs.lock(path, None):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        with patch.object(setup_inputs.os, "getuid", return_value=os.getuid() + 1), \
                patch.object(setup_inputs, "protected_parents", return_value=True), \
                self.assertRaisesRegex(setup_inputs.Refused, f"lock {path} belongs to another account"):
            with setup_inputs.lock(path, None):
                pass
        # A dry run as another user changes nothing and takes no lock.
        with patch.object(fleet_setup.os, "geteuid", return_value=1000):
            self.assertIsInstance(fleet_setup.setup_lock(), contextlib.nullcontext)


class GuidedEngineerPreflightTest(unittest.TestCase):
    def test_waits_for_the_installer_then_keeps_its_fresh_grant(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        directory = root / "sudoers.d"
        directory.mkdir(mode=0o755)
        rule = directory / "ss-fleet-engineer"
        state = root / "state"
        identity = state / "identity/ss-fleet-engineer"
        identity.parent.mkdir(parents=True)
        identity.write_text("990\n")
        lock_path = root / "installer.lock"
        account = SimpleNamespace(pw_uid=999, pw_dir=str(state / "engineer"))
        waiting, plans, errors = threading.Event(), [], []

        def installer(*args, **kwargs):
            with lock_path.open("a") as lock:
                # The read-only plan must not inherit the installer lock.
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                plans.append(True)

        def preflight():
            try:
                with setup_inputs.lock(root / "setup.lock", lambda: None):
                    config = {"engineer": {"enabled": True}}
                    fleet_setup.guard_engineer_grant()
                    fleet_setup.installer_plan(config, {}, None)
            except BaseException as error:
                errors.append(error)

        with patch.object(fleet_setup, "INSTALLER_LOCK", lock_path), patch.object(runtime, "STATE", state), \
             patch.object(fleet_setup, "INPUTS", root / "inputs"), \
             patch.object(fleet_setup, "say", side_effect=lambda text: waiting.set() if "waiting for the fleet installer" in text else None), \
             patch.object(fleet_setup, "installer_plan", side_effect=installer), \
             patch.object(runtime.engineer_install, "SUDOERS_D", directory), \
             patch.object(runtime.installer_io, "ROOT_DIRECTORY", root), \
             patch.multiple(runtime.installer_io, ROOT_UID=os.getuid(), ROOT_GID=os.getgid()), \
             patch.object(runtime.pwd, "getpwnam", return_value=account) as lookup:
            with lock_path.open("w") as other_installer:
                fcntl.flock(other_installer, fcntl.LOCK_EX)
                worker = threading.Thread(target=preflight, daemon=True)
                worker.start()
                try:
                    self.assertTrue(waiting.wait(3))
                    lookup.assert_not_called()
                    identity.write_text("999\n")
                    rule.write_text(runtime.engineer_install.SUDO_RULE)
                    rule.chmod(0o440)
                finally:
                    fcntl.flock(other_installer, fcntl.LOCK_UN)
                    worker.join(3)
            self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(plans, [True])
        self.assertEqual(rule.read_text(), runtime.engineer_install.SUDO_RULE)


class UsageGuardAnswersTests(unittest.TestCase):
    def test_mockup_choices_persist_and_tunnel_restores_the_default_origin(self):
        selected = fleet_setup.parse_args([
            "--non-interactive", "--operator", "operator", "--name", "Example Fleet",
            "--rear-admiral", "Atlas", "--captains", "Ouzel", *CREW, "--preview-url",
            "http://previews.example.com:8080/", "--no-impeccable",
        ])
        rerun = fleet_setup.parse_args(["--non-interactive", "--operator", "operator"])
        loopback = fleet_setup.parse_args([
            "--non-interactive", "--operator", "operator", "--preview-url", "tunnel",
            "--no-mockup-previews", "--impeccable",
        ])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            saved = fleet_setup.gather(selected, {})
            self.assertEqual(saved["mockupPreviews"]["url"], "http://previews.example.com:8080")
            self.assertFalse(saved["impeccable"])
            self.assertEqual(fleet_setup.gather(rerun, saved)["mockupPreviews"], saved["mockupPreviews"])
            changed = fleet_setup.gather(loopback, saved)
        self.assertEqual(changed["mockupPreviews"], {"url": None, "enabled": False})
        self.assertTrue(changed["impeccable"])

    def test_preview_origin_refuses_credentials_query_fragment_and_paths(self):
        for origin in ("https://user:pass@previews.example.com", "http://previews.example.com?viewer=1",
                       "http://previews.example.com#visit", "http://previews.example.com/p/site",
                       "ftp://previews.example.com", "http://previews.example.com:65536"):
            with self.subTest(origin=origin), self.assertRaisesRegex(ValueError, r"[Pp]review URL"):
                fleet_setup.mockups.origin(origin)

    def test_an_incompatible_pin_without_a_local_api_is_refused_before_saving(self):
        with tempfile.TemporaryDirectory() as root:
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", root, "--operator", "operator",
                                           "--name", "Example Fleet", "--rear-admiral", "Atlas",
                                           "--captains", "Ouzel", "--no-api", "--stargate-ref", "a" * 40])
            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls), \
                    patch.object(runtime, "require_stargate_capabilities",
                                 side_effect=runtime.Invalid("Usage guard requires a newer Stargate")) as check, \
                    setup_stubs.host_commands(fleet_setup) as run, setup_stubs.patch_installer(fleet_setup, side_effect=plan_only), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "requires a newer Stargate"):
                fleet_setup.setup(args)
            self.assertEqual(check.call_args.args[0]["stargate"]["ref"], "a" * 40)
            run.assert_not_called()
            self.assertEqual(list(Path(root).iterdir()), [])

    def refused_preflight(self, *extra, saved=None):
        """Run setup to a refused preflight; returns what it did (ingress, run, api_up, remove) and the inputs."""
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        if saved is not None:
            (Path(root.name) / "answers.json").write_text(json.dumps(saved))
        before = inputs_snapshot(Path(root.name))
        args = fleet_setup.parse_args(["--non-interactive", "--inputs", root.name, "--operator", "operator",
                                       "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                                       *CREW, "--stargate-ref", "a" * 40, *extra])
        ingress = MagicMock()
        refused = fleet_setup.SetupError("Site sessions: this VM does not have the address 10.20.0.6.")
        self.said = []
        with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                patch.object(fleet_setup, "say", side_effect=self.said.append), \
                patch.object(fleet_setup, "configure_decision_outcome_dms"), \
                patch.object(stargate_source, "stage_stargate", setup_stubs.staged_checkout()), \
                patch.object(fleet_setup, "planned_private_ingress", return_value=ingress), \
                patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls), \
                patch.object(fleet_setup.private_network, "remove") as remove, \
                patch.object(fleet_setup, "installer_inputs", side_effect=refused) as preflight, \
                setup_stubs.host_commands(fleet_setup) as run, patch.object(fleet_setup, "api_up") as api, \
                self.assertRaisesRegex(fleet_setup.SetupError, "Site sessions"):
            fleet_setup.setup(args)
        preflight.assert_called_once()
        run.assert_not_called()
        api.assert_not_called()
        # Every saved file is as it was, and nothing was added.
        self.assertEqual(inputs_snapshot(Path(root.name)), before)
        return ingress, remove, Path(root.name)

    def test_a_refused_run_keeps_no_certificate_and_prints_no_fingerprint(self):
        # Remote IRC with certificates and no operator: the certificates a refused run made, and so their
        # fingerprints, are not kept (the inputs are as they were), and none is printed for an operator to bind.
        self.refused_preflight("--irc", "remote", "--irc-host", "irc.example.com", "--no-api")
        self.assertFalse(any("SHA-256" in line or "CERT ADD" in line for line in self.said), self.said)

    def test_a_run_prints_the_fingerprints_of_the_certificates_it_keeps(self):
        with tempfile.TemporaryDirectory() as root:
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", root, "--operator", "operator",
                                           "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                                           *CREW, "--stargate-ref", "a" * 40, "--no-api", "--irc", "remote",
                                           "--irc-host", "irc.example.com"])
            said = []
            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(fleet_setup, "say", side_effect=said.append), \
                    patch.object(fleet_setup, "configure_decision_outcome_dms"), \
                    patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                    patch.object(fleet_setup, "installer_inputs", side_effect=fixture_preflight), \
                    setup_stubs.host_commands(fleet_setup), \
                    patch.object(runtime, "provision_selected_accounts"), \
                    setup_stubs.patch_installer(fleet_setup, side_effect=stop_after_prepare), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "installed"):
                fleet_setup.setup(args)
            for person in ("atlas", "ouzel"):
                kept = Path(root) / "fleet.secrets" / person / runtime.IRC_CLIENT_PEM
                fingerprint = runtime.irc_fingerprint(kept.read_text(), str(kept))
                self.assertIn(f"  {person}: SHA-256 {fingerprint}", said)

    def test_after_publishing_a_managed_shared_irc_run_binds_the_live_certificates(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as files:
            password = Path(files) / "operator-password"
            password.write_text("fixture-operator-password\n")
            password.chmod(0o600)
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", root, "--operator", "operator",
                                           "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                                           *CREW, "--stargate-ref", "a" * 40, "--no-api", "--irc", "remote",
                                           "--irc-host", "irc.example.com", "--managed-shared-irc",
                                           "--irc-operator", "ircop", "--irc-operator-password-file", str(password)])
            said = []
            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(fleet_setup, "SECRET_OWNER", os.getuid()), \
                    patch.object(fleet_setup, "say", side_effect=said.append), \
                    patch.object(fleet_setup, "configure_decision_outcome_dms"), \
                    patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                    patch.object(fleet_setup, "installer_inputs", side_effect=fixture_preflight), \
                    setup_stubs.host_commands(fleet_setup), \
                    patch.object(runtime, "provision_selected_accounts"), \
                    patch.object(fleet_setup, "check_certificates", side_effect=lambda *a, **_: [
                        self.assertEqual(path.read_bytes(), (Path(root) / "fleet.secrets" / path.name.removesuffix(".pem")
                                                            / runtime.IRC_CLIENT_PEM).read_bytes())
                        for path, _fingerprint in a[2].values()]) as check, publish_and_drop_the_copy(), \
                    setup_stubs.patch_installer(fleet_setup, side_effect=stop_after_prepare), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "installed"):
                fleet_setup.setup(args)
            bound = check.call_args.args[2]
            self.assertTrue(check.call_args.kwargs["register"])
            for person in ("atlas", "ouzel"):
                path, fingerprint = bound[person]
                self.assertEqual(path.parent.name, "irc-certs")
                self.assertEqual(path.name, f"{person}.pem")
                saved = Path(root) / "fleet.secrets" / person / runtime.IRC_CLIENT_PEM
                self.assertEqual(fingerprint, runtime.irc_fingerprint(saved.read_text(), str(saved)))
            # The server is managed: setup binds the certificates itself and prints no operator lines.
            self.assertFalse(any("CERT ADD" in line for line in said), said)

    def test_a_refused_preflight_leaves_private_ingress_running(self):
        # A new fleet on a private network is set up for pairing, whose owner needs a real address.
        ingress, remove, _ = self.refused_preflight(
            "--private-network", "fleet.example.com,eth0,10.20.1.4,10.21.0.0/24", "--admin-email", "aubrey@example.com")
        ingress.quiesce.assert_not_called()
        remove.assert_not_called()

    def test_a_refused_preflight_leaves_private_ingress_it_was_asked_to_remove(self):
        choice = "fleet.example.com,eth0,10.20.1.4,10.21.0.0/24"
        _, remove, inputs = self.refused_preflight("--private-network", "off", saved={"privateNetwork": choice})
        remove.assert_not_called()
        # Until ingress is off, the saved answers say it is on, as it still is.
        self.assertEqual(json.loads((inputs / "answers.json").read_text())["privateNetwork"], choice)

    def test_without_ingress_or_an_api_the_sites_are_checked_before_the_isolation(self):
        self.refused_preflight("--no-api")

    def test_a_refused_run_leaves_installed_ingress_recorded_and_says_how_to_remove_it(self):
        # Turning ingress off together with an answer it cannot keep: refused, the saved answers still say on, as
        # the ingress still is, and the next plain rerun says how to remove it.
        choice = "fleet.example.com,eth0,10.20.1.4,10.21.0.0/24"
        saved = {"privateNetwork": choice, "api": True, "irc": "local", "lockdown": True}
        _, _, inputs = self.refused_preflight("--private-network", "off", "--no-api", saved=saved)
        self.assertEqual(json.loads((inputs / "answers.json").read_text()), saved)
        with tempfile.TemporaryDirectory() as folder:
            unit = Path(folder) / "subspace-private-network.service"
            unit.write_text("[Unit]\n")
            with patch.object(fleet_setup.private_network, "UNIT", unit), self.assertRaisesRegex(
                    fleet_setup.SetupError, "Private ingress is still installed on this VM: pass --private-network "
                    "off to remove it."):
                fleet_setup.planned_private_ingress(fleet_setup.private_network.Network.parse(choice),
                                                    {"api": False, "irc": "local", "lockdown": True,
                                                     "agentDispatch": False, "allowPorts": []})

    def test_private_ingress_without_an_api_is_refused_before_anything_changes(self):
        with tempfile.TemporaryDirectory() as root:
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", root, "--operator", "operator",
                                           "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                                           *CREW, "--stargate-ref", "a" * 40, "--no-api",
                                           "--private-network", "fleet.example.com,eth0,10.20.1.4,10.21.0.0/24"])
            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    setup_stubs.host_commands(fleet_setup) as run, \
                    self.assertRaisesRegex(fleet_setup.SetupError, "--private-network requires an API"):
                fleet_setup.setup(args)
            run.assert_not_called()
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_the_plan_and_the_install_give_a_stargate_site_the_same_fleet_api(self):
        stargate_site = {"name": "fleet-api", "hosts": ["fleet.example.com"], "address": "10.20.0.6",
                         "upstream": "stargate", "certificate": "fleet.crt", "key": "fleet.key",
                         "allow": ["10.20.1.5/32"]}
        for choice, files, expected in ((["--stargate-api", "on"], {"src/api/v1/server.ts"}, True),
                                        ([], {"src/observability/dashboard/api/v1/server.ts"}, True),
                                        ([], {"src/main.ts"}, False)):
            with self.subTest(choice=choice, files=files), tempfile.TemporaryDirectory() as root:
                (Path(root) / "fleet.json").write_text(json.dumps({"sites": [stargate_site]}))
                args = fleet_setup.parse_args(["--non-interactive", "--inputs", root, "--operator", "operator",
                                               "--name", "Example Fleet", "--rear-admiral", "Atlas",
                                               "--captains", "Ouzel", *CREW, "--stargate-ref", "a" * 40, "--no-api",
                                               *choice])
                planned = []
                with patch.object(fleet_setup.pwd, "getpwnam"), \
                        setup_stubs.effective_uid(fleet_setup, 0), \
                        patch.object(fleet_setup, "say"), \
                        patch.object(fleet_setup, "configure_decision_outcome_dms"), \
                        patch.object(stargate_source, "stage_stargate", setup_stubs.staged_checkout(files)), \
                        patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                        patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls), \
                        patch.object(fleet_setup, "irc_source", return_value="b" * 40), \
                        patch.object(fleet_setup, "installer_inputs",
                                     side_effect=lambda config, private, before: planned.append(config)
                                     or fixture_preflight(config, private, before)), \
                        setup_stubs.patch_installer(fleet_setup, side_effect=stop_after_prepare), \
                        setup_stubs.host_commands(fleet_setup), patch.object(runtime, "provision_selected_accounts"), \
                        self.assertRaisesRegex(fleet_setup.SetupError, "installed" if expected else "names stargate"):
                    fleet_setup.setup(args)
                installed = json.loads((Path(root) / "fleet.json").read_text())
                if not expected:
                    self.assertNotIn("stargate", installed)
                    continue
                self.assertEqual(planned[0]["sites"], [stargate_site])
                for config in (planned[0], installed):
                    self.assertEqual(bool(config.get("stargate", {}).get("api")), expected)
    def test_stale_officer_pin_is_refused_before_local_registration(self):
        with tempfile.TemporaryDirectory() as root:
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", root, "--operator", "operator",
                                           "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                                           *CREW, "--stargate-ref", "a" * 40])
            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(runtime, "require_stargate_capabilities",
                                 side_effect=lambda cfg, source: runtime.require_officer_tool_sources(cfg, source)), \
                    patch.object(fleet_setup, "api_up") as api, patch.object(fleet_setup, "register_own") as register, \
                    patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls), \
                    setup_stubs.host_commands(fleet_setup), setup_stubs.patch_installer(fleet_setup, side_effect=plan_only), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "lacks scripts/officer-files.ts"):
                fleet_setup.setup(args)
            api.assert_not_called()
            register.assert_not_called()
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_stale_teams_file_pin_is_refused_before_guided_install(self):
        with tempfile.TemporaryDirectory() as root:
            config = Path(root) / "fleet.json"
            config.write_text(json.dumps({"stakeholders": {"teams": {
                "botClientId": "11111111-2222-4333-8444-555555555555",
                "tenantId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
                "users": ["99999999-8888-4777-8666-555555555555"],
                "attachmentFileHosts": ["contoso-my.sharepoint.com"],
            }}}))
            args = fleet_setup.parse_args(["--non-interactive", "--inputs", root, "--operator", "operator",
                                           "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                                           *CREW, "--no-api", "--no-mockup-previews", "--stargate-ref", "a" * 40])
            before = config.read_bytes()
            stage = setup_stubs.staged_checkout({"scripts/officer-tools-contract.json"})
            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(runtime, "require_stargate_capabilities",
                                 side_effect=lambda cfg, source: runtime.require_officer_tool_sources(cfg, source)), \
                    patch.object(stargate_source, "stage_stargate", stage), \
                    patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls), \
                    setup_stubs.host_commands(fleet_setup), setup_stubs.patch_installer(fleet_setup, side_effect=plan_only) as install, \
                    self.assertRaisesRegex(fleet_setup.SetupError, "incompatible officer tool interfaces"):
                fleet_setup.setup(args)
            self.assertIsNotNone(install.call_args.kwargs["prepare"])
            self.assertEqual(config.read_bytes(), before)
            self.assertEqual(list(Path(root).iterdir()), [config])

    def test_default_custom_and_off_options(self):
        with tempfile.TemporaryDirectory() as root, patch.object(fleet_setup, "INPUTS", Path(root)):
            defaults = fleet_setup.usage_guard_answers(fleet_setup.parse_args([]), {})
            self.assertEqual(defaults, {"enabled": True, "claude": {"warning": 20, "cutoff": 10},
                                        "codex": {"warning": 20, "cutoff": 10}})
            args = fleet_setup.parse_args(["--usage-guard-warning", "35", "--usage-guard-cutoff", "codex=15",
                                           "--no-usage-guard"])
            off = fleet_setup.usage_guard_answers(args, {})
            self.assertEqual(off, {"enabled": False, "claude": {"warning": 35, "cutoff": 10},
                                   "codex": {"warning": 35, "cutoff": 15}})
            (Path(root) / "fleet.json").write_text(json.dumps({"usageGuard": off}))
            on = fleet_setup.usage_guard_answers(fleet_setup.parse_args(["--usage-guard"]), {})
            self.assertEqual(on, {**off, "enabled": True})
            self.assertIn("Codex 35% warning / 15% cutoff", runtime.usage_guard_line(on, {"account": "atlas"}))

    def test_cli_overrides_can_repair_a_saved_partial_policy(self):
        with tempfile.TemporaryDirectory() as root, patch.object(fleet_setup, "INPUTS", Path(root)):
            (Path(root) / "fleet.json").write_text(json.dumps({"usageGuard": {"claude": {"cutoff": 22}}}))
            with self.assertRaisesRegex(fleet_setup.SetupError, "must be lower"):
                fleet_setup.usage_guard_answers(fleet_setup.parse_args([]), {})
            args = fleet_setup.parse_args(["--usage-guard-warning", "claude=25"])
            limits = fleet_setup.usage_guard_answers(args, {})
            self.assertEqual(limits["claude"], {"warning": 25, "cutoff": 22})
            self.assertEqual(limits["codex"], {"warning": 20, "cutoff": 10})

    def test_bad_provider_range_and_order_are_rejected(self):
        with tempfile.TemporaryDirectory() as root, patch.object(fleet_setup, "INPUTS", Path(root)):
            for argument, value, message in (
                ("--usage-guard-warning", "other=30", "expects"),
                ("--usage-guard-warning", "100", "expects"),
                ("--usage-guard-cutoff", "claude=20", "must be lower"),
            ):
                args = fleet_setup.parse_args([argument, value])
                with self.subTest(value=value), self.assertRaisesRegex(fleet_setup.SetupError, message):
                    fleet_setup.usage_guard_answers(args, {})


class StargateRepositoryTests(setup_stubs.OfflineStargateTest):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.inputs = self.root / "inputs"
        self.inputs.mkdir()
        self.installed = self.root / "etc"
        self.installed.mkdir()
        self.enterContext(patch.object(fleet_setup, "INPUTS", self.inputs))
        self.enterContext(patch.object(fleet_setup, "FLEET_ETC", self.installed))
        self.enterContext(patch.object(runtime, "APP", self.root / "app"))
        self.enterContext(patch.object(fleet_setup.pwd, "getpwnam"))
        self.enterContext(patch.object(fleet_setup, "say"))
        self.latest = self.enterContext(patch.object(fleet_setup, "latest_stargate", return_value=("v0.60.0", "b" * 40)))
        self.argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--inputs",
                     str(self.inputs), "--rear-admiral", "Atlas", "--captains", "Ouzel", *CREW, "--no-api", "--dry-run"]

    def test_public_repo_is_the_default_and_still_selects_latest(self):
        answers = fleet_setup.gather(fleet_setup.parse_args(self.argv), {})
        self.assertEqual(answers["stargateRequest"], stargate_source.StargateRequest(runtime.STARGATE_REPO, None))
        self.assertEqual(answers["stargate"], {"repo": runtime.STARGATE_REPO, "ref": "latest"})
        self.latest.assert_not_called()
        self.assertEqual(select(None, None, answers["stargate"]).release, "v0.60.0")

    def test_resolved_public_release_tracks_latest_until_explicitly_pinned(self):
        saved = {"stargate": {"repo": runtime.STARGATE_REPO, "ref": "latest"}}
        args = fleet_setup.parse_args(self.argv)
        self.assertEqual(fleet_setup.gather(args, saved)["stargate"], saved["stargate"])
        prior = {"repo": runtime.STARGATE_REPO, "resolvedRef": "a" * 40}
        (self.installed / "fleet.json").write_text(json.dumps({"stargate": prior}))
        answers = fleet_setup.gather(args, saved)
        self.assertEqual(answers["stargate"], saved["stargate"])
        self.assertEqual(fleet_setup.resolve_stargate(answers["stargateRequest"]).ref, "b" * 40)
        pinned = fleet_setup.parse_args([*self.argv, "--stargate-ref", "c" * 40])
        self.assertEqual(fleet_setup.gather(pinned, saved)["stargate"]["ref"], "c" * 40)
        self.latest.assert_called_once()

    def test_private_repo_reaches_fetch_and_plan_and_fetch_failure_has_no_fallback(self):
        ref = "a" * 40
        args = fleet_setup.parse_args([*self.argv, "--stargate-repo", PRIVATE_STARGATE, "--stargate-ref", ref])
        for fail in (True, False):
            with self.subTest(fail=fail):
                def git(*args, **_):
                    subcommand = args[1]
                    if subcommand == "fetch":
                        self.assertEqual(args[-2:], (PRIVATE_STARGATE, ref))
                        if fail:
                            raise subprocess.CalledProcessError(1, args)
                        return ""
                    if subcommand == "rev-parse":
                        return ref
                    if subcommand == "ls-tree":
                        self.assertEqual(args[-4:], ("ls-tree", "-r", "--name-only", ref))
                        return "src/api/v1/server.ts\n"
                    if subcommand == "init":
                        (args[0] / ".git").mkdir()
                    if subcommand == "checkout":
                        server = args[0] / "src/api/v1/server.ts"
                        server.parent.mkdir(parents=True)
                        server.touch()
                        (args[0] / "src/main.ts").touch()
                    return ""

                planned = []

                def installer(path, **_):
                    planned.append(json.loads(path.read_text())["stargate"])
                    plan_only(path, **_)

                with patch.object(stargate_source, "stage_stargate", git_stage), \
                        patch.object(stargate_source, "git", side_effect=git) as commands, \
                        patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                        patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls), \
                        setup_stubs.patch_installer(fleet_setup, side_effect=installer):
                    if fail:
                        with self.assertRaisesRegex(fleet_setup.SetupError,
                                                    r"Could not fetch Stargate .* from https://git\.example\.com/"):
                            fleet_setup.setup(args)
                        self.assertEqual(planned, [])
                    else:
                        fleet_setup.setup(args)
                        self.assertEqual(planned, [{"repo": PRIVATE_STARGATE, "ref": ref, "api": {"port": 8484}}])
                self.assertEqual(sum("fetch" in call.args for call in commands.call_args_list), 1)
                self.assertEqual(list(self.inputs.iterdir()), [])
        self.latest.assert_not_called()

    def test_rerun_keeps_the_installed_private_pair_not_an_old_public_pin(self):
        source = {"repo": PRIVATE_STARGATE, "ref": "c" * 40}
        saved = {"stargateRef": "a" * 40}
        (self.installed / "fleet.json").write_text(json.dumps({"stargate": source}))
        answers = fleet_setup.gather(fleet_setup.parse_args(self.argv), saved)
        self.assertEqual(answers["stargate"], source)
        self.latest.assert_not_called()

    def test_rerun_keeps_the_inputs_pair_without_an_installed_copy(self):
        source = {"repo": PRIVATE_STARGATE, "ref": "c" * 40}
        (self.inputs / "fleet.json").write_text(json.dumps({"stargate": source}))
        self.assertEqual(fleet_setup.gather(fleet_setup.parse_args(self.argv), {})["stargate"], source)

    def test_switching_repositories_discards_the_old_pin_unless_given_a_new_one(self):
        source = {"repo": PRIVATE_STARGATE, "ref": "c" * 40}
        (self.installed / "fleet.json").write_text(json.dumps({"stargate": source}))
        public = fleet_setup.parse_args([*self.argv, "--stargate-repo", runtime.STARGATE_REPO])
        self.assertEqual(fleet_setup.gather(public, {})["stargate"], {"repo": runtime.STARGATE_REPO, "ref": "latest"})
        another = "https://other.example.com/team/stargate.git"
        private = fleet_setup.parse_args([*self.argv, "--stargate-repo", another, "--stargate-ref", "d" * 40])
        self.assertEqual(fleet_setup.gather(private, {})["stargate"], {"repo": another, "ref": "d" * 40})

    def test_rerun_keeps_an_installed_public_pin_after_a_manual_switch(self):
        (self.installed / "fleet.json").write_text(json.dumps({"stargate": {"ref": "d" * 40}}))
        answers = fleet_setup.gather(fleet_setup.parse_args(self.argv),
                                     {"stargate": {"repo": PRIVATE_STARGATE, "ref": "c" * 40}})
        self.assertEqual(answers["stargate"], {"repo": fleet_sections.STARGATE_REPO, "ref": "d" * 40})
        self.latest.assert_not_called()

    def test_migrates_the_legacy_public_pin_without_an_installed_definition(self):
        answers = fleet_setup.gather(fleet_setup.parse_args(self.argv), {"stargateRef": "c" * 40})
        self.assertEqual(answers["stargate"], public_stargate("c" * 40).pin())
        self.assertNotIn("stargateRef", answers)

    def test_removing_the_installed_source_does_not_restore_an_old_private_pair(self):
        (self.installed / "fleet.json").write_text(json.dumps({"slug": "example-fleet"}))
        saved = {"stargate": {"repo": PRIVATE_STARGATE, "ref": "c" * 40}}
        answers = fleet_setup.gather(fleet_setup.parse_args(self.argv), saved)
        self.assertEqual(answers["stargate"], {"repo": runtime.STARGATE_REPO, "ref": "latest"})

    def test_public_url_variants_share_the_installed_pin_and_allow_explicit_latest(self):
        source = {"repo": fleet_sections.STARGATE_REPO, "ref": "d" * 40}
        (self.installed / "fleet.json").write_text(json.dumps({"stargate": source}))
        for repo in ("https://github.com/aiconsultancy/stargate", "HTTPS://GITHUB.COM/aiconsultancy/stargate.git/"):
            with self.subTest(repo=repo):
                self.assertTrue(fleet_sections.is_public_stargate(repo))
                args = [*self.argv, "--stargate-repo", repo]
                self.assertEqual(fleet_setup.gather(fleet_setup.parse_args(args), {})["stargate"], source)
                latest = fleet_setup.parse_args([*args, "--stargate-ref", "latest"])
                self.assertEqual(fleet_setup.gather(latest, {})["stargate"], {**source, "ref": "latest"})

    def test_private_url_host_and_scheme_case_do_not_reset_the_pin(self):
        prior = {"repo": PRIVATE_STARGATE, "ref": "c" * 40}
        source = select("HTTPS://GIT.EXAMPLE.COM/team/stargate.git", None, prior)
        self.assertEqual(source.pin(), prior)
        self.assertIsNot(source, prior)

    def test_repository_flag_label_is_only_used_for_the_flag(self):
        invalid = {"repo": "ssh://git.example.com/team/stargate.git", "ref": "c" * 40}
        with self.assertRaisesRegex(fleet_setup.SetupError, r"Invalid Stargate source Git URL"):
            select(None, None, invalid)
        with self.assertRaisesRegex(fleet_setup.SetupError, r"Invalid --stargate-repo Git URL"):
            select(invalid["repo"], None, {})

    def test_explicit_repository_can_replace_an_invalid_prior_repository_without_inheriting_its_pin(self):
        prior = {"repo": "ssh://git.example.com/team/stargate.git", "ref": "c" * 40}
        source = select(runtime.STARGATE_REPO, None, prior)
        self.assertEqual(source, stargate_source.StargateSelection(runtime.STARGATE_REPO, "b" * 40, "v0.60.0"))
        with self.assertRaisesRegex(fleet_setup.SetupError, "requires --stargate-ref <full SHA>"):
            select(PRIVATE_STARGATE, None, prior)
        self.assertEqual(select(PRIVATE_STARGATE, "b" * 40, prior).pin(),
                         {"repo": PRIVATE_STARGATE, "ref": "b" * 40})

    def test_bad_explicit_pin_uses_the_runtime_validation_error(self):
        pin = {"repo": runtime.STARGATE_REPO, "ref": "main"}
        with self.assertRaisesRegex(runtime.Invalid, r"Invalid stargate\.ref"):
            runtime.stargate_source(pin, runtime.STARGATE_REF, "Stargate source")
        with self.assertRaisesRegex(fleet_setup.SetupError, "Invalid --stargate-ref"):
            select(None, pin["ref"], {})

    def test_custom_public_pin_is_checked_even_with_the_fleet_api_off(self):
        args = fleet_setup.parse_args([*self.argv, "--stargate-api", "off", "--stargate-ref", "a" * 40])
        with patch.object(stargate_source, "stage_stargate", git_stage), \
                patch.object(stargate_source, "git",
                             side_effect=["", subprocess.CalledProcessError(1, "git")]) as git, \
                self.assertRaisesRegex(fleet_setup.SetupError, r"Could not fetch Stargate .* Open outbound HTTPS"):
            fleet_setup.setup(args)
        self.assertIn("fetch", git.call_args.args)
        self.assertEqual(git.call_args.args[-2:], (fleet_sections.STARGATE_REPO, "a" * 40))

    def test_custom_source_requires_a_pin_and_refuses_credentials_in_its_url(self):
        for extra in ([], ["--stargate-ref", "latest"]):
            args = fleet_setup.parse_args([*self.argv, "--stargate-repo", PRIVATE_STARGATE, *extra])
            with self.assertRaisesRegex(fleet_setup.SetupError, "requires --stargate-ref <full SHA>"):
                fleet_setup.gather(args, {"stargateRef": "a" * 40})
        args = fleet_setup.parse_args([*self.argv, "--stargate-repo", "https://user:fixture@git.example.com/stargate.git"])
        with self.assertRaisesRegex(fleet_setup.SetupError, "Invalid --stargate-repo Git URL") as error:
            fleet_setup.gather(args, {})
        self.assertNotIn("user:fixture", str(error.exception))
        self.latest.assert_not_called()


class SetupInputsTests(setup_stubs.OfflineStargateTest):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        fleet_setup.INPUTS = Path(self.directory.name)

    def tearDown(self):
        self.directory.cleanup()

    def test_remote_grants_survive_only_for_the_same_irc_and_administrator(self):
        args = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"]
        answers, members, _, _, _ = self.generate(args)
        answers.update(irc="remote", ircHost="irc.example.com", ircPort=6697, ircAuth="certificate")

        def rebuild(**changes):
            return fleet_setup.fleet_config({**answers, **changes}, members, "a" * 40, public_stargate().pin(), hook={})

        config = rebuild()
        config["irc"]["allowedAccounts"].append("second")
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        self.assertIn("second", rebuild()["irc"]["allowedAccounts"])
        for change in ({"ircHost": "new.example.com"}, {"ircPort": 7000}, {"admin": "replacement"},
                       {"ircAuth": "password"}, {"ircCa": "/new-ca"}):
            self.assertNotIn("second", rebuild(**change)["irc"]["allowedAccounts"])

    def test_setup_preserves_subspace_permissions_on_rebuild(self):
        installed_path = fleet_setup.INPUTS / "installed"
        installed_path.mkdir()
        self.enterContext(patch.object(fleet_setup, "FLEET_ETC", installed_path))
        api = {"url": "https://subspace.example.com", "enrolment": True}
        args = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"]
        answers, members, config, _, _ = self.generate(args, api)
        answers.update(irc="remote", ircHost="irc.example.test", ircPort=6697)
        config["irc"].pop("allowedAccounts")
        config["irc"]["permissionSource"] = "subspace"
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        rebuilt = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), api, hook={})
        self.assertEqual(rebuilt["irc"]["permissionSource"], "subspace")
        self.assertNotIn("allowedAccounts", rebuilt["irc"])
        with self.assertRaisesRegex(fleet_setup.SetupError, "permission source explicitly"):
            fleet_setup.fleet_config({**answers, "irc": "local"}, members, "a" * 40, public_stargate().pin(), hook={})
        teams_route = {"projectChatAccess": {"routes": [{"conversation": "enrolled-conversation"}]}}
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {
            **config, "stakeholders": {"teams": {"users": ["legacy-user"]}}})
        fleet_setup.write_json(installed_path / "fleet.json", {**config, "stakeholders": {"teams": teams_route}})
        rebuilt = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), api, hook={})
        self.assertEqual(rebuilt["irc"]["permissionSource"], "subspace")
        self.assertNotIn("allowedAccounts", rebuilt["irc"])
        self.assertEqual(rebuilt["stakeholders"]["teams"], teams_route)
        edited = {"projectChatAccess": {"routes": [{"conversation": "updated-conversation"}]}}
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {**config, "stakeholders": {"teams": edited}})
        rebuilt = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), api, hook={})
        self.assertEqual(rebuilt["stakeholders"]["teams"], edited)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {**config, "stakeholders": {"teams": None}})
        rebuilt = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), api, hook={})
        self.assertNotIn("teams", rebuilt["stakeholders"])
        fleet_setup.write_json(installed_path / "fleet.json", {**config, "irc": {"allowedAccounts": ["operator"]}})
        rebuilt = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), api, hook={})
        self.assertNotIn("permissionSource", rebuilt["irc"])

    def test_monitoring_reuses_private_credentials_for_an_installed_watch(self):
        watch = {"source": {"type": "sentry", "tokenEnv": "STARGATE_MONITOR_SENTRY"}}
        values = {"STARGATE_MONITOR_SENTRY": "fixture-token"}
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.secrets.json", {"incidentMonitoringEnv": values})
        self.assertEqual(fleet_setup.monitoring_credentials({}, [watch]), values)
        self.assertEqual(fleet_setup.monitoring_credentials({}, []), {})

    def generate(self, argv, api_block=None, stargate_api=False):
        answers, rear, captains = answers_for(argv)
        store = fleet_setup.Secrets(answers["slug"], None)
        members = fleet_setup.roster(answers, rear, captains)
        local = answers["irc"] == "local"
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate("b" * 40).pin(), api_block, stargate_api,
                                          hook=hook_of(answers))
        token = "header.payload.signature" if api_block else ""
        secrets = fleet_setup.fleet_secrets(store, members, answers["admin"], token, local,
                                            certificates=answers.get("ircAuth") == "certificate")
        return answers, members, config, secrets, store

    def test_local_api_irc_hook_has_separate_persistent_files_and_keeps_operator_settings(self):
        args = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"]
        answers, _, _ = answers_for(args)
        store = fleet_setup.Secrets(answers["slug"], None)
        environment = fleet_setup.api_mode(answers).environment
        volumes = apply_irc_hook(environment, store, fleet_setup.desired_irc_hook(answers, environment))
        self.assertEqual(environment["IRC_AUTH_SERVERS"], "127.0.0.1:6667,127.0.0.1:6697")
        self.assertEqual(environment["IRC_AUTH_ORGANISATION"], f"dev:{answers['organisation']}")
        self.assertEqual(len(volumes), 2)
        directory = fleet_setup.INPUTS / "api-irc-auth"
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        token = (directory / "hook-token").read_text()
        self.assertNotEqual(token, (directory / "credential-secret").read_text())
        api_env = fleet_setup.INPUTS / "api.env"
        api_env.write_text("".join(f"{k}={v}\n" for k, v in environment.items()))
        _, _, config, _, _ = self.generate(args)
        self.assertEqual(config["irc"]["compose"]["localApiIrcHook"], str(directory / "hook-token"))
        self.assertEqual(apply_irc_hook(environment, store, fleet_setup.desired_irc_hook(answers, environment)), volumes)
        self.assertEqual((directory / "hook-token").read_text(), token)
        api_env.write_text(api_env.read_text().replace(
            "IRC_AUTH_SERVERS=127.0.0.1:6667,127.0.0.1:6697",
            "IRC_AUTH_SERVERS=irc.example.com:6697"))
        configured = fleet_setup.api_mode(answers).environment
        self.assertEqual(apply_irc_hook(configured, store, fleet_setup.desired_irc_hook(answers, configured)), volumes)
        self.assertEqual(configured["IRC_AUTH_SERVERS"], "irc.example.com:6697")
        remote = {**answers, "irc": "remote"}
        self.assertEqual(apply_irc_hook(configured, store, fleet_setup.desired_irc_hook(remote, configured)), volumes)
        self.assertEqual(configured["IRC_AUTH_SERVERS"], "irc.example.com:6697")
        unchanged = environment.copy()
        self.assertEqual(apply_irc_hook(unchanged, store, fleet_setup.desired_irc_hook(remote, unchanged)), [])
        self.assertNotIn("IRC_AUTH_SERVERS", unchanged)
        inline = configured.copy()
        inline.pop("IRC_CREDENTIAL_SECRET_FILE")
        inline["IRC_CREDENTIAL_SECRET"] = "a" * 48
        self.assertEqual(apply_irc_hook(inline, store, fleet_setup.desired_irc_hook(answers, inline)), volumes[1:])
        self.assertNotIn("IRC_CREDENTIAL_SECRET_FILE", inline)
        api_env.write_text(api_env.read_text().replace(
            f"IRC_AUTH_HOOK_TOKEN_FILE={fleet_setup.API_IRC_MOUNT}/hook-token",
            "IRC_AUTH_HOOK_TOKEN_FILE=/example/operator-hook"))
        partial_override = fleet_setup.api_mode(answers).environment
        self.assertEqual(apply_irc_hook(partial_override, store, fleet_setup.desired_irc_hook(answers, partial_override)), volumes[:1])
        self.assertEqual(partial_override["IRC_AUTH_HOOK_TOKEN_FILE"], "/example/operator-hook")
        api_env.write_text("IRC_AUTH_HOOK_TOKEN_FILE=/example/operator-hook\n")
        operator_env = fleet_setup.api_mode(answers).environment
        self.assertEqual(apply_irc_hook(operator_env, store, fleet_setup.desired_irc_hook(answers, operator_env)), [])
        self.assertEqual(operator_env["IRC_AUTH_HOOK_TOKEN_FILE"], "/example/operator-hook")

    def test_switching_from_development_to_sso_removes_the_hook_before_finalisation(self):
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                "--irc-auth", "password", "--no-agent-dispatch", "--stargate-api", "off"]
        root = Path(self.directory.name)
        for provider in ("workos", "entra"):
            with self.subTest(provider=provider):
                # The operator disables development sign-in but the last run's managed hook settings remain.
                answers, rear, captains = answers_for(argv)
                store = fleet_setup.Secrets(answers["slug"], None)
                development = dict(fleet_setup.DEV_AUTH)
                hook = fleet_setup.desired_irc_hook(answers, development)
                apply_irc_hook(development, store, hook)
                members = fleet_setup.roster(answers, rear, captains)
                previous = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook=hook)
                self.assertIn("localApiIrcHook", previous["irc"]["compose"])
                fleet_setup.write_fleet(fleet_setup.INPUTS / "fleet.json", previous)
                development.update(AUTH_PROVIDERS=provider, ENABLE_DEV_AUTH="false")
                (fleet_setup.INPUTS / "api.env").write_text("".join(f"{key}={value}\n" for key, value in development.items()))
                with setup_stubs.patch_installer(fleet_setup, side_effect=plan_only) as install, patch.object(fleet_setup.pwd, "getpwnam"), \
                        setup_stubs.effective_uid(fleet_setup, 0), setup_stubs.host_commands(fleet_setup), \
                        patch.object(fleet_setup, "replace_tree"), patch.object(fleet_setup, "compose"), \
                        patch.object(fleet_setup, "API_DIR", root / "api"), \
                        patch.object(fleet_setup, "irc_source", return_value="a" * 40), \
                        patch.object(fleet_setup, "history_database"), patch.object(runtime, "provision_selected_accounts"):
                    fleet_setup.setup(fleet_setup.parse_args(argv))
                self.assertEqual(sum("late" in call.kwargs for call in install.call_args_list), 1)
                installed = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
                self.assertNotIn("localApiIrcHook", installed["irc"]["compose"])
                self.assertNotIn("IRC_AUTH_HOOK_TOKEN_FILE", (fleet_setup.INPUTS / "api.env").read_text())

    def test_local_fleet_validates_with_api_and_demo_channels(self):
        api = {"url": "http://127.0.0.1:3000", "initiatives": ["00000000-0000-4000-8000-000000000001"]}
        answers, members, config, secrets, _ = self.generate(
            ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel, Vireo",
             "--admin", "admiral", "--demo"], api_block=api)
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual(answers["slug"], "example-fleet")
        # A new fleet's officers have plain names: each one's ID is its IRC account, API name and Stargate ID.
        self.assertEqual(config["officerNames"], "plain")
        self.assertEqual([m["account"] for m in members], ["atlas", "ouzel", "vireo"])
        # Crew have no IRC accounts; without repositories they have no worktrees either.
        self.assertEqual(set(secrets["ircPasswords"]), {"admiral"})
        self.assertEqual(config["crew"], {"claude": {"count": 2, "model": "claude-opus-5-6"},
                                          "codex": {"count": 2, "model": "gpt-6.2-sol"}})
        self.assertEqual(config["repositories"], [])
        # Setup names no channels: the installer makes the standard set, with a separate command channel.
        self.assertNotIn("starbaseChannel", config["irc"])
        self.assertNotIn("commandChannel", config["irc"])
        command = f"#example-fleet-{COMMAND_SUFFIX}"
        self.assertEqual(cfg["irc"]["starbaseChannel"], "#example-fleet-starbase")
        self.assertEqual(cfg["irc"]["commandChannel"], command)
        # Starbase and fleet command keep the fleet's name; a ship channel is named after its captain.
        standard = ["#example-fleet-starbase", command, "#ouzel", "#vireo"]
        self.assertEqual(cfg["irc"]["channels"], standard)
        self.assertEqual(fleet_setup.fleet_channels(answers, members), standard)
        rear = irc_officer(cfg, stargate_features(cfg), cfg["members"][0], {"account": "atlas", "backend": {"directory": "/w"}})
        self.assertEqual(rear["channels"], standard)
        self.assertEqual(rear["access"]["humanWakeChannels"], [{"channel": "#example-fleet-starbase", "replies": "all"}])
        self.assertIn("#aurora-lark", config["irc"]["compose"]["channels"])
        self.assertIn("admiral", secrets["ircPasswords"])
        self.assertEqual(cfg["operators"], ["operator"])
        self.assertEqual(len(set(secrets["ircPasswords"].values())), len(secrets["ircPasswords"]))

    def test_shared_irc_fleet_validates_without_human_passwords(self):
        answers, _, config, secrets, store = self.generate(
            ["--name", "Fleet One", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--admin", "admiral",
             "--no-demo", "--irc", "remote", "--irc-host", "irc.example.ts.net", "--irc-auth", "password",
             "--crew-claude", "1", "--crew-codex", "0"])
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual(cfg["irc"]["mode"], "remote")
        self.assertEqual((cfg["irc"]["host"], cfg["irc"]["port"], cfg["irc"]["tls"]), ("irc.example.ts.net", 6697, True))
        # The shared server seeds officers' accounts with passwords, so setup keeps password sign-in explicitly.
        self.assertEqual(cfg["irc"]["auth"], "password")
        self.assertNotIn("admiral", secrets["ircPasswords"])
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        bundle = fleet_setup.irc_bundle(answers, members, store)
        self.assertEqual({row["name"] for row in bundle["accounts"]}, {"atlas", "ouzel"})
        self.assertEqual({row["name"] for row in bundle["accounts"]}, set(secrets["ircPasswords"]))
        self.assertEqual([row["name"] for row in bundle["channels"]],
                         ["#fleet-one-starbase", f"#fleet-one-{COMMAND_SUFFIX}", "#ouzel"])
        self.assertEqual(cfg["irc"]["channels"], [row["name"] for row in bundle["channels"]])
        self.assertIn("dispatch", bundle["channels"][1]["topic"])
        self.assertEqual(bundle["humans"], ["admiral"])
        self.assertEqual(bundle["rearAdmiral"], "atlas")

    def test_a_case_only_irc_host_change_keeps_the_managed_connection_and_audit(self):
        flags = ["--non-interactive", "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                 "--operator", "operator", "--irc", "remote", "--irc-auth", "password", "--no-api"]
        saved, members, config, _, _ = self.generate([*flags, "--irc-host", "irc.example.com", "--managed-shared-irc"])
        saved.update(ircHost="Irc.Example.Com", fleetAudit=True)
        config["irc"]["host"] = "IRC.Example.COM"
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        answers = fleet_setup.gather(fleet_setup.parse_args([*flags, "--irc-host", "iRC.example.COM"]), saved)
        self.assertTrue(answers["managedSharedIrc"])
        self.assertTrue(answers["fleetAudit"])
        rendered = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(rendered["irc"]["host"], "irc.example.com")
        moved = fleet_setup.gather(fleet_setup.parse_args([*flags, "--irc-port", "6698"]), saved)
        self.assertNotIn("managedSharedIrc", moved)

    def test_the_sizing_counts_the_api_setup_runs_on_this_vm_whatever_its_sign_in(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"]
        local = runtime.memory.reserve(api_here=True, irc_here=True)
        # With development sign-in setup writes the API's block, and without it (WorkOS or Entra) none: either way
        # the API runs here, and the engines leave it its room.
        for block in ({"url": "http://127.0.0.1:3000", "initiatives": []}, None):
            with self.subTest(block=block):
                _, _, config, secrets, _ = self.generate(base, api_block=block)
                self.assertEqual(config["memory"], {"localApi": True})
                cfg = validate(config, secrets, check_files=False)
                self.assertEqual(runtime.memory_plan(cfg, 16036)["reserve"], local)
        # A hosted API, or none: nothing runs here for it.
        for flags in (["--api-url", "https://subspace.example.com"], ["--no-api"]):
            with self.subTest(flags=flags):
                _, _, config, secrets, _ = self.generate([*base, *flags])
                self.assertNotIn("memory", config)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {"memory": {"localApi": True, "swap": "4G"}})
        _, _, config, _, _ = self.generate([*base, "--no-api"])
        self.assertEqual(config["memory"], {"swap": "4G"})

    def test_the_local_demo_api_is_a_site_of_the_fleets_web_server(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel,Vireo", "--no-demo"]
        answers, members, config, secrets, _ = self.generate(base)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {
            **config, "sites": [{"name": "local-demo-api", "hosts": ["old.example.com"]}, {"name": "kept"}]})
        demo = fleet_setup.fleet_config({**answers, "localDemo": True}, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(demo["sites"], [{"name": "kept"}, fleet_setup.LOCAL_DEMO_SITE])
        [site] = validate({**demo, "sites": [fleet_setup.LOCAL_DEMO_SITE]}, secrets, check_files=False)["sites"]
        self.assertEqual((site["address"], site["port"], site["upstream"], site["target"]),
                         ("127.0.0.1", 18444, "api", 3000))
        self.assertEqual(fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook={})["sites"],
                         [{"name": "local-demo-api", "hosts": ["old.example.com"]}, {"name": "kept"}])
        isolation = {"operator": "operator", "api": True, "agentDispatch": False, "metadataUsers": []}
        for sites, expected in (([], False), ([{"upstream": "agentsview"}], False), ([site], True)):
            with self.subTest(sites=sites):
                api_site = runtime.web.UPSTREAMS["api"] in runtime.web.services(sites)
                rules = fleet_setup.isolation_args(isolation, [], access(isolation), api_site=api_site)
                self.assertEqual("3000:ss-fleet-web" in rules, expected)

    def test_a_fresh_local_demo_dry_run_plans_its_certificate_and_names_the_missing_account(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel,Vireo", "--no-demo"]
        answers, members, _, _, _ = self.generate(base)
        config = fleet_setup.fleet_config({**answers, "localDemo": True}, members, "a" * 40, public_stargate().pin(), hook={})
        # Nothing exists yet: the dry run checks a planned copy of the secrets directory with the certificate.
        source = fleet_setup.INPUTS / "fleet.secrets"
        shutil.rmtree(source, ignore_errors=True)
        with tempfile.TemporaryDirectory() as scratch:
            planned = fleet_setup.planned_secrets(config, Path(scratch))
            sites = planned / runtime.web.SECRETS
            self.assertEqual(sorted(path.name for path in sites.iterdir()), sorted(fleet_setup.LOCAL_DEMO_API_TLS))
            self.assertEqual(stat.S_IMODE((sites / "local-demo-api.key").stat().st_mode), 0o600)
            [site] = runtime.web.config([fleet_setup.LOCAL_DEMO_SITE], {"subspace-api": 3000},
                                                 {3000: "the subspace-api service's"})
            files = runtime.web.site_files([site], planned, Path(scratch) / "installed")
            runtime.web.check_files([site], files)
        self.assertFalse(source.exists())
        # The real run creates the overlay account before its preflight; a dry run on a fresh VM reports it.
        with patch.object(runtime.people.pwd, "getpwnam", side_effect=KeyError), \
                self.assertRaisesRegex(runtime.Invalid, "overlayUser subspace-local-network is not a Linux account"):
            runtime.people.overlay_uids(runtime.people.overlay_users([site]), runtime.people.Accounts())
        with patch.object(fleet_setup.pwd, "getpwnam", side_effect=KeyError), patch.object(fleet_setup, "run") as run:
            fleet_setup.local_demo_network_user()
        self.assertEqual(run.call_args.args[:2], ("useradd", "--system"))
        self.assertEqual(run.call_args.args[-1], fleet_setup.LOCAL_DEMO_NETWORK_USER)

    def test_a_refused_preflight_does_not_create_the_local_demo_overlay_account(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        events = []
        args = fleet_setup.parse_args(["--local-demo", "--non-interactive", "--operator", "operator",
                                       "--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                                       *CREW, "--inputs", str(root / "inputs"), "--stargate-ref", "a" * 40])

        def lookup(name):
            if name == fleet_setup.LOCAL_DEMO_NETWORK_USER and not events:
                raise KeyError(name)
            return SimpleNamespace(pw_uid=999)

        def run(*command, **_):
            self.assertEqual((command[0], command[-1]), ("useradd", fleet_setup.LOCAL_DEMO_NETWORK_USER))
            events.append("account")

        def preflight(*_):
            self.assertEqual(events, [])
            events.append("prepare")
            raise fleet_setup.SetupError("stop at preflight")

        with patch.object(fleet_setup, "INPUTS", root / "inputs"), patch.object(fleet_setup.pwd, "getpwnam", side_effect=lookup), \
             patch.object(fleet_setup, "local_demo_api_tls"), patch.object(fleet_setup, "local_irc_tls"), \
             patch.object(fleet_setup, "say"), setup_stubs.host_commands(fleet_setup, side_effect=run), \
             patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
             patch.object(fleet_setup, "installer_inputs", side_effect=preflight), \
             self.assertRaisesRegex(fleet_setup.SetupError, "stop at preflight"):
            fleet_setup.prepare_configuration(args, None, fleet_setup.Scratch(root), None)
        self.assertEqual(events, ["prepare"])

    def test_local_demo_api_and_irc_share_one_private_root_and_migrate(self):
        secrets_dir = fleet_setup.INPUTS / "fleet.secrets"
        sites = secrets_dir / runtime.web.SECRETS
        irc = fleet_setup.INPUTS / "irc-tls"

        # Pre-populate old separate self-signed certificates (pre-shared-root install).
        sites.mkdir(parents=True, mode=0o700)
        fleet_setup.run(
            "openssl", "req", "-new", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-days", "3650", "-subj", "/CN=Old demo api", "-addext", "subjectAltName=DNS:api.subspace.test",
            "-addext", "basicConstraints=critical,CA:FALSE",
            "-keyout", sites / "local-demo-api.key", "-out", sites / "local-demo-api.crt", capture=True)
        fleet_setup.local_irc_tls(leaf=True)
        old_api = (sites / "local-demo-api.crt").read_text()
        old_irc = (irc / "cert.pem").read_text()

        # Re-running migrates both leaves onto one private root CA with leaf + root chains.
        fleet_setup.local_demo_api_tls(sites)
        fleet_setup.local_irc_tls(leaf=True, ca_dir=secrets_dir)
        ca_cert = secrets_dir / fleet_setup.LOCAL_DEMO_CA[0]
        ca_key = secrets_dir / fleet_setup.LOCAL_DEMO_CA[1]
        self.assertEqual(stat.S_IMODE(ca_cert.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(ca_key.stat().st_mode), 0o600)
        ca_text = fleet_setup.run("openssl", "x509", "-in", ca_cert, "-noout", "-text", capture=True)
        self.assertIn("CA:TRUE", ca_text)
        self.assertIn("Certificate Sign", ca_text)
        self.assertIn("prime256v1", ca_text)

        ca_pem = ca_cert.read_text()
        migrated_api = (sites / "local-demo-api.crt").read_text()
        migrated_irc = (irc / "cert.pem").read_text()
        self.assertNotEqual(migrated_api, old_api)
        self.assertNotEqual(migrated_irc, old_irc)
        self.assertIn(ca_pem, migrated_api)
        self.assertIn(ca_pem, migrated_irc)
        self.assertGreaterEqual(migrated_api.count("-----BEGIN CERTIFICATE-----"), 2)
        self.assertGreaterEqual(migrated_irc.count("-----BEGIN CERTIFICATE-----"), 2)

        for cert_path, flag, target in (
            (sites / "local-demo-api.crt", "-verify_hostname", "api.subspace.test"),
            (irc / "cert.pem", "-verify_ip", "127.0.0.1"),
        ):
            fleet_setup.run("openssl", "verify", "-CAfile", ca_cert, flag, target, cert_path, capture=True)
            leaf_text = fleet_setup.run("openssl", "x509", "-in", cert_path, "-noout", "-text", capture=True)
            self.assertIn("CA:FALSE", leaf_text)
            self.assertIn("TLS Web Server Authentication", leaf_text)

        # Re-running again is idempotent: root CA and both leaves are preserved.
        fleet_setup.local_demo_api_tls(sites)
        fleet_setup.local_irc_tls(leaf=True, ca_dir=secrets_dir)
        self.assertEqual(ca_cert.read_text(), ca_pem)
        self.assertEqual((sites / "local-demo-api.crt").read_text(), migrated_api)
        self.assertEqual((irc / "cert.pem").read_text(), migrated_irc)

        # Interrupted migration (new cert left with an old/mismatched key) is repaired on the next run.
        (sites / "local-demo-api.key").write_text((irc / "key.pem").read_text())
        self.assertFalse(fleet_setup.key_matches_cert(sites / "local-demo-api.crt", sites / "local-demo-api.key"))
        fleet_setup.local_demo_api_tls(sites)
        self.assertTrue(fleet_setup.key_matches_cert(sites / "local-demo-api.crt", sites / "local-demo-api.key"))
        fleet_setup.run("openssl", "verify", "-CAfile", ca_cert, "-verify_hostname", "api.subspace.test",
                        sites / "local-demo-api.crt", capture=True)

        # Leaves expiring within 30 days are renewed on the next run.
        fleet_setup.issue_local_demo_leaf(
            ca_cert, ca_key, irc / "cert.pem", irc / "key.pem", "/CN=127.0.0.1", "IP:127.0.0.1", days=10)
        short_irc = (irc / "cert.pem").read_text()
        fleet_setup.local_irc_tls(leaf=True, ca_dir=secrets_dir)
        self.assertNotEqual((irc / "cert.pem").read_text(), short_irc)
        self.assertTrue(fleet_setup.cert_chains_to_ca(irc / "cert.pem", irc / "key.pem", ca_cert))

        # A mismatched CA key triggers CA re-issuance.
        ca_key.write_text((irc / "key.pem").read_text())
        fleet_setup.local_demo_api_tls(sites)
        self.assertNotEqual(ca_cert.read_text(), ca_pem)
        self.assertTrue(fleet_setup.key_matches_cert(ca_cert, ca_key))

    def test_local_demo_dry_run_does_not_create_ca_and_real_run_does(self):
        secrets_dir = fleet_setup.INPUTS / "fleet.secrets"
        ca_cert = secrets_dir / fleet_setup.LOCAL_DEMO_CA[0]
        self.assertFalse(ca_cert.exists())
        # Dry run passes ca_dir=None to local_irc_tls and leaves fleet.secrets untouched.
        fleet_setup.local_irc_tls(leaf=True, ca_dir=None)
        self.assertFalse(ca_cert.exists())
        # Real run passes ca_dir=fleet.secrets, creating the shared CA and migrating irc-tls onto it.
        fleet_setup.local_irc_tls(leaf=True, ca_dir=secrets_dir)
        self.assertTrue(ca_cert.is_file())
        self.assertTrue(fleet_setup.cert_chains_to_ca(
            fleet_setup.INPUTS / "irc-tls" / "cert.pem", fleet_setup.INPUTS / "irc-tls" / "key.pem", ca_cert))
    def test_memory_options_reach_fleet_json_and_are_kept(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel,Vireo", "--no-demo"]
        answers, members, config, secrets, _ = self.generate(
            [*base, "--captain-memory", "24G", "--rear-admiral-memory", "none", "--swap", "8G"])
        self.assertEqual(config["memory"], {"captain": {"max": "24G"}, "rearAdmiral": {"max": "none"}, "swap": "8G",
                                            "localApi": True})
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual(cfg["memory"]["captain"], {"max": 24 * 1024})
        self.assertEqual(cfg["memory"]["rear_admiral"], {"max": "none"})
        plan = runtime.memory_plan(cfg, 64154)["limits"]
        self.assertEqual((plan["ouzel"]["max"], plan["ouzel"]["high"], plan["atlas"]["max"]), (24 * 1024, 21 * 1024,
                                                                                            "none"))
        # Later runs keep the answers; what the operator added to fleet.json by hand stays beside them.
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {
            **config, "memory": {**config["memory"], "tasksMax": 2048, "captain": {"max": "16G", "high": "15G"}}})
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator"])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            kept = fleet_setup.gather(args, answers)
        config = fleet_setup.fleet_config(kept, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(config["memory"], {"captain": {"max": "24G", "high": "15G"}, "rearAdmiral": {"max": "none"},
                                            "swap": "8G", "tasksMax": 2048, "localApi": True})
        # auto returns to the installer's own sizing, changing only what the option sets: a role's hard cap is
        # written as auto, and swap's default needs no entry.
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--captain-memory", "auto",
                                       "--rear-admiral-memory", "", "--swap", "auto"])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            reset = fleet_setup.gather(args, kept)
        self.assertEqual(fleet_setup.fleet_config(reset, members, "a" * 40, public_stargate().pin(), hook={})["memory"],
                         {"captain": {"max": "auto", "high": "15G"}, "rearAdmiral": {"max": "auto"}, "tasksMax": 2048,
                          "localApi": True})
        # A fleet-wide cap set by hand reaches neither role, whose auto is the sizing for this VM, while an
        # officer's own cap still wins.
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {
            **config, "memory": {"max": "16G", "captain": {"max": "12G"}},
            "captains": [{**config["captains"][0], "memory": {"max": "28G"}}, *config["captains"][1:]]})
        auto = fleet_setup.fleet_config(reset, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(auto["memory"], {"max": "16G", "captain": {"max": "auto"}, "rearAdmiral": {"max": "auto"},
                                          "localApi": True})
        result = runtime.memory_plan(validate(auto, secrets, check_files=False), 64154)
        plan = result["limits"]
        self.assertEqual((plan["ouzel"]["max"], plan["vireo"]["max"], plan["atlas"]["max"]),
                         (28 * 1024, result["computed"]["captain"], result["computed"]["rear_admiral"]))
        self.assertEqual((plan["vireo"]["max"], plan["atlas"]["max"]), (31 * 1024, 4 * 1024))
        # Bad values stop setup before it saves anything.
        for flag, value, message in (("--captain-memory", "lots", "--captain-memory must be a size such as 20G"),
                                     ("--rear-admiral-memory", "100M", "--rear-admiral-memory must be at least 512M"),
                                     ("--swap", "big", "--swap must be a size")):
            with self.subTest(flag), self.assertRaisesRegex(fleet_setup.SetupError, message):
                answers_for([*base, flag, value])

    def test_stargate_api_and_secrets_are_stable(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"]
        _, _, config, secrets, _ = self.generate(argv, stargate_api=True)
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual(cfg["stargate"]["api"]["port"], 8484)
        self.assertEqual(cfg["stargate"]["ref"], "b" * 40)
        self.assertEqual(config["stargate"]["resolvedRef"], "b" * 40)
        self.assertNotIn("ref", config["stargate"])
        _, _, _, again, _ = self.generate(argv)
        self.assertEqual(secrets["ircPasswords"], again["ircPasswords"])
        self.assertEqual(secrets["proxyKey"], again["proxyKey"])

    def test_single_host_keeps_irc_history_in_postgresql(self):
        answers, rear, captains = answers_for(["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"])
        store = fleet_setup.Secrets(answers["slug"], None)
        members = fleet_setup.roster(answers, rear, captains)
        history = {"database": "postgresql", "host": "postgres", "port": 5432, "user": "ergo", "name": "ergo_history",
                   "network": "subspace-api_default"}
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate("b" * 40).pin(), history=history, hook={})
        secrets = fleet_setup.fleet_secrets(store, members, answers["admin"], certificates=True)
        with self.assertRaises(Exception):
            validate(config, secrets, check_files=False)
        secrets["ircHistoryPassword"] = store.password("ergo-history")
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual(cfg["irc"]["compose"]["history"]["network"], "subspace-api_default")
        self.assertEqual(cfg["historyPassword"], secrets["ircHistoryPassword"])
        config["irc"]["compose"].pop("history")
        with self.assertRaises(Exception):
            validate(config, secrets, check_files=False)
        secrets.pop("ircHistoryPassword")
        self.assertIsNone(validate(config, secrets, check_files=False)["historyPassword"])

    def test_crew_models_are_set_by_option_and_kept_on_a_rerun(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--repositories", "https://github.com/example/project.git", *CREW]
        answers, members, config, secrets, _ = self.generate(
            [*base, "--crew-claude-model", "claude-opus-5-5", "--crew-codex-model", "gpt-5.4"])
        self.assertEqual(config["crew"], {"claude": {"count": 2, "model": "claude-opus-5-5"},
                                          "codex": {"count": 2, "model": "gpt-5.4"}})
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual(sorted({worker["model"] for worker in cfg["members"][1]["crew"]}),
                         ["claude-opus-5-5", "gpt-5.4"])
        # A rerun without the options keeps them, as saved answers.
        fleet_setup.save_answers(answers)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator"])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            again = fleet_setup.gather(args, fleet_setup.read_json(fleet_setup.INPUTS / "answers.json"))
        self.assertEqual(fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})["crew"], config["crew"])
        # An empty model option selects the new default even when the fleet has saved a different model.
        answers, rear, captains = answers_for([*base, "--crew-codex-model", ""])
        rebuilt = fleet_setup.fleet_config(answers, fleet_setup.roster(answers, rear, captains), "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(rebuilt["crew"], {"claude": {"count": 2, "model": "claude-opus-5-5"},
                                          "codex": {"count": 2, "model": "gpt-6.2-sol"}})
        with self.assertRaisesRegex(fleet_setup.SetupError, "--crew-codex-model must be a model ID"):
            answers_for([*base, "--crew-codex-model", "gpt 6"])

    def officers(self, config, secrets):
        cfg = validate(config, secrets, check_files=False)
        return [(person["harness"]["family"], person["harness"]["model"], person["harness"]["effort"])
                for person in cfg["members"]]

    def rerun(self, answers, config, *argv):
        fleet_setup.save_answers(answers)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", *argv])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            return fleet_setup.gather(args, fleet_setup.read_json(fleet_setup.INPUTS / "answers.json"))

    def test_agentsview_defaults_on_and_keeps_an_explicit_opt_out(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", *CREW]
        answers, members, config, secrets, _ = self.generate(argv)
        self.assertIs(answers["agentsview"], True)
        self.assertEqual(validate(config, secrets, check_files=False)["agentsview"], {"enabled": True, "port": 8080})
        self.assertIn("8080", fleet_setup.summary(answers, members, False, installed_fleet())["SUBSPACE_PORTS"].split())

        config["agentsview"] = {"port": 8081}
        off = self.rerun(answers, config, "--no-agentsview")
        disabled = fleet_setup.fleet_config(off, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(disabled["agentsview"], {"port": 8081, "enabled": False})
        # The installed choice also wins if an operator edits fleet.json directly between setup runs.
        self.assertIs(self.rerun(answers, disabled)["agentsview"], False)
        summary = fleet_setup.summary(off, members, False, installed_fleet())
        self.assertEqual(summary["SUBSPACE_AGENTSVIEW"], "0")
        self.assertNotIn("8081", summary["SUBSPACE_PORTS"].split())

        on = self.rerun(off, disabled, "--agentsview")
        enabled = fleet_setup.fleet_config(on, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(enabled["agentsview"], {"port": 8081, "enabled": True})
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", enabled)
        summary = fleet_setup.summary(on, members, False, installed_fleet())
        self.assertEqual(summary["SUBSPACE_AGENTSVIEW"], "1")
        self.assertIn("8081", summary["SUBSPACE_PORTS"].split())

    def test_a_new_fleet_defaults_to_four_captains_with_four_crew_each(self):
        captains = [f"c-example-{number}" for number in range(1, 5)]
        crew_names = ";".join(f"{captain}=" + ",".join(f"{captain}-{slot}" for slot in range(1, 5))
                              for captain in captains)
        argv = ["--name", "Example Fleet", "--slug", "example", "--rear-admiral", "Atlas", "--no-demo",
                "--repositories", "https://github.com/example/project.git", "--crew-names", crew_names]
        answers, members, config, secrets, _ = self.generate(argv)
        self.assertEqual(answers["captains"], captains)
        self.assertNotIn("harness", config)
        self.assertEqual(answers["officerModels"], {"captain": {}, "rearAdmiral": {}})
        self.assertEqual(self.officers(config, secrets),
                         [("claude", "claude-fable-5-2", "high")] + [("claude", "claude-opus-5-6", "xhigh")] * 4)
        roster = validate(config, secrets, check_files=False)["members"]
        for captain in roster[1:]:
            self.assertEqual([(worker["family"], worker["model"]) for worker in captain["crew"]],
                             [("claude", "claude-opus-5-6")] * 2 + [("codex", "gpt-6.2-sol")] * 2)
        rerun = self.rerun(answers, config)
        self.assertEqual(rerun["captains"], captains)
        self.assertEqual(fleet_setup.fleet_config(rerun, members, "a" * 40, public_stargate().pin(), hook={})["crew"], config["crew"])
        config["crew"]["codex"]["model"] = "gpt-5.4"
        rerun = self.rerun(answers, config)
        self.assertEqual(fleet_setup.fleet_config(rerun, members, "a" * 40, public_stargate().pin(), hook={})["crew"], config["crew"])

    def test_default_captain_names_distinguish_long_fleet_slugs_with_the_same_prefix(self):
        argv = ["--rear-admiral", "Atlas", "--no-demo"]
        _, _, first = answers_for([*argv, "--name", "Example Fleet Alpha"])
        _, _, second = answers_for([*argv, "--name", "Example Fleet Beta"])
        self.assertTrue(set(first).isdisjoint(second))

    def test_upgrade_preserves_legacy_implicit_crew_models(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Pavo", "--no-demo"]
        answers, members, config, _, _ = self.generate(argv)
        answers.pop("crewModels")
        config["crew"] = {"claude": {"count": 2}, "codex": {"count": 2}}
        upgraded = self.rerun(answers, config)
        self.assertEqual(upgraded["captains"], ["Pavo"])
        self.assertEqual(fleet_setup.fleet_config(upgraded, members, "a" * 40, public_stargate().pin(), hook={})["crew"], config["crew"])

    def test_upgrade_preserves_shared_build_capacity(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Pavo", "--no-demo"]
        answers, members, config, _, _ = self.generate(argv)
        self.assertNotIn("sharedBuildCapacity", config)
        config["sharedBuildCapacity"] = "flock"
        upgraded = self.rerun(answers, config)
        self.assertEqual(fleet_setup.fleet_config(upgraded, members, "a" * 40, public_stargate().pin(), hook={})["sharedBuildCapacity"], "flock")

    def test_upgrade_keeps_the_chief_engineer(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Pavo", "--no-demo"]
        answers, members, config, _, _ = self.generate(argv)
        self.assertNotIn("engineer", config)
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        upgraded = self.rerun(answers, config)
        self.assertEqual(fleet_setup.fleet_config(upgraded, members, "a" * 40, public_stargate().pin(), hook={})["engineer"],
                         config["engineer"])

    def test_captain_delegate_policy_grants_pull_requests_and_leaves_coding_to_crew(self):
        args = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                "--no-demo", "--repositories", "https://github.com/example/project.git", "--captain-tools", "delegate",
                *CREW]
        answers, members, config, secrets, _ = self.generate(args)
        cfg = validate(config, secrets, check_files=False)
        rear, captain = cfg["members"]
        self.assertFalse(rear.get("delegatesCoding"))
        self.assertTrue(captain["delegatesCoding"])
        rules = captain["harness"]["permissions"]
        for command in ("subspace-github gh pr create --fill", "git diff main", "git fetch origin", "make test", "pwd"):
            self.assertEqual(fixture.opencode_decision(rules, "shell", [command]), "allow", command)
        for command in ("git commit -m wip", "git push origin HEAD"):
            self.assertEqual(fixture.opencode_decision(rules, "shell", [command]), "deny", command)
        self.assertEqual(fixture.opencode_decision(rules, "edit", ["src/main.ts"]), "deny")
        again = self.rerun(answers, config)
        self.assertEqual(fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})["captainTools"], "delegate")

    def test_a_new_fleet_delegates_and_an_existing_one_keeps_its_captain_tools(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"]
        repositories = ["--repositories", "https://github.com/example/project.git", *CREW]
        answers, members, config, secrets, _ = self.generate([*base, *repositories])
        self.assertEqual((answers["captainTools"], config["captainTools"]), ("delegate", "delegate"))
        self.assertTrue(validate(config, secrets, check_files=False)["members"][1]["delegatesCoding"])
        # Without repositories the captains have no crew, so they keep the standard policy until crew come.
        _, _, bare, bare_secrets, _ = self.generate(base)
        self.assertEqual(bare["captainTools"], "delegate")
        captain = validate(bare, bare_secrets, check_files=False)["members"][1]
        self.assertFalse(captain.get("delegatesCoding"))
        self.assertEqual(captain["harness"]["permissions"], roles.default_permissions("captain", None))
        # A rerun keeps the answer, and --captain-tools changes it.
        self.assertEqual(fleet_setup.fleet_config(self.rerun(answers, config), members, "a" * 40, public_stargate().pin(), hook={})["captainTools"],
                         "delegate")
        again = self.rerun(answers, config, "--captain-tools", "standard")
        self.assertEqual(fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})["captainTools"], "standard")
        # A fleet set up before captainTools existed has neither the answer nor the key, and gets neither: a
        # fleet.json without captainTools means standard, as its captains were installed to code.
        legacy = {key: value for key, value in answers.items() if key != "captainTools"}
        config.pop("captainTools")
        again = self.rerun(legacy, config)
        self.assertNotIn("captainTools", again)
        rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertNotIn("captainTools", rebuilt)
        self.assertEqual(validate(rebuilt, secrets, check_files=False)["captainTools"], "standard")
        # So does a fleet the fleet installer set up alone, which setup has no answers or inputs for.
        (fleet_setup.INPUTS / "answers.json").unlink()
        (fleet_setup.INPUTS / "fleet.json").unlink()
        etc = Path(self.directory.name) / "etc"
        etc.mkdir()
        (etc / "fleet.json").write_text("{}")
        with patch.object(fleet_setup, "FLEET_ETC", etc):
            self.assertNotIn("captainTools", answers_for([*base, *repositories])[0])

    def test_peer_message_selection_survives_setup_and_can_be_disabled(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel,Vireo", "--no-demo",
                "--repositories", "https://github.com/example/project.git", "--captain-peer-messages",
                "--crew-names", "Ouzel=Rigel,Deneb,Mira,Sirius;Vireo=Arden,Brook,Cedar,Dale"]
        answers, members, config, _, _ = self.generate(argv)
        self.assertTrue(config["captainPeerMessages"])
        kept = self.rerun(answers, config)
        self.assertTrue(fleet_setup.fleet_config(kept, members, "a" * 40, public_stargate().pin(), hook={})["captainPeerMessages"])
        off = self.rerun(kept, config, "--no-captain-peer-messages")
        self.assertNotIn("captainPeerMessages", fleet_setup.fleet_config(off, members, "a" * 40, public_stargate().pin(), hook={}))

    def test_captain_merge_selection_survives_setup_and_can_be_cleared(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--repositories", "https://github.com/example/project.git",
                "--captain-merge-repositories", "example/project", *CREW]
        answers, members, config, _, _ = self.generate(argv)
        self.assertEqual(config["githubPolicy"]["captainMergeRepositories"], ["example/project"])
        config["githubPolicy"]["protectedBranches"] = ["main"]
        kept = self.rerun(answers, config)
        self.assertNotIn("captainMergeRepositories", kept)
        self.assertEqual(fleet_setup.fleet_config(kept, members, "a" * 40, public_stargate().pin(), hook={})["githubPolicy"], config["githubPolicy"])
        cleared = self.rerun(kept, config, "--captain-merge-repositories", "none")
        self.assertEqual(fleet_setup.fleet_config(cleared, members, "a" * 40, public_stargate().pin(), hook={})["githubPolicy"],
                         {"protectedBranches": ["main"], "captainMergeRepositories": []})

    def test_workflow_repository_selection_survives_setup_and_can_be_cleared(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--repositories", "https://github.com/example/project.git",
                "--workflow-repositories", "example/project", *CREW]
        answers, members, config, _, _ = self.generate(argv)
        self.assertEqual(config["githubPolicy"]["workflowRepositories"], ["example/project"])
        config["githubPolicy"]["captainMergeRepositories"] = ["example/project"]
        kept = self.rerun(answers, config)
        self.assertNotIn("workflowRepositories", kept)
        self.assertEqual(fleet_setup.fleet_config(kept, members, "a" * 40, public_stargate().pin(), hook={})["githubPolicy"], config["githubPolicy"])
        cleared = self.rerun(kept, config, "--workflow-repositories", "none")
        self.assertEqual(fleet_setup.fleet_config(cleared, members, "a" * 40, public_stargate().pin(), hook={})["githubPolicy"],
                         {"workflowRepositories": [], "captainMergeRepositories": ["example/project"]})

    def test_extra_permissions_written_by_hand_are_kept_on_a_rerun(self):
        args = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--repositories", "https://github.com/example/project.git", *CREW]
        answers, members, config, _, _ = self.generate(args)
        rule = {"action": "shell", "resource": "kubectl get *", "effect": "allow"}
        config["harness"] = {"extraPermissions": [rule], "captain": {"extraPermissions": [rule]}}
        config["captains"][0]["harness"] = {"extraPermissions": [rule]}
        # A rerun that also changes the captains' model keeps every level's rules.
        again = self.rerun(answers, config, "--captain-model", "gpt-6.2-sol")
        rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(rebuilt["harness"]["extraPermissions"], [rule])
        self.assertEqual(rebuilt["harness"]["captain"], {"extraPermissions": [rule], "model": "gpt-6.2-sol",
                                                         "family": "codex"})
        self.assertEqual(rebuilt["captains"][0]["harness"], {"extraPermissions": [rule]})

    def test_officer_models_are_set_by_option_and_kept_on_a_rerun(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"]
        answers, members, config, secrets, _ = self.generate(
            [*base, "--captain-model", "gpt-6.2-sol", "--captain-effort", "high", "--rear-admiral-effort", "max"])
        self.assertEqual(config["harness"], {"captain": {"model": "gpt-6.2-sol", "family": "codex", "effort": "high"},
                                             "rearAdmiral": {"effort": "max"}})
        self.assertEqual(self.officers(config, secrets), [("claude", "claude-fable-5-2", "max"),
                                                          ("codex", "gpt-6.2-sol", "high")])
        # A rerun without the options keeps them, with what else fleet.json's harness holds.
        config["harness"]["type"] = "opencode"
        again = self.rerun(answers, config)
        rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(rebuilt["harness"], config["harness"])
        # A new model starts at its provider's default effort unless the run names one.
        again = self.rerun(again, rebuilt, "--captain-model", "claude-sonnet-5-5")
        rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(rebuilt["harness"]["captain"], {"model": "claude-sonnet-5-5", "family": "claude"})
        self.assertEqual(self.officers(rebuilt, secrets)[1], ("claude", "claude-sonnet-5-5", None))
        # '' returns to the default, even over a model set in fleet.json by hand.
        rebuilt["harness"]["rearAdmiral"]["model"] = "claude-opus-5-5"
        again = self.rerun(again, rebuilt, "--captain-model", "", "--rear-admiral-model", "")
        rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(rebuilt["harness"], {"type": "opencode"})
        self.assertEqual(self.officers(rebuilt, secrets), [("claude", "claude-fable-5-2", "high"),
                                                           ("claude", "claude-opus-5-6", "xhigh")])
        for option, value, message in (("--captain-effort", "extreme", "--captain-effort must be one of low, medium"),
                                       ("--rear-admiral-model", "claude-opus-5-5#xhigh", "--rear-admiral-model must be "
                                        "a model ID")):
            with self.subTest(option), self.assertRaisesRegex(fleet_setup.SetupError, re.escape(message)):
                answers_for([*base, option, value])
        # The fleet installer checks the effort against the model.
        answers, _, config, secrets, _ = self.generate([*base, "--captain-model", "gpt-5.4", "--captain-effort", "max"])
        with self.assertRaisesRegex(runtime.Invalid, "'max' is not available for gpt-5.4"):
            self.officers(config, secrets)

    def test_an_empty_model_returns_one_role_to_its_default_over_a_fleet_wide_one(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--crew-codex-model", "gpt-6.2-sol"]
        answers, members, config, secrets, _ = self.generate(base)
        config["harness"] = {"type": "opencode", "family": "codex", "model": "gpt-6.2-sol"}
        self.assertEqual(self.officers(config, secrets), [("codex", "gpt-6.2-sol", None)] * 2)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            again = self.rerun(answers, config, "--captain-model", "")
            rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        # The captains return to their default; the rear admiral and the crew keep what they ran.
        self.assertEqual(self.officers(rebuilt, secrets), [("codex", "gpt-6.2-sol", None),
                                                           ("claude", "claude-opus-5-6", "xhigh")])
        self.assertEqual(rebuilt["harness"], {"type": "opencode",
                                              "rearAdmiral": {"family": "codex", "model": "gpt-6.2-sol"}})
        self.assertEqual(rebuilt["crew"], config["crew"])
        self.assertIn("fleet-wide harness family codex, model gpt-6.2-sol no longer applies to the captains; the "
                      "rear admiral keeps it, now as harness.rearAdmiral.", output.getvalue())
        # Nothing moves again on a later run.
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            fleet_setup.fleet_config(self.rerun(again, rebuilt), members, "a" * 40, public_stargate().pin(), hook={})
        self.assertNotIn("fleet-wide", output.getvalue())
        # An effort alone: the rear admiral keeps the model at its default effort, and the captains keep both.
        config["harness"] = {"model": "claude-fable-5-2", "effort": "max"}
        again = self.rerun(answers, config, "--rear-admiral-effort", "")
        with contextlib.redirect_stdout(io.StringIO()):
            rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(self.officers(rebuilt, secrets), [("claude", "claude-fable-5-2", "high"),
                                                           ("claude", "claude-fable-5-2", "max")])

    def test_a_fleet_set_up_before_the_role_defaults_keeps_its_model_until_it_chooses(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"]
        answers, members, config, secrets, _ = self.generate(base)
        del answers["officerModels"]
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            again = self.rerun(answers, config)
        self.assertIn("officers defaulted to gpt-5.4, so they keep it", output.getvalue())
        self.assertIn("subspace-setup --captain-model '' --rear-admiral-model ''", output.getvalue())
        rebuilt = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(self.officers(rebuilt, secrets), [("codex", "gpt-5.4", None), ("codex", "gpt-5.4", None)])
        # Its later runs keep it quietly, and the documented command moves it to the defaults.
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            kept = self.rerun(again, rebuilt)
        self.assertEqual((output.getvalue(), kept["officerModels"]), ("", again["officerModels"]))
        moved = self.rerun(kept, rebuilt, "--captain-model", "", "--rear-admiral-model", "")
        # Naming both models on the first run moves it without the note.
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            direct = self.rerun(answers, config, "--captain-model", "", "--rear-admiral-model", "")
        self.assertEqual((output.getvalue(), direct["officerModels"]), ("", moved["officerModels"]))
        self.assertEqual(self.officers(fleet_setup.fleet_config(moved, members, "a" * 40, public_stargate().pin(), hook={}), secrets),
                         [("claude", "claude-fable-5-2", "high"), ("claude", "claude-opus-5-6", "xhigh")])
        # A fleet whose fleet.json already names the officers' model keeps that instead.
        config["harness"] = {"type": "opencode", "family": "codex", "model": "gpt-6.2-sol"}
        again = self.rerun(answers, config)
        self.assertEqual(again["officerModels"], {"captain": {}, "rearAdmiral": {}})
        self.assertEqual(self.officers(fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={}), secrets),
                         [("codex", "gpt-6.2-sol", None), ("codex", "gpt-6.2-sol", None)])

    def test_repositories_answer_fills_the_fleet_list_and_gives_captains_crew(self):
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo", *CREW,
                "--repositories", "https://github.com/example/project.git, library=https://github.com/example/lib.git"]
        _, members, config, secrets, _ = self.generate(argv)
        self.assertEqual(config["repositories"], [
            {"id": "project", "url": "https://github.com/example/project.git"},
            {"id": "library", "url": "https://github.com/example/lib.git"},
        ])
        cfg = validate(config, secrets, check_files=False)
        # Every crew member has the name it was given; its family and slot stay beside it.
        self.assertEqual([(worker["id"], worker["name"], worker["slot"]) for worker in cfg["members"][1]["crew"]],
                         [("rigel", "Rigel", "claude-1"), ("deneb", "Deneb", "claude-2"), ("mira", "Mira", "codex-1"),
                          ("sirius", "Sirius", "codex-2")])
        self.assertEqual(set(secrets["ircPasswords"]), {"admiral"})
        # The list lives in fleet.json: a later run without the flag keeps it, including hand edits.
        config["repositories"][1]["private"] = True
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        answers, rear, captains = answers_for(argv[:9])
        kept = fleet_setup.fleet_config(answers, fleet_setup.roster(answers, rear, captains), "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(kept["repositories"], config["repositories"])
        # A new answer replaces the list; a repository that stays keeps its ID and visibility.
        answers, rear, captains = answers_for([*argv[:9], "--repositories", "https://github.com/example/lib.git"])
        replaced = fleet_setup.fleet_config(answers, fleet_setup.roster(answers, rear, captains), "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(replaced["repositories"], [config["repositories"][1]])
        fleet_setup.save_answers(answers)
        self.assertNotIn("repositories", fleet_setup.read_json(fleet_setup.INPUTS / "answers.json"))
        # An explicit ID=URL answer renames a known repository and keeps its visibility.
        answers, rear, captains = answers_for([*argv[:9], "--repositories", "shared=https://github.com/example/lib.git"])
        renamed = fleet_setup.fleet_config(answers, fleet_setup.roster(answers, rear, captains), "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(renamed["repositories"], [{"id": "shared", "url": "https://github.com/example/lib.git",
                                                    "private": True}])

    def test_private_repositories_and_github_apps_added_by_hand_survive_a_rerun(self):
        # The documented way to add private repositories after the first install: edit fleet.json, then re-run
        # setup without --repositories. Nothing is dropped or reordered.
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel,Vireo", "--no-demo"]
        answers, members, config, _, _ = self.generate(argv)
        apps = {member["id"]: {"appId": index + 1, "installationId": index + 10, "clientId": f"client-{index}",
                               "botLogin": f"example-{member['id']}[bot]", "botId": index + 100}
                for index, member in enumerate(members)}
        for person in [config["rearAdmiral"], *config["captains"]]:
            person["githubApp"] = apps[person["id"]]
        config["repositories"] = [
            {"id": "service", "url": "https://github.com/example/service.git", "private": True},
            {"id": "library", "url": "https://github.com/example/library.git", "private": True},
            {"id": "docs", "url": "https://github.com/example/docs.git"},
        ]
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        fleet_setup.save_answers(answers)
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator"])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            again = fleet_setup.gather(args, fleet_setup.read_json(fleet_setup.INPUTS / "answers.json"))
        rerun = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(rerun["repositories"], config["repositories"])
        self.assertEqual([person.get("githubApp") for person in [rerun["rearAdmiral"], *rerun["captains"]]],
                         [apps["atlas"], apps["ouzel"], apps["vireo"]])
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(again["slug"], None), members,
                                            again["admin"], certificates=True)
        cfg = validate(rerun, secrets, check_files=False)
        self.assertEqual([name for name, repo in cfg["repositories"].items() if repo["private"]], ["service", "library"])

    def test_a_rejected_repository_url_is_not_echoed(self):
        fixture = "fixture-not-a-secret"
        for url in (f"https://user:{fixture}@example.com/a.git", f"https://example.com/a.git?token={fixture}",
                    f"http://{fixture}@example.com/a.git"):
            argv = ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                    "--repositories", f"https://github.com/example/ok.git,{url}"]
            with self.subTest(url=url), self.assertRaises(fleet_setup.SetupError) as raised:
                answers_for(argv)
            self.assertNotIn(fixture, str(raised.exception))
            self.assertIn("Repository 2 (example.com)", str(raised.exception))

    def test_every_new_crew_member_is_named(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel, Vireo",
                "--repositories", "https://github.com/example/project.git"]
        with self.assertRaisesRegex(fleet_setup.SetupError, "Name every crew member of ouzel, vireo: pass --crew-names "
                                    "with 4 names per captain, in slot order \\(Claude 1, Claude 2, Codex 1, Codex 2\\)"):
            answers_for(base)
        for names, message in (("Ouzel=Rigel,Deneb", "gives Ouzel 2 crew names for 4 crew"),
                               ("Lark=Rigel,Deneb,Mira,Sirius", "not one of the captains"),
                               ("Ouzel=Rigel,Deneb,Mira,Sirius;Vireo=rigel,Castor,Pollux,Spica",
                                "ouzel's Rigel and vireo's rigel are the same"),
                               ("Ouzel=Rigel,Deneb,Mira,Vireo;Vireo=Avocet,Castor,Pollux,Spica", "is an officer's name"),
                               ("Ouzel=Rigel,Deneb,Mira,Si/rius;Vireo=Avocet,Castor,Pollux,Spica", "use ASCII")):
            with self.subTest(names), self.assertRaisesRegex(fleet_setup.SetupError, message):
                answers_for([*base, "--crew-names", names])
        answers, rear, captains = answers_for([*base, "--crew-names",
                                               "Ouzel=Rigel,Deneb,Mira,Sirius;Vireo=Avocet,Castor,Pollux,Spica"])
        members = fleet_setup.roster(answers, rear, captains)
        self.assertEqual(members[2]["crewNames"], {"claude-1": "Avocet", "claude-2": "Castor", "codex-1": "Pollux",
                                                   "codex-2": "Spica"})
        # A captain already installed keeps its crew as installed, named or not.
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {"captains": [{"id": "ouzel"}, {"id": "vireo"}],
                                                                  "repositories": [{"id": "project"}]})
        answers_for(base[:6])

    def test_human_crew_prompt_defaults_off_and_asks_only_count_and_names(self):
        args = fleet_setup.parse_args(["--operator", "operator", "--name", "Example Film", "--universe", "movies",
                                       "--repositories", "https://github.com/example/project.git"])
        def answer(label):
            if label.startswith("Add a human-controlled ship"):
                return "y"
            if label.startswith("How many human-controlled crew"):
                return "2"
            if label.startswith("Names for the 2 crew"):
                return "Rigel,Deneb"
            return ""

        with patch.object(fleet_setup.sys.stdin, "isatty", return_value=True), patch.object(fleet_setup.pwd, "getpwnam"):
            with patch("builtins.input", return_value=""):
                default = fleet_setup.gather(args, {})
                self.assertNotIn("crewOverrides", default)
            with patch("builtins.input", side_effect=answer):
                chosen = fleet_setup.gather(args, {})
                rear, captains = fleet_setup.check_answers(chosen)
                members = fleet_setup.roster(chosen, rear, captains)
                self.assertEqual(len(captains), len(default["captains"]) + 1)
                self.assertTrue(members[-1]["humanControlled"])
                self.assertEqual(members[-1]["crewNames"], {"codex-1": "Rigel", "codex-2": "Deneb"})

    def test_human_crew_above_ten_keeps_claude_first_slot_order_on_rerun(self):
        names = ",".join(f"Pilot-{number}" for number in range(1, 13))
        args = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--repositories", "https://github.com/example/project.git", "--human-crew", f"Ouzel={names}"]
        answers, _, config, _, _ = self.generate(args)
        captain = config["captains"][0]
        self.assertEqual(captain["crewNames"]["claude-1"], "Pilot-1")
        self.assertEqual(captain["crewNames"]["codex-1"], "Pilot-3")
        self.assertEqual(captain["crewNames"]["codex-10"], "Pilot-12")
        again = self.rerun(answers, config)
        self.assertEqual(fleet_setup.roster(again, "atlas", ["ouzel"])[1], captain)

    def test_human_crew_keeps_mixed_crew_and_rename_keeps_ids_on_rerun(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--repositories", "https://github.com/example/project.git", *CREW]
        answers, _, config, secrets, _ = self.generate([*base, "--human-crew", "Vireo=Pilot,Nova"])
        mixed, liaison = config["captains"]
        mixed["crewScheduling"] = {"claude-1": "human", "claude-2": "shared"}
        self.assertNotIn("humanControlled", mixed)
        self.assertEqual(liaison["crew"], {"claude": {"count": 0}, "codex": {"count": 2}})
        liaison["crew"]["codex"]["model"] = "gpt-6.2-sol"
        liaison["crewScheduling"] = {"codex-1": "human"}
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual([w["scheduling"] for w in cfg["members"][2]["crew"]], ["human", "human"])
        again = self.rerun(answers, config, "--crew-codex", "0")
        renamed = fleet_setup.rename_crew(again, "Vireo=Pilot,Polaris")
        for key, value in renamed.items():
            again.setdefault(key, {}).update(value)
        members = fleet_setup.roster(again, "atlas", ["ouzel", "vireo"])
        built = fleet_setup.fleet_config(again, members, "a" * 40, public_stargate().pin(), hook={})
        ordinary, human = built["captains"]
        self.assertEqual(ordinary["crewScheduling"], mixed["crewScheduling"])
        self.assertNotIn("humanControlled", ordinary)
        self.assertTrue(human["humanControlled"])
        self.assertEqual(human["crew"], liaison["crew"])
        self.assertEqual(human["crewScheduling"], liaison["crewScheduling"])
        self.assertEqual(human["crewIds"], {"codex-1": "pilot", "codex-2": "nova"})
        self.assertEqual(human["crewNames"]["codex-2"], "Polaris")
        with self.assertRaisesRegex(fleet_setup.SetupError, "every installed slot"):
            self.rerun(answers, config, "--human-crew", "Vireo=Pilot")

    def test_converting_installed_crew_preserves_sessions_and_rejects_reordering(self):
        args = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo",
                "--repositories", "https://github.com/example/project.git", *CREW]
        answers, _, config, secrets, _ = self.generate(args)
        captain = config["captains"][0]
        captain["crewIds"] = {"claude-1": "original-worker"}
        captain["crewScheduling"] = {"codex-1": "human"}
        captain["crew"] = {"codex": {"model": "gpt-6.2-sol"}}

        def options(manifest):
            cfg = validate(manifest, secrets, check_files=False)
            return runtime.crew_options(cfg, cfg["members"][1], Path("/home/ouzel"), 4097, "ses_fixture")

        before = options(config)
        with self.assertRaisesRegex(fleet_setup.SetupError, "Keep installed crew names"):
            self.rerun(answers, config, "--human-crew", "Ouzel=Deneb,Rigel,Mira,Sirius")
        chosen = self.rerun(answers, config, "--human-crew", CREW[1])
        def rebuilt():
            members = fleet_setup.roster(chosen, "atlas", ["ouzel"])
            return fleet_setup.fleet_config(chosen, members, "a" * 40, public_stargate().pin(), hook={})

        enabled = rebuilt()
        after = options(enabled)
        self.assertTrue(after["team"].pop("humanControlled"))
        self.assertFalse(after["completionWake"])
        after["completionWake"] = True
        for worker in after["team"]["crew"]:
            self.assertEqual(worker.pop("scheduling"), "human")
        before["team"]["crew"][2].pop("scheduling")
        self.assertEqual(after, before)
        chosen = self.rerun(chosen, enabled)
        chosen["crewOverrides"]["ouzel"]["humanControlled"] = False
        self.assertEqual(options(rebuilt()), options(config))

    def test_human_crew_option_checks_repositories_and_distinct_names(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"]
        with self.assertRaisesRegex(fleet_setup.SetupError, "repository"):
            answers_for([*base, "--human-crew", "Ouzel=Pilot"])
        with self.assertRaisesRegex(fleet_setup.SetupError, "Name this crew once"):
            answers_for([*base, "--repositories", "https://github.com/example/project.git",
                         "--human-crew", "Ouzel=Pilot", "--crew-names", "Ouzel=Nova"])
        for value in ("Ouzel=", "Ouzel=Pilot,", "Ouzel=Pilot,pilot", "Ouzel=Atlas"):
            with self.subTest(value=value), self.assertRaises(fleet_setup.SetupError):
                answers_for([*base, "--repositories", "https://github.com/example/project.git", "--human-crew", value])

    def test_saved_crew_names_follow_the_roster_and_installed_crew_keep_their_ids(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel, Vireo", "--no-demo",
                "--repositories", "https://github.com/example/project.git"]
        answers, _, config, secrets, _ = self.generate(
            [*base, "--crew-names", "Ouzel=Rigel,Deneb,Mira,Sirius;Vireo=Avocet,Castor,Pollux,Spica"])

        def rebuilt(*argv):
            again = self.rerun(answers, config, *argv)
            with patch.object(fleet_setup.pwd, "getpwnam"):
                rear, captains = fleet_setup.check_answers(again)
            return again, fleet_setup.fleet_config(again, fleet_setup.roster(again, rear, captains), "a" * 40, public_stargate().pin(), hook={})
        # A captain taken out of the roster takes its crew's names along, so later runs still pass.
        again, fewer = rebuilt("--captains", "Ouzel")
        self.assertEqual(set(again["crewNames"]), {"ouzel"})
        # With fewer crew, only the remaining slots' names reach fleet.json, which the fleet installer takes.
        again, fewer = rebuilt("--crew-codex", "0")
        self.assertEqual(fewer["captains"][1]["crewNames"], {"claude-1": "Avocet", "claude-2": "Castor"})
        validate(fewer, secrets, check_files=False)
        self.assertEqual(again["crewNames"]["vireo"]["codex-1"], "Pollux")  # Kept for when the slot comes back.
        # Names that would give installed crew new IDs are refused before anything is saved, pointing to the
        # rename; the names they have already are accepted.
        with self.assertRaisesRegex(fleet_setup.SetupError, "would give installed crew new IDs: vireo's Claude 1 "
                                    "\\(avocet would become lark\\).*rename-officers --crew-names.*Nothing was "
                                    "changed"):
            self.rerun(answers, config, "--crew-names", "Vireo=Lark,Castor,Pollux,Spica")
        self.rerun(answers, config, "--crew-names", "Vireo=AVOCET,Castor,Pollux,Spica")
        # A fleet installed before crew names keeps its slot names, which it may also give.
        for captain in config["captains"]:
            captain.pop("crewNames")
        with self.assertRaisesRegex(fleet_setup.SetupError, "ouzel's Claude 1 \\(claude-1 would become rigel\\)"):
            self.rerun({**answers, "crewNames": {}}, config, "--crew-names", "Ouzel=Rigel,Deneb,Mira,Sirius")
        self.rerun({**answers, "crewNames": {}}, config, "--crew-names", "Ouzel=Claude 1,Claude 2,Codex 1,Codex 2")
        # Crew named by rename-officers keep their installed IDs under their names (crewIds), and take the same
        # names again, as any later run may pass them; another name is still refused.
        slots = ["claude-1", "claude-2", "codex-1", "codex-2"]
        config["captains"][0].update(crewNames=dict(zip(slots, ["Rigel", "Deneb", "Mira", "Sirius"], strict=True)),
                                     crewIds={slot: slot for slot in slots})
        renamed = {**answers, "crewNames": {"ouzel": config["captains"][0]["crewNames"]},
                   "crewIds": {"ouzel": config["captains"][0]["crewIds"]}}
        again = self.rerun(renamed, config, "--crew-names", "Ouzel=rigel,Deneb,Mira,Sirius")
        self.assertEqual((again["crewNames"]["ouzel"]["claude-1"], again["crewIds"]["ouzel"]["claude-1"]),
                         ("rigel", "claude-1"))
        with self.assertRaisesRegex(fleet_setup.SetupError, "ouzel's Claude 1 \\(claude-1 would become canopus\\)"):
            self.rerun(renamed, config, "--crew-names", "Ouzel=Canopus,Deneb,Mira,Sirius")

    def test_rejects_unsafe_or_ambiguous_answers(self):
        cases = [
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Atlas"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--admin", "ouzel"],
            # Names that differ only by case are one name on IRC and in the API.
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel, OUZEL"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--admin", "NickServ"],
            # A ship channel, #<captain-id>, may not be one of the fleet's own standard channels.
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", f"Ouzel, X {COMMAND_SUFFIX.title()}"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "X Starbase"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "NickServ"],
            ["--name", "X", "--rear-admiral", "9lives", "--captains", "Ouzel"],
            # A ship's name is at most 64 characters.
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel" + "!" * 60],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--irc", "remote", "--irc-host", "localhost"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--ssh-from", "0.0.0.0/0; rm"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--repositories", "http://example.com/a.git"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel",
             "--repositories", "https://user:secret@example.com/a.git"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--repositories", "https://example.com/9lives.git"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel",
             "--repositories", "https://example.com/a/web.git,https://example.com/b/web.git"],
            ["--name", "X", "--rear-admiral", "Atlas", "--captains", "Ouzel",
             "--repositories", ",".join(f"https://example.com/r{index}.git" for index in range(10))],
        ]
        for argv in cases:
            with self.subTest(argv=argv), self.assertRaises(fleet_setup.SetupError):
                answers_for(argv)
        with self.assertRaises(fleet_setup.SetupError):
            answers_for(["--rear-admiral", "Atlas", "--captains", "Ouzel"])

    def test_operator_sign_in_settings_survive_a_rerun(self):
        api_env = fleet_setup.INPUTS / "api.env"
        api_env.write_text("AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\n")
        self.assertTrue(fleet_setup.dev_auth_enabled())
        api_env.write_text("AUTH_PROVIDERS=workos\nENABLE_DEV_AUTH=false\nWORKOS_CLIENT_ID=client_example\n")
        self.assertFalse(fleet_setup.dev_auth_enabled())
        answers, _, _ = answers_for(["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"])
        store = fleet_setup.Secrets(answers["slug"], None)
        payload = Path(self.directory.name) / "payload"
        (payload / "subspace-api").mkdir(parents=True)
        (payload / "subspace-api" / "compose.yaml").write_text("services: {}\n")
        (payload / "subspace-web").mkdir()
        (payload / "subspace-web" / "package.json").write_text("{}\n")
        with patch.object(fleet_setup, "PAYLOAD", payload), \
                patch.object(fleet_setup, "API_DIR", Path(self.directory.name) / "api"), \
                patch.object(fleet_setup, "compose"):
            mode = fleet_setup.api_mode(answers)
            self.assertEqual(mode.registration, "operator")
            fleet_setup.api_up(answers, store, fleet_setup.planned_irc_hook(answers, mode), mode)
        written = api_env.read_text()
        self.assertIn("AUTH_PROVIDERS=workos\n", written)
        self.assertIn("ENABLE_DEV_AUTH=false\n", written)
        self.assertIn("WORKOS_CLIENT_ID=client_example\n", written)
        self.assertIn("POSTGRES_PASSWORD=", written)

    def test_the_api_build_gets_the_web_app_beside_it(self):
        answers, _, _ = answers_for(["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"])
        store = fleet_setup.Secrets(answers["slug"], None)
        payload = Path(self.directory.name) / "payload"
        (payload / "subspace-api").mkdir(parents=True)
        (payload / "subspace-api" / "compose.yaml").write_text("services: {}\n")
        api_dir = Path(self.directory.name) / "opt" / "api"

        def up():
            with patch.object(fleet_setup, "PAYLOAD", payload), patch.object(fleet_setup, "API_DIR", api_dir), \
                    patch.object(fleet_setup, "compose") as compose:
                fleet_setup.api_up(answers, store, hook_of(answers), fleet_setup.api_mode(answers))
            return compose

        # A payload without the web app stops before anything is built.
        with self.assertRaisesRegex(fleet_setup.SetupError, "subspace-web/package.json"):
            up()
        web = payload / "subspace-web"
        for name in ("package.json", "pnpm-lock.yaml", "src/main.tsx", "node_modules/pkg/index.js",
                     "dist/index.html"):
            (web / name).parent.mkdir(parents=True, exist_ok=True)
            (web / name).write_text("x\n")
        (api_dir.parent / "subspace-web" / "stale").mkdir(parents=True)
        compose = up()
        # Where compose.yaml's ../subspace-web finds it, without installed packages, a build or an earlier copy.
        copied = api_dir.parent / "subspace-web"
        self.assertEqual(sorted(str(path.relative_to(copied)) for path in copied.rglob("*") if path.is_file()),
                         ["package.json", "pnpm-lock.yaml", "src/main.tsx"])
        self.assertTrue((api_dir / "compose.yaml").is_file())
        self.assertIn("--build", compose.call_args.args)

    def test_the_api_compose_file_builds_the_web_app_in(self):
        # A plain docker build gives the API alone; Compose, which the installer builds with, asks for the app.
        api = Path(__file__).resolve().parents[2] / "subspace-api"
        self.assertRegex((api / "Dockerfile").read_text(), r"(?m)^ARG WEB=none$")
        build = (api / "compose.yaml").read_text()
        self.assertRegex(build, r"(?m)^ +args:\n +WEB: build$")
        self.assertRegex(build, r"(?m)^ +additional_contexts:\n +web: \.\./subspace-web$")

    def test_api_up_writes_the_environment_preflight_resolved_never_api_env_reread(self):
        # An operator's api.env edit after preflight (here, after the inputs were published) is not what the API is
        # started with: setup's checks and plan went by the environment preflight resolved.
        answers, _, _ = answers_for(["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"])
        store = fleet_setup.Secrets(answers["slug"], None)
        payload = Path(self.directory.name) / "payload"
        (payload / "subspace-api").mkdir(parents=True)
        (payload / "subspace-api" / "compose.yaml").write_text("services: {}\n")
        (payload / "subspace-web").mkdir()
        (payload / "subspace-web" / "package.json").write_text("{}\n")
        api_env = fleet_setup.INPUTS / "api.env"
        api_env.write_text("EXAMPLE_OPERATOR_SETTING=kept\n")
        answers["agentListener"] = True
        mode = fleet_setup.api_mode(answers)
        self.assertTrue(mode.registration == "development" and mode.listener)
        api_env.write_text("AUTH_PROVIDERS=workos\nENABLE_DEV_AUTH=false\nWORKOS_CLIENT_ID=client_example\n")
        # Isolation takes its listener from the same ApiMode, never api.env reread (which now has none).
        with patch.object(fleet_setup, "metadata_users", return_value=[]), \
                patch.object(fleet_setup, "officer_users", return_value=["ss-ouzel"]), \
                patch.object(fleet_setup.pwd, "getpwnam", side_effect=KeyError):
            isolation = fleet_setup.isolation_args(answers, [], (False, mode.listener), api_site=False)
        self.assertIn(f"{fleet_setup.AGENT_API_PORT}:ss-ouzel", isolation, "officers admitted to the listener")
        with patch.object(fleet_setup, "PAYLOAD", payload), \
                patch.object(fleet_setup, "API_DIR", Path(self.directory.name) / "api"), \
                patch.object(fleet_setup, "compose"):
            fleet_setup.api_up(answers, store, fleet_setup.planned_irc_hook(answers, mode), mode)
        written = api_env.read_text()
        self.assertTrue(fleet_setup.dev_auth_enabled())
        self.assertIn("EXAMPLE_OPERATOR_SETTING=kept\n", written)
        self.assertNotIn("WORKOS_CLIENT_ID", written)
        # Only the connection values and secrets setup learns then are its own, over the earlier ones.
        self.assertIn(f"DEV_CHANNELS=#{answers['slug']}-starbase\n", written)
        self.assertIn(f"POSTGRES_PASSWORD={store.password('postgres')}\n", written)
        self.assertIn(f"AGENT_PORT={fleet_setup.AGENT_API_PORT}\n", written, "the listener isolation was given")

    def test_the_api_runs_an_agent_listener_for_the_sign_in_organisation(self):
        answers, _, _ = answers_for(["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"])
        store = fleet_setup.Secrets(answers["slug"], None)
        payload = Path(self.directory.name) / "payload"
        (payload / "subspace-api").mkdir(parents=True)
        (payload / "subspace-api" / "compose.yaml").write_text("services: {}\n")
        (payload / "subspace-web").mkdir()
        (payload / "subspace-web" / "package.json").write_text("{}\n")
        api_env = fleet_setup.INPUTS / "api.env"

        def up():
            """The run's ApiMode, which api_up has just written."""
            mode = fleet_setup.api_mode(answers)
            with patch.object(fleet_setup, "PAYLOAD", payload), \
                    patch.object(fleet_setup, "API_DIR", Path(self.directory.name) / "api"), \
                    patch.object(fleet_setup, "compose"):
                fleet_setup.api_up(answers, store, fleet_setup.planned_irc_hook(answers, mode), mode)
            return mode

        def env():
            return dict(line.partition("=")[::2] for line in api_env.read_text().splitlines()
                        if not line.startswith("#"))

        def published():
            return '"127.0.0.1:3001:3001"' in (fleet_setup.INPUTS / "api.override.yaml").read_text()

        # Fresh installs leave it off. Explicit opt-in publishes it on loopback.
        self.assertEqual(up().registration, "development")
        self.assertEqual(env()["AGENT_PORT"], "")
        self.assertFalse(fleet_setup.agent_listener_enabled() or published())
        answers["agentListener"] = True
        self.assertTrue(up().listener)
        answers["agentListener"] = None
        self.assertEqual(env()["AGENT_PORT"], "3001")
        self.assertEqual(env()["AGENT_ORGANISATION"], f"dev:{answers['organisation']}")
        self.assertTrue(fleet_setup.agent_listener_enabled() and published())
        override = (fleet_setup.INPUTS / "api.override.yaml").read_text()
        self.assertIn('"127.0.0.1:3000:3000"', override)
        self.assertNotIn("0.0.0.0", override)
        up()
        self.assertEqual(env()["AGENT_PORT"], "3001")
        # A stale organisation in the installer's own form (dev:<organisation>) follows the fleet's.
        api_env.write_text(api_env.read_text().replace(
            f"AGENT_ORGANISATION=dev:{answers['organisation']}", "AGENT_ORGANISATION=dev:old-organisation"))
        up()
        self.assertEqual(env()["AGENT_ORGANISATION"], f"dev:{answers['organisation']}")
        # Turned off by the operator, with AGENT_PORT= or by deleting it, it stays off on every later run.
        for off in ("AGENT_PORT=\n", ""):
            api_env.write_text(api_env.read_text().replace(f"AGENT_PORT={env()['AGENT_PORT']}\n", off))
            for _ in range(2):
                up()
                self.assertEqual(env()["AGENT_PORT"], "")
                self.assertFalse(fleet_setup.agent_listener_enabled() or published())
        # The operator turns it back on by setting the port.
        api_env.write_text(api_env.read_text().replace("AGENT_PORT=\n", "AGENT_PORT=3001\n"))
        up()
        self.assertTrue(fleet_setup.agent_listener_enabled() and published())
        # Production never gets one.
        api_env.write_text(api_env.read_text() + "NODE_ENV=production\n")
        api_env.write_text(api_env.read_text().replace("NODE_ENV=development\n", ""))
        up()
        self.assertFalse(fleet_setup.agent_listener_enabled() or published())
        # Switching development sign-in off turns it off; a fresh api.env with WorkOS never offers it.
        api_env.write_text("AUTH_PROVIDERS=workos\nENABLE_DEV_AUTH=false\nWORKOS_CLIENT_ID=client_example\n")
        self.assertEqual(up().registration, "operator")
        self.assertEqual(env()["AGENT_PORT"], "")
        self.assertNotIn("AGENT_ORGANISATION", env())
        self.assertFalse(published())

    def test_the_dry_run_previews_the_api_settings_the_real_run_uses(self):
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40, "--no-demo"]
        payload = Path(self.directory.name) / "payload"
        (payload / "subspace-api").mkdir(parents=True)
        (payload / "subspace-api" / "compose.yaml").write_text("services: {}\n")
        (payload / "subspace-web").mkdir()
        (payload / "subspace-web" / "package.json").write_text("{}\n")
        api_env = fleet_setup.INPUTS / "api.env"

        def dry_run():
            seen = []

            def installer(config_path, dry_run=False, secrets_dir=None, quiet=False, **_):
                self.assertTrue(dry_run)
                folder = Path(config_path).parent
                seen.append((json.loads(Path(config_path).read_text()),
                             json.loads((folder / "fleet.secrets.json").read_text())))
                plan_only(config_path, **_)
            with patch.object(fleet_setup.pwd, "getpwnam"), patch.object(fleet_setup, "say"), \
                    setup_stubs.patch_installer(fleet_setup, side_effect=installer):
                fleet_setup.setup(fleet_setup.parse_args([*argv, "--dry-run"]))
            config, secrets = seen[-1]
            return config, validate(config, secrets, check_files=False)

        def mcp(cfg):
            return [runtime.SUBSPACE_MCP_GRANT in runtime.harness_permissions(cfg, stargate_features(cfg), person) for person in cfg["members"]]

        # A new fleet: the officer MCP uses Stargate's signed bridge.
        config, cfg = dry_run()
        self.assertEqual(config["api"], {"url": "http://127.0.0.1:3000", "initiatives": [],
                                         "enrolment": True})
        self.assertEqual(mcp(cfg), [True, True])
        # An installed fleet, unchanged: its saved initiative and the api.env the real run keeps.
        answers, _, _ = answers_for(argv[3:])
        answers["initiativeId"] = "00000000-0000-4000-8000-000000000001"
        fleet_setup.save_answers(answers)
        with patch.object(fleet_setup, "PAYLOAD", payload), \
                patch.object(fleet_setup, "API_DIR", Path(self.directory.name) / "api"), \
                patch.object(fleet_setup, "compose"):
            store = fleet_setup.Secrets(answers["slug"], None)
            fleet_setup.api_up(answers, store, hook_of(answers), fleet_setup.api_mode(answers))
        config, cfg = dry_run()
        self.assertEqual(config["api"]["initiatives"], [answers["initiativeId"]])
        store = fleet_setup.Secrets(answers["slug"], None)
        _, rear, captains = answers_for(argv[3:])
        members = fleet_setup.roster(answers, rear, captains)
        actual = fleet_setup.planned_api_block(answers, fleet_setup.api_mode(answers))
        real = runtime.validate(*fleet_setup.run_inputs(answers, members, store, public_stargate("c" * 40), "a" * 40,
                                                         actual, token="header.payload.signature",
                                                         hook=hook_of(answers)),
                                check_files=False)
        for planned, person in zip(cfg["members"], real["members"]):
            self.assertEqual(runtime.harness_permissions(cfg, stargate_features(cfg), planned), runtime.harness_permissions(real, stargate_features(real), person))
        self.assertEqual(mcp(cfg), [True, True])
        # An earlier fleet keeps its legacy listener until the operator turns it off.
        api_env.write_text(api_env.read_text().replace("AGENT_PORT=\n", "AGENT_PORT=3001\n"))
        config, cfg = dry_run()
        self.assertIn("agentUrl", config["api"])
        self.assertNotIn("enrolment", config["api"])
        # An operator's previous opt-out stays off, even with development sign-in.
        previous_api_env = "AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\n"
        for legacy_off in ("AGENT_PORT=\n", ""):
            api_env.write_text(previous_api_env + legacy_off)
            config, cfg = dry_run()
            self.assertNotIn("agentUrl", config["api"])
            self.assertNotIn("enrolment", config["api"])
            self.assertEqual(mcp(cfg), [False, False])
        argv.append("--no-agent-listener")
        config, cfg = dry_run()
        self.assertNotIn("agentUrl", config["api"])
        self.assertTrue(config["api"]["enrolment"])
        self.assertEqual(mcp(cfg), [True, True])
        # Without development sign-in the real run writes no API settings, nor does the dry run.
        api_env.write_text("AUTH_PROVIDERS=workos\nENABLE_DEV_AUTH=false\n")
        config, cfg = dry_run()
        self.assertNotIn("api", config)

    def test_fleet_service_registration_runs_the_service_only_command_as_root(self):
        fleet_id = "00000000-0000-4000-8000-000000000001"
        request = b'{"stargate":"https://fleet.example.com"}\n'
        with tempfile.TemporaryDirectory() as work, patch.object(fleet_setup, "INPUTS", Path(work)), \
                patch.object(fleet_setup, "compose") as compose:
            (Path(work) / "api.env").touch()
            fleet_setup.register_fleet_services([fleet_id, "-"], io.BytesIO(request))
            compose.assert_called_once_with("exec", "-u", "0", "-T", "api", "bun", "run", "--silent",
                                            "auth:provision-fleet", "--services-for", fleet_id,
                                            input_text=request.decode())
            for arguments, payload, detail in ((["bad-id", "-"], request, "Usage:"),
                                               ([fleet_id, "-"], b" " * (65536 + 1), "64 KiB"),
                                               ([fleet_id, "-"], b"\xff", "UTF-8")):
                with self.assertRaisesRegex(fleet_setup.SetupError, detail):
                    fleet_setup.register_fleet_services(arguments, io.BytesIO(payload))
            self.assertEqual(compose.call_count, 1)

    def test_further_fleet_registration_carries_its_records_and_is_checked(self):
        argv = ["--name", "Fleet Two", "--rear-admiral", "Nova", "--captains", "Lark, Vireo",
                "--irc", "remote", "--irc-host", "irc.example.com", "--no-api"]
        answers, members, config, secrets, _ = self.generate(argv)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.secrets.json", secrets)
        registration = fleet_setup.fleet_registration(answers)
        self.assertEqual((registration["ircHost"], registration["ircPort"], registration["ircTls"]),
                         ("irc.example.com", 6697, True))
        self.assertEqual((registration["starbaseChannel"], registration["commandChannel"]),
                         ("#fleet-two-starbase", f"#fleet-two-{COMMAND_SUFFIX}"))
        # One name per officer: its ID is its agent name and IRC nick, and a ship's channel is its captain's.
        self.assertEqual(registration["rearAdmiral"], {
            "name": "nova", "ircNick": "nova", "defaultModel": "claude-fable-5-2",
            "serviceTokenClientId": "nova@agents.example.com"})
        self.assertEqual([(row["name"], row["ship"], row["channel"], row["ircNick"], row["defaultModel"])
                          for row in registration["captains"]],
                         [("lark", "Lark", "#lark", "lark", "claude-opus-5-6"),
                          ("vireo", "Vireo", "#vireo", "vireo", "claude-opus-5-6")])
        self.assertNotIn("Password", fleet_setup.json.dumps(registration))
        # Its Fleet API is off, so the bundle says it has no address.
        self.assertIsNone(registration["fleetApiUrl"])
        # The first fleet's VM registers it, with its initiative, and a re-run changes nothing.
        fleet_setup.write_json(fleet_setup.INPUTS / "answers.json", {"api": True, "slug": "fleet-one", "initiativeId": "own"})
        (fleet_setup.INPUTS / "api.env").write_text("AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\n")
        api = fixture.Subspace()
        with fake_api(api), patch.object(fleet_setup, "api_token", return_value="admin"):
            fleet_setup.register_fleet(registration)
            writes = len(api.writes)
            fleet_setup.register_fleet(registration)
        self.assertEqual(len(api.writes), writes)
        self.assertEqual(api.summary()["fleets"]["fleet-two"]["commandChannel"], f"#fleet-two-{COMMAND_SUFFIX}")
        self.assertEqual(api.summary()["ships"], [("Lark", "#lark"), ("Vireo", "#vireo")])
        self.assertEqual([row[:3] for row in api.summary()["agents"]], [
            ("lark", "captain", "lark"), ("nova", "rearAdmiral", "nova"), ("vireo", "captain", "vireo")])
        [initiative] = [row for row in api.initiatives.values() if row["name"] == "Fleet Two"]
        self.assertEqual((initiative["channels"], initiative["fleetId"]), ("", api.fleet_by("fleet-two")["id"]))
        captain = registration["captains"][0]
        bad = [
            {**registration, "slug": "fleet-one"},
            {**registration, "slug": "Fleet Two"},
            {**registration, "ircPort": "6697"},
            {**registration, "starbaseChannel": "#fleet-one-starbase"},
            {**registration, "commandChannel": None},
            {**registration, "captains": [{**captain, "channel": "#fleet-two-command"}]},
            {**registration, "captains": [{**captain, "channel": "#vireo"}]},
            {**registration, "captains": [{**captain, "name": "Lark-Prime"}]},
            {**registration, "captains": [captain, captain]},
            {**registration, "rearAdmiral": {**registration["rearAdmiral"], "name": "Rear Admiral Nova"}},
            {**registration, "rearAdmiral": {**registration["rearAdmiral"], "ircNick": "9nova"}},
            {**registration, "fleetApiUrl": "http://fleet-two.example.com:8484"},
            {**registration, "fleetApiUrl": "https://operator@fleet-two.example.com"},
            # The desktop's loopback ports carry the first fleet's tunnel.
            {**registration, "fleetApiUrl": "http://127.0.0.1:8484"},
            # A registration from an older installer, with names but no records, is refused.
            {**{key: value for key, value in registration.items() if key not in ("rearAdmiral", "captains")},
             "rearAdmiralName": "Nova", "captainNames": ["Lark"]},
        ]
        for value in bad:
            with self.subTest(value=value), patch.object(fleet_setup, "api_token") as token:
                with self.assertRaises(fleet_setup.SetupError):
                    fleet_setup.register_fleet(value)
                token.assert_not_called()

    def test_further_fleet_registration_carries_only_a_fleet_api_address_it_knows(self):
        argv = ["--name", "Fleet Two", "--rear-admiral", "Nova", "--captains", "Lark",
                "--irc", "remote", "--irc-host", "irc.example.com", "--no-api"]
        fleet_setup.write_json(fleet_setup.INPUTS / "api.env", {})
        (fleet_setup.INPUTS / "api.env").write_text("AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\n")

        def bundle(extra):
            answers, _, config, secrets, _ = self.generate(argv + extra, stargate_api=True)
            fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
            fleet_setup.write_json(fleet_setup.INPUTS / "fleet.secrets.json", secrets)
            return fleet_setup.fleet_registration(answers)

        # Without an address of its own, the bundle leaves it out: the tunnel's loopback end is the first fleet's.
        self.assertNotIn("fleetApiUrl", bundle([]))
        registration = bundle(["--fleet-api-url", "HTTPS://Fleet-Two.Example.ts.net/"])
        self.assertEqual(registration["fleetApiUrl"], "https://fleet-two.example.ts.net")
        fleet_setup.write_json(fleet_setup.INPUTS / "answers.json", {"api": True, "slug": "fleet-one", "initiativeId": "own"})
        api = fixture.Subspace()
        with fake_api(api), patch.object(fleet_setup, "api_token", return_value="admin"):
            fleet_setup.register_fleet(registration)
            writes = len(api.writes)
            fleet_setup.register_fleet(registration)
            self.assertEqual(len(api.writes), writes, "a re-run changes nothing")
            self.assertEqual(api.fleet_by("fleet-two")["fleetApiUrl"], "https://fleet-two.example.ts.net")
            # A bundle without one keeps what the API has; one from a fleet whose Fleet API is off clears it.
            fleet_setup.register_fleet({key: value for key, value in registration.items() if key != "fleetApiUrl"})
            self.assertEqual(len(api.writes), writes)
            fleet_setup.register_fleet({**registration, "fleetApiUrl": None})
            self.assertIsNone(api.fleet_by("fleet-two")["fleetApiUrl"])

    def test_the_fleet_api_address_is_the_tunnel_s_end_unless_given(self):
        api_block = {"url": "http://127.0.0.1:3000", "initiatives": ["00000000-0000-4000-8000-000000000001"]}
        argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"]
        api = fixture.Subspace()
        for extra, stargate_api, address in (
                ([], True, "http://127.0.0.1:8484"),
                (["--fleet-api-url", "https://fleet.example.ts.net:8484/"], True, "https://fleet.example.ts.net:8484"),
                (["--fleet-api-url", "tunnel"], True, "http://127.0.0.1:8484"),
                (["--fleet-api-url", "https://fleet.example.ts.net:8484/"], False, None)):
            _, _, config, secrets, _ = self.generate(argv + extra, api_block, stargate_api)
            with self.subTest(extra=extra, stargate_api=stargate_api), fake_api(api):
                fleet_setup.register_own("admin", config, secrets)
                writes = len(api.writes)
                fleet_setup.register_own("admin", config, secrets)
                self.assertEqual(len(api.writes), writes, "a re-run changes nothing")
                self.assertEqual(api.fleet_by("example-fleet")["fleetApiUrl"], address)
        # A later run keeps the saved answer; 'tunnel' goes back to the tunnel's end.
        saved = {"fleetApiUrl": "https://fleet.example.ts.net"}
        self.assertEqual(fleet_setup.gather(fleet_setup.parse_args(["--non-interactive", *argv]), saved)["fleetApiUrl"],
                         "https://fleet.example.ts.net")
        self.assertNotIn("fleetApiUrl", fleet_setup.gather(
            fleet_setup.parse_args(["--non-interactive", *argv, "--fleet-api-url", "tunnel"]), saved))
        for extra in (["--fleet-api-url", "http://fleet.example.ts.net:8484"],
                      ["--fleet-api-url", "https://fleet.example.ts.net/?token=x"],
                      ["--fleet-api-url", "https://fleet.example.ts.net", "--stargate-api", "off"]):
            with self.subTest(extra=extra), self.assertRaises(fleet_setup.SetupError):
                answers_for(argv + extra)

    def test_setup_registers_the_fleet_its_ships_and_officers_without_dispatch(self):
        api_block = {"url": "http://127.0.0.1:3000", "initiatives": ["00000000-0000-4000-8000-000000000001"]}
        _, _, config, secrets, _ = self.generate(
            ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"], api_block)
        api = fixture.Subspace()
        with fake_api(api):
            records = fleet_setup.register_own("admin", config, secrets)
            writes = len(api.writes)
            fleet_setup.register_own("admin", config, secrets)
        self.assertEqual(len(api.writes), writes)
        self.assertEqual(records["rearAdmiral"]["ircNick"], "atlas")
        self.assertEqual(api.summary()["fleets"]["example-fleet"]["starbaseChannel"], "#example-fleet-starbase")
        self.assertEqual(api.summary()["agents"], [
            ("atlas", "rearAdmiral", "atlas", None, True), ("ouzel", "captain", "ouzel", "Ouzel", True)])
        # The desktop's local IRC endpoint is what the fleet records.
        self.assertEqual((api.fleet_by("example-fleet")["ircHost"], api.fleet_by("example-fleet")["ircTls"]),
                         ("127.0.0.1", False))

    def test_initiative_is_found_or_created_without_channels(self):
        api = fixture.Subspace()
        with fake_api(api):
            created = fleet_setup.fleet_initiative("t", "Fleet", "f")
            self.assertEqual(api.initiatives[created]["channels"], "")
            # Found again by its saved ID or by name; another fleet's initiative of that name is never taken.
            self.assertEqual(fleet_setup.fleet_initiative("t", "Fleet", "f", created), created)
            self.assertEqual(fleet_setup.fleet_initiative("t", "Fleet", "f"), created)
            api.call("POST", "/fleets", {"slug": "other", "name": "Other"})
            api.initiatives[created]["fleetId"] = api.fleet_by("other")["id"]
            self.assertNotEqual(fleet_setup.fleet_initiative("t", "Fleet", "f"), created)
        self.assertNotIn("PATCH", api.counts)

    def test_an_adopted_initiative_is_kept_as_the_fleets_by_its_id(self):
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--no-demo"]
        adopted = "0000000A-0000-4000-8000-00000000000B"
        answers, _, _ = answers_for([*base, "--initiative", adopted])
        self.assertEqual(answers["initiativeId"], adopted.lower())
        with self.assertRaisesRegex(fleet_setup.SetupError, "must be an initiative's UUID"):
            answers_for([*base, "--initiative", "Local workspace"])
        # Kept on later runs, and '' goes back to finding one by the fleet's name.
        fleet_setup.save_answers(answers)
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator"])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
            self.assertEqual(fleet_setup.gather(args, saved)["initiativeId"], adopted.lower())
            args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--initiative", ""])
            self.assertNotIn("initiativeId", fleet_setup.gather(args, saved))
        # Only --initiative on the run adopts: setup takes the initiative it names though the admin is not a member
        # and another fleet has it, and moves it once the fleet is registered. A recorded one that another fleet
        # has since taken stays there, with a warning; one that is gone is replaced by the name search.
        api = fixture.Subspace()
        api.call("POST", "/fleets", {"slug": "local", "name": "Local fleet"})
        api.call("POST", "/fleets", {"slug": "example-fleet", "name": "Example Fleet"})
        adopted, local = adopted.lower(), api.fleet_by("local")["id"]
        api.initiatives[adopted] = {"id": adopted, "name": "Local workspace", "fleetId": local, "channels": ""}

        def call(_token, method, path, body=None):
            if path == "/me/initiatives":
                return {"items": []}
            try:
                return api.call(method, path, body)
            except fixture.Refusal as refusal:
                raise fleet_setup.ApiError("refused", refusal.status) from None

        said = []
        with patch.object(fleet_setup, "api_call", side_effect=call), \
                patch.object(fleet_setup, "say", side_effect=said.append):
            self.assertEqual(fleet_setup.fleet_initiative("t", "Example Fleet", "example-fleet", adopted, adopt=True),
                             adopted)
            self.assertIsNone(fleet_setup.fleet_initiative("t", "Example Fleet", "example-fleet", adopted,
                                                           hint="; or not"))
            self.assertEqual(said[-1], f"WARNING: initiative Local workspace ({adopted}), recorded as fleet "
                             "example-fleet's, now belongs to fleet Local fleet (local). Setup leaves it there and "
                             "registers no initiative for example-fleet on this run: only an explicit adoption moves "
                             f"one. To move it back, run 'sudo subspace-fleetctl assign {adopted} example-fleet'; or "
                             "not.")
            self.assertEqual((api.initiatives[adopted]["fleetId"], api.counts["PUT"]), (local, 0))
            fleet_setup.adopt_initiative("t", "example-fleet", adopted)
            self.assertEqual(api.initiatives[adopted]["fleetId"], ours := api.fleet_by("example-fleet")["id"])
            self.assertEqual(said[-1], f"assigned initiative Local workspace ({adopted}) to this fleet, moving it "
                             "from fleet Local fleet (local)")
            fleet_setup.adopt_initiative("t", "example-fleet", adopted)
            self.assertEqual(api.counts["PUT"], 1)
            # Now the fleet's own, the recorded ID stands, with no move.
            self.assertEqual(fleet_setup.fleet_initiative("t", "Example Fleet", "example-fleet", adopted), adopted)
            self.assertEqual(api.initiatives[adopted]["fleetId"], ours)
            gone = "00000000-0000-4000-8000-00000000dead"
            self.assertNotIn(fleet_setup.fleet_initiative("t", "Example Fleet", "example-fleet", gone),
                             (gone, adopted))

    def test_adopting_an_initiative_preserves_other_fleets(self):
        initiative = "00000000-0000-4000-8000-0000000000a1"
        row = {"id": initiative, "name": "Shared work", "fleetId": None, "fleetIds": [],
               "effectiveFleetIds": ["first"], "version": 4}

        def call(_token, method, path, body=None):
            if (method, path) == ("GET", "/me/initiatives"):
                return {"items": [row]}
            if (method, path) == ("GET", "/fleets/second"):
                return {"id": "second"}
            if (method, path) == ("GET", f"/initiatives/{initiative}"):
                return row
            self.assertEqual((method, path, body),
                             ("PUT", f"/initiatives/{initiative}/fleets", {"fleetIds": ["first", "second"], "version": 4}))
            row["effectiveFleetIds"] = row["fleetIds"] = body["fleetIds"]

        with patch.object(fleet_setup, "api_call", side_effect=call) as api:
            fleet_setup.adopt_initiative("t", "second", initiative, adopt=False)
            self.assertIsNone(fleet_setup.fleet_initiative("t", "Second", "second", initiative))
            self.assertEqual(row["fleetIds"], [])
            fleet_setup.adopt_initiative("t", "second", initiative)
            self.assertEqual(fleet_setup.fleet_initiative("t", "Second", "second", initiative), initiative)
            fleet_setup.adopt_initiative("t", "second", initiative)
            self.assertEqual(sum(entry.args[1] == "PUT" for entry in api.call_args_list), 1)

    def test_a_first_local_api_run_isolates_all_service_accounts_and_writes_its_irc_hook(self):
        # A fresh single-VM fleet: local Ergo and a local API with development sign-in. api_up runs for real but for
        # Compose, after publishing, so the guard sees its writes, the IRC hook files among them (0444).
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                "--irc-auth", "password", "--agent-listener"]
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {"sites": [{
            "name": "tracker", "hosts": ["fleet.example.com"], "address": "10.20.1.4", "upstream": "api",
            "certificate": "fleet.crt", "key": "fleet.key", "allow": ["10.20.1.5/32"],
        }]})
        api = fixture.Subspace()
        payload = Path(self.directory.name) / "payload"
        (payload / "subspace-api").mkdir(parents=True)
        (payload / "subspace-api" / "compose.yaml").write_text("services: {}\n")
        (payload / "subspace-web").mkdir()
        (payload / "subspace-web" / "package.json").write_text("{}\n")
        installed = []
        events = []
        state = Path(self.directory.name) / "state"
        users = {"root": SimpleNamespace(pw_uid=0, pw_gid=0), "operator": SimpleNamespace(pw_uid=1000)}

        def useradd(*command):
            user, home = command[-1], command[command.index("--home-dir") + 1]
            users[user] = SimpleNamespace(pw_uid=900 + len(users), pw_dir=str(home))

        def run(*command, **_):
            if command[:2] == (fleet_setup.HERE / "lockdown.sh", "isolate"):
                events.append("isolate")
                grants = {value for flag, value in zip(command[2:], command[3:]) if flag == "--port-user"}
                self.assertEqual(grants, {"3000:ss-fleet-web", "3001:ss-atlas", "3001:ss-ouzel",
                                          f"5432:{runtime.VIEW}", f"5432:{runtime.VIEW_READER}"})
                for grant in grants:
                    self.assertIn(grant.split(":")[1], users)
            return ""

        def installer(path, dry_run=False, prepare=None, result=None, **_):
            if result:
                config = json.loads(path.read_text())
                private = json.loads(path.with_name("fleet.secrets.json").read_text())
                result.write_text(json.dumps(runtime.plan_result(validate(config, private, check_files=False)).wire()))
            installed.append((path, dry_run))
            if not result:
                events.append("install")

        def call(_token, method, path, body=None):
            if method == "POST" and path == "/fleets/example-fleet/enrolment-tokens":
                return {"token": "senr1." + "B" * 64}
            return api.call(method, path, body)
        with setup_stubs.effective_uid(fleet_setup, 0), \
                patch.object(runtime.people, "REGISTRY_OWNER", os.getuid()), \
                patch.object(runtime.pwd, "getpwnam", users.__getitem__), patch.object(runtime, "STATE", state), \
                patch.object(runtime, "run", side_effect=useradd), \
                patch.object(runtime.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=0)), \
                patch.object(runtime.os, "chown"), patch.object(runtime.os, "fchown"), \
                patch.object(fleet_setup, "PAYLOAD", payload), \
                patch.object(fleet_setup, "API_DIR", Path(self.directory.name) / "opt" / "api"), \
                patch.object(fleet_setup, "compose", side_effect=lambda *_, **__: events.append("api")), \
                setup_stubs.host_commands(fleet_setup, side_effect=run), setup_stubs.patch_installer(fleet_setup, installer), \
                patch.object(fleet_setup, "history_database", return_value=None), \
                patch.object(fleet_setup, "api_token", return_value="header.payload.signature"), \
                patch.object(fleet_setup, "api_call", side_effect=call), \
                patch.object(fleet_setup, "irc_source", return_value="a" * 40), patch.object(fleet_setup, "say"), \
                patch.object(fleet_setup, "summary", side_effect=fleet_setup.PostActivationError("stop here")), \
                self.assertRaisesRegex(fleet_setup.SetupError, "stop here"):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        # One real prepare, then the install, which the guard let through.
        self.assertEqual([dry_run for _, dry_run in installed], [False, False])
        self.assertEqual(events[0], "isolate")
        self.assertIn("api", events[1:-1])
        self.assertEqual(events[-1], "install")
        self.assertEqual(events.count("isolate"), 1)
        for name in ("hook-token", "credential-secret"):
            self.assertEqual(stat.S_IMODE((fleet_setup.INPUTS / "api-irc-auth" / name).stat().st_mode), 0o444)

    def test_the_irc_hook_files_are_written_through_the_guard(self):
        environment = {"AUTH_PROVIDERS": "dev", "ENABLE_DEV_AUTH": "true"}
        answers = {"irc": "local", "organisation": "local"}
        store = fleet_setup.Secrets("example-fleet", None)
        for existing in (False, True):
            with self.subTest(existing=existing):
                folder = fleet_setup.INPUTS / "api-irc-auth"
                if existing:
                    # From an earlier run, with modes setup now corrects.
                    folder.chmod(0o755)
                    (folder / "hook-token").chmod(0o600)
                guard = setup_inputs.Guard(fleet_setup.INPUTS, fleet_setup.INSTALL_INPUTS,
                                           setup_inputs.tree(fleet_setup.INPUTS))
                with patch.object(fleet_setup, "GUARD", guard):
                    apply_irc_hook(dict(environment), store, fleet_setup.desired_irc_hook(answers, dict(environment)))
                guard.check()
                self.assertEqual(stat.S_IMODE((folder / "hook-token").stat().st_mode), 0o444)
                self.assertEqual(stat.S_IMODE(folder.stat().st_mode), 0o700)
        # A hand edit is refused when setup sets its mode, not taken for setup's own.
        (folder / "hook-token").chmod(0o600)
        (folder / "hook-token").write_text("by hand\n")
        with patch.object(fleet_setup, "GUARD", guard), \
                self.assertRaisesRegex(setup_inputs.Changed, "hook-token changed after setup checked"):
            fleet_setup.set_mode(folder / "hook-token", 0o444)
        self.assertEqual(stat.S_IMODE((folder / "hook-token").stat().st_mode), 0o600)

    def test_a_signed_local_fleet_with_fleet_checkout_reruns_with_an_adopted_initiative(self):
        # A local API with signed access: the plan and the registration both validate the enrolled fleet, which
        # fleetCheckout needs; the admin's development token stays the registration's own credential.
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                "--irc-auth", "password", "--stargate-api", "on"]
        api = fixture.Subspace()
        workspace = "00000000-0000-4000-8000-0000000000a1"
        api.initiatives[workspace] = {"id": workspace, "name": "Workspace", "fleetId": None, "channels": ""}
        tokens = []

        def call(token, method, path, body=None):
            tokens.append(token)
            if method == "POST" and path == "/fleets/example-fleet/enrolment-tokens":
                return {"token": "senr1." + "B" * 64}
            return api.call(method, path, body)

        def setup(*extra):
            checked = []

            def installer(path, *, result=None, **_):
                cfg = validate(json.loads(path.read_text()), json.loads(path.with_name("fleet.secrets.json").read_text()),
                               check_files=False)
                checked.append(cfg)
                if result:
                    result.write_text(json.dumps(runtime.plan_result(cfg).wire()))

            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(runtime, "directory"), patch.object(runtime, "account"), \
                    patch.object(stargate_source, "stage_stargate", setup_stubs.staged_checkout({"src/api/v1/server.ts"})), \
                    setup_stubs.patch_installer(fleet_setup, side_effect=installer), \
                    setup_stubs.host_commands(fleet_setup), patch.object(fleet_setup, "api_up", return_value=True), \
                    patch.object(fleet_setup, "history_database", return_value=None), \
                    patch.object(fleet_setup, "agent_listener_enabled", return_value=False), \
                    patch.object(fleet_setup, "api_token", return_value="header.payload.signature"), \
                    patch.object(fleet_setup, "api_call", side_effect=call), \
                    patch.object(fleet_setup, "irc_source", return_value="a" * 40), patch.object(fleet_setup, "say"), \
                    patch.object(fleet_setup, "installed_features", return_value=runtime.StargateFeatures(
                        Path("/unused"), frozenset({"fleet_api"}), frozenset(), {}, runtime.APP / "bin/bun",
                        frozenset(runtime.STARGATE_FEATURES))), \
                    patch.object(fleet_setup, "summary", side_effect=fleet_setup.PostActivationError("stop here")), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "stop here"):
                fleet_setup.setup(fleet_setup.parse_args([*argv, *extra]))
            return checked

        setup()
        installed = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
        self.assertTrue(installed["api"]["enrolment"])
        channel_status = {"intervalMinutes": 15, "fleet": "example-fleet"}
        installed["api"]["channelStatus"] = channel_status
        installed.update(repositories=[{"id": "project", "url": "https://github.com/example/project.git"}],
                         fleetCheckout={"defaultRepository": "project", "calendar": "*-*-* 03:00:00 UTC"})
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", installed)
        tokens.clear()
        fleet_api_url = "https://fleet.example.com"
        checked = setup("--initiative", workspace, "--fleet-api-url", fleet_api_url)
        # The check and the install both validated fleetCheckout with the Fleet API and signed access.
        self.assertEqual([(cfg["fleetCheckout"]["defaultRepository"], cfg["api"]["enrolment"]) for cfg in checked],
                         [("project", True), ("project", True)])
        self.assertEqual([(cfg["api"]["fleetApiUrl"], cfg["api"]["channelStatus"]) for cfg in checked],
                         [(fleet_api_url, channel_status)] * 2)
        saved_api = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")["api"]
        self.assertEqual((saved_api["fleetApiUrl"], saved_api["channelStatus"], saved_api["initiatives"]),
                         (fleet_api_url, channel_status, [workspace]))
        ours = api.fleet_by("example-fleet")["id"]
        self.assertEqual(api.initiatives[workspace]["fleetId"], ours)
        self.assertEqual(set(tokens), {"header.payload.signature"})

    def test_only_initiative_on_the_run_adopts_and_only_one_that_exists(self):
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                "--irc-auth", "password"]
        api = fixture.Subspace()
        api.call("POST", "/fleets", {"slug": "local", "name": "Local fleet"})
        local, workspace = api.fleet_by("local")["id"], "00000000-0000-4000-8000-0000000000a1"
        missing = "00000000-0000-4000-8000-00000000dead"
        api.initiatives[workspace] = {"id": workspace, "name": "Local workspace", "fleetId": local, "channels": ""}

        def call(_token, method, path, body=None):
            if method == "POST" and path == "/fleets/example-fleet/enrolment-tokens":
                self.assertEqual(body, {"expiresInSeconds": 3600, "maxUses": 2})
                return {"token": "senr1." + "B" * 64}
            try:
                return api.call(method, path, body)
            except fixture.Refusal as refusal:
                raise fleet_setup.ApiError("refused", refusal.status) from None

        def setup(*extra):
            """A real run, with the API, the installer and the VM's commands stubbed, up to its summary."""
            said = []
            with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(runtime, "directory"), patch.object(runtime, "account"), \
                    setup_stubs.patch_installer(fleet_setup, side_effect=plan_only), setup_stubs.host_commands(fleet_setup), \
                    patch.object(fleet_setup, "api_up", return_value=True), \
                    patch.object(fleet_setup, "history_database", return_value=None), \
                    patch.object(fleet_setup, "agent_listener_enabled", return_value=False), \
                    patch.object(fleet_setup, "api_token", return_value="header.payload.signature"), \
                    patch.object(fleet_setup, "api_call", side_effect=call), \
                    patch.object(fleet_setup, "seed_demo") as seed, \
                    patch.object(fleet_setup, "irc_source", return_value="a" * 40), \
                    patch.object(fleet_setup, "say", side_effect=said.append), \
                    patch.object(fleet_setup, "summary", side_effect=fleet_setup.PostActivationError("stop here")), \
                    self.assertRaises(fleet_setup.SetupError) as stopped:
                fleet_setup.setup(fleet_setup.parse_args([*argv, *extra]))
            answers = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
            return str(stopped.exception), answers.get("initiativeId"), said, seed.called

        # An --initiative that does not exist stops the run before any tracker record changes, and is not recorded.
        writes = list(api.writes)
        error, recorded, _, seeded = setup("--initiative", missing)
        self.assertIn(f"There is no initiative {missing} in the development organisation", error)
        self.assertEqual((recorded, seeded, api.writes), (None, False, writes))
        # One that exists is adopted, moved from the fleet that had it once this fleet is registered.
        error, recorded, said, _ = setup("--initiative", workspace)
        ours = api.fleet_by("example-fleet")["id"]
        self.assertEqual((error, recorded, api.initiatives[workspace]["fleetId"]), ("stop here", workspace, ours))
        self.assertIn(f"assigned initiative Local workspace ({workspace}) to this fleet, moving it from fleet Local "
                      "fleet (local)", said)
        self.assertEqual(fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")["api"]["initiatives"], [workspace])
        # Taken back by the other fleet, a routine rerun leaves it there, registers none and keeps the answer.
        api.initiatives[workspace]["fleetId"] = local
        puts = api.counts["PUT"]
        error, recorded, said, _ = setup()
        self.assertEqual((error, recorded, api.initiatives[workspace]["fleetId"], api.counts["PUT"]),
                         ("stop here", workspace, local, puts))
        self.assertEqual(fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")["api"]["initiatives"], [])
        self.assertTrue(any(line.startswith(f"WARNING: initiative Local workspace ({workspace}), recorded as fleet "
                                            "example-fleet's, now belongs to fleet Local fleet (local).")
                            and f"or setup with --initiative {workspace}; to have setup find or create one by the "
                            "fleet's name instead, pass --initiative ''." in line for line in said))
        # A mistyped --initiative on a fleet with one keeps the recorded one.
        error, recorded, _, _ = setup("--initiative", missing)
        self.assertEqual((error.startswith(f"There is no initiative {missing}"), recorded), (True, workspace))

    def test_teams_with_key_vault_needs_a_separate_gateway_user(self):
        _, _, config, private, _ = self.generate(
            ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel"])
        config["stakeholders"] = {"teams": {"botClientId": fixture.FLEET, "tenantId": fixture.INITIATIVE,
                                           "users": [fixture.ADMIN]}}
        config["harness"] = {"type": "opencode"}
        config["rearAdmiral"]["harness"] = {"type": "claude-sdk"}
        fleet = validate(config, private, check_files=False)
        self.assertEqual(fleet["members"][0]["harness"]["type"], "claude-sdk")
        answers = {"keyVault": "example-vault"}
        with self.assertRaisesRegex(fleet_setup.SetupError, "could use the VM's Key Vault identity"):
            fleet_setup.check_teams_metadata_user(answers, runtime.plan_result(fleet).teams_user)
        self.assertEqual(runtime.gateway_account(fleet["members"][0]), ("ss-atlas", runtime.STATE / "agents" / "atlas"))
        self.assertEqual(runtime.plan_result(fleet).teams_user, "ss-atlas")
        del config["rearAdmiral"]["harness"]
        fleet = validate(config, private, check_files=False)
        self.assertEqual(runtime.gateway_account(fleet["members"][0]), (runtime.GATEWAY, runtime.STATE / "gateway"))
        self.assertEqual(runtime.plan_result(fleet).teams_user, runtime.GATEWAY)
        fleet_setup.check_teams_metadata_user(answers, runtime.plan_result(fleet).teams_user)
        self.assertIsNone(runtime.plan_result({**fleet, "integrations": {"teams": None}}).teams_user)


class TrackerOwnershipTests(unittest.TestCase):
    """The warning when a fleet's tracker projects belong to another fleet, whose officers alone may assign them."""

    FLEET, LOCAL = "00000000-0000-4000-8000-0000000000f1", "00000000-0000-4000-8000-0000000000f2"
    WORKSPACE, CHILD, OWN = ("00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2",
                             "00000000-0000-4000-8000-0000000000a3")

    def api(self, projects, kind="agent"):
        """GETs as the API answers them to the fleet's rear admiral (subspace-api src/api.ts, src/github.ts)."""
        fleets = {self.FLEET: {"slug": "example-fleet", "name": "Example Fleet"},
                  self.LOCAL: {"slug": "local", "name": "Local fleet"}}
        initiatives = {
            self.WORKSPACE: {"name": "Local workspace", "fleetId": self.LOCAL, "parentId": None},
            self.CHILD: {"name": "Gateway work", "fleetId": None, "parentId": self.WORKSPACE},
            self.OWN: {"name": "Example Fleet", "fleetId": self.FLEET, "parentId": None},
        }
        calls = []

        def get(path):
            calls.append(path)
            route, _, query = path.partition("?")
            if route == "/me":
                return {"kind": kind, "fleetId": self.FLEET if kind == "agent" else None}
            if route == "/repositories/projects":
                repository = parse_qs(query)["repository"][0]
                return {"items": [row for row in projects if row["repository"] == repository], "nextCursor": None}
            initiative = route.removeprefix("/initiatives/")
            row = initiatives[initiative]
            return {"id": initiative, **row, "fleet": fleets.get(row["fleetId"])}
        return get, calls

    def project(self, key, repository, initiative):
        return {"id": f"project-{key}", "key": key, "repository": repository, "initiativeId": initiative}

    def test_another_fleets_projects_are_named_with_the_initiative_to_adopt(self):
        projects = [self.project("WEB", "example/project", self.WORKSPACE),
                    self.project("GATE", "example/gateway", self.CHILD),
                    self.project("WEB", "example/library", self.WORKSPACE),
                    self.project("DOC", "example/library", None),
                    self.project("OWN", "example/library", self.OWN)]
        get, calls = self.api(projects)
        repositories = ["example/project", "example/gateway", "example/library"]
        lines = fleet_setup.ownership_lines(get, repositories, assigns=True)
        warning = ("WARNING: tracker project {} ({}) belongs to fleet Local fleet (local) through initiative Local "
                   "workspace ({}), so this fleet's officers are refused when they assign its issues or mark them "
                   "Ready for agents. To make it this fleet's, run setup again with --initiative {}, which assigns "
                   "it, and all below it, to this fleet.")
        # GATE's own initiative has no fleet, so its nearest ancestor with one decides; WEB is named once.
        self.assertEqual(lines, [
            warning.format("WEB", "example/project", self.WORKSPACE, self.WORKSPACE),
            warning.format("GATE", "example/gateway", self.WORKSPACE, self.WORKSPACE),
            "tracker projects DOC, OWN belong to this fleet or to none, so its officers may assign their issues",
        ])
        self.assertTrue(all(path.startswith(("/me", "/repositories/projects?repository=example%2F", "/initiatives/"))
                            for path in calls))
        # Adopted with --initiative on this run, setup assigns it; the parent's adoption also covers the child's
        # project.
        lines = fleet_setup.ownership_lines(get, repositories, self.WORKSPACE, assigns=True, adopt=True)
        self.assertIn(f"tracker project GATE (example/gateway) belongs to fleet Local fleet (local) through initiative "
                      f"Local workspace ({self.WORKSPACE}); setup assigns the fleet's initiative {self.WORKSPACE}, on "
                      "that path, to this fleet, which makes it this fleet's.", lines)
        self.assertIn(f"setup assigns the fleet's initiative Local workspace ({self.WORKSPACE}) to this fleet, moving "
                      "it from fleet Local fleet (local).", lines)
        self.assertFalse(any(line.startswith("WARNING") for line in lines))
        # Recorded on an earlier run, it stays with the fleet that has it now: only --initiative moves it.
        lines = fleet_setup.ownership_lines(get, repositories, self.WORKSPACE, assigns=True)
        self.assertEqual(lines[:2], [warning.format("WEB", "example/project", self.WORKSPACE, self.WORKSPACE),
                                     warning.format("GATE", "example/gateway", self.WORKSPACE, self.WORKSPACE)])
        self.assertEqual(lines[2], f"WARNING: the fleet's initiative Local workspace ({self.WORKSPACE}) belongs to "
                         "fleet Local fleet (local), and setup leaves it there. To make it this fleet's, run setup "
                         f"again with --initiative {self.WORKSPACE}, which assigns it, and all below it, to this fleet.")
        # One of no fleet the installer assigns, which makes the child's project this fleet's.
        lines = fleet_setup.ownership_lines(get, ["example/gateway"], self.CHILD, assigns=True)
        self.assertEqual(lines, [
            f"tracker project GATE (example/gateway) belongs to fleet Local fleet (local) through initiative Local "
            f"workspace ({self.WORKSPACE}); setup assigns the fleet's initiative {self.CHILD}, on that path, to this "
            "fleet, which makes it this fleet's.",
            f"setup assigns the fleet's initiative Gateway work ({self.CHILD}) to this fleet."])
        # A hosted API, or one without development sign-in: only its administrator can assign the initiative.
        lines = fleet_setup.ownership_lines(get, repositories, self.WORKSPACE, assigns=False)
        put = f'PUT /api/v1/initiatives/{self.WORKSPACE}/fleet with {{"fleetId": "{self.FLEET}"}}'
        self.assertIn(f"ask an administrator of the Subspace API to assign it to this fleet ({put}), and pass "
                      f"--initiative {self.WORKSPACE} to record it as the fleet's.", lines[0])
        self.assertEqual(lines[-2], f"WARNING: the fleet's initiative Local workspace ({self.WORKSPACE}) is not "
                         f"assigned to it but to fleet Local fleet (local): ask an administrator of the Subspace API "
                         f"to assign it to this fleet ({put}).")

    def test_an_initiative_that_does_not_exist_is_named(self):
        get, _ = self.api([self.project("OWN", "example/project", self.OWN)])

        def missing(path):
            if path.startswith("/initiatives/00000000-0000-4000-8000-00000000dead"):
                raise fleet_setup.ApiError("The Subspace API returned HTTP 404.", 404)
            return get(path)
        gone = "00000000-0000-4000-8000-00000000dead"
        self.assertEqual(fleet_setup.ownership_lines(missing, ["example/project"], gone, assigns=True, adopt=True), [
            f"WARNING: the tracker has no initiative {gone}: check the ID given with --initiative; a real run stops "
            "before changing any tracker record."])
        self.assertEqual(fleet_setup.ownership_lines(missing, ["example/project"], gone, assigns=True), [
            f"WARNING: the tracker has no initiative {gone}, which setup recorded as the fleet's; a real run finds or "
            "creates one by the fleet's name."])

    def test_an_adoption_setup_cannot_make_prints_the_administrators_request(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        inputs = Path(directory.name)
        members = [{"id": "atlas", "name": "Atlas", "account": "example-fleet-atlas"}]
        initiative = self.WORKSPACE
        said = []
        def check(answers, adopt=True):
            said.clear()
            fleet_setup.ownership_check({"slug": "example-fleet", "initiativeId": initiative, **answers}, members, {},
                                        adopt=adopt)
            return said

        with patch.object(fleet_setup, "INPUTS", inputs), patch.object(fleet_setup, "say", side_effect=said.append), \
                patch.object(fleet_setup, "agent_reader", agent_reader):
            # Development sign-in off turns the agent listener off too, so no check runs: the request still follows.
            (inputs / "api.env").write_text("AUTH_PROVIDERS=workos\nENABLE_DEV_AUTH=false\nAGENT_PORT=\n")
            self.assertEqual(check({"api": True}), [
                "not checking which fleet owns this fleet's tracker projects: this VM's API has no agent listener",
                f"WARNING: setup cannot assign the initiative given with --initiative ({initiative}) to this fleet, as "
                "this VM's API no longer offers development sign-in, through which setup acts as its administrator. "
                "Ask an administrator to add fleet example-fleet in Subspace under Admin > Initiatives."])
            # A hosted API's officers that have not enrolled yet.
            with patch.object(runtime, "AGENT_SOCKETS", inputs / "agents"), \
                    patch.object(fleet_setup, "installed_features", return_value=runtime.stargate_features(inputs / "stargate")):
                self.assertIn("as a hosted API's administrators keep its records. Ask an administrator to add fleet "
                              "example-fleet in Subspace under Admin > Initiatives.",
                              check({"api": False, "apiUrl": "https://subspace.example.com"})[-1])
            # Without --initiative on this run, or with development sign-in, which setup assigns through, none.
            self.assertEqual(len(check({"api": True}, adopt=False)), 1)
            (inputs / "api.env").write_text("AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\nAGENT_PORT=\n")
            self.assertEqual(len(check({"api": True})), 1)

    def test_nothing_to_warn_about_or_nothing_to_check(self):
        get, _ = self.api([self.project("OWN", "example/project", self.OWN)])
        self.assertEqual(fleet_setup.ownership_lines(get, ["example/project"], self.OWN, assigns=False),
                         ["tracker projects OWN belong to this fleet or to none, so its officers may assign their issues"])
        get, _ = self.api([])
        self.assertEqual(fleet_setup.ownership_lines(get, ["example/project"]), [
            "no tracker project lists this fleet's GitHub repositories, so setup cannot tell which fleet owns its work"])
        get, calls = self.api([], kind="human")
        self.assertIn("is not yet a registered agent", fleet_setup.ownership_lines(get, ["example/project"])[0])
        self.assertEqual(calls, ["/me"])

    def test_the_check_reads_as_the_rear_admiral_and_never_stops_setup(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        inputs = Path(directory.name)
        members = [{"id": "atlas", "name": "Atlas", "account": "example-fleet-atlas"}]
        config = {"repositories": [{"id": "project", "url": "https://github.com/example/project.git"},
                                   {"id": "tool", "url": "https://git.example.com/team/tool.git"}]}
        said = []
        with patch.object(fleet_setup, "INPUTS", inputs), patch.object(fleet_setup, "say", side_effect=said.append), \
                patch.object(fleet_setup, "agent_reader", agent_reader):
            # An API on this VM is read through its agent listener, naming the rear admiral in its header.
            (inputs / "api.env").write_text("AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\nAGENT_PORT=3001\n")
            seen = []

            def urlopen(request, timeout):
                seen.append((request.full_url, request.get_header("X-subspace-agent")))
                raise URLError("refused")
            with patch.object(fleet_setup, "urlopen", side_effect=urlopen):
                fleet_setup.ownership_check({"api": True}, members, config)
            self.assertEqual(seen, [("http://127.0.0.1:3001/api/v1/me", "example-fleet-atlas")])
            self.assertEqual(said, ["could not check which fleet owns this fleet's tracker projects: Could not reach "
                                    "the Subspace API's agent listener for GET /me."])
            (inputs / "api.env").write_text("AGENT_PORT=\n")
            said.clear()
            fleet_setup.ownership_check({"api": True}, members, config)
            self.assertEqual(said, ["not checking which fleet owns this fleet's tracker projects: this VM's API has no "
                                    "agent listener"])
            # A hosted API is read through the rear admiral's signing-proxy socket, once it has enrolled.
            hosted = {"apiUrl": "https://subspace.example.com", "api": False}
            sockets, source = inputs / "agents", inputs / "stargate"
            said.clear()
            with patch.object(runtime, "AGENT_SOCKETS", sockets), \
                    patch.object(fleet_setup, "installed_features", return_value=runtime.stargate_features(source)):
                fleet_setup.ownership_check(hosted, members, config)
                self.assertEqual(said, ["not checking which fleet owns this fleet's tracker projects: the officers "
                                        "have not enrolled with the Subspace API yet"])
                (sockets / "atlas").mkdir(parents=True)
                listener = socket.socket(socket.AF_UNIX)
                self.addCleanup(listener.close)
                listener.bind(str(sockets / "atlas/api.sock"))
                answers = {"/api/v1/me": {"kind": "agent", "fleetId": self.FLEET},
                           "/api/v1/repositories/projects?repository=example%2Fproject&limit=100": {"items": []}}
                commands = []

                def run(command, **_options):
                    commands.append(command)
                    return subprocess.CompletedProcess(command, 0, json.dumps(answers[command[-1]]), "")
                said.clear()
                with patch.object(fleet_setup.subprocess, "run", side_effect=run):
                    fleet_setup.ownership_check(hosted, members, config)
            self.assertEqual(commands[0], [runtime.APP / "bin/bun", source / "src/main.ts", "subspace",
                                           "request", "--socket", sockets / "atlas/api.sock", "/api/v1/me"])
            self.assertEqual(said, ["no tracker project lists this fleet's GitHub repositories, so setup cannot tell "
                                    "which fleet owns its work"])


class AgentDispatchSetupTests(setup_stubs.OfflineStargateTest):
    """Setup asks whether to switch on agent dispatch; unattended, it stays off."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        fleet_setup.INPUTS = Path(self.directory.name)
        self.argv = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                     "--repositories", "https://github.com/example/project.git", "--no-demo", *CREW]
        self.api = {"url": "http://127.0.0.1:3000", "initiatives": ["00000000-0000-4000-8000-000000000001"]}

    def config(self, argv, api_block):
        answers, rear, captains = answers_for(argv)
        members = fleet_setup.roster(answers, rear, captains)
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate("b" * 40).pin(), api_block, hook={})
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None), members,
                                            answers["admin"], "header.payload.admin", True,
                                            "header.payload.rear" if api_block else "", certificates=True)
        return answers, config, secrets

    def test_unattended_setup_leaves_dispatch_off(self):
        answers, config, _ = self.config(self.argv, self.api)
        self.assertIs(answers["agentDispatch"], False)
        self.assertNotIn("agentDispatch", config)
        prompts = []
        args = fleet_setup.parse_args(["--operator", "operator", *self.argv])
        with patch.object(fleet_setup.sys.stdin, "isatty", return_value=True), \
                patch("builtins.input", side_effect=lambda text: prompts.append(text) or ""):
            answers = fleet_setup.gather(args, {})
        # Asked once, with what switching it on does, and an empty answer keeps the default: off.
        [question] = [text for text in prompts if "agent dispatch" in text]
        self.assertIn("Ready for agents", question)
        self.assertIn("(y/n) [n]", question)
        self.assertIs(answers["agentDispatch"], False)

    def test_dispatch_on_writes_a_valid_fleet_and_is_saved(self):
        answers, config, secrets = self.config([*self.argv, "--agent-dispatch"], self.api)
        self.assertIs(answers["agentDispatch"], True)
        self.assertEqual(config["agentDispatch"], {"enabled": True})
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual(cfg["agentDispatch"]["pollIntervalSeconds"], 120)
        # The answer is kept for the next run, which keeps it unless a flag changes it.
        fleet_setup.save_answers(answers)
        saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
        self.assertIs(saved["agentDispatch"], True)
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator"])
        self.assertIs(fleet_setup.gather(args, saved)["agentDispatch"], True)
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--no-agent-dispatch"])
        self.assertIs(fleet_setup.gather(args, saved)["agentDispatch"], False)
        # Hand-set timings survive a rerun.
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {"agentDispatch": {"enabled": True, "answerTimeoutSeconds": 600}})
        _, config, _ = self.config([*self.argv, "--agent-dispatch"], self.api)
        self.assertEqual(config["agentDispatch"], {"enabled": True, "answerTimeoutSeconds": 600})
        _, config, _ = self.config([*self.argv, "--no-agent-dispatch"], self.api)
        self.assertEqual(config["agentDispatch"], {"enabled": False, "answerTimeoutSeconds": 600})

    def test_assignment_requests_can_be_disabled_without_disabling_dispatch(self):
        answers, config, _ = self.config([*self.argv, "--agent-dispatch", "--no-assignment-requests"], self.api)
        self.assertIs(answers["assignmentRequests"], False)
        self.assertEqual(config["agentDispatch"], {"enabled": True, "assignmentRequests": False})

    def test_dispatch_needs_the_api(self):
        with self.assertRaisesRegex(fleet_setup.SetupError, "needs the API on this VM"):
            answers_for([*self.argv, "--agent-dispatch", "--no-api"])

    def test_reply_wake_option_survives_setup_and_can_be_disabled(self):
        _, config, _ = self.config([*self.argv, "--agent-dispatch", "--comment-reply-wake"], self.api)
        self.assertEqual(config["agentDispatch"], {"enabled": True, "commentReplyWake": True})
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        _, config, _ = self.config([*self.argv, "--agent-dispatch"], self.api)
        self.assertIs(config["agentDispatch"]["commentReplyWake"], True)
        _, config, _ = self.config([*self.argv, "--agent-dispatch", "--no-comment-reply-wake"], self.api)
        self.assertEqual(config["agentDispatch"], {"enabled": True, "commentReplyWake": False})

    def test_setup_refuses_invalid_reply_dispatch_before_changing_inputs_or_ingress(self):
        for flag, problem in (("--no-assignment-requests", "assignmentRequests"),):
            argv = [*self.argv, "--non-interactive", "--operator", "operator", "--agent-dispatch",
                    "--comment-reply-wake", flag]
            with self.subTest(flag=flag), patch.object(fleet_setup.pwd, "getpwnam"), \
                    patch.object(fleet_setup, "check_outbound"), \
                    patch.object(fleet_setup, "say"), \
                    patch.object(fleet_setup, "save_answers") as save, \
                    patch.object(fleet_setup.private_network, "remove") as remove, \
                    setup_stubs.patch_installer(fleet_setup, side_effect=plan_only) as installer:
                with self.assertRaisesRegex(fleet_setup.SetupError, problem):
                    fleet_setup.staged_configure(fleet_setup.parse_args(argv))
            save.assert_not_called()
            remove.assert_not_called()
            self.assertIsNotNone(installer.call_args.kwargs["prepare"])

    def test_setup_rerun_uses_the_installed_default_fleet_audit(self):
        argv = [*self.argv, "--agent-dispatch", "--comment-reply-wake"]
        answers, rear, captains = answers_for(argv)
        members = fleet_setup.roster(answers, rear, captains)
        inputs = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate("b" * 40).pin(), self.api, hook={})
        self.assertNotIn("fleetAudit", inputs["irc"])
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", inputs)
        installed_dir = fleet_setup.INPUTS / "installed"
        installed_dir.mkdir()
        inputs["irc"]["fleetAudit"] = True
        fleet_setup.write_json(installed_dir / "fleet.json", inputs)
        with patch.object(fleet_setup, "FLEET_ETC", installed_dir):
            fixture_local_irc_tls()
            source = public_stargate("b" * 40)
            cfg, private = fleet_setup.planned_run_inputs(answers, members, fleet_setup.Secrets(answers["slug"], None),
                                                         source, stargate_api=False, hook={},
                                                         mode=fleet_setup.api_mode(answers))
            checked = runtime.validate(cfg, private, installed=inputs, check_files=False)
            self.assertIs(checked["agentDispatch"]["commentReplyWake"], True)
            self.assertTrue(checked["irc"]["auditChannel"])
            # Without the Fleet Audit channel, reply dispatch still plans (optional audit, as on main).
            cfg, private = fleet_setup.planned_run_inputs({**answers, "fleetAudit": False}, members,
                                                         fleet_setup.Secrets(answers["slug"], None), source,
                                                         stargate_api=False, hook={}, mode=fleet_setup.api_mode(answers))
            self.assertIsNone(runtime.validate(cfg, private, installed=inputs, check_files=False)["irc"]["auditChannel"])

    def test_local_signed_access_uses_the_same_audience_as_the_gateway(self):
        answers, _, _ = answers_for(self.argv)
        mode = fleet_setup.api_mode(answers)
        env, listener = mode.environment, mode.listener
        self.assertFalse(listener)
        self.assertEqual(env["AGENT_TOKEN_AUDIENCE"], fleet_setup.local_api_origin())
        planned = fleet_setup.planned_api_block(answers, fleet_setup.api_mode(answers))
        self.assertEqual(planned["url"], env["AGENT_TOKEN_AUDIENCE"])
        mode = fleet_setup.api_mode({**answers, "agentListener": True})
        legacy, listener = mode.environment, mode.listener
        self.assertTrue(listener)
        self.assertNotIn("AGENT_TOKEN_AUDIENCE", legacy)
        fleet_setup.write_private(fleet_setup.INPUTS / "api.env",
                                  f'{fleet_setup.SIGNED_LOCAL_API}\n'
                                  f'AGENT_TOKEN_AUDIENCE="{fleet_setup.local_api_origin()}" # local signing\n')
        quoted = fleet_setup.api_mode(answers).environment
        self.assertEqual(quoted["AGENT_TOKEN_AUDIENCE"], fleet_setup.local_api_origin())
        with patch.dict(os.environ, {"AGENT_TOKEN_AUDIENCE": "https://wrong.example.test"}), \
                setup_stubs.host_commands(fleet_setup) as run:
            fleet_setup.compose("up", "--detach")
        self.assertEqual(run.call_args.kwargs["env"]["AGENT_TOKEN_AUDIENCE"], fleet_setup.local_api_origin())

    def test_signed_setup_rerun_keeps_the_briefing_interval_only_while_enrolled(self):
        answers, rear, captains = answers_for(self.argv)
        members = fleet_setup.roster(answers, rear, captains)
        for settings in ({}, {"intervalMinutes": 90}):
            previous = {"api": {**self.api, "enrolment": True, "channelStatus": settings}}
            fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", previous)
            local = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), {**self.api, "enrolment": True}, hook={})
            self.assertEqual(local["api"]["channelStatus"], settings)
            hosted = fleet_setup.fleet_config({**answers, "apiUrl": "https://api.example.com", "api": False},
                                               members, "a" * 40, public_stargate().pin(), hook={})
            self.assertEqual(hosted["api"]["channelStatus"], settings)
            unsigned = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), self.api, hook={})
            self.assertNotIn("channelStatus", unsigned["api"])

    def test_decision_dms_default_for_new_compatible_signed_fleets(self):
        bundle = fleet_setup.INPUTS / "payload"
        signed = {**self.api, "enrolment": True}
        fresh, _, _ = answers_for(self.argv)
        decision_features = runtime.StargateFeatures(bundle, frozenset({"decision_dms", "assignment_requests"}),
                                                     frozenset(), {}, runtime.APP / "bin/bun",
                                                     frozenset(runtime.STARGATE_FEATURES))
        self.assertEqual(fresh["decisionOutcomeMode"], "auto")
        with patch.object(fleet_setup, "PAYLOAD", bundle), patch.object(
                fleet_setup, "planned_api_block", return_value=signed):
            fleet_setup.configure_decision_outcome_dms(fresh, "atlas", decision_features, fleet_setup.api_mode(fresh))
            self.assertNotIn("decisionOutcomeDms", fresh)
            feed = bundle / "subspace-api/src/decision-outcomes.ts"
            feed.parent.mkdir(parents=True)
            feed.touch()
            fleet_setup.configure_decision_outcome_dms(fresh, "atlas", decision_features, fleet_setup.api_mode(fresh))
            self.assertIs(fresh["decisionOutcomeDms"], True)
            fleet_setup.save_answers(fresh)
            saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
            self.assertEqual(saved["decisionOutcomeMode"], "auto")
            self.assertNotIn("decisionOutcomeDms", saved)
            remote = {**fresh, "irc": "remote"}
            fleet_setup.configure_decision_outcome_dms(remote, "atlas", decision_features, fleet_setup.api_mode(remote))
            self.assertNotIn("decisionOutcomeDms", remote)

    def test_decision_dms_keep_explicit_preferences_and_validate_before_writes(self):
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {"agentDispatch": {"decisionOutcomeDms": False}})
        answers, _, _ = answers_for(self.argv)
        self.assertEqual(answers["decisionOutcomeMode"], "off")
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", *self.argv])
        self.assertEqual(fleet_setup.gather(args, {**answers, "decisionOutcomeMode": "auto"})["decisionOutcomeMode"],
                         "off")
        explicit, _, _ = answers_for([*self.argv, "--decision-outcome-dms", "--no-api"])
        self.assertEqual(explicit["decisionOutcomeMode"], "on")
        with self.assertRaisesRegex(fleet_setup.SetupError, "need the bundled Subspace API and signed officer access"):
            fleet_setup.configure_decision_outcome_dms(explicit, "atlas", stargate_features(),
                                                       fleet_setup.api_mode(explicit))
        self.assertFalse((fleet_setup.INPUTS / "answers.json").exists())

    def test_remote_irc_change_requires_a_fresh_opt_in(self):
        answers, _, _ = answers_for([*self.argv, "--decision-outcome-dms"])
        args = ["--non-interactive", "--operator", "operator", "--irc", "remote",
                "--irc-host", "irc.example.test"]
        remote = fleet_setup.gather(fleet_setup.parse_args(args), answers)
        self.assertEqual(remote["decisionOutcomeMode"], "off")
        chosen = fleet_setup.gather(fleet_setup.parse_args([*args, "--decision-outcome-dms"]), answers)
        self.assertEqual(chosen["decisionOutcomeMode"], "on")
        self.assertEqual(fleet_setup.gather(fleet_setup.parse_args(args), chosen)["decisionOutcomeMode"], "on")
        previous = {"irc": {"mode": "remote", "host": "irc.example.test", "port": fleet_setup.IRC_TLS},
                    "agentDispatch": {"decisionOutcomeDms": True}}
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", previous)
        guided_argv = ["--non-interactive", "--operator", "operator", *self.argv,
                       "--irc", "remote", "--irc-host", "irc.example.test"]
        guided = fleet_setup.parse_args(guided_argv)
        self.assertEqual(fleet_setup.gather(guided, {})["decisionOutcomeMode"], "on")
        password = fleet_setup.parse_args([*guided_argv, "--irc-auth", "password"])
        self.assertEqual(fleet_setup.gather(password, {})["decisionOutcomeMode"], "off")

    @unittest.skipUnless(shutil.which("git"), "git is required")
    def test_capability_check_uses_the_pinned_git_object(self):
        root = fleet_setup.INPUTS

        def git(*args):
            return subprocess.check_output(["git", "-C", checkout, *args], text=True).strip()

        checkout = str(root / "repo")
        subprocess.run(["git", "init", "--quiet", checkout], check=True)
        git("config", "user.email", "test@example.test")
        git("config", "user.name", "Installer test")
        git("config", "commit.gpgsign", "false")
        (Path(checkout) / "src").mkdir()
        (Path(checkout) / "src/main.ts").touch()
        git("add", ".")
        git("commit", "--quiet", "-m", "Older gateway")
        old = git("rev-parse", "HEAD")
        files = {
            "src/config/composition.ts": "decisionOutcomeDms: Schema.optional\nassignmentRequests: Schema.optional",
            "src/config/settings-schema.ts": "settingsStruct({ socketPath: absolutePath })",
            "src/transports/irc/config.ts": "decisionOutcomeSender: Schema.optional",
        }
        for name, content in files.items():
            path = Path(checkout) / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content + "\n")
        git("add", ".")
        git("commit", "--quiet", "-m", "Signed decision DMs")
        legacy = git("rev-parse", "HEAD")
        config = Path(checkout) / "src/config"
        (config / "composition.ts").write_text("assignmentRequests: Schema.optional\n")
        (config / "settings-schema.ts").write_text(
            "settingsStruct({ socketPath: absolutePath })\ndecisionOutcomeDms: Schema.optional\n"
        )
        git("commit", "--quiet", "-am", "Move the decision setting to the shared schema")
        current = git("rev-parse", "HEAD")
        cfg = {"agentDispatch": {"decisionOutcomeDms": True, "token": "fixture", "commentReplyWake": False,
                                 "readyOffers": True, "assignmentRequests": True}}
        with patch.object(runtime, "APP", root):
            # Even if a cached worktree contains the new files, the selected old commit must be refused.
            cache = root / "src" / f"stargate-{old}"
            cache.parent.mkdir()
            cache.symlink_to(checkout, target_is_directory=True)
            with self.assertRaisesRegex(runtime.Invalid, "with signed dispatch"):
                require_feature(cfg, stage_stargate(Path(checkout).as_uri(), old, root / "old").path, "decision_dms")
            for ref in (legacy, current):
                require_feature(cfg, stage_stargate(Path(checkout).as_uri(), ref, root / ref).path, "decision_dms")

    def test_planned_checkout_keeps_the_fleet_api_for_a_hosted_pinned_dispatcher(self):
        answers, rear, captains = answers_for([*self.argv, "--agent-dispatch", "--no-assignment-requests"])
        answers.update(api=False, apiUrl="https://api.example.com", stargateApi="auto")
        members = fleet_setup.roster(answers, rear, captains)
        store = fleet_setup.Secrets(answers["slug"], None)
        checkout = {"defaultRepository": "project", "calendar": "*-*-* 03:00:00"}
        fleet_setup.write_fleet(fleet_setup.INPUTS / "fleet.json", {
            "repositories": [{"id": "project", "url": "https://github.com/example/project.git"}],
            "fleetCheckout": checkout,
        })
        # The compatible commit has the Fleet API server, so auto turns it on in the plan.
        with tempfile.TemporaryDirectory() as work, patch.object(fleet_setup, "say"):
            stage = setup_stubs.staged_files(runtime, {"src/observability/dashboard/api/v1/server.ts"})
            stargate = stage(runtime.STARGATE_REPO, "b" * 40, Path(work))
            stargate_api = fleet_setup.fleet_api_choice(answers["stargateApi"], stargate, runtime.stargate_features(stargate.path))
        self.assertIs(stargate_api, True)
        config, secrets = fleet_setup.planned_run_inputs(
            answers, members, store, stargate, stargate_api=stargate_api, hook={}, mode=fleet_setup.api_mode(answers),
        )
        self.assertEqual(validate(config, secrets, check_files=False)["fleetCheckout"], checkout)

    def test_decision_dms_and_issue_dispatch_share_enrolled_identity(self):
        answers, rear, captains = answers_for([*self.argv, "--agent-dispatch", "--no-assignment-requests"])
        answers["decisionOutcomeDms"] = True
        members = fleet_setup.roster(answers, rear, captains)
        store = fleet_setup.Secrets(answers["slug"], None)
        with patch.object(fleet_setup, "planned_api_block", return_value={**self.api, "enrolment": True}):
            config, secrets = fleet_setup.planned_run_inputs(answers, members, store, public_stargate("b" * 40),
                                                             stargate_api=False, hook={}, mode=None)
        self.assertNotIn("rearAdmiralApiToken", secrets)
        cfg = validate(config, secrets, check_files=False)
        with feature("assignment_requests", True):
            settings, environment = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertTrue(settings["enabled"])
        self.assertTrue(settings["decisionOutcomeDms"])
        self.assertIsNone(settings["assignmentRequests"])
        self.assertEqual(environment, {})
        self.assertEqual(settings["api"], {"socketPath": str(runtime.agent_socket(rear))})

    def test_rename_preflight_checks_explicit_decision_dms_before_writing_inputs(self):
        answers, _, _ = answers_for([*self.argv, "--decision-outcome-dms"])
        fixture_local_irc_tls()
        with patch.object(fleet_setup.pwd, "getpwnam"), patch.object(
                fleet_setup, "planned_api_block", return_value={**self.api, "enrolment": True}), patch.object(
                runtime, "require_stargate_capabilities", side_effect=runtime.Invalid("unsupported Stargate")) as check, \
                setup_stubs.patch_installer(fleet_setup, side_effect=plan_only) as plan:
            with self.assertRaisesRegex(fleet_setup.SetupError, "unsupported Stargate"):
                fleet_setup.check_switch(answers, fleet_setup.Scratch(self.enterContext(tempfile.TemporaryDirectory())),
                                         dry_run=True)
            self.assertTrue(check.call_args.args[0]["agentDispatch"]["decisionOutcomeDms"])
            plan.assert_called_once()

    def test_decision_dms_render_without_issue_dispatch_or_a_bearer(self):
        answers, rear, captains = answers_for([*self.argv, "--decision-outcome-dms"])
        answers["decisionOutcomeDms"] = True
        members = fleet_setup.roster(answers, rear, captains)
        signed = {**self.api, "enrolment": True}
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate("b" * 40).pin(), signed, hook={})
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None),
                                            members, answers["admin"], "", True, certificates=True)
        self.assertEqual(config["agentDispatch"], {"enabled": False, "decisionOutcomeDms": True})
        cfg = validate(config, secrets, check_files=False)
        with feature("assignment_requests", True):
            settings, environment = fleet_setup.runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertFalse(settings["enabled"])
        self.assertTrue(settings["decisionOutcomeDms"])
        self.assertNotIn("assignmentRequests", settings)
        self.assertNotIn("readyOffers", settings)
        rear, captain = cfg["members"][:2]
        self.assertEqual(settings["api"], {"socketPath": str(fleet_setup.runtime.agent_socket(rear["id"]))})
        self.assertEqual(environment, {})
        self.assertNotIn("rearAdmiralApiToken", secrets)
        agents = fleet_setup.runtime.subspace_agents_settings(cfg, fleet_setup.INPUTS)
        self.assertEqual(agents["officers"][0]["socketPath"], settings["api"]["socketPath"])
        registration = {"backend": {"directory": "/workspace"}}
        irc = fleet_setup.runtime.irc_officer(cfg, stargate_features(cfg), captain, registration)
        self.assertEqual(irc["dmPolicy"], "redirect")
        self.assertEqual(irc["decisionOutcomeSender"], rear["account"])
        answers.pop("decisionOutcomeDms")
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        downgrade = fleet_setup.fleet_config(answers, members, "b" * 40, public_stargate("b" * 40).pin(), signed, hook={})
        self.assertNotIn("decisionOutcomeDms", downgrade["agentDispatch"])

    def test_the_rear_admiral_signs_in_as_its_own_agent_record(self):
        answers, config, secrets = self.config([*self.argv, "--agent-dispatch"], self.api)
        secrets.pop("rearAdmiralApiToken")
        api = fixture.Subspace()
        # Setup registers the officers before the installer runs, whether or not dispatch is on, and leaves
        # dispatch out of that check: its token is what this registration makes possible.
        with fake_api(api), patch.object(fleet_setup, "api_token",
                                         side_effect=lambda _answers, email=None: f"token-for-{email}"):
            records = fleet_setup.register_own("header.payload.admin", config, secrets)
            self.assertEqual(fleet_setup.rear_admiral_token(answers, records),
                             "token-for-atlas@agents.example.com")
        rear = next(row for row in api.agents.values() if row["rank"] == "rearAdmiral")
        self.assertEqual((rear["serviceTokenClientId"], rear["fleetId"], rear["ircNick"]),
                         ("atlas@agents.example.com", fixture.FLEET, "atlas"))
        captains = [row for row in api.agents.values() if row["rank"] == "captain"]
        self.assertEqual([(row["name"], row["fleetId"]) for row in captains], [("ouzel", fixture.FLEET)])
        rear["fleetId"] = "another-fleet"
        with fake_api(api), self.assertRaisesRegex(fleet_setup.SetupError, "belongs to another fleet"):
            fleet_setup.register_own("header.payload.admin", config, secrets)

    def test_a_rerun_keeps_a_token_with_most_of_its_life_left(self):
        import base64
        import json

        def jwt(exp):
            payload = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).decode().rstrip("=")
            return f"header.{payload}.signature"

        self.assertEqual(fleet_setup.token_seconds_left(jwt(1000), now=400), 600)
        self.assertEqual(fleet_setup.token_seconds_left(jwt(100), now=400), 0)
        self.assertEqual(fleet_setup.token_seconds_left("not-a-jwt"), 0)
        answers, _, _ = answers_for([*self.argv, "--agent-dispatch"])
        records = {"rearAdmiral": {"serviceTokenClientId": "example-fleet-atlas@agents.example.com"}}
        fresh = jwt(int(fleet_setup.time.time()) + 8 * 3600)
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.secrets.json", {"rearAdmiralApiToken": fresh})
        with patch.object(fleet_setup, "api_token", return_value="minted") as mint:
            self.assertEqual(fleet_setup.rear_admiral_token(answers, records), fresh)
            mint.assert_not_called()
            fleet_setup.write_json(fleet_setup.INPUTS / "fleet.secrets.json",
                                   {"rearAdmiralApiToken": jwt(int(fleet_setup.time.time()) + 3600)})
            self.assertEqual(fleet_setup.rear_admiral_token(answers, records), "minted")
            mint.assert_called_once_with(answers, "example-fleet-atlas@agents.example.com")

    def test_only_the_gateway_user_may_also_reach_the_api(self):
        answers = {"operator": "operator", "api": True, "agentDispatch": True, "metadataUsers": []}
        with patch.object(fleet_setup.pwd, "getpwnam"), patch.object(fleet_setup, "metadata_users", return_value=[]):
            self.assertIn("3000:ss-fleet-gateway", fleet_setup.isolation_args(answers, [], access(answers), api_site=False))
            self.assertIn("3000:ss-fleet-gateway", fleet_setup.isolation_args({**answers, "agentDispatch": False}, [],
                                                                     access({**answers, "agentDispatch": False}), api_site=False))
            listening = {**answers, "agentDispatch": False, "agentListener": True, "organisation": "local"}
            self.assertNotIn("--port-user", fleet_setup.isolation_args(listening, [], access(listening), api_site=False))

    def test_only_the_officers_may_reach_the_agent_listener(self):
        answers = {"operator": "operator", "api": True, "agentDispatch": True, "metadataUsers": [],
                   "agentListener": True, "organisation": "local"}
        config = {"members": [{"id": name} for name in ("atlas", "ouzel", "vireo", "wren")]}
        with tempfile.TemporaryDirectory() as root:
            state = Path(root)
            registry = state / "identity"
            registry.mkdir()
            users = {runtime.GATEWAY: SimpleNamespace(pw_uid=900)}
            for uid, name in enumerate(("atlas", "ouzel", "vireo", "wren"), start=901):
                users[f"ss-{name}"] = SimpleNamespace(pw_uid=uid, pw_dir=str(state / "agents" / name))
            (registry / "ss-atlas").write_text("901\n")
            # Ouzel has no registration, Vireo has a different UID and Wren has a different home.
            (registry / "ss-vireo").write_text("999\n")
            (registry / "ss-wren").write_text("904\n")
            users["ss-wren"].pw_dir = str(state / "other")
            with (patch.object(runtime, "STATE", state), patch.object(runtime.people, "REGISTRY_OWNER", os.getuid()),
                  patch.object(fleet_setup.pwd, "getpwnam", users.__getitem__)):
                args = fleet_setup.isolation_args(answers, config["members"], access(answers), api_site=False)
        protected = [args[i + 1] for i, arg in enumerate(args) if arg == "--operator-only-port"]
        self.assertEqual(protected, [str(fleet_setup.API_PORT), "5432", str(fleet_setup.AGENT_API_PORT)])
        exceptions = [args[i + 1] for i, arg in enumerate(args) if arg == "--port-user"]
        self.assertEqual(exceptions, ["3000:ss-fleet-gateway", "3001:ss-atlas"])

    def test_lockdown_restricts_metadata_and_protected_ports_to_their_named_users(self):
        script = Path(fleet_setup.HERE) / "lockdown.sh"
        render = re.search(r"^render_isolation\(\) \{.*?^\}$", script.read_text(), re.M | re.S).group()
        program = "\n".join([
            render, 'self=$1',
            "protected=(3000 5432 3001) operator_uids=(1000) port_uids=(3000:900 3001:901 3001:902)",
            "metadata_uids=(900) protect_metadata=true", "render_isolation",
        ])
        rendered = network.isolation_rules(
            [1000], metadata_users=[900],
            protected=[3000, 5432, 3001], port_users=[(3000, 900), (3001, 901), (3001, 902)],
        )
        self.assertEqual(subprocess.check_output(["bash", "-eu", "-c", program, "bash", script], text=True), rendered)
        output, metadata = rendered.split("    chain metadata_destinations {\n")
        rules = [line.strip() for line in output.splitlines()]
        accepts = [rule for rule in rules if rule.endswith("accept") and "dport" in rule]
        self.assertEqual(accepts, [
            'oifname "lo" tcp dport 3000 meta skuid 900 accept',
            'oifname "lo" tcp dport 3001 meta skuid 901 accept',
            'oifname "lo" tcp dport 3001 meta skuid 902 accept',
        ])
        reject = 'oifname "lo" tcp dport { 3000, 5432, 3001 } meta skuid != { 0, 1000 } reject with tcp reset'
        self.assertIn(reject, rules)
        # The exceptions come before the reject, so they win; container addresses get no exceptions.
        self.assertLess(rules.index(accepts[-1]), rules.index(reject))
        self.assertIn('oifname { "docker0", "br-*" } tcp dport { 3000, 5432, 3001 } meta skuid != { 0, 1000 } '
                      'reject with tcp reset', rules)
        port_rules = [i for i, rule in enumerate(rules) if "dport" in rule]
        self.assertLess(rules.index("jump metadata_destinations"), min(port_rules))
        self.assertNotIn("return", output)
        dns = "ip6 daddr fd20:ce::254 meta l4proto { 6, 17 } th dport 53 return"
        chain_rules = [line.strip() for line in metadata.splitlines() if line.strip() != "}"]
        self.assertEqual(chain_rules[0], dns)
        destinations = {
            "ip daddr 169.254.169.254", "ip daddr 100.100.100.200", "ip daddr 169.254.0.23",
            "ip daddr 169.254.10.10", "ip daddr 169.254.42.42", "ip6 daddr fd00:42::42",
            "ip6 daddr fd00:a9fe:a9fe::1", "ip6 daddr fd00:c1::a9fe:a9fe", "ip6 daddr fd00:ec2::254",
            "ip6 daddr fd20:ce::254", "ip6 daddr fe80::a9fe:a9fe",
        }
        self.assertEqual(set(chain_rules[1:]), {
            f"{destination} meta skuid != {{ 0, 900, 1000 }} reject with icmpx port-unreachable"
            for destination in destinations
        })


class ExternalDatabaseTests(setup_stubs.OfflineStargateTest):
    """The API on the fleet VM against an existing PostgreSQL (--database-url-file)."""

    PASSWORD = "s3cret$word%23x"
    URL = f"postgresql://tracker:{PASSWORD}@tracker-db.example.org:5432/tracker?sslmode=verify-full"

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        fleet_setup.INPUTS = self.root / "inputs"
        fleet_setup.INPUTS.mkdir(mode=0o700)
        self.owner = patch.object(fleet_setup, "SECRET_OWNER", fleet_setup.os.getuid())
        self.owner.start()
        self.url_file = self.private("database-url", self.URL + "\n")
        self.payload = self.root / "payload"
        (self.payload / "subspace-api").mkdir(parents=True)
        (self.payload / "subspace-api" / "compose.yaml").write_text("services: {}\n")
        (self.payload / "subspace-web").mkdir()
        (self.payload / "subspace-web" / "package.json").write_text("{}\n")

    def tearDown(self):
        self.owner.stop()
        self.directory.cleanup()

    def private(self, name, text, mode=0o600):
        path = fleet_setup.INPUTS / name
        path.write_text(text)
        path.chmod(mode)
        return str(path)

    def answers(self, *extra, saved=None):
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--name", "Example Fleet",
                                       "--rear-admiral", "Atlas", "--captains", "Ouzel", *extra])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            answers = fleet_setup.gather(args, saved or {})
            fleet_setup.check_answers(answers)
        return answers, args

    def up(self, answers, migrate=False, statuses=(0,), *, containers="[]", listeners=(),
           other_clients=False, calls=None):
        """api_up with stubbed Compose and listener checks, never touching services on the test host."""
        calls, results = [] if calls is None else calls, list(statuses)

        def compose(*args, **_kwargs):
            calls.append(args)
            if args[0] == "ps":
                return containers
            if other_clients and "--require-idle" in args:
                return fleet_setup.MIGRATIONS_CLIENTS_PRESENT
            return results.pop(0) if args[0] == "run" and results else 0

        def listening(*, strict):
            calls.append(("ss", strict))
            return listeners
        store = fleet_setup.Secrets(answers["slug"], None)
        with patch.object(fleet_setup, "PAYLOAD", self.payload), \
                patch.object(fleet_setup, "API_DIR", self.root / "opt" / "api"), \
                patch.object(fleet_setup.web, "listening", side_effect=listening), \
                patch.object(fleet_setup, "compose", side_effect=compose):
            fleet_setup.api_up(answers, store, hook_of(answers), fleet_setup.api_mode(answers),
                               migrate)
        return calls

    def test_the_url_file_is_root_only_and_holds_one_server_url(self):
        self.assertEqual(fleet_setup.database_url(self.url_file), self.URL)
        refusals = {
            "world-readable": self.private("loose", self.URL, 0o644),
            "loopback": self.private("loopback", self.URL.replace("tracker-db.example.org", "127.0.0.1")),
            "no database": self.private("nodb", self.URL.replace("/tracker?", "/?")),
            "a quote": self.private("quote", self.URL.replace("s3cret", "it's")),
            "two lines": self.private("lines", self.URL + "\n" + self.URL),
            "another scheme": self.private("scheme", self.URL.replace("postgresql:", "mysql:")),
            "an unknown sslmode": self.private("mode", self.URL.replace("verify-full", "strict")),
            "relative": "database-url",
            "missing": str(fleet_setup.INPUTS / "absent"),
        }
        link = fleet_setup.INPUTS / "link"
        link.symlink_to(self.url_file)
        refusals["a link"] = str(link)
        for reason, path in refusals.items():
            with self.subTest(reason), self.assertRaises(fleet_setup.SetupError) as refused:
                fleet_setup.database_url(path)
            self.assertNotIn(self.PASSWORD, str(refused.exception))
            self.assertNotIn("tracker-db.example.org", str(refused.exception))
        with patch.object(fleet_setup, "SECRET_OWNER", fleet_setup.os.getuid() + 1), \
                self.assertRaisesRegex(fleet_setup.SetupError, "owned by root"):
            fleet_setup.database_url(self.url_file)

    def test_the_setting_combines_only_with_this_vm_s_api_and_is_kept(self):
        answers, args = self.answers("--database-url-file", self.url_file)
        # The path is kept, never the URL; demo data is off without asking.
        self.assertEqual(answers["databaseUrlFile"], self.url_file)
        self.assertFalse(answers["demo"])
        self.assertFalse(args.migrate)
        fleet_setup.save_answers(answers)
        self.assertNotIn(self.PASSWORD, (fleet_setup.INPUTS / "answers.json").read_text())
        later, _ = self.answers(saved=answers)
        self.assertEqual(later["databaseUrlFile"], self.url_file)
        for extra, message in [
            (["--database-url-file", self.url_file, "--no-api"], "--no-api"),
            (["--migrate"], "--migrate is for an existing PostgreSQL"),
            (["--no-api", "--migrate"], "--migrate is for an existing PostgreSQL"),
            (["--database-url-file", self.url_file, "--demo"], "Demo data is fictional"),
            (["--database-ca-file", self.url_file], "pass --database-url-file too"),
        ]:
            with self.subTest(extra), self.assertRaisesRegex(fleet_setup.SetupError, message):
                self.answers(*extra)

    def test_the_api_uses_the_existing_server_without_a_postgresql_container(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        calls = self.up(answers)
        api_env = fleet_setup.INPUTS / "api.env"
        self.assertEqual(api_env.stat().st_mode & 0o777, 0o600)
        environment = api_env.read_text()
        # Single-quoted, so Compose does not expand the $ in the password.
        self.assertIn(f"DATABASE_URL='{self.URL}'\n", environment)
        self.assertNotIn("POSTGRES_PASSWORD", environment)
        self.assertNotIn("postgres", fleet_setup.read_json(fleet_setup.INPUTS / "generated-secrets.json", {}))
        override = (fleet_setup.INPUTS / "api.override.yaml").read_text()
        self.assertIn('  postgres:\n    profiles: ["subspace-local-database"]\n', override)
        self.assertIn("    depends_on: !reset {}\n", override)
        self.assertIn('    command: ["bun", "src/main.ts"]\n', override)
        # Only the main API port is published by default.
        self.assertIn('      - "127.0.0.1:3000:3000"\n', override)
        self.assertNotIn("3001", override)
        self.assertNotIn("5432", override)
        self.assertNotIn(self.PASSWORD, override)
        self.assertEqual(calls, [
            ("build", "api"),
            ("run", "--rm", "--no-deps", "-T", "api", "bun", "scripts/migrate.ts", "--check"),
            ("up", "--detach", "--wait", "--wait-timeout", "300", "--build"),
        ])
        self.assertFalse(any(self.PASSWORD in str(arg) for call in calls for arg in call))

    def test_migrations_are_checked_and_applied_only_when_asked(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        migrate = ("run", "--rm", "--no-deps", "-T", "api", "bun", "scripts/migrate.ts", "--require-idle")
        with self.assertRaisesRegex(fleet_setup.SetupError, "run setup again with --migrate") as refused:
            self.up(answers, statuses=[fleet_setup.MIGRATIONS_PENDING])
        self.assertNotIn(self.PASSWORD, str(refused.exception))
        self.assertIn(migrate, self.up(answers, migrate=True, statuses=[fleet_setup.MIGRATIONS_PENDING]))
        self.assertNotIn(migrate, self.up(answers, migrate=True, statuses=[0]))
        with self.assertRaisesRegex(fleet_setup.SetupError, "Could not read the existing PostgreSQL"):
            self.up(answers, statuses=[1])

    def test_external_migration_stops_then_checks_container_and_both_ports_before_migrating(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        calls = self.up(answers, migrate=True, statuses=[fleet_setup.MIGRATIONS_PENDING, 0],
                        containers='{"Service":"api","State":"exited"}')
        self.assertEqual(calls, [
            ("build", "api"), ("run", "--rm", "--no-deps", "-T", "api", "bun", "scripts/migrate.ts", "--check"),
            ("stop", "api"), ("ps", "--all", "--format", "json", "api"),
            ("ss", True),
            ("run", "--rm", "--no-deps", "-T", "api", "bun", "scripts/migrate.ts", "--require-idle"),
            ("up", "--detach", "--wait", "--wait-timeout", "300", "--build"),
        ])

    def test_external_migration_refuses_an_unverified_stop_before_any_schema_write(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        for containers, listeners in (('[{"Service":"api","State":"running"}]', ()),
                                      ("[]", [("127.0.0.1", fleet_setup.API_PORT, None, None)]),
                                      ("[]", [("::1", fleet_setup.AGENT_API_PORT, None, None)]),
                                      ("unreadable", ())):
            with self.subTest(containers=containers, listeners=listeners), \
                    patch.object(fleet_setup, "compose", side_effect=[0, fleet_setup.MIGRATIONS_PENDING, 0, containers]) as commands, \
                    patch.object(fleet_setup.web, "listening", return_value=listeners), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "no database migration was run"):
                fleet_setup.external_schema(answers, True)
            self.assertEqual(commands.call_count, 4)

    def test_external_migration_on_a_fresh_install_and_busy_exit(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        calls = self.up(answers, migrate=True, statuses=[fleet_setup.MIGRATIONS_PENDING, 0], containers="")
        self.assertEqual(calls[-1][0], "up")
        with self.assertRaisesRegex(fleet_setup.SetupError, "Do not change role privileges for a lock timeout"):
            self.up(answers, migrate=True, statuses=[fleet_setup.MIGRATIONS_PENDING, fleet_setup.MIGRATIONS_LOCK_BUSY])

    def test_external_migration_on_a_fresh_vm_refuses_other_database_clients(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        calls = []
        with self.assertRaisesRegex(fleet_setup.SetupError, "still has other client sessions"):
            self.up(answers, migrate=True, statuses=[fleet_setup.MIGRATIONS_PENDING], containers="",
                    other_clients=True, calls=calls)
        self.assertIn(("ss", True), calls)
        self.assertEqual(calls[-1][-1], "--require-idle")
        self.assertFalse(any(args[0] == "up" for args in calls))

    def test_retry_budget_checked_in_mode_selection_without_compose(self):
        answers, _ = self.answers()
        setting = fleet_setup.MIGRATION_RETRY_SETTING
        with patch.dict(os.environ), patch.object(fleet_setup, "compose", side_effect=AssertionError):
            os.environ.pop(setting, None)
            for raw in ("0", "1801", "invalid", "12.5", "'420 # seconds'", "'42\n0'", "'unterminated"):
                before = f"{setting}={raw}\n"
                self.private("api.env", before)
                with self.subTest(raw=raw), self.assertRaises(fleet_setup.SetupError):
                    fleet_setup.api_mode(answers)
                self.assertEqual((fleet_setup.INPUTS / "api.env").read_text(), before)
            self.private("api.env", f"export {setting} = '420' # seconds\n")
            self.assertEqual(fleet_setup.api_mode(answers).environment[setting], "420")

    def test_retry_override_replaces_whole_assignment_and_preserves_neighbour(self):
        answers, _ = self.answers()
        setting = fleet_setup.MIGRATION_RETRY_SETTING
        kept = "TEXT='line one\nAGENT_PORT=99\nline three' # preserved\n"
        self.private("api.env", f"{setting}='outside\ncontinued'\n{kept}")
        with patch.dict(os.environ, {setting: "420"}):
            self.up(answers)
        written = (fleet_setup.INPUTS / "api.env").read_text()
        self.assertEqual(written.count(f"{setting}=420\n"), 1)
        self.assertNotIn("continued", written)
        self.assertIn(kept, written)
        self.assertFalse(fleet_setup.agent_listener_enabled())

    def test_operator_order_and_quoted_sign_in_survive_setup(self):
        answers, _ = self.answers()
        text = ('AUDIENCE=one\r\nWORKOS_AUDIENCE=${AUDIENCE}\r\nexport AUDIENCE=two\r\n'
                'ENABLE_DEV_AUTH=false\r\nexport ENABLE_DEV_AUTH="true" # local\r\n')
        self.private("api.env", text)
        self.assertEqual(fleet_setup.api_mode(answers).registration, "development")
        self.up(answers)
        written = (fleet_setup.INPUTS / "api.env").read_text()
        self.assertIn("AUDIENCE=one\nWORKOS_AUDIENCE=${AUDIENCE}\nAUDIENCE=two\n", written)
        self.assertTrue(fleet_setup.dev_auth_enabled())

    def test_operator_hook_keeps_its_dependencies_and_unset_values(self):
        answers, _ = self.answers()
        text = ("IRC_ENDPOINTS=irc.example.com:6697\nIRC_AUTH_SERVERS=${IRC_ENDPOINTS}\n"
                "OPTIONAL\nMESSAGE=${OPTIONAL-fallback}\n")
        self.private("api.env", text)
        self.up(answers)
        self.assertIn(text, (fleet_setup.INPUTS / "api.env").read_text())

    def test_production_and_sign_in_ignore_quotes_in_trailing_comments(self):
        answers, _ = self.answers()
        self.private("api.env", 'NODE_ENV="production" # "live"\nENABLE_DEV_AUTH="true" # "yes"\n'
                     f'AGENT_PORT={fleet_setup.AGENT_API_PORT}\n')
        mode = fleet_setup.api_mode(answers)
        self.assertEqual(mode.environment["NODE_ENV"], "production")
        self.assertEqual(mode.registration, "development")
        self.assertFalse(mode.listener)

    def test_listener_off_preserves_operator_node_env_expression(self):
        answers, _ = self.answers()
        self.private("api.env", "FLEET_ENV=development\nNODE_ENV=${FLEET_ENV}\n")
        self.up({**answers, "agentListener": False})
        written = (fleet_setup.INPUTS / "api.env").read_text()
        self.assertIn("FLEET_ENV=development\nNODE_ENV=${FLEET_ENV}\n", written)
        with self.assertRaisesRegex(fleet_setup.SetupError, "literal NODE_ENV"):
            fleet_setup.api_mode({**answers, "agentListener": True})

    def test_listener_checks_process_overrides_and_preserves_unset_ports(self):
        answers, _ = self.answers()
        self.private("api.env", 'AGENT_PORT="3001"\n')
        with patch.dict(os.environ, NODE_ENV="production"), self.assertRaisesRegex(fleet_setup.SetupError, "NODE_ENV"):
            fleet_setup.api_mode(answers)
        original = "AGENT_PORT\nWORKOS_AUDIENCE=${AGENT_PORT-fallback}\n"
        self.private("api.env", original)
        with patch.dict(os.environ):
            os.environ.pop("AGENT_PORT", None)
            self.up(answers)
        self.assertIn(original, (fleet_setup.INPUTS / "api.env").read_text())

    def test_custom_port_expression_is_not_replayed_at_a_bare_key(self):
        answers, _ = self.answers()
        original = "NODE_ENV=${FLEET_ENV}\nPORT_HINT=99\nAGENT_PORT=${PORT_HINT:?required}\nPORT_HINT=\nAGENT_PORT\n"
        self.private("api.env", original)
        with patch.dict(os.environ):
            os.environ.pop("AGENT_PORT", None)
            self.up(answers)
        self.assertIn(original, (fleet_setup.INPUTS / "api.env").read_text())

    def test_retry_replacement_stays_after_fallback_and_listener_off_is_explicit(self):
        answers, _ = self.answers()
        setting = fleet_setup.MIGRATION_RETRY_SETTING
        fallback = "WORKOS_AUDIENCE=${" + setting + "-fallback}\n"
        self.private("api.env", fallback + f"{setting}='420'# seconds\nAGENT_PORT=99\nAGENT_PORT\n")
        with patch.dict(os.environ):
            os.environ.pop("AGENT_PORT", None)
            os.environ.pop(setting, None)
            self.up({**answers, "agentListener": False})
        written = (fleet_setup.INPUTS / "api.env").read_text()
        self.assertIn(fallback + f"{setting}=420\n", written)
        self.assertEqual([line for line in written.splitlines() if line.startswith("AGENT_PORT")][-1], "AGENT_PORT=")

    def test_signed_marker_is_only_a_top_level_comment(self):
        marker = fleet_setup.SIGNED_LOCAL_API
        self.assertTrue(fleet_setup.signed_api_header(f"# heading\n{marker}\n"))
        self.assertFalse(fleet_setup.signed_api_header(f"TEXT='first\n{marker}\nlast'\n"))

    def test_setup_connection_precedes_operator_interpolation(self):
        answers, _ = self.answers()
        expression = "IRC_HQ_SERVER=${DEV_IRC_HOST:?IRC host required}"
        self.private("api.env", expression + "\n")
        self.up(answers)
        written = (fleet_setup.INPUTS / "api.env").read_text()
        self.assertLess(written.index("DEV_IRC_HOST="), written.index(expression))

    def test_repeated_retry_keeps_value_used_by_intervening_expression(self):
        answers, _ = self.answers()
        setting = fleet_setup.MIGRATION_RETRY_SETTING
        prefix = f"{setting}=300\nWORKOS_AUDIENCE=" + "${" + setting + ":?required}\n"
        self.private("api.env", prefix + f"{setting}='old\nvalue'\n")
        with patch.dict(os.environ, {setting: "420"}):
            self.up(answers)
        written = (fleet_setup.INPUTS / "api.env").read_text()
        self.assertIn(prefix + f"{setting}=420\n", written)
        self.assertNotIn("old\nvalue", written)

    def test_external_postgres_uses_short_health_grace(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        self.up(answers)
        self.assertIn("    healthcheck:\n      start_period: 10s\n",
                      (fleet_setup.INPUTS / "api.override.yaml").read_text())

    def test_invalid_migration_budget_does_not_stop_the_api(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        calls = []
        with patch.dict(os.environ, {fleet_setup.MIGRATION_RETRY_SETTING: "invalid"}), \
                self.assertRaisesRegex(fleet_setup.SetupError, "Invalid PostgreSQL migration configuration"):
            self.up(answers, migrate=True, statuses=[fleet_setup.MIGRATIONS_PENDING], calls=calls)
        self.assertEqual(calls, [])

    def test_managed_health_and_wait_budget_cover_migration_and_honour_override(self):
        answers, _ = self.answers()
        for value, start, wait in (("", 600, 660), ("420", 720, 780)):
            with self.subTest(value=value), patch.dict(os.environ, {fleet_setup.MIGRATION_RETRY_SETTING: value}):
                calls = self.up(answers)
            override = (fleet_setup.INPUTS / "api.override.yaml").read_text()
            self.assertIn(f"    healthcheck:\n      start_period: {start}s\n", override)
            self.assertEqual(calls[-1], ("up", "--detach", "--wait", "--wait-timeout", str(wait), "--build"))

    def test_a_ca_certificate_is_trusted_through_a_read_only_mount(self):
        ca = self.private("ca.pem", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n", 0o644)
        answers, _ = self.answers("--database-url-file", self.url_file, "--database-ca-file", ca)
        self.up(answers)
        copy = self.root / "opt" / "database-ca.pem"
        self.assertEqual(copy.read_text(), Path(ca).read_text())
        self.assertEqual(copy.stat().st_mode & 0o777, 0o644)
        override = (fleet_setup.INPUTS / "api.override.yaml").read_text()
        self.assertIn(f'      - "{copy}:/etc/subspace/database-ca.pem:ro"\n', override)
        self.assertIn("      NODE_EXTRA_CA_CERTS: /etc/subspace/database-ca.pem\n", override)
        digest = fleet_setup.hashlib.sha256(Path(ca).read_bytes()).hexdigest()
        self.assertIn(f"      SUBSPACE_DATABASE_CA_SHA256: {digest}\n", override)
        # A private key is never taken for a CA certificate, and '' removes the setting.
        key = self.private("key.pem", "-----BEGIN CERTIFICATE-----\n-----BEGIN " + "PRIVATE KEY-----\n")
        with self.assertRaisesRegex(fleet_setup.SetupError, "no private key"):
            self.answers("--database-url-file", self.url_file, "--database-ca-file", key)
        cleared, _ = self.answers("--database-ca-file", "", saved=answers)
        self.assertNotIn("databaseCaFile", cleared)

    def test_sign_in_in_an_existing_database_adds_no_organisation_or_person(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        with patch.object(fleet_setup, "compose", return_value="header.payload.signature") as compose:
            fleet_setup.api_token(answers)
        self.assertEqual(compose.call_args.args[:4], ("exec", "-T", "-e", "DEV_TOKEN_EXISTING_ONLY=true"))
        with patch.object(fleet_setup, "compose", side_effect=fleet_setup.SetupError("exit 4")), \
                self.assertRaisesRegex(fleet_setup.SetupError, "adds no organisation or person"):
            fleet_setup.api_token(answers)
        local, _ = self.answers()
        with patch.object(fleet_setup, "compose", return_value="header.payload.signature") as compose:
            fleet_setup.api_token(local)
        self.assertNotIn("DEV_TOKEN_EXISTING_ONLY=true", compose.call_args.args)
        # A member who is not an administrator is stopped before setup writes anything.
        with patch.object(fleet_setup, "api_call", return_value={"isAdmin": False}) as call, \
                self.assertRaisesRegex(fleet_setup.SetupError, "not an administrator"):
            fleet_setup.existing_administrator(answers, "token")
        call.assert_called_once_with("token", "GET", "/me")
        with patch.object(fleet_setup, "api_call", return_value={"isAdmin": True}):
            fleet_setup.existing_administrator(answers, "token")

    def test_the_lockdown_keeps_the_api_ports_and_drops_the_postgresql_one(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        with patch.object(fleet_setup.pwd, "getpwnam"), patch.object(fleet_setup, "metadata_users", return_value=[]):
            args = fleet_setup.isolation_args(answers, [{"id": "atlas"}], access(answers), api_site=False)
        protected = [args[i + 1] for i, arg in enumerate(args) if arg == "--operator-only-port"]
        self.assertEqual(protected, [str(fleet_setup.API_PORT), str(fleet_setup.AGENT_API_PORT)])
        self.assertIn(f"{fleet_setup.API_PORT}:ss-fleet-gateway", args)
        self.assertNotIn(f"{fleet_setup.AGENT_API_PORT}:ss-atlas", args)

    def test_the_plan_says_what_happens_without_the_url(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        plan = "\n".join(fleet_setup.external_plan(answers, migrate=False))
        self.assertIn(self.url_file, plan)
        self.assertIn("sslmode=verify-full", plan)
        self.assertIn("applies them only with --migrate", plan)
        # The installer's dry run that follows talks of IRC sign-in: this line says it means the API's.
        self.assertIn("\nAPI sign-in: setup acts as", plan)
        self.assertNotIn(self.PASSWORD, plan)
        self.assertNotIn("tracker-db.example.org", plan)
        self.assertNotIn("WARNING", plan)
        plain = self.private("plain", self.URL.replace("?sslmode=verify-full", ""))
        answers, _ = self.answers("--database-url-file", plain)
        self.assertIn("WARNING: the connection can be unencrypted",
                      "\n".join(fleet_setup.external_plan(answers, migrate=True)))

    def test_the_dry_run_validates_and_never_prints_the_url(self):
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                "--database-url-file", self.url_file, "--dry-run"]
        output, written, vm_inputs = [], [], fleet_setup.INPUTS

        def dry_installer(config_path, dry_run=False, secrets_dir=None, **_):
            self.assertTrue((secrets_dir / runtime.ENROLMENT_TOKEN).exists())
            # The installer validates inputs written to a private copy, never to the VM's inputs.
            self.assertTrue(dry_run)
            self.assertEqual(_.get("bootstrap_preview"), fleet_setup.PAYLOAD)
            self.assertFalse(Path(config_path).is_relative_to(vm_inputs))
            written.extend(path.read_text() for path in Path(config_path).parent.iterdir()
                           if path.is_file() and path.name != "database-url")
            plan_only(config_path, **_)
        before = sorted(path.name for path in fleet_setup.INPUTS.iterdir())
        with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.patch_installer(fleet_setup, side_effect=dry_installer), \
                patch.object(fleet_setup, "database_checks") as checks, \
                patch.object(fleet_setup, "say", side_effect=output.append):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        self.assertTrue(written)
        checks.assert_called_once()
        self.assertTrue(any("this VM runs no PostgreSQL container" in line for line in output))
        self.assertNotIn(self.PASSWORD, "\n".join(output) + "".join(written))
        self.assertEqual(sorted(path.name for path in fleet_setup.INPUTS.iterdir()), before)
        Path(self.url_file).chmod(0o640)
        with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.patch_installer(fleet_setup) as installer, \
                self.assertRaisesRegex(fleet_setup.SetupError, "chmod 600"):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        installer.assert_not_called()

    def test_a_dry_run_with_another_database_changes_nothing_on_the_vm(self):
        # An installed VM: its answers name one URL file; a dry run tries another.
        answers, _ = self.answers("--database-url-file", self.url_file)
        fleet_setup.save_answers(answers)
        self.up(answers)
        (fleet_setup.INPUTS / "fleet.json").write_text('{"installed": true}\n')
        other = self.private("other-database-url", self.URL.replace("tracker-db", "other-db"))

        def snapshot():
            return {path.name: path.read_bytes() for path in fleet_setup.INPUTS.iterdir() if path.is_file()}
        before = snapshot()
        argv = ["--non-interactive", "--operator", "operator", "--inputs", str(fleet_setup.INPUTS),
                "--stargate-ref", "c" * 40, "--database-url-file", other, "--dry-run"]
        output = []
        with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.patch_installer(fleet_setup, side_effect=plan_only), \
                patch.object(fleet_setup, "database_checks"), \
                patch.object(fleet_setup, "say", side_effect=output.append):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        self.assertTrue(any(other in line for line in output))
        self.assertEqual(fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")["databaseUrlFile"], self.url_file)
        self.assertEqual(snapshot(), before)
        self.assertIn("dry run complete; nothing on this VM changed", output)

    def test_the_host_installers_keep_a_dry_run_s_files_apart_from_the_vm_s_inputs(self):
        # Without a test harness for SSH, check the text: in a dry run the host installers send the database
        # URL and the CA files to a scratch directory they remove afterwards, and stop before reading anything back.
        root = Path(fleet_setup.HERE).parents[1]
        cases = (("install.sh", "mktemp -d /root/subspace-setup-run.XXXXXXXX", 'say "Running subspace-setup --dry-run',
                  ["trap cleanup_setup_run EXIT", 'vm sudo -n rm -rf -- "$path"'],
                  "upload_input irc-operator-password-file",
                  r"\bupload_input ([a-z-]+) ", "cat > $upload/$option"),
                 ("install.ps1", "'mktemp', '-d', '/root/subspace-setup-run.XXXXXXXX'", "Say 'Running subspace-setup --dry-run",
                  ["} finally { Finish-VmUpload $upload $keep }", "'rm', '-rf', '--', $Upload"],
                  "Send-UploadInput $Upload 'irc-operator-password-file'", r"Send-UploadInput \$Upload '([a-z-]+)'",
                  "cat > $Upload/$Option"))
        # The Windows installer has no live previews.
        options = {"install.sh": set(host_upload.UPLOAD_OPTIONS),
                   "install.ps1": set(host_upload.UPLOAD_OPTIONS) - {"preview_cloudflare_credentials_file"}}
        for name, scratch, branch, cleanup, operator_copy, call, spool in cases:
            text = (root / name).read_text()
            with self.subTest(name):
                self.assertIn(scratch, text)
                # One helper spools every uploaded file, for exactly the options setup imports from an upload.
                self.assertEqual(text.count(spool), 1)
                self.assertEqual({option.replace("-", "_") for option in re.findall(call, text)}, options[name])
                for file in ("database-url", "database-ca.pem", "irc-ca"):
                    self.assertNotIn(f"/root/fleet/{file}", text)
                dry = text[text.index(branch):]
                dry = dry[:dry.index("return") + len("return")]
                self.assertNotIn("summary.env", dry)
                self.assertNotRegex(dry, r"receive_setup_results|Receive-SetupResults")
                # The receiver puts a dry run's installer copy in the scratch directory too, never over
                # /opt/subspace/bootstrap, which only the real run replaces.
                self.assertRegex(dry, r"(dry_run_setup \"The dry run failed; read subspace-setup's output above.\" "
                                      r'"\$\{setup_args\[@\]\}"|Invoke-DryRunSetup \$prepare \$setupArgs)')
                # The scratch directory and the operator's password files are removed however the run ends, and
                # passwords reach the private upload before the receiver acquires the setup lock.
                for part in cleanup:
                    self.assertIn(part, text)
                self.assertLess(text.index(operator_copy), text.index(branch))
        # That the dry-run copy gets its own launcher and leaves the installed command alone is run, not read:
        # payload_receiver_test.py's test_a_dry_run_gets_its_own_launcher_and_leaves_the_installed_command.

    def test_a_run_the_installer_refuses_migrates_nothing(self):
        # A fleet configuration the installer refuses, such as a Slack bot without its tokens, is found before
        # the lockdown, the API or --migrate change anything.
        (fleet_setup.INPUTS / "fleet.secrets").mkdir(mode=0o700)
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                "--database-url-file", self.url_file, "--migrate", "--irc-auth", "password", "--no-decision-outcome-dms"]
        checks = []

        def refuse(config_path, dry_run=False, secrets_dir=None, quiet=False, **_):
            checks.append((dry_run, (secrets_dir / runtime.ENROLMENT_TOKEN).exists(),
                           json.loads(Path(config_path).read_text())["slug"]))
            raise fleet_setup.SetupError("Supply slack-app-token in captain ouzel's secrets directory.")
        with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                setup_stubs.patch_installer(fleet_setup, side_effect=refuse), \
                setup_stubs.host_commands(fleet_setup) as run, patch.object(fleet_setup, "api_up") as api_up, \
                patch.object(fleet_setup, "compose") as compose, patch.object(fleet_setup, "irc_source", return_value="a" * 40), \
                patch.object(fleet_setup, "say"), \
                self.assertRaisesRegex(fleet_setup.SetupError, "slack-app-token"):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        self.assertEqual(checks, [(False, True, "example-fleet")])
        run.assert_not_called()
        api_up.assert_not_called()
        compose.assert_not_called()

        # The check comes first even when accepted. The API starts in the mode preflight decided (select), which
        # the checked inputs were planned with: nothing about it is decided again after the check.
        order = []

        def accepted(path, *, prepare=None, **kwargs):
            order.append("prepare" if prepare else "install")
            plan_only(path, **kwargs)

        modes = []

        def api_started(_answers, _store, _hook, mode, migrate):
            order.append(("api", migrate))
            modes.append(mode)
            raise fleet_setup.SetupError("stop once the API is up")

        with patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                patch.object(runtime, "directory"), patch.object(runtime, "account"), \
                setup_stubs.patch_installer(fleet_setup, side_effect=accepted), \
                setup_stubs.host_commands(fleet_setup, side_effect=lambda *a, **k: order.append(Path(str(a[0])).name)), \
                patch.object(fleet_setup, "api_up", side_effect=api_started), \
                patch.object(fleet_setup, "irc_source", return_value="a" * 40), patch.object(fleet_setup, "say"), \
                patch.object(fleet_setup, "register_own") as register, \
                self.assertRaisesRegex(fleet_setup.SetupError, "stop once the API is up"):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        self.assertEqual(order[:5], ["prepare", "lockdown.sh", "lockdown.sh", "docker.sh", ("api", True)])
        self.assertIsInstance(modes[0], fleet_setup.ApiMode)
        self.assertNotIn("install", order)
        register.assert_not_called()

    def test_the_dry_run_checks_the_database_read_only_and_says_what_it_found(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        payload = self.root / "payload"
        for name in ("20260101000000_first", "20260102000000_second"):
            (payload / "subspace-api/drizzle" / name).mkdir(parents=True)
            (payload / "subspace-api/drizzle" / name / "migration.sql").write_text("SELECT 1;\n")

        class Fake:
            def __init__(self, url, ca_file=None, applied=(), standing="admin"):
                self.tls, self.closed, self.applied, self.standing = True, False, set(applied), standing

            def close(self):
                self.closed = True

        def check(migrate=False, **fake):
            output, made = [], []

            def connect(url, ca_file=None):
                made.append(Fake(url, ca_file, **fake))
                return made[-1]
            with patch.object(fleet_setup, "PAYLOAD", payload), \
                    patch.object(fleet_setup.postgres_check, "Connection", side_effect=connect), \
                    patch.object(fleet_setup.postgres_check, "applied_migrations", side_effect=lambda c: c.applied), \
                    patch.object(fleet_setup.postgres_check, "administrator", side_effect=lambda c, o, e: c.standing), \
                    patch.object(fleet_setup, "say", side_effect=output.append):
                try:
                    fleet_setup.database_checks(answers, migrate)
                finally:
                    self.assertTrue(made[0].closed)
            return "\n".join(output)
        both = ("20260101000000_first", "20260102000000_second")
        text = check(applied=both)
        self.assertIn("connected read-only to the existing PostgreSQL named in", text)
        self.assertIn("over TLS", text)
        self.assertIn("it has all 2 of this API's migrations", text)
        self.assertIn("developer@example.com in the development organisation local is an administrator", text)
        self.assertIn("lacks 1 of this API's 2 migrations, which the real run applies",
                      check(migrate=True, applied=both[:1]))
        with self.assertRaisesRegex(fleet_setup.SetupError, "lacks 2 of this API's 2 migrations.*add --migrate"):
            check(applied=())
        self.assertIn("no organisation yet", check(migrate=True, applied=()))
        with self.assertRaisesRegex(fleet_setup.SetupError, "is not in the database"):
            check(applied=both, standing="missing")
        with self.assertRaisesRegex(fleet_setup.SetupError, "is not an administrator"):
            check(applied=both, standing="member")
        with patch.object(fleet_setup.postgres_check, "Connection",
                          side_effect=fleet_setup.postgres_check.DatabaseError("cannot reach the server (timeout)")), \
                self.assertRaisesRegex(fleet_setup.SetupError, "could not check the existing PostgreSQL") as refused:
            fleet_setup.database_checks(answers, False)
        self.assertNotIn(self.PASSWORD, str(refused.exception))
        self.assertNotIn("tracker-db.example.org", str(refused.exception))

    def test_the_database_check_speaks_scram_as_rfc_7677_does(self):
        final, server = fleet_setup.postgres_check.scram_proof(
            "pencil", "rOprNGfwEbeRWgbNEkqO",
            "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
            "n=user,r=rOprNGfwEbeRWgbNEkqO")
        self.assertEqual(final, "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,"
                                "p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=")
        self.assertEqual(server, "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=")
        self.assertEqual(fleet_setup.postgres_check.parameters(self.URL), {
            "host": "tracker-db.example.org", "port": 5432, "database": "tracker", "user": "tracker",
            "password": "s3cret$word#x", "sslmode": "verify-full"})

    def test_the_other_new_settings_survive_a_run_against_an_existing_postgresql(self):
        # Slack bots, a captain's sessionRoot and repository notes are added to fleet.json by hand; setup keeps them
        # on a run with --database-url-file, and the installer accepts the result with password IRC sign-in.
        url = "https://github.com/example/project.git"
        slack = {"appId": "AFIXTURE1", "users": ["UFIXTURE1"], "channels": ["CFIXTURE1"]}
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {
            "rearAdmiral": {"id": "atlas", "slack": slack},
            "captains": [{"id": "ouzel", "sessionRoot": "workspace", "slack": {**slack, "appId": "AFIXTURE2"}}],
            "repositories": [{"id": "project", "url": url, "description": "The example service.",
                              "tracker": "Example issues"}],
        })
        answers, _ = self.answers("--database-url-file", self.url_file, "--repositories", url)
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        api = {"url": f"http://{fleet_setup.LOOPBACK}:{fleet_setup.API_PORT}",
               "initiatives": ["00000000-0000-4000-8000-000000000001"],
               "agentUrl": f"http://{fleet_setup.LOOPBACK}:{fleet_setup.AGENT_API_PORT}"}
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), api, hook={})
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None), members,
                                            answers["admin"], "header.payload.signature", certificates=True)
        cfg = validate(config, secrets, check_files=False)
        rear, ouzel = cfg["members"]
        self.assertEqual((rear["slack"]["appId"], ouzel["slack"]["appId"], ouzel["sessionRoot"]),
                         ("AFIXTURE1", "AFIXTURE2", "workspace"))
        self.assertEqual(cfg["repositoryNotes"]["project"], {"description": "The example service.",
                                                             "tracker": "Example issues"})
        self.assertEqual(cfg["irc"]["auth"], "certificate")
        self.assertTrue(runtime.rear_root(cfg))
        self.assertNotIn(self.PASSWORD, str(config) + str(secrets))

    def test_there_is_no_way_back_to_a_postgresql_on_this_vm(self):
        answers, _ = self.answers("--database-url-file", self.url_file)
        self.up(answers)
        with self.assertRaisesRegex(fleet_setup.SetupError, "no way back to a PostgreSQL on this VM") as refused:
            self.answers("--database-url-file", "", saved=answers)
        self.assertNotIn(self.PASSWORD, str(refused.exception))
        # On a VM that never had the setting, an empty value changes nothing.
        local, _ = self.answers("--database-url-file", "")
        self.assertNotIn("databaseUrlFile", local)
        # Whatever api.env holds, the API's own PostgreSQL never gets an external URL, so the image's automatic
        # migration on start can only reach the database on this VM.
        self.assertIn("DATABASE_URL=", (fleet_setup.INPUTS / "api.env").read_text())
        self.up(local)
        environment = (fleet_setup.INPUTS / "api.env").read_text()
        self.assertNotIn("DATABASE_URL", environment)
        self.assertNotIn(self.PASSWORD, environment)
        self.assertIn("POSTGRES_PASSWORD=", environment)

    def test_an_existing_postgresql_turns_the_api_of_a_no_api_fleet_back_on(self):
        stopped, _ = self.answers("--no-api")
        self.assertFalse(stopped["api"])
        answers, _ = self.answers("--database-url-file", self.url_file, saved=stopped)
        self.assertTrue(answers["api"])
        self.assertTrue(fleet_setup.external_database(answers))
        # Asking for both on one run is still refused rather than one being ignored.
        with self.assertRaisesRegex(fleet_setup.SetupError, "--no-api leaves out"):
            self.answers("--database-url-file", self.url_file, "--no-api", saved=stopped)

    def test_setup_does_not_move_the_api_s_own_postgresql(self):
        local, _ = self.answers()
        fleet_setup.save_answers(local)
        (fleet_setup.INPUTS / "api.env").write_text("POSTGRES_PASSWORD=example\n")
        argv = ["--non-interactive", "--operator", "operator", "--inputs", str(fleet_setup.INPUTS),
                "--database-url-file", self.url_file, "--dry-run"]
        with patch.object(fleet_setup.pwd, "getpwnam"), \
                self.assertRaisesRegex(fleet_setup.SetupError, "does not move"):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        self.assertNotIn("databaseUrlFile", fleet_setup.read_json(fleet_setup.INPUTS / "answers.json"))

    def test_stopping_or_uninstalling_never_touches_the_database(self):
        # Stopping the API (--no-api) removes its containers, never a volume; nothing setup runs drops anything.
        (fleet_setup.INPUTS / "api.env").write_text(f"DATABASE_URL='{self.URL}'\n")
        with patch.object(fleet_setup.shutil, "which", return_value="/usr/bin/docker"), \
                setup_stubs.host_commands(fleet_setup, return_value="container"), \
                patch.object(fleet_setup, "compose") as compose:
            fleet_setup.api_down()
        compose.assert_called_once_with("down")
        source = Path(fleet_setup.__file__).read_text()
        self.assertNotRegex(source, r'(?i)\b(drop|truncate) +(table|schema|database|owned|role)\b|delete +from'
                            r'|"down"[^)\n]*"(-v|--volumes)"|volume", *"rm')
        # The fleet installer's uninstall stops fleet units and removes its programs; it never runs Docker
        # Compose, psql or anything with the API's database.
        installer = (Path(fleet_setup.HERE).parent / "install.sh").read_text()
        uninstall = re.search(r"^uninstall\(\) \{.*?^\}$", installer, re.M | re.S).group(0)
        self.assertNotRegex(uninstall, r"(?i)docker|compose|psql|postgres|database|/root/fleet")


class FakeIrcServer:
    """A TLS IRC server with an operator, NickServ's SAREGISTER and CERT ADD, and SASL EXTERNAL by certificate."""

    def __init__(self, work, client_bundles, operator=("ircop", "fixture-operator-password")):
        self.accounts, self.operator, self.requests = {}, operator, []
        # An account whose SAREGISTER the server answers, then drops the connection before anything else.
        self.drop_after = None
        # Ergo's require-sasl: only connections signed in to an account (passwords here) get past registration.
        self.require_sasl, self.passwords = False, {}
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
                        "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
                        "-keyout", str(work / "server.key"), "-out", str(work / "server.pem")],
                       check=True, capture_output=True)
        self.ca = str(work / "server.pem")
        clients = work / "clients.pem"
        clients.write_text("".join(bundle[:bundle.index("-----END CERTIFICATE-----") + 26] for bundle in client_bundles))
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.load_cert_chain(work / "server.pem", work / "server.key")
        self.context.verify_mode = ssl.CERT_OPTIONAL
        self.context.load_verify_locations(clients)
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                raw, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self.session, args=(raw,), daemon=True).start()

    def session(self, raw):
        try:
            connection = self.context.wrap_socket(raw, server_side=True)
        except (ssl.SSLError, OSError):
            raw.close()
            return
        peer = connection.getpeercert(binary_form=True)
        fingerprint = hashlib.sha256(peer).hexdigest() if peer else None
        stream, oper = connection.makefile("rwb"), False
        state = {"capabilities": False, "user": False, "account": None, "mechanism": None}

        def send(line):
            stream.write(line.encode() + b"\r\n")
            stream.flush()

        def welcome():
            if self.require_sasl and not state["account"]:
                send("FAIL * ACCOUNT_REQUIRED :You must log in with SASL to join this server")
                return False
            send(":irc.example.test 001 you :Welcome")
            return True
        for raw_line in stream:
            line = raw_line.decode().rstrip("\r\n")
            words = line.split(" ")
            command = words[0].upper()
            if command == "USER":
                state["user"] = True
                if not state["capabilities"] and not welcome():
                    break
            elif line == "CAP END":
                state["capabilities"] = False
                if state["user"] and not welcome():
                    break
            elif line == "AUTHENTICATE PLAIN":
                state["mechanism"] = "PLAIN"
                send("AUTHENTICATE +")
            elif command == "AUTHENTICATE" and state["mechanism"] == "PLAIN":
                _, name, secret = base64.b64decode(words[1]).decode().split("\0")
                if self.passwords.get(name) == secret:
                    state["account"] = name
                    send(f":irc.example.test 900 you you!u@h {name} :You are now logged in")
                    send(":irc.example.test 903 you :SASL authentication successful")
                else:
                    send(":irc.example.test 904 you :SASL authentication failed")
            elif command == "OPER":
                oper = tuple(words[1:3]) == self.operator
                send(":irc.example.test 381 you :You are now an operator" if oper else
                     ":irc.example.test 464 you :Password incorrect")
            elif command == "PING":
                send(f":irc.example.test PONG irc.example.test :{words[1].lstrip(':')}")
            elif command == "PRIVMSG" and words[1] == "NickServ" and line.split(" :", 1)[1].split()[0] == "INFO":
                # Anyone may ask; Ergo answers with several lines for a registered account.
                name = line.split(" :", 1)[1].split()[1]
                self.requests.append(["INFO", name])
                if name.lower() in {account.lower() for account in self.accounts}:
                    send(f":NickServ!NickServ@services NOTICE you :Account: {name}")
                    send(":NickServ!NickServ@services NOTICE you :Registered at: 2026-01-01")
                else:
                    send(":NickServ!NickServ@services NOTICE you :Account does not exist")
            elif command == "PRIVMSG" and words[1] == "NickServ":
                request = line.split(" :", 1)[1].split()
                self.requests.append(request)
                if not oper:
                    send(":NickServ!NickServ@services NOTICE you :Insufficient privileges")
                elif request[0] == "SAREGISTER" and request[1] in self.accounts:
                    send(":NickServ!NickServ@services NOTICE you :Name reserved due to a prior registration")
                elif request[0] == "SAREGISTER":
                    send(f":NickServ!NickServ@services NOTICE you :Successfully registered account {request[1]}")
                    self.accounts[request[1]] = set()
                    if request[1] == self.drop_after:
                        self.drop_after = None
                        break
                elif request[:2] == ["CERT", "ADD"] and request[2] in self.accounts:
                    self.accounts[request[2]].add(request[3])
                    send(":NickServ!NickServ@services NOTICE you :Certificate fingerprint successfully added")
                else:
                    send(":NickServ!NickServ@services NOTICE you :No such account")
            elif line == "CAP REQ :sasl":
                state["capabilities"] = True
                send(":irc.example.test CAP * ACK :sasl")
            elif line == "AUTHENTICATE EXTERNAL":
                send("AUTHENTICATE +")
            elif line == "AUTHENTICATE +":
                account = next((name for name, prints in self.accounts.items() if fingerprint in prints), None)
                state["account"] = account or state["account"]
                if account:
                    send(f":irc.example.test 900 you you!u@h {account} :You are now logged in")
                    send(":irc.example.test 903 you :SASL authentication successful")
                else:
                    send(":irc.example.test 904 you :SASL authentication failed")
            elif command == "QUIT":
                break
        connection.close()


class FleetAuditChannelTests(unittest.TestCase):
    def test_the_remote_preflight_requires_both_private_modes_without_joining(self):
        room = "#example-fleet-audit"
        for command, params, accepted in (
            ("324", ["operator", room, "+Cimnst"], True),
            ("324", ["operator", room, "+Cnst"], False),
            ("403", ["operator", room, "No such channel"], False),
        ):
            with self.subTest(command=command, params=params), \
                    patch.object(irc_accounts, "Connection") as connect, \
                    patch.object(irc_accounts, "register_client"):
                client = connect.return_value
                client.until.return_value = ("irc.example.com", command, params)
                if accepted:
                    irc_accounts.require_private_channel("irc.example.com", 6697, None, room)
                else:
                    with self.assertRaisesRegex(irc_accounts.IrcError, "invite-only and secret"):
                        irc_accounts.require_private_channel("irc.example.com", 6697, None, room)
                client.send.assert_called_once_with(f"MODE {room}")
                client.close.assert_called_once()


class IrcCertificateSetupTests(setup_stubs.OfflineStargateTest):
    """A remote IRC server: officers sign in by certificate unless told otherwise, and setup can bind them."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        fleet_setup.INPUTS = self.root / "inputs"
        fleet_setup.INPUTS.mkdir(mode=0o700)
        owner = patch.object(fleet_setup, "SECRET_OWNER", os.getuid())
        owner.start()
        self.addCleanup(owner.stop)
        # No installed fleet unless a test writes one.
        installed = patch.object(fleet_setup, "FLEET_ETC", self.root / "etc")
        installed.start()
        self.addCleanup(installed.stop)

    def answers(self, *extra, saved=None):
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--name", "Example Fleet",
                                       "--rear-admiral", "Atlas", "--captains", "Ouzel", "--irc", "remote",
                                       "--irc-host", "irc.example.com", *extra])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            answers = fleet_setup.gather(args, saved or {})
            fleet_setup.check_answers(answers)
        return answers, args

    def test_managed_shared_irc_bundle_carries_fingerprints(self):
        answers, _ = self.answers("--managed-shared-irc")
        self.assertTrue(answers["managedSharedIrc"])
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        fingerprints = {person["account"]: (None, str(index) * 64) for index, person in enumerate(members)}
        with patch.object(fleet_setup.Secrets, "password", side_effect=AssertionError("unexpected password")):
            bundle = fleet_setup.irc_bundle(
                answers, members, fleet_setup.Secrets(answers["slug"], None), fingerprints)
        self.assertEqual(bundle["accounts"],
                         [{"name": name, "fingerprint": fingerprint} for name, (_, fingerprint) in fingerprints.items()])
        self.assertEqual(fleet_setup.read_json(fleet_setup.INPUTS / "irc-bundle.json"), bundle)
        fleet_setup.save_answers(answers)
        with patch("sys.stdout") as output:
            fleet_setup.main(["irc-bundle"])
            self.assertEqual(fleet_setup.json.loads(output.write.call_args.args[0]), bundle)

    def test_a_remote_server_signs_officers_in_by_certificate_unless_told_otherwise(self):
        answers, _ = self.answers()
        self.assertEqual(answers["ircAuth"], "certificate")
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook={})
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None), members,
                                            answers["admin"], local_irc=False, certificates=True)
        self.assertEqual(config["irc"]["auth"], "certificate")
        self.assertEqual(secrets["ircPasswords"], {})
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual((cfg["irc"]["auth"], cfg["passwords"]), ("certificate", {}))
        # Passwords stay an explicit choice and are kept; a remote fleet set up before stays on passwords.
        self.assertEqual(self.answers("--irc-auth", "password")[0]["ircAuth"], "password")
        self.assertEqual(self.answers(saved={"irc": "remote", "slug": "example-fleet"})[0]["ircAuth"], "password")
        self.assertEqual(self.answers(saved={**answers})[0]["ircAuth"], "certificate")
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--name", "Example Fleet",
                                       "--rear-admiral", "Atlas", "--captains", "Ouzel", "--irc", "local",
                                       "--irc-auth", "certificate"])
        self.assertEqual(fleet_setup.gather(args, {})["ircAuth"], "certificate")
        with self.assertRaisesRegex(fleet_setup.SetupError, "retain its IRC sign-in mode"):
            fleet_setup.gather(args, {"irc": "local"})
        for extra, message in ((["--irc-operator", "ircop"], "together"),
                               (["--irc-auth", "password", "--irc-operator", "ircop",
                                 "--irc-operator-password-file", "/x"], "for certificate sign-in")):
            with self.subTest(extra), self.assertRaisesRegex(fleet_setup.SetupError, message):
                self.answers(*extra)

    def test_the_installed_fleets_sign_in_and_certificates_are_kept(self):
        # A remote fleet that setup set up with passwords, moved to certificates with the fleet installer alone.
        etc = self.root / "etc"
        (etc / "irc-certs").mkdir(parents=True)
        (etc / "fleet.json").write_text(json.dumps({"irc": {"mode": "remote", "auth": "certificate"}}))
        bundle = runtime.new_irc_bundle("example-fleet-ouzel")
        (etc / "irc-certs/ouzel.pem").write_text(bundle)
        saved = {"irc": "remote", "slug": "example-fleet", "ircAuth": "password"}
        answers, _ = self.answers(saved=saved)
        self.assertEqual(answers["ircAuth"], "certificate")
        self.assertEqual(self.answers("--irc-auth", "password", saved=saved)[0]["ircAuth"], "password")
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        fingerprint = runtime.irc_fingerprint(bundle, "ouzel")
        # The dry run reads the installed certificate; the real run keeps it, so its bound fingerprint holds.
        planned = fleet_setup.officer_certificates(members, generate=False)
        self.assertEqual(planned["example-fleet-ouzel"][1], fingerprint)
        self.assertIsNone(planned["example-fleet-atlas"][1])
        made = fleet_setup.officer_certificates(members, generate=True)
        self.assertEqual(made["example-fleet-ouzel"][0].read_text(), bundle)
        self.assertNotEqual(made["example-fleet-atlas"][1], None)
        # Without an installed method, an older remote fleet keeps passwords and a new one gets certificates.
        (etc / "fleet.json").unlink()
        self.assertEqual(self.answers(saved=saved)[0]["ircAuth"], "password")
        self.assertEqual(self.answers()[0]["ircAuth"], "certificate")

    def test_certificates_live_in_the_secrets_directory_and_the_lines_bind_them(self):
        answers, _ = self.answers()
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        # A dry run generates nothing and says the real run will.
        planned = fleet_setup.officer_certificates(members, generate=False)
        self.assertEqual({fingerprint for _, fingerprint in planned.values()}, {None})
        self.assertFalse((fleet_setup.INPUTS / "fleet.secrets").exists())
        self.assertIn("the real run generates its certificate", "\n".join(fleet_setup.certificate_lines(answers, planned)))
        made = fleet_setup.officer_certificates(members, generate=True)
        self.assertEqual(fleet_setup.officer_certificates(members, generate=True), made)
        lines = "\n".join(fleet_setup.certificate_lines(answers, made))
        for person in members:
            path, fingerprint = made[person["account"]]
            self.assertEqual(path, fleet_setup.INPUTS / "fleet.secrets" / person["id"] / "irc-client.pem")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
            self.assertIn(f"  {person['account']}: SHA-256 {fingerprint}", lines)
            self.assertIn(f"/NS SAREGISTER {person['account']}\n", lines)
            self.assertIn(f"/NS CERT ADD {person['account']} {fingerprint}", lines)
        self.assertNotIn("PRIVATE", lines)
        # The fleet installer takes them from there as supplied bundles.
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook={})
        cfg = validate(config, {"proxyKey": "fixture-model-proxy-key"}, check_files=False)
        self.assertEqual(set(runtime.irc_bundles(cfg, fleet_setup.INPUTS / "fleet.secrets")), {"atlas", "ouzel"})

    def test_the_operator_password_is_read_from_a_root_only_file_and_never_shown(self):
        secret = "operator-secret-value"
        path = fleet_setup.INPUTS / "operator"
        path.write_text(secret + "\n")
        path.chmod(0o600)
        _, args = self.answers("--irc-operator", "ircop", "--irc-operator-password-file", str(path))
        self.assertEqual(fleet_setup.irc_operator(args), ("ircop", secret, None))
        account = fleet_setup.INPUTS / "account"
        account.write_text("account-secret-value\n")
        account.chmod(0o600)
        _, args = self.answers("--irc-operator", "ircop", "--irc-operator-password-file", str(path),
                               "--irc-operator-account", "opsuser", "--irc-operator-account-password-file", str(account))
        self.assertEqual(fleet_setup.irc_operator(args), ("ircop", secret, ("opsuser", "account-secret-value")))
        account.chmod(0o640)
        with self.assertRaisesRegex(fleet_setup.SetupError, "IRC account password file .* mode 0600") as refused:
            fleet_setup.irc_operator(args)
        self.assertNotIn("account-secret-value", str(refused.exception))
        account.chmod(0o600)
        for extra, message in ((["--irc-operator-account", "opsuser"], "together"),
                               (["--irc-operator-account", "opsuser", "--irc-operator-account-password-file",
                                 str(account)], "pass --irc-operator too")):
            with self.subTest(extra), self.assertRaisesRegex(fleet_setup.SetupError, message):
                self.answers(*extra)
        path.chmod(0o644)
        with self.assertRaisesRegex(fleet_setup.SetupError, "mode 0600") as refused:
            fleet_setup.irc_operator(args)
        self.assertNotIn(secret, str(refused.exception))
        path.chmod(0o600)
        _, args = self.answers("--irc-operator", "ircop", "--irc-operator-password-file", "operator")
        with self.assertRaisesRegex(fleet_setup.SetupError, "absolute path"):
            fleet_setup.irc_operator(args)
        # setup keeps neither in its answers.
        answers, _ = self.answers("--irc-operator", "ircop", "--irc-operator-password-file", str(path))
        self.assertFalse({"ircOperator", "ircOperatorPasswordFile"} & answers.keys())
        self.assertNotIn(secret, json.dumps(answers, default=lambda request: request.saved()))

    def test_names_taken_on_the_irc_server_stop_setup_before_it_changes_anything(self):
        answers, _ = self.answers()
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        certificates = fleet_setup.officer_certificates(members, generate=True)
        server = FakeIrcServer(self.root, [path.read_text() for path, _ in certificates.values()])
        self.addCleanup(server.listener.close)
        answers.update(ircHost="localhost", ircPort=server.port, ircCa=server.ca)
        # ouzel is someone else's account; atlas is the officer's own, as its certificate signs in to it.
        server.accounts = {"ouzel": {"0" * 64}, "atlas": {certificates["atlas"][1]}}
        with patch.object(fleet_setup, "say"):
            problems = fleet_setup.irc_name_problems(answers, members, certificates, None)
        self.assertEqual(problems, ["ouzel is taken on localhost: NickServ knows it as account ouzel, which the "
                                    "officer's certificate does not sign in to"])
        self.assertIn(["INFO", "ouzel"], server.requests)
        server.accounts.pop("ouzel")
        with patch.object(fleet_setup, "say"):
            self.assertEqual(fleet_setup.irc_name_problems(answers, members, certificates, None), [])
        # A server that admits only signed-in connections is asked through an officer certificate that signs in.
        server.require_sasl = True
        server.accounts["ouzel"] = {"1" * 64}
        with patch.object(fleet_setup, "say"):
            self.assertEqual(len(fleet_setup.irc_name_problems(answers, members, certificates, None)), 1)

    def installed_prefixed(self, server=None):
        """A fleet subspace-setup installed with fleet-prefixed names on a remote server with certificates."""
        answers, _ = self.answers(saved={"slug": "example-fleet"})
        self.assertEqual(answers["officerNames"], "prefixed")
        if server:
            answers.update(ircHost="localhost", ircPort=server.port, ircCa=server.ca)
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        self.assertEqual([person["account"] for person in members], ["example-fleet-atlas", "example-fleet-ouzel"])
        certificates = fleet_setup.officer_certificates(members, generate=True)
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook={})
        self.assertEqual(config["officerNames"], "prefixed")
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        fleet_setup.save_answers(answers)
        return answers, members, certificates

    def test_an_installed_fleet_keeps_its_prefixed_names_on_a_rerun(self):
        answers, members, _ = self.installed_prefixed()
        again, _ = self.answers(saved=fleet_setup.read_json(fleet_setup.INPUTS / "answers.json"))
        self.assertEqual(again["officerNames"], "prefixed")
        self.assertEqual(fleet_setup.fleet_channels(again, members),
                         ["#example-fleet-starbase", "#example-fleet-command", "#example-fleet-ouzel"])

    def test_rename_officers_moves_a_prefixed_fleet_to_plain_names(self):
        answers, members, certificates = self.installed_prefixed()
        # The new certificates the rename makes, made here so that the test server trusts them.
        staged = {}
        for agent in ("atlas", "ouzel"):
            staged[agent] = fleet_setup.INPUTS / "rename" / agent / "irc-client.pem"
            staged[agent].parent.mkdir(mode=0o700, parents=True)
            fleet_setup.write_private(staged[agent], runtime.new_irc_bundle(agent))
        server = FakeIrcServer(self.root, [path.read_text() for path, _ in certificates.values()]
                               + [path.read_text() for path in staged.values()])
        self.addCleanup(server.listener.close)
        answers.update(ircHost="localhost", ircPort=server.port, ircCa=server.ca)
        fleet_setup.save_answers(answers)
        server.accounts = {account: {fingerprint} for account, (_, fingerprint) in certificates.items()}
        # The API on this VM, with the fleet registered under its prefixed names.
        (fleet_setup.INPUTS / "api.env").write_text("AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\n")
        api = fixture.Subspace()
        config = {**fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json"),
                  "api": {"url": "http://127.0.0.1:3000", "initiatives": []}}
        cfg = validate(config, {"proxyKey": "fixture-model-proxy-key", "apiToken": "a.b.c"}, check_files=False)
        fleet_records.register(api.call, fleet_records.fleet_fields(cfg), fleet_records.roster(cfg), lambda _: None)
        ids = sorted(api.agents)
        output = []
        # The fleet's answers are checked as setup reads them, with the test server's name standing in for a DNS one.
        check_answers = fleet_setup.check_answers
        patches = [patch.object(fleet_setup, "say", side_effect=output.append), fake_api(api),
                   setup_stubs.effective_uid(fleet_setup, 0),
                   patch.object(fleet_setup, "api_token", return_value="admin"),
                   patch.object(fleet_setup, "api_healthy", return_value=True),
                   patch.object(fleet_setup.pwd, "getpwnam"), fleet_installer(self.root),
                   patch.object(fleet_setup, "check_answers",
                                side_effect=lambda answers: check_answers({**answers, "ircHost": "irc.example.com"}))]
        for patcher in patches:
            self.enterContext(patcher)
        # The dry run checks the new names on the IRC server and in the API and changes nothing. A server that
        # admits only signed-in connections is asked through the officers' current certificates.
        server.require_sasl = True
        fleet_setup.rename_officers(["--dry-run", "--inputs", str(fleet_setup.INPUTS)])
        self.assertIn("dry run: the names are free", "\n".join(output))
        self.assertIn(["INFO", "ouzel"], server.requests)
        server.require_sasl = False
        self.assertEqual(sorted(server.accounts), ["example-fleet-atlas", "example-fleet-ouzel"])
        self.assertEqual(sorted(path.name for path in (fleet_setup.INPUTS / "rename").rglob("*.pem")),
                         ["irc-client.pem", "irc-client.pem"])
        # Without an operator, the real run makes the new certificates, prints the lines that bind them and stops.
        with self.assertRaisesRegex(fleet_setup.SetupError, "not registered yet.*keep signing in to their old"):
            fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS)])
        self.assertTrue(any(line.strip().startswith("/NS CERT ADD ouzel ") for line in output))
        self.assertEqual(fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")["officerNames"], "prefixed")
        self.assertEqual({row["ircNick"] for row in api.agents.values()}, {"example-fleet-atlas", "example-fleet-ouzel"})
        # With an operator it registers them. The connection drops after atlas's SAREGISTER, before its CERT ADD:
        # the run stops, and the next one recognises the account it made and only binds the certificate.
        operator = self.root / "operator-password"
        operator.write_text("fixture-operator-password\n")
        operator.chmod(0o600)
        rename = ["--inputs", str(fleet_setup.INPUTS), "--irc-operator", "ircop", "--irc-operator-password-file",
                  str(operator)]
        fingerprints = {agent: runtime.irc_fingerprint(path.read_text(), agent) for agent, path in staged.items()}
        server.drop_after = "atlas"
        with patch.object(fleet_setup, "configure") as configure, \
                self.assertRaisesRegex(fleet_setup.SetupError, "closed the connection"):
            fleet_setup.rename_officers(rename)
        configure.assert_not_called()
        self.assertEqual(server.accounts["atlas"], set())
        self.assertEqual(fleet_setup.registered_accounts(), {"atlas": fingerprints["atlas"]})
        # Setup itself then stops part-way through the switch to the new names. Before that, an input changed once
        # prepare has checked it (fleet.json, or the resumed rename's saved captain bundle) stops the rename under the
        # installer lock, before it writes anything or registers anyone.
        output.clear()
        checked_ouzel, check_switch = staged["ouzel"].read_text(), fleet_setup.check_switch
        link = fleet_setup.INPUTS / "linked"

        def changes_after_prepare():
            for path in (fleet_setup.INPUTS / "fleet.json", staged["ouzel"]):
                original = path.read_text()
                edited = original + "\n" if path.suffix == ".json" else runtime.new_irc_bundle("ouzel")
                yield (path.name, r"changed after setup checked", lambda path=path, text=edited:
                       fleet_setup.write_private(path, text), lambda path=path, text=original:
                       fleet_setup.write_private(path, text))
            # An entry the one tree scanner refuses: a symbolic link.
            yield "a symbolic link", r"is a symbolic link", lambda: link.symlink_to(self.root), link.unlink

        for name, message, change, restore in changes_after_prepare():
            answers, requests = (fleet_setup.INPUTS / "answers.json").read_bytes(), list(server.requests)

            def change_after_prepare(*args, change=change, **kwargs):
                result = check_switch(*args, **kwargs)
                change()
                return result

            with self.subTest(name), patch.object(fleet_setup, "configure") as configure, \
                    patch.object(fleet_setup, "check_switch", side_effect=change_after_prepare), \
                    self.assertRaisesRegex(fleet_setup.SetupError, rf"{message}.*The rename stops"):
                fleet_setup.rename_officers(rename)
            configure.assert_not_called()
            changes = [request for request in server.requests[len(requests):] if request[0] != "INFO"]  # Name probes.
            self.assertEqual(((fleet_setup.INPUTS / "answers.json").read_bytes(), changes), (answers, []))
            restore()
        with patch.object(fleet_setup, "configure", side_effect=fleet_setup.SetupError("setup stopped")), \
                self.assertRaisesRegex(fleet_setup.SetupError, "setup stopped"):
            fleet_setup.rename_officers(rename)
        self.assertEqual(staged["ouzel"].read_text(), checked_ouzel, "the saved copy is prepare's")
        self.assertEqual(server.requests.count(["CERT", "ADD", "ouzel", fingerprints["ouzel"]]), 1)
        self.assertIn(f"/NS CERT ADD atlas {fingerprints['atlas']}", "\n".join(output))
        self.assertEqual(server.requests.count(["SAREGISTER", "atlas"]), 1)
        self.assertEqual(server.requests.count(["CERT", "ADD", "atlas", fingerprints["atlas"]]), 1)
        self.assertEqual(fleet_setup.registered_accounts(), {})
        self.assertEqual(sorted(server.accounts), ["atlas", "example-fleet-atlas", "example-fleet-ouzel", "ouzel"])
        self.assertEqual(server.accounts["example-fleet-ouzel"], {certificates["example-fleet-ouzel"][1]})
        # The API's records are renamed in place: the same IDs, account subjects kept, the ship's channel moved.
        self.assertEqual(sorted(api.agents), ids)
        self.assertEqual(api.summary()["agents"], [("atlas", "rearAdmiral", "atlas", None, True),
                                                   ("ouzel", "captain", "ouzel", "Ouzel", True)])
        self.assertEqual(api.summary()["ships"], [("Ouzel", "#ouzel")])
        saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
        self.assertEqual(saved["officerNames"], "plain")
        self.assertEqual(saved["officerRename"]["from"], {"atlas": "example-fleet-atlas", "ouzel": "example-fleet-ouzel"})
        self.assertNotIn("switched", saved["officerRename"])
        self.assertEqual(saved["officerRename"]["subjects"]["ouzel"], "example-fleet-ouzel@agents.example.com")
        renamed = fleet_setup.roster(saved, "atlas", ["ouzel"])
        self.assertEqual([(person["account"], person["serviceTokenClientId"]) for person in renamed],
                         [("atlas", "example-fleet-atlas@agents.example.com"),
                          ("ouzel", "example-fleet-ouzel@agents.example.com")])
        # The new certificate is the fleet's, and the old one is kept beside it.
        for agent in ("atlas", "ouzel"):
            self.assertEqual((fleet_setup.INPUTS / "fleet.secrets" / agent / "irc-client.pem").read_text(),
                             (fleet_setup.INPUTS / "rename" / agent / "irc-client.pem").read_text())
            self.assertTrue((fleet_setup.INPUTS / "rename" / agent / "irc-client.previous.pem").is_file())
        self.assertNotIn("/NS ERASE", "\n".join(output))
        # The next run resumes at the switch. While the installed certificates do not sign in as the new accounts,
        # the rename is not finished, and nothing says to drop the old ones.
        output.clear()
        # The rename's last check runs inside the switch's post-activation boundary: exit 76, its instruction kept.
        with patch.object(fleet_setup, "configure") as configure, patch.object(fleet_setup, "finish_setup"), \
                self.assertRaisesRegex(fleet_setup.PostActivationError, "atlas, ouzel does not sign in as the new "
                                       "account.*not finished.*'sudo subspace-setup rename-officers' again.* "
                                       "Nothing was rolled back.$"):
            fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS)])
        configure.assert_called_once()
        self.assertIn("have their plain names on IRC and in the API, but setup has not yet finished",
                      "\n".join(output))
        self.assertNotIn("/NS ERASE", "\n".join(output))
        self.assertNotIn("switched", fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")["officerRename"])
        # Once setup has installed the new certificates, the rename is done and says what is left.

        def install(_args, staging=None, *_source):
            fleet_setup.INPUTS = staging.live  # As configure works on the live inputs once they are published.
            (fleet_setup.FLEET_ETC / "irc-certs").mkdir(parents=True, exist_ok=True)
            for agent in ("atlas", "ouzel"):
                shutil.copy(fleet_setup.INPUTS / "fleet.secrets" / agent / "irc-client.pem",
                            fleet_setup.FLEET_ETC / "irc-certs" / f"{agent}.pem")
            return "applied"  # What finish_setup, the steps after the apply, takes.
        output.clear()
        fleet_setup.rename_officers(["--dry-run", "--inputs", str(fleet_setup.INPUTS)])
        self.assertIn("dry run: the real run runs setup again with the new names", "\n".join(output))
        with patch.object(fleet_setup, "configure", side_effect=install) as configure, \
                patch.object(fleet_setup, "finish_setup") as finish:
            fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS)])
        configure.assert_called_once()
        finish.assert_called_once_with("applied")
        self.assertTrue(fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")["officerRename"]["switched"])
        cleanup = "\n".join(output)
        self.assertIn("atlas: the installed certificate signs in as atlas", cleanup)
        self.assertIn("/NS ERASE example-fleet-atlas; /NS ERASE example-fleet-ouzel", cleanup)
        self.assertIn("IRC_AUTH_LOCAL_ACCOUNTS), add atlas ouzel", cleanup)
        self.assertIn("old ship channels (#example-fleet-ouzel)", cleanup)
        # Run again, it says the fleet is renamed and repeats what is left.
        output.clear()
        with patch.object(fleet_setup, "configure") as configure:
            fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS)])
        configure.assert_not_called()
        self.assertIn("already have plain names (renamed from example-fleet-atlas, example-fleet-ouzel)",
                      "\n".join(output))

    def test_the_rename_checks_the_plain_names_before_it_changes_anything(self):
        # A captain whose fleet-prefixed account was fine, but whose plain name the IRC server keeps for itself.
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--name", "Example Fleet",
                                       "--rear-admiral", "Atlas", "--captains", "Global", "--irc", "remote",
                                       "--irc-host", "irc.example.com"])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            answers = fleet_setup.gather(args, {"slug": "example-fleet"})
            fleet_setup.check_answers(answers)
        members = fleet_setup.roster(answers, "atlas", ["global"])
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json",
                               fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook={}))
        fleet_setup.save_answers({**answers, "api": False})
        before = {path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}
        with patch.object(fleet_setup, "say"), patch.object(fleet_setup.pwd, "getpwnam"), \
                setup_stubs.effective_uid(fleet_setup, 0), \
                patch.object(fleet_setup, "irc_name_problems") as irc, \
                self.assertRaisesRegex(fleet_setup.SetupError, "global is a name the IRC server"):
            fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS), "--no-api-records"])
        irc.assert_not_called()
        self.assertEqual({path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}, before)

    def test_a_fleet_whose_records_are_in_another_fleets_api_is_not_renamed(self):
        # Installed with --api-target: the host keeps the API target, and this VM has no API of its own.
        answers, _, _ = self.installed_prefixed()
        fleet_setup.save_answers({**answers, "api": False})
        before = {path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}
        for dry in ([], ["--dry-run"]):
            with self.subTest(dry=bool(dry)), patch.object(fleet_setup, "say"), \
                    patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(fleet_setup, "irc_name_problems") as irc, \
                    self.assertRaisesRegex(fleet_setup.SetupError, "no Subspace API on this VM and no hosted API.*"
                                           "--api-target.*keep this fleet's fleet-prefixed names.*--no-api-records"):
                fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS), *dry])
            irc.assert_not_called()
            self.assertEqual({path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}, before)
        # A fleet that no API keeps records of says so, and its IRC names are renamed.
        with patch.object(fleet_setup, "say") as say, patch.object(fleet_setup.pwd, "getpwnam"), \
                patch.object(fleet_setup, "irc_name_problems", return_value=[]), fleet_installer(self.root):
            fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS), "--dry-run", "--no-api-records"])
        self.assertIn("dry run: the names are free", "\n".join(call.args[0] for call in say.call_args_list))

    def test_rename_keeps_installed_crew_ids_without_requiring_an_applied_receipt(self):
        self.installed_prefixed()
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {
            **fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json"),
            "repositories": [{"id": "project", "url": "https://github.com/example/project.git"}]})
        with patch.object(fleet_setup, "installed_features", side_effect=AssertionError("no applied receipt")):
            crew = fleet_setup.rename_crew(fleet_setup.read_json(fleet_setup.INPUTS / "answers.json"),
                                           "Ouzel=Rigel,Deneb,Mira,Sirius")
        # Each crew member keeps its installed ID, so its sessions, worktrees and queued tasks stay.
        self.assertEqual(crew["crewIds"], {"ouzel": {"claude-1": "claude-1", "claude-2": "claude-2",
                                                     "codex-1": "codex-1", "codex-2": "codex-2"}})
        self.assertEqual(crew["crewNames"]["ouzel"]["claude-1"], "Rigel")

    def test_with_an_operator_setup_registers_binds_and_checks_each_certificate(self):
        answers, _ = self.answers()
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        certificates = fleet_setup.officer_certificates(members, generate=True)
        server = FakeIrcServer(self.root, [path.read_text() for path, _ in certificates.values()])
        self.addCleanup(server.listener.close)
        answers.update(ircHost="localhost", ircPort=server.port, ircCa=server.ca)
        output = []
        operator = ("ircop", "fixture-operator-password", None)
        with patch.object(fleet_setup, "say", side_effect=output.append):
            # A dry run only checks the operator and reports that no certificate signs in yet.
            fleet_setup.check_certificates(answers, members, certificates, operator, register=False)
            self.assertEqual(server.accounts, {})
            fleet_setup.check_certificates(answers, members, certificates, operator, register=True)
        accounts = [person["account"] for person in members]
        self.assertEqual(server.accounts, {account: {certificates[account][1]} for account in accounts})
        self.assertEqual(server.requests, [request for account in accounts for request in
                                           (["SAREGISTER", account], ["CERT", "ADD", account, certificates[account][1]])])
        self.assertIn(f"{accounts[0]}: its certificate does not sign in yet", output)
        self.assertIn(f"{accounts[1]}: its certificate signs in", output)
        self.assertNotIn(operator[1], "\n".join(output))
        self.assertEqual(irc_accounts.check_login("localhost", server.port, server.ca,
                                                  str(certificates[accounts[1]][0])), accounts[1])
        # A rerun finds every certificate signing in and asks NickServ for nothing.
        requests = len(server.requests)
        with patch.object(fleet_setup, "say"):
            fleet_setup.check_certificates(answers, members, certificates, operator, register=True)
        self.assertEqual(len(server.requests), requests)
        # An account that already exists without this officer's certificate is never changed: the run stops.
        server.accounts[accounts[0]] = {"0" * 64}
        with patch.object(fleet_setup, "say"), \
                self.assertRaisesRegex(fleet_setup.SetupError, f"did not register {accounts[0]} .*Name reserved.*"
                                       "never changes an existing account's certificates"):
            fleet_setup.check_certificates(answers, members, certificates, operator, register=True)
        self.assertEqual(server.accounts[accounts[0]], {"0" * 64})
        self.assertEqual(server.requests[requests:], [["SAREGISTER", accounts[0]]])
        server.accounts[accounts[0]] = {certificates[accounts[0]][1]}
        # A wrong operator password is refused without repeating it.
        with self.assertRaisesRegex(fleet_setup.SetupError, "refused the operator credential for ircop") as refused:
            fleet_setup.check_certificates(answers, members, certificates, ("ircop", "wrong-password", None),
                                           register=True)
        self.assertNotIn("wrong-password", str(refused.exception))
        # A server that admits only signed-in connections: without an account the run stops, naming the options,
        # and with one the operator's connection signs in first, then opers up.
        server.require_sasl, server.passwords, server.accounts = True, {"opsuser": "fixture-account-password"}, {}
        with self.assertRaisesRegex(fleet_setup.SetupError, "--irc-operator-account and "
                                    "--irc-operator-account-password-file"):
            fleet_setup.check_certificates(answers, members, certificates, operator, register=True)
        with self.assertRaisesRegex(fleet_setup.SetupError, "refused the sign-in of the account opsuser"):
            fleet_setup.check_certificates(answers, members, certificates,
                                           (*operator[:2], ("opsuser", "wrong")), register=True)
        with patch.object(fleet_setup, "say"):
            fleet_setup.check_certificates(answers, members, certificates,
                                           (*operator[:2], ("opsuser", "fixture-account-password")), register=True)
        self.assertEqual(server.accounts, {account: {certificates[account][1]} for account in accounts})
        # A certificate the server does not accept after registration stops the run.
        server.operator = ("ircop", "other")
        with patch.object(fleet_setup, "say"), \
                patch.object(irc_accounts, "register", return_value={}), \
                patch.object(irc_accounts, "check_login", return_value=None), \
                self.assertRaisesRegex(fleet_setup.SetupError, "cannot sign in to localhost"):
            fleet_setup.check_certificates(answers, members, certificates, operator, register=True)


class HostedApi(BaseHTTPRequestHandler):
    """A hosted Subspace API's health route and enrolment route, as the merged API answers them."""

    token = "senr1." + "B" * 64

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    redirect = None  # A Location to answer every request with, as a misconfigured proxy might.
    monitoring = False
    channel_status = None

    def do_GET(self):
        if self.redirect:
            return self.moved()
        if self.path == "/openapi.json":
            paths = {}
            if self.monitoring:
                paths["/api/v1/issues/idempotent"] = {"post": {}}
            if self.channel_status is not None:
                paths["/api/v1/fleets/{fleetId}/channel-status/reconcile"] = {"post": self.channel_status}
            return self.reply(200, {"paths": paths})
        self.reply(200, {"status": "ok"}) if self.path == "/health" else self.reply(404, {})

    def moved(self):
        self.send_response(302)
        self.send_header("Location", self.redirect)
        self.send_header("Content-Length", "0")
        self.end_headers()

    # The enrolment check's answer by agent name, or None for an API that predates the route.
    checks = None

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        if self.path == "/api/v1/agents/enrol/check":
            if self.checks is None:
                return self.reply(404, {"detail": "Not found."})
            if self.headers.get("Authorization") != f"Bearer {self.token}":
                return self.reply(401, {"detail": "This enrolment token has expired."})
            self.server.checked = body["agents"]
            return self.reply(200, {"items": [{"name": row["name"], **self.checks.get(
                row["name"], {"outcome": "new", "detail": None})} for row in body["agents"]]})
        self.server.enrolments += 1
        if self.redirect:
            return self.moved()
        if self.headers.get("Authorization") != f"Bearer {self.token}":
            self.reply(401, {"detail": "A valid enrolment token is required."})
        else:
            self.reply(400, {"detail": "The request contains invalid fields."})

    def log_message(self, *_args):
        pass


class HostUploadSetupTests(setup_stubs.OfflineStargateTest):
    """A host installer's run of subspace-setup (a hosted fleet, for brevity): its upload, the inputs it leaves
    and the results it returns."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        fleet_setup.INPUTS = self.root / "inputs"
        fleet_setup.INPUTS.mkdir(mode=0o700)
        self.state = self.root / "state"
        self.events = []
        # Account provisioning reads each account's primary group too (runtime.owner_ids).
        users = {"operator": SimpleNamespace(pw_uid=1000, pw_gid=1000), "root": SimpleNamespace(pw_uid=0, pw_gid=0)}

        def useradd(*command):
            uid = 900 + len(users)
            users[command[-1]] = SimpleNamespace(pw_uid=uid, pw_gid=uid,
                                                 pw_dir=str(command[command.index("--home-dir") + 1]))

        def run(*command, **options):
            name = Path(str(command[0])).name
            if name == "local-demo-network.sh":
                self.assertNotIn("lockdown.sh apply", self.events, "the demo's network comes before the lockdown")
                if command[1] == "install":
                    time.sleep(.2)  # A slow install: the lockdown's rollback timer must not be running yet.
                self.events.append(f"{name} {command[1]}")
                return {"address": "100.64.0.1"}.get(command[1], f"fixture {command[1]}")
            if name in ("lockdown.sh", "audit.sh"):
                self.events.append(" ".join([name, *map(str, command[1:2])]))
            if name == "lockdown.sh" and command[1] == "applied-id":
                return "0123456789abcdef"
            return ""

        token = self.root / "enrolment-token"
        token.write_text(HostedApi.token + "\n")
        token.chmod(0o600)
        self.base = ["--inputs", str(fleet_setup.INPUTS), "--non-interactive", "--operator", "operator", "--name",
                     "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel", "--api-url",
                     "https://subspace.example.com", "--api-enrolment-token-file", str(token), "--irc", "remote",
                     "--irc-host", "irc.example.com", "--irc-auth", "password",
                     "--repositories", "https://git.example.com/example/project.git", *CREW]
        for patcher in (
                patch.object(fleet_setup, "SECRET_OWNER", os.getuid()), patch.object(fleet_setup, "FLEET_ETC", self.root / "etc"),
                setup_stubs.effective_uid(fleet_setup, 0), patch.object(fleet_setup, "say"),
                patch.object(fleet_setup, "KeyVault", **{"return_value.get.return_value": None}),
                patch.object(runtime, "STATE", self.state), patch.object(runtime, "run", side_effect=useradd),
                patch.object(runtime.pwd, "getpwnam", users.__getitem__),
                patch.object(runtime.people, "REGISTRY_OWNER", os.getuid()),  # The identity records it writes.
                patch.object(runtime.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=0)),
                patch.object(runtime.os, "chown"), patch.object(runtime.os, "fchown"),
                patch.object(stargate_source, "stage_stargate",
                             setup_stubs.staged_checkout({runtime.SUBSPACE_AGENTS_FILE})),
                patch.object(fleet_setup, "prove_sudo_inclusion"),
                patch.object(fleet_setup, "hosted_checks"),
                patch.object(fleet_setup, "hosted_name_problems", return_value=[]),
                patch.object(runtime.agentsview, "check_writer"), patch.object(runtime.agentsview, "check_reader"),
                setup_stubs.host_commands(fleet_setup, side_effect=run),
                patch.object(fleet_setup.setup_inputs, "INHERITED_LOCK", 8),
                patch.object(fleet_setup.sys, "stdout", io.StringIO())):
            self.enterContext(patcher)

    def upload(self, **files):
        """A host's private upload with these files, and the options naming them."""
        folder = Path(tempfile.mkdtemp(dir=self.root))
        options = []
        for option, text in files.items():
            (folder / option).write_text(text)
            (folder / option).chmod(0o600)
            options += [f"--{option.replace('_', '-')}", str(folder / option)]
        return folder, options

    def setup(self, upload, *options):
        with patch.dict(os.environ, {"SUBSPACE_SETUP_UPLOAD": str(upload)}):
            fleet_setup.setup(fleet_setup.parse_args([*self.base, *options]))
        with tarfile.open(upload / "result.tgz") as archive:
            return {name: archive.extractfile(name).read().decode() for name in archive.getnames()}

    def test_a_rotated_uploaded_file_leaves_only_the_copy_the_answers_name(self):
        live = fleet_setup.INPUTS
        database = "history.example.com/agentsview?sslmode=verify-full"
        for run, user in enumerate(("first", "second")):
            upload, options = self.upload(agentsview_database_url_file=f"postgresql://{user}:fixture@{database}\n",
                                          agentsview_reader_url_file=f"postgresql://reader:fixture@{database}\n")
            results = self.setup(upload, *options)
            self.assertEqual(results["audit.exit"], "0\n")
            answers = fleet_setup.read_json(live / "answers.json")
            saved = Path(answers["agentsviewDatabaseUrlFile"])
            self.assertEqual(saved.read_text(), f"postgresql://{user}:fixture@{database}\n")
            self.assertEqual(Path(answers["agentsviewReaderUrlFile"]).parent, saved.parent)
            # Publication removed the earlier run's copy with the commit that stopped naming it.
            self.assertEqual(list((live / host_upload.HOST_INPUTS).iterdir()), [saved.parent], run)
            self.assertNotIn(str(upload), json.dumps(answers))
            self.assertNotIn(str(Path(tempfile.gettempdir()) / "subspace-setup-"), json.dumps(answers))

    def test_rotating_one_uploaded_file_keeps_the_older_copy_another_answer_still_names(self):
        live = fleet_setup.INPUTS
        database = "history.example.com/agentsview?sslmode=verify-full"
        upload, options = self.upload(agentsview_database_url_file=f"postgresql://first:fixture@{database}\n",
                                      agentsview_reader_url_file=f"postgresql://reader:fixture@{database}\n")
        self.setup(upload, *options)
        first = Path(fleet_setup.read_json(live / "answers.json")["agentsviewReaderUrlFile"]).parent
        upload, options = self.upload(agentsview_database_url_file=f"postgresql://second:fixture@{database}\n")
        self.setup(upload, *options)
        answers = fleet_setup.read_json(live / "answers.json")
        writer, reader = Path(answers["agentsviewDatabaseUrlFile"]), Path(answers["agentsviewReaderUrlFile"])
        self.assertEqual(reader.parent, first)
        self.assertNotEqual(writer.parent, first)
        # The superseded writer copy goes; the reader's older run keeps only the file still named.
        self.assertEqual(sorted(path.name for path in first.iterdir()), [reader.name])
        self.assertEqual(sorted((live / host_upload.HOST_INPUTS).iterdir()), sorted([first, writer.parent]))
        upload, options = self.upload(agentsview_reader_url_file=f"postgresql://reader2:fixture@{database}\n")
        self.setup(upload, *options)
        self.assertFalse(first.exists(), "a run folder left empty goes too")

    def test_a_failed_artifact_is_carried_after_the_lockdown_and_a_failed_setup_writes_no_results(self):
        def failing():
            self.events.append("artifact")
            raise fleet_setup.SetupError("fixture token unavailable")

        def artifacts(host, *_):
            host.artifact("stargate-api.token", failing)

        upload, _ = self.upload()
        with patch.object(fleet_setup, "host_artifacts", side_effect=artifacts):
            results = self.setup(upload)
        self.assertEqual(results[host_upload.ARTIFACT_ERRORS], "stargate-api.token: fixture token unavailable\n")
        self.assertNotIn("stargate-api.token", results)
        self.assertEqual(results["audit.exit"], "0\n", "setup itself finished")
        self.assertEqual((upload / "lockdown-confirmation").read_text(), "0123456789abcdef\n")
        self.assertLess(self.events.index("artifact"), self.events.index("lockdown.sh apply"),
                        "gathered before the lockdown's rollback timer starts")
        failed, _ = self.upload()
        with setup_stubs.patch_installer(fleet_setup, side_effect=fleet_setup.SetupError("fixture setup failed")), \
                self.assertRaisesRegex(fleet_setup.SetupError, "fixture setup failed"):
            self.setup(failed)
        self.assertFalse((failed / "result.tgz").exists(), "a failed setup leaves the host nothing to finish from")

    def test_a_stalled_reporter_is_bounded_before_apply_and_the_archive_still_returns(self):
        upload, _ = self.upload()
        stub = fleet_setup.run.side_effect

        def run(*command, **options):
            if command[1:2] == ("memory-summary",):
                self.assertGreater(options.get("timeout", 0), 0)
                self.events.append("stalled reporter")
                raise fleet_setup.SetupError("fixture reporter timed out")
            return stub(*command, **options)

        with patch.object(fleet_setup, "run", side_effect=run):
            results = self.setup(upload)
        self.assertLess(self.events.index("stalled reporter"), self.events.index("lockdown.sh apply"))
        self.assertEqual(results["audit.exit"], "0\n")

    def test_an_interrupted_rotation_keeps_the_copy_the_installed_services_still_load(self):
        live = fleet_setup.INPUTS
        database = "history.example.com/agentsview?sslmode=verify-full"

        def rotate(user, failure=None):
            upload, options = self.upload(agentsview_database_url_file=f"postgresql://{user}:fixture@{database}\n",
                                          agentsview_reader_url_file=f"postgresql://reader:fixture@{database}\n")
            def apply(*_args, **kwargs):  # The prepared install's apply alone fails; its plan succeeds.
                if failure is not None and "late" in kwargs:
                    raise failure

            with setup_stubs.patch_installer(fleet_setup, side_effect=apply):
                self.setup(upload, *options)
            return Path(fleet_setup.read_json(live / "answers.json")["agentsviewDatabaseUrlFile"]).parent

        first = rotate("first")
        with self.assertRaisesRegex(fleet_setup.SetupError, "fixture activation failed"):
            rotate("second", fleet_setup.SetupError("fixture activation failed"))
        second = Path(fleet_setup.read_json(live / "answers.json")["agentsviewDatabaseUrlFile"]).parent
        # Published but never activated: the installed services may still load the first copy.
        self.assertEqual(sorted((live / host_upload.HOST_INPUTS).iterdir()), sorted([first, second]))
        third = rotate("third")
        self.assertEqual(list((live / host_upload.HOST_INPUTS).iterdir()), [third])

    def test_only_the_upload_table_s_options_may_name_the_upload(self):
        self.assertEqual(set(host_upload.UPLOAD_OPTIONS) - set(vars(fleet_setup.parse_args([]))), set())
        upload, _ = self.upload(name="Example Fleet\n")
        with patch.dict(os.environ, {"SUBSPACE_SETUP_UPLOAD": str(upload)}), \
                self.assertRaisesRegex(fleet_setup.setup_inputs.Refused,
                                       "--name does not take a file from the host upload"):
            fleet_setup.setup(fleet_setup.parse_args([*self.base, "--name", str(upload / "name")]))

    def test_a_run_only_input_is_used_where_the_host_put_it_and_never_copied(self):
        upload, _ = self.upload(irc_operator_password_file="fixture operator password\n",
                                database_url_file="postgresql://fixture@db.example.com/subspace\n")
        args = SimpleNamespace(irc_operator_password_file=str(upload / "irc_operator_password_file"),
                               database_url_file=str(upload / "database_url_file"))
        scratch = self.root / "scratch" / "inputs"
        host = host_upload.HostInputs(upload, os.getuid(), fleet_setup.INPUTS, scratch)
        host.import_(args)
        self.assertEqual(args.irc_operator_password_file, str(upload / "irc_operator_password_file"))
        self.assertTrue(Path(args.database_url_file).is_relative_to(host.staged), "a persistent one is copied")
        self.assertEqual([path.name for path in scratch.parent.iterdir()], ["inputs"], "no run-only copy")
        with self.assertRaisesRegex(fleet_setup.setup_inputs.Refused, "or its upload"):
            host.relocate({"databaseUrlFile": args.irc_operator_password_file})
        (upload / "irc_operator_password_file").chmod(0o644)
        with self.assertRaisesRegex(fleet_setup.setup_inputs.Refused, "Cannot read private uploaded input"):
            host.import_(SimpleNamespace(irc_operator_password_file=str(upload / "irc_operator_password_file")))

    def test_no_saved_answer_may_still_name_a_staged_copy(self):
        host = host_upload.HostInputs(None, os.getuid(), fleet_setup.INPUTS, self.root / "scratch" / "inputs")
        staged = host.staged
        nested = {"mockupPreviews": {"extra": [str(staged / "run-x/file")]}}
        with self.assertRaisesRegex(fleet_setup.setup_inputs.Refused, "still names a file in this run's scratch"):
            host.relocate(nested)
        host.locations = {str(staged / "run-x/file"): "/root/fleet/host-inputs/run-x/file"}
        moved = host.relocate({"mockupPreviews": {"cloudflareCredentialsFile": str(staged / "run-x/file")}})
        self.assertEqual(moved["mockupPreviews"]["cloudflareCredentialsFile"], "/root/fleet/host-inputs/run-x/file")

    def finish_demo(self, args):
        """The steps after an applied local demo run (finish_setup), with a host upload: its demo network is an
        artifact, gathered before the lockdown's rollback timer starts. Returns the host and the summary returned."""
        live = fleet_setup.INPUTS
        (live / fleet_setup.SECRETS_DIR).mkdir(mode=0o700)
        (live / fleet_setup.SECRETS_DIR / fleet_setup.LOCAL_DEMO_CA[0]).write_text("fixture fleet CA\n")
        control = self.root / "control.crt"
        control.write_text("fixture control CA\n")
        answers = {"api": True, "toolchains": "confirmed", "lockdown": True, "operator": "operator", "sshFrom": [],
                   "allowPorts": [], "access": "ssh", "irc": "local", "agentDispatch": False, "localDemo": True}
        values = {"SUBSPACE_CHANNELS": "#starbase #command #ship", "SUBSPACE_FLEET_NAME": "Example Fleet",
                  "SUBSPACE_FLEET_SLUG": "example-fleet", "SUBSPACE_PORTS": ""}
        with tempfile.TemporaryDirectory() as upload, patch.object(fleet_setup, "LOCAL_DEMO_CONTROL_CA", control), \
                patch.object(fleet_setup, "ownership_check"), patch.object(fleet_setup, "summary", return_value=values), \
                patch.object(fleet_setup.private_network, "retire_account"):
            with host_upload.HostResults(Path(upload), os.getuid()) as host:
                fleet_setup.finish_setup(fleet_setup.Applied(args, answers, [], {}, None, None, None, "", False, {},
                                                             host))
            self.assertTrue((Path(upload) / "demo-network-started").is_file())
            with tarfile.open(Path(upload) / "result.tgz") as archive:
                summary = archive.extractfile("summary.env").read().decode()
        return host, summary

    def test_the_demo_network_is_set_up_before_the_lockdown_and_returned_with_one_audit(self):
        args = fleet_setup.parse_args([*self.base, "--demo-network-port", "23456", "--demo-owner-invite"])
        host, summary = self.finish_demo(args)
        results = host.results
        self.assertEqual([event for event in self.events if "isolate" not in event and "metadata" not in event],
                         ["local-demo-network.sh install", "local-demo-network.sh address",
                          "local-demo-network.sh owner-invite", "lockdown.sh apply", "lockdown.sh applied-id",
                          "audit.sh"])
        self.assertEqual(json.loads(results["local-demo.json"]), {
            "address": "100.64.0.1", "controlCA": "fixture control CA\n", "fleetCA": "fixture fleet CA\n",
            "owner-invite": "fixture owner-invite\n"})
        self.assertEqual((results["audit.txt"], results["audit.exit"]), ("PASS fixture audit\n", "0\n"))
        self.assertNotIn("irc.password", results)
        self.assertNotIn("stargate-api.token", results)
        self.assertEqual(summary, (fleet_setup.INPUTS / "summary.env").read_text())

    def test_a_failed_demo_command_is_carried_and_the_lockdown_still_follows(self):
        limits, stub = {}, fleet_setup.run.side_effect

        def run(*command, **options):
            if Path(str(command[0])).name == "local-demo-network.sh":
                limits[command[1]] = options.get("timeout")
                if command[1] == "owner-invite":
                    self.events.append("local-demo-network.sh owner-invite")
                    raise fleet_setup.SetupError("local-demo-network.sh owner-invite failed with exit code 1.")
            return stub(*command, **options)
        args = fleet_setup.parse_args([*self.base, "--demo-network-port", "23456", "--demo-owner-invite"])
        with patch.object(fleet_setup, "run", side_effect=run):
            host, _ = self.finish_demo(args)
        self.assertIsNone(host.deadline, "the context's exit ended the deadline")
        self.assertEqual(host.outcome, "0123456789abcdef")
        self.assertEqual(host.errors, ["local-demo.json: local-demo-network.sh owner-invite failed with exit code 1."])
        self.assertNotIn("local-demo.json", host.results)
        self.assertEqual(host.results["audit.exit"], "0\n", "the summary and audit still return")
        self.assertLess(self.events.index("local-demo-network.sh owner-invite"), self.events.index("lockdown.sh apply"))
        self.assertEqual(limits, {"install": fleet_setup.DEMO_INSTALL_SECONDS, "address": fleet_setup.ARTIFACT_STEP_SECONDS,
                                  "owner-invite": fleet_setup.ARTIFACT_STEP_SECONDS}, "every step has a time limit")

    def test_prune_compares_the_files_upload_options_keep_not_spellings(self):
        live = fleet_setup.INPUTS
        run_folder = live / host_upload.HOST_INPUTS / "run-a"
        run_folder.mkdir(parents=True)
        kept, stale = run_folder / "database_url_file", run_folder / "agentsview_database_url_file"
        for path in (kept, stale):
            path.write_text("fixture\n")
        host = host_upload.HostInputs(None, os.getuid(), live, self.root / "scratch" / "inputs")
        # The same file spelt through '..' is kept; a free-text answer that happens to name a path keeps nothing.
        host.prune({"databaseUrlFile": str(run_folder / ".." / "run-a" / kept.name), "name": str(stale)})
        self.assertEqual(sorted(run_folder.iterdir()), [kept])

    def test_demo_network_options_need_a_host_demo_install(self):
        upload, _ = self.upload()
        for extra, environment, message in (
                (["--demo-owner-invite"], {}, "--demo-desktop-key and --demo-owner-invite need --demo-network-port"),
                (["--demo-network-port", "23456"], {}, "--demo-network-port needs --local-demo from a host install"),
                (["--demo-network-port", "23456", "--local-demo", "--dry-run"], {"SUBSPACE_SETUP_UPLOAD": str(upload)},
                 "--demo-network-port needs --local-demo from a host install, and no --dry-run")):
            with self.subTest(extra=extra), patch.dict(os.environ, environment), \
                    self.assertRaisesRegex(fleet_setup.SetupError, message):
                fleet_setup.setup(fleet_setup.parse_args([*self.base, *extra]))


class LocalDemoNetworkTests(unittest.TestCase):
    """The real local-demo-network.sh on a fresh VM, as setup calls it before the lockdown: no summary yet."""

    def test_a_fresh_install_passes_the_helper_s_prerequisites(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            fleet, api, bin_dir = root / "fleet", root / "api", root / "bin"
            files = [fleet / "answers.json", fleet / "api.env", fleet / "api.override.yaml", api / "compose.yaml",
                     fleet / "irc-tls/cert.pem", fleet / "fleet.secrets/sites/local-demo-api.crt"]
            for path in files:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("fixture\n")
            bin_dir.mkdir()
            # The VM's services and package manager: apt-get is the first step after the prerequisites.
            for name, body in (("systemctl", "exit 0"), ("getent", "exit 0"),
                               ("apt-get", "echo prerequisites passed; exit 97")):
                (bin_dir / name).write_text(f"#!/bin/sh\n{body}\n")
                (bin_dir / name).chmod(0o755)
            script = root / "local-demo-network.sh"
            text = (fleet_setup.HERE / "local-demo-network.sh").read_text()
            for old, new in (("fleet=/root/fleet api=/opt/subspace/api", f"fleet={fleet} api={api}"),
                             ("$EUID == 0", "0 == 0")):  # Its paths, and root.
                self.assertEqual(text.count(old), 1, old)
                text = text.replace(old, new)
            script.write_text(text)
            environment = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}"}

            def install():
                return subprocess.run(["bash", str(script), "install", "23456", "597"], capture_output=True, text=True,
                                      env=environment, timeout=30)

            self.assertFalse((fleet / "summary.env").exists())
            result = install()
            self.assertEqual((result.returncode, result.stdout), (97, "prerequisites passed\n"), result.stderr)
            for path in files[:5]:
                with self.subTest(missing=path.name):
                    path.rename(root / "aside")
                    result = install()
                    path.parent.joinpath(path.name).write_text("fixture\n")
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("requires an installed fleet with its own API and TLS IRC", result.stderr)


class PrivacyAuditTests(unittest.TestCase):
    def test_the_audit_runs_once_and_its_report_is_shown_and_returned(self):
        audit = subprocess.CompletedProcess([], 1, "FAIL fixture finding\n\ufffd\n")
        with patch.object(fleet_setup.subprocess, "run", return_value=audit) as run, \
                patch.object(fleet_setup.sys, "stdout", io.StringIO()) as shown, \
                patch.object(fleet_setup, "say") as say:
            host = Mock()
            REAL_PRIVACY_AUDIT(host, "fixture warning", say)
        self.assertEqual([call.args for call in host.add.call_args_list],
                         [("audit.txt", "FAIL fixture finding\n\ufffd\n"), ("audit.exit", "1\n")])
        run.assert_called_once_with([str(fleet_setup.HERE / "audit.sh")], check=False, text=True, errors="replace",
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertEqual(shown.getvalue(), "FAIL fixture finding\n\ufffd\n")
        say.assert_called_once_with("fixture warning")


class PostReceiptDeadlineTests(unittest.TestCase):
    """The one clock: from before lockdown.sh apply can start its rollback timer until setup writes its results,
    setup runs under the rollback deadline less the host's confirmation time (HostResults.applying)."""

    def setup_run(self, body, rollback=3, confirmation=1, after=None):
        """Run body as setup does, in its own process group, with the window and the host's share patched small;
        returns (its result, the receipt it left)."""
        with tempfile.TemporaryDirectory() as folder:
            upload = Path(folder) / "upload"
            upload.mkdir(mode=0o700)
            program = textwrap.dedent(f"""
                import subprocess, sys, time
                from pathlib import Path
                sys.path.insert(0, {str(fleet_setup.HERE)!r})
                sys.path.insert(0, {str(Path(fleet_setup.HERE).parent / "lib")!r})
                import host_upload, setup_inputs
                setup_inputs.INHERITED_LOCK = 8
                host_upload.LOCKDOWN_ROLLBACK_SECONDS, host_upload.CONFIRMATION_SECONDS = {rollback}, {confirmation}
                host = host_upload.HostResults(Path({str(upload)!r}), {os.getuid()})
                print(Path({str(upload)!r}, host_upload.RECEIPT).read_text().strip(), flush=True)
                """) + textwrap.dedent(body)
            started = time.monotonic()
            result = subprocess.run([sys.executable, "-c", program], capture_output=True, text=True, timeout=20,
                                    start_new_session=True)
            self.assertLess(time.monotonic() - started, 10, "the deadline ended the blocked run")
            if after is not None:
                after(upload)
            return result, (upload / host_upload.RECEIPT).read_text()

    def test_confirm_can_take_the_lock_after_the_watchdog_kills_stalled_ingress(self):
        source = (fleet_setup.HERE / "lockdown.sh").read_text()

        def functions(*names):
            return "\n".join(re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group() for name in names)

        common = '''
state=$1; rules=$state/rules.nft; pending=$state/pending.nft; recovering=$state/recovering; locked=false
die() { echo "$*" >&2; exit 1; }
'''
        activation = common + "\n" + functions("lock_state", "confirmed_id", "awaiting_confirmation", "start_private_ingress") + '''
export PATH="$state/bin:$PATH"
private_ingress_unit=fixture.service
start_private_ingress 0123456789abcdef
'''
        confirm_id = re.search(r"^confirm_id\(\) \(.*?^\)$", source, re.M | re.S).group()
        confirmation = common + "\n" + functions("lock_state", "confirmed_id", "awaiting_confirmation", "finish_confirmation") + "\n" + confirm_id + '''
in_recovery() { [[ -e $recovering ]]; }
nft() { :; }; systemctl() { :; }
confirm_id 0123456789abcdef
'''

        def confirm(upload):
            self.assertTrue((upload / "setup-stopped").is_file())
            self.assertTrue((upload / "started").is_file(), "ingress began with fd 9 closed")
            result = subprocess.run(["bash", "-euc", confirmation, "fixture", upload], capture_output=True, timeout=3)
            self.assertEqual(result.returncode, 0, result.stderr)

        result, _ = self.setup_run(f'''
            root = host.upload
            (root / "rules.nft").write_text("# lockdown-id 0123456789abcdef\\n")
            (root / "bin").mkdir()
            cmd = root / "bin/systemctl"
            cmd.write_text("#!/bin/sh\\ntest ! -e /proc/$$/fd/9 || exit 99\\ntouch " + str(root / "started") + "\\nexec sleep 30\\n")
            cmd.chmod(0o755)
            host.applying()
            subprocess.run(["bash", "-euc", {activation!r}, "fixture", root], check=True)
            ''', after=confirm)
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stderr)

    def test_the_host_keeps_time_for_two_fresh_connections(self):
        self.assertGreaterEqual(host_upload.CONFIRMATION_SECONDS, 2 * 35, "receipt and confirm-id")
        self.assertLess(host_upload.CONFIRMATION_SECONDS, host_upload.LOCKDOWN_ROLLBACK_SECONDS)

    def test_timed_commands_cannot_leave_the_armed_watchdog_group(self):
        host = SimpleNamespace(armed=True)
        with patch.object(fleet_setup.subprocess, "Popen") as launch:
            with self.assertRaisesRegex(fleet_setup.SetupError, "cannot leave the lockdown watchdog"):
                fleet_setup.run("true", timeout=1, host=host)
            launch.assert_not_called()

    def test_watchdog_still_owns_a_stalled_scratch_cleanup_after_the_archive_is_written(self):
        def verify(upload):
            self.assertTrue((upload / "result.tgz").is_file())
            self.assertTrue((upload / "scratch-cleanup-started").is_file())
            self.assertTrue((upload / "setup-stopped").is_file())

        result, receipt = self.setup_run('''
            import contextlib, os
            from types import SimpleNamespace
            import fleet_setup

            class Scratch:
                def __enter__(self):
                    return host.upload.parent / "scratch"

                def __exit__(self, *_):
                    (host.upload / "scratch-cleanup-started").touch()
                    time.sleep(30)

            def finish(args, staging, results, uploads):
                results.applying()
                results.confirmation("0123456789abcdef", int(time.time()) + 3, int(time.monotonic()) + 3)
                results.finish({"SUBSPACE_LOCKDOWN": 1})

            fleet_setup.prepare_configuration = (lambda args, staging, _scratch, _checked, _installer, _post_apply,
                                                        results, uploads: finish(args, staging, results, uploads))
            fleet_setup.guard_engineer_grant = lambda: None
            fleet_setup.Scratch.capture_installed = lambda _self: None
            fleet_setup.setup_lock = contextlib.nullcontext
            fleet_setup.tempfile.TemporaryDirectory = lambda **_: Scratch()
            fleet_setup.setup_inputs.Staging = lambda *_a, **_kw: object()
            fleet_setup.INPUTS = host.upload.parent / "live"
            fleet_setup.SECRET_OWNER = os.getuid()
            os.environ["SUBSPACE_SETUP_UPLOAD"] = str(host.upload)
            fleet_setup.staged_configure(SimpleNamespace(dry_run=False, demo_network_port=0))
            ''', after=verify)
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stderr)
        self.assertTrue(receipt.startswith("0123456789abcdef "))

    def test_work_blocked_after_the_receipt_is_killed_in_time_for_the_host_to_confirm(self):
        # The lockdown reports a rollback 3 s away: setup, blocked in its post-receipt work (a child it waits for,
        # as the privacy audit is), is killed a second before, with the receipt the host confirms from in place.
        result, receipt = self.setup_run("""
            host.applying()
            deadline = int(time.time()) + 3
            host.confirmation("0123456789abcdef", deadline, int(time.monotonic()) + 3)
            print(deadline, flush=True)
            subprocess.run(["sleep", "30"])
            """, rollback=60)
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stderr)
        first, deadline = result.stdout.split()
        self.assertEqual(first, host_upload.RUNNING, "a run starts with no outcome recorded")
        self.assertEqual(receipt, f"0123456789abcdef {deadline}\n")

    def test_a_delay_after_the_rollback_timer_starts_but_before_the_receipt_is_killed_too(self):
        # lockdown.sh apply hangs once its timer may have started: the provisional deadline still ends setup, and the
        # receipt, still "applying", tells the host to settle nothing; the change rolls back on its own.
        result, receipt = self.setup_run("""
            host.applying()
            subprocess.run(["sleep", "30"])
            """)
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stderr)
        self.assertEqual(receipt, f"{host_upload.APPLYING}\n")

    def test_applied_id_failure_records_a_terminal_stop_on_normal_exit(self):
        result, receipt = self.setup_run("""
            import fleet_setup
            def run(*command, **kwargs):
                if command[1] == "applied-id":
                    raise fleet_setup.SetupError("fixture applied-id failed")
            with host:
                host.apply_lockdown(["lockdown.sh", "apply"], run)
            """)
        self.assertIn("fixture applied-id failed", result.stderr)
        self.assertEqual(receipt, "stopped\n")

    def test_apply_asks_for_the_window_and_the_receipt_records_the_deadline_it_reports(self):
        commands, armed, updates = [], [], []

        def run(*command, **_options):
            commands.append([Path(str(command[0])).name, *map(str, command[1:])])
            # Reported after a wall-clock step: the monotonic deadline (the timer's clock) is the one kept.
            stepped.append(True)
            return "0123456789abcdef 4102444800 5000\n" if command[1:2] == ("applied-id",) else ""

        stepped = []
        real_time = time.time

        def wall_clock():
            return real_time() + (86400 if stepped else 0)

        def arm(deadline, _upload):
            armed.append(deadline)
            read, write = os.pipe()
            self.addCleanup(os.close, read)
            return write

        with tempfile.TemporaryDirectory() as folder, patch.object(fleet_setup.setup_inputs, "INHERITED_LOCK", 8), \
                patch.object(host_upload, "arm_deadline", side_effect=arm), \
                patch.object(fleet_setup, "run", side_effect=run), \
                patch.object(host_upload.time, "time", side_effect=wall_clock), \
                patch.object(host_upload.os, "write", side_effect=lambda fd, data: updates.append(data) or len(data)):
            upload = Path(folder) / "upload"
            upload.mkdir(mode=0o700)
            with host_upload.HostResults(upload, os.getuid()) as host:
                before = time.monotonic()
                self.assertEqual(host.apply_lockdown(["lockdown.sh", "apply", "--operator", "ops"], run),
                                 "0123456789abcdef")
                self.assertEqual((upload / host_upload.RECEIPT).read_text(), "0123456789abcdef 4102444800\n")
        self.assertEqual(commands, [["lockdown.sh", "apply", "--operator", "ops", "--timeout", "180"],
                                    ["lockdown.sh", "applied-id"]])
        # Armed before apply, provisionally, on the monotonic clock, then moved to the deadline the lockdown reported
        # on the timer's clock; the Unix deadline is only the receipt's.
        self.assertAlmostEqual(armed[0], before + 180 - host_upload.CONFIRMATION_SECONDS, delta=5)
        self.assertEqual(updates, [f"{5000 - host_upload.CONFIRMATION_SECONDS}\n".encode()])

    def test_the_watchdog_keeps_the_rollback_timer_s_clock_through_a_wall_clock_step(self):
        import lockdown_watchdog
        for step in (-86400, 86400):
            with self.subTest(step=step), tempfile.TemporaryDirectory() as folder:
                read, write = os.pipe()
                self.addCleanup(os.close, write)
                real_time, killed = time.time, []
                started = time.monotonic()
                with patch.object(lockdown_watchdog.time, "time", side_effect=lambda: real_time() + step), \
                        patch.object(lockdown_watchdog.os, "killpg", side_effect=lambda *args: killed.append(args)):
                    lockdown_watchdog.watch(read, 4242, started + 0.5, folder)
                os.close(read)
                elapsed = time.monotonic() - started
                self.assertEqual(killed, [(4242, signal.SIGKILL)])
                self.assertGreaterEqual(elapsed, 0.45, "a forward step does not fire it early")
                self.assertLess(elapsed, 5, "nor does a backward step hold it")
                self.assertTrue((Path(folder) / "setup-stopped").is_file())

    def test_setup_s_options_have_the_host_installers_grammar(self):
        # Spelled in full and ports in plain decimal digits, as both hosts check them.
        self.assertEqual(fleet_setup.parse_args(["--irc-port", "06697"]).irc_port, 6697)
        for argv in (["--irc-port", "+6697"], ["--irc-port", " 6697"], ["--irc-port", "6_697"], ["--irc-po", "6697"],
                     ["--irc-h", "irc.example.com"]):
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                fleet_setup.parse_args(argv)

    def test_the_watchdog_marker_appears_only_once_the_receipt_s_writer_has_gone(self):
        # A writer the kill cannot stop at once (held at the receipt's commit rename): the marker waits for it, and
        # without its exit within the bound there is no marker at all, so the hosts treat the outcome as unknown.
        import lockdown_watchdog
        writer_code = ("import os, sys, time\nfrom pathlib import Path\nfolder = Path(sys.argv[1])\n"
                       "while not (folder / 'release').exists(): time.sleep(0.02)\n"
                       "os.replace(folder / 'receipt.new', folder / 'lockdown-confirmation')\n")
        for released, bound in ((True, 10), (False, 0.3)):
            with self.subTest(released=released), tempfile.TemporaryDirectory() as folder:
                upload = Path(folder)
                (upload / "receipt.new").write_text("0123456789abcdef 4102444800\n")
                writer = subprocess.Popen([sys.executable, "-c", writer_code, folder], start_new_session=True)
                self.addCleanup(lambda child=writer: (child.kill(), child.wait()))
                read, write = os.pipe()
                self.addCleanup(os.close, write)
                watcher = threading.Thread(target=lockdown_watchdog.watch,
                                           args=(read, os.getpgid(writer.pid), time.monotonic(), folder))
                with patch.object(lockdown_watchdog.os, "killpg"), \
                        patch.object(lockdown_watchdog, "GROUP_EXIT_SECONDS", bound):
                    watcher.start()
                    time.sleep(0.2)
                    self.assertFalse((upload / "setup-stopped").exists(), "never while the writer runs")
                    if released:
                        (upload / "release").touch()
                    watcher.join(15)
                os.close(read)
                self.assertFalse(watcher.is_alive())
                self.assertEqual((upload / "setup-stopped").exists(), released)
                if released:
                    self.assertTrue((upload / "lockdown-confirmation").is_file(), "the writer finished first")
        self.assertFalse(lockdown_watchdog.group_exited(os.getpgrp()), "this test's own group is alive")

    def test_setup_s_exit_path_records_its_one_outcome(self):
        result, receipt = self.setup_run("""
            host.close()
            """)
        self.assertEqual((result.returncode, receipt), (0, f"{host_upload.NO_LOCKDOWN}\n"), result.stderr)
        result, receipt = self.setup_run("""
            host.confirmation(None)
            host.close()
            """)
        self.assertEqual((result.returncode, receipt), (0, "off\n"), result.stderr)
        result, receipt = self.setup_run("""
            host.applying()
            host.confirmation("0123456789abcdef", None)
            assert host.deadline is None
            """)
        self.assertEqual((result.returncode, receipt), (0, "0123456789abcdef\n"), result.stderr)
        # Exit preparation, even after the archive, is covered by the same watchdog.
        result, receipt = self.setup_run("""
            host.applying()
            host.confirmation("0123456789abcdef", int(time.time()) + 3, int(time.monotonic()) + 3)
            host.finish({"SUBSPACE_LOCKDOWN": "1"})
            assert host.deadline is not None
            time.sleep(4)
            host.close()
            """, rollback=60)
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stderr)
        self.assertRegex(receipt, r"^0123456789abcdef [0-9]+\n$")


class IrcServerSetupTests(unittest.TestCase):
    def test_artifact_timeout_stops_a_helpers_child_even_if_the_leader_has_exited(self):
        with tempfile.TemporaryDirectory() as folder:
            child_pid = Path(folder) / "child.pid"
            child = "import time; time.sleep(20)"
            parent = (f"import subprocess, sys; from pathlib import Path; "
                      f"p = subprocess.Popen([sys.executable, '-c', {child!r}]); "
                      f"Path({str(child_pid)!r}).write_text(str(p.pid))")
            with self.assertRaisesRegex(fleet_setup.SetupError, "did not finish within"):
                fleet_setup.run(sys.executable, "-c", parent, capture=True, timeout=.5, keep_stdin=False)
            pid = int(child_pid.read_text())
            deadline = time.monotonic() + 2
            while True:
                status = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
                if not status or status.startswith("Z"):
                    break
                self.assertLess(time.monotonic(), deadline, "the timed-out helper's child is still running")
                time.sleep(.025)

    def test_a_stalled_ca_read_is_carried_before_the_lockdown(self):
        import irc_server
        events = []

        real_run = fleet_setup.run

        def run(*command, **options):
            if command[:2] == ("docker", "compose"):
                events.append("ca")
                self.assertIn("timeout", command, "the container has its own deadline")
                # Ergo's CA read stalls: the real runner's time limit ends it.
                return real_run("sleep", "5", capture=options.get("capture"), timeout=options.get("timeout"))
            name = Path(str(command[0])).name
            events.append(" ".join([name, *map(str, command[1:2])]))
            return "0123456789abcdef" if command[1:2] == ("applied-id",) else ""
        answers = {"serverName": "irc.example.com", "port": 6697, "bind": "10.0.0.2", "humans": ["admiral"],
                   "operator": "operator", "lockdown": True, "sshFrom": [], "access": "ssh", "history": "sqlite"}
        with tempfile.TemporaryDirectory() as folder:
            state, upload = Path(folder) / "state", Path(folder) / "upload"
            upload.mkdir(mode=0o700)
            with patch.object(fleet_setup.setup_inputs, "INHERITED_LOCK", 8):
                host = host_upload.HostResults(upload, os.getuid())
            with patch.object(fleet_setup.setup_inputs, "INHERITED_LOCK", 8), \
                    patch.object(irc_server, "STATE", state), patch.object(irc_server, "CA_SECONDS", .2), \
                    patch.object(irc_server.os, "geteuid", return_value=0), \
                    patch.object(irc_server, "gather", return_value=answers), patch.object(irc_server, "check"), \
                    patch.object(irc_server, "hq_access", return_value=[]), patch.object(irc_server, "run", side_effect=run), \
                    patch.object(fleet_setup, "run", side_effect=run), \
                    patch.object(irc_server, "configure_hq_refresh"), patch.object(irc_server.shutil, "copytree"), \
                    patch.object(irc_server, "update_service",
                                 return_value=contextlib.nullcontext(lambda _answers: None)), \
                    patch.object(irc_server, "render"), patch.object(irc_server, "database"), \
                    patch.object(irc_server, "say"), \
                    patch.object(host_upload.HostResults, "privacy_audit", lambda host, _w, _say: host.add("audit.exit", "0\n")):
                with host:
                    irc_server.setup(SimpleNamespace(), host)
            self.assertIn("SUBSPACE_LOCKDOWN_ID=0123456789abcdef", (state / "summary.env").read_text())
            self.assertEqual((upload / "lockdown-confirmation").read_text(), "0123456789abcdef\n")
        self.assertEqual(host.errors, ["ca.pem: sleep 5 did not finish within 0.2 seconds."])
        self.assertLess(events.index("ca"), events.index("lockdown.sh apply"))
        self.assertEqual(host.results, {"audit.exit": "0\n"})


def visudo_runnable():
    try:
        pwd.getpwuid(os.getuid())
    except KeyError:
        return False
    return os.access(runtime.engineer_install.VISUDO, os.X_OK)


class HostedApiSetupTests(setup_stubs.OfflineStargateTest):
    """subspace-setup with a Subspace API on another host (--api-url)."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        fleet_setup.INPUTS = self.root / "inputs"
        fleet_setup.INPUTS.mkdir(mode=0o700)
        for name, value in (("SECRET_OWNER", os.getuid()), ("FLEET_ETC", self.root / "etc")):
            patcher = patch.object(fleet_setup, name, value)
            self.enterContext(patcher)
        self.token_file = fleet_setup.INPUTS / "enrolment-token"
        self.token_file.write_text(HostedApi.token + "\n")
        self.token_file.chmod(0o600)

    def answers(self, *extra, saved=None):
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--name", "Example Fleet",
                                       "--rear-admiral", "Atlas", "--captains", "Ouzel", *extra])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            answers = fleet_setup.gather(args, saved or {})
            fleet_setup.check_answers(answers)
        return answers, args

    def test_hosted_fleets_can_enable_dispatch_for_assigned_work_only(self):
        answers, _ = self.answers("--api-url", "https://subspace.example.com",
                                  "--agent-dispatch", "--no-ready-for-agents-offers")
        self.assertFalse(answers["api"])
        self.assertTrue(answers["agentDispatch"])
        self.assertFalse(answers["readyOffers"])

    def test_hosted_setup_keeps_the_published_stargate_origin(self):
        api_origin = "https://subspace.example.com"
        origin = "https://fleet.example.com:8443"
        first, _ = self.answers("--api-url", api_origin, "--fleet-api-url", "HTTPS://Fleet.Example.com:8443/")
        later, _ = self.answers(saved=first)
        with patch.object(fleet_setup.pwd, "getpwnam"):
            rear, captains = fleet_setup.check_answers(first)
        members = fleet_setup.roster(first, rear, captains)
        for answers in (first, later):
            config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(),
                                              stargate_api=True, hook={})
            self.assertEqual(config["api"], {"url": api_origin, "enrolment": True, "fleetApiUrl": origin})
        tunnel, _ = self.answers("--fleet-api-url", "tunnel", saved=first)
        config = fleet_setup.fleet_config(tunnel, members, "a" * 40, public_stargate().pin(),
                                          stargate_api=True, hook={})
        self.assertNotIn("fleetApiUrl", config["api"])

    def test_unsupported_hosted_dispatch_leaves_saved_configuration_untouched(self):
        saved, _ = self.answers("--api-url", "https://subspace.example.com")
        fleet_setup.save_answers(saved)
        before = (fleet_setup.INPUTS / "answers.json").read_bytes()
        _, args = self.answers("--api-url", "https://subspace.example.com", "--agent-dispatch",
                               "--repositories", "https://github.com/example/project.git", *CREW, saved=saved)
        unsupported = runtime.Invalid("Agent dispatch needs a Stargate revision with assignment requests.")
        with patch.object(fleet_setup.pwd, "getpwnam"), patch.object(fleet_setup, "check_outbound"), \
                patch.object(fleet_setup, "hosted_checks"), patch.object(fleet_setup, "hosted_name_problems", return_value=[]), \
                patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                patch.object(runtime, "require_stargate_capabilities", side_effect=unsupported), \
                setup_stubs.patch_installer(fleet_setup, side_effect=plan_only):
            with self.assertRaisesRegex(fleet_setup.SetupError, "assignment requests"):
                fleet_setup.staged_configure(args)
        self.assertEqual((fleet_setup.INPUTS / "answers.json").read_bytes(), before)
        self.assertFalse((fleet_setup.INPUTS / "fleet.json").exists())

    def hosted_rerun(self, *extra, installer=None, preflight=None, provision=None, run=None, pwnam=None, prove=None):
        """Rerun an installed hosted fleet (saved answers, a toolchain record and its enrolment token) up to the
        installer, with this run's options. prove stands in for the sudo inclusion proof, which no test VM's own
        policy should answer."""
        ref = "a" * 40
        if not (fleet_setup.INPUTS / "answers.json").exists():
            saved, _ = self.answers("--api-url", "https://subspace.example.com", "--stargate-ref", ref, "--no-demo",
                                    *CREW)
            fleet_setup.save_answers(saved)
            secrets = fleet_setup.INPUTS / "fleet.secrets"
            secrets.mkdir(mode=0o700)
            (secrets / runtime.ENROLMENT_TOKEN).write_text(HostedApi.token + "\n")
            (fleet_setup.INPUTS / fleet_setup.TOOLCHAIN_RECORD).write_text(json.dumps(fleet_setup.blank_record()))
        order = []

        def checked(config, private, before):
            order.append("check")
            return fixture_preflight(config, private, before)

        def install_boundary(path, *, result=None, **kwargs):
            if kwargs.get("dry_run") and installer is not None:
                installer(path, **kwargs)
            elif result is None:
                if installer is None:
                    order.append("install")
                else:
                    installer(path, **kwargs)

        def run_command(*command, **kwargs):
            order.append(" ".join(str(part).rsplit("/", 1)[-1] for part in command[:2]))
            if run is not None:
                return run(*command, **kwargs)

        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(fleet_setup.pwd, "getpwnam", side_effect=pwnam))
            stack.enter_context(setup_stubs.effective_uid(fleet_setup, 0))
            stack.enter_context(patch.object(fleet_setup, "say"))
            stack.enter_context(patch.object(fleet_setup, "prove_sudo_inclusion", side_effect=prove))
            stack.enter_context(patch.object(fleet_setup, "configure_decision_outcome_dms"))
            stack.enter_context(patch.object(stargate_source, "stage_stargate", setup_stubs.staged_checkout({runtime.SUBSPACE_AGENTS_FILE})))
            stack.enter_context(patch.object(fleet_setup, "hosted_checks"))
            stack.enter_context(patch.object(fleet_setup, "irc_name_problems", return_value=[]))
            stack.enter_context(patch.object(fleet_setup, "hosted_name_problems", return_value=[]))
            stack.enter_context(patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls))
            stack.enter_context(patch.object(fleet_setup, "irc_source", return_value="b" * 40))
            stack.enter_context(patch.object(fleet_setup, "ownership_check"))
            stack.enter_context(patch.object(fleet_setup, "installer_inputs", side_effect=preflight or checked))
            stack.enter_context(patch.object(fleet_setup.private_network, "remove", side_effect=lambda **_: order.append("remove")))
            stack.enter_context(patch.object(fleet_setup, "api_up", side_effect=lambda *_: order.append("api")))
            stack.enter_context(patch.object(runtime, "provision_selected_accounts", side_effect=provision))
            stack.enter_context(setup_stubs.host_commands(fleet_setup, side_effect=run_command))
            stack.enter_context(setup_stubs.patch_installer(fleet_setup, side_effect=install_boundary))
            stack.enter_context(patch.object(fleet_setup, "summary", side_effect=fleet_setup.PostActivationError("stop here")))
            stack.enter_context(publish_and_drop_the_copy())
            with self.assertRaises((fleet_setup.SetupError, setup_inputs.Refused)) as stopped:
                fleet_setup.setup(fleet_setup.parse_args(["--non-interactive", "--operator", "operator", *extra]))
        return str(stopped.exception), order

    @unittest.skipUnless(visudo_runnable(), "needs visudo and a passwd entry for its caller")
    def test_a_real_run_proves_sudo_includes_the_drop_ins_before_any_fleet_change(self):
        self.hosted_rerun()
        live = fleet_setup.INPUTS / "fleet.json"
        config = json.loads(live.read_text())
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        fleet_setup.write_json(live, config)
        drop_ins = self.root / "sudoers.d"
        drop_ins.mkdir()
        policy = self.root / "sudoers"
        engineer = runtime.engineer_install
        with patch.multiple(runtime.installer_io, ROOT_UID=os.getuid(), ROOT_GID=os.getgid()), \
                patch.multiple(engineer, SUDOERS=policy, SUDOERS_D=drop_ins, POLICY_CHECKS=(),
                            SUDO=(sys.executable,)), \
                patch.object(fleet_setup, "INSTALLER_LOCK", self.root / "installer.lock"):
            # A policy that does not include the directory: nothing the run would change has happened.
            policy.write_text("Defaults env_reset\n")
            before = inputs_snapshot(fleet_setup.INPUTS)
            with patch.object(fleet_setup.setup_inputs.Staging, "publish",
                              side_effect=AssertionError("published before the proof")):
                error, order = self.hosted_rerun(prove=fleet_setup.prove_sudo_inclusion)
            self.assertIn(f"needs {policy} to include", error)
            self.assertEqual(order, ["check"])
            self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)
            # An empty directory the policy does include is proved with a probe, which leaves nothing behind.
            policy.write_text(f"Defaults env_reset\n@includedir {drop_ins}\n")
            error, order = self.hosted_rerun(prove=fleet_setup.prove_sudo_inclusion)
            self.assertNotIn("include", error)
            self.assertEqual(order[:1], ["check"])
            self.assertEqual(list(drop_ins.iterdir()), [])
            # A dry run never probes: it reaches its plan, which says what it cannot prove.

            def planned(*_, **__):
                raise fleet_setup.SetupError("planned")
            with patch.object(engineer, "check_sudo", side_effect=AssertionError("probed")):
                error, _ = self.hosted_rerun("--dry-run", installer=planned, prove=fleet_setup.prove_sudo_inclusion)
            self.assertEqual(error, "planned")

    @unittest.skipUnless(visudo_runnable(), "needs visudo and a passwd entry for its caller")
    def test_guided_run_restores_missing_tools_but_a_retained_policy_stops_publication(self):
        self.hosted_rerun()
        live = fleet_setup.INPUTS / "fleet.json"
        config = json.loads(live.read_text())
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        fleet_setup.write_json(live, config)
        before = inputs_snapshot(fleet_setup.INPUTS)
        policy, directory = self.root / "sudoers", self.root / "sudoers.d"
        policy.write_text("Defaults env_reset\n")  # The retained conffile does not include sudoers.d.
        directory.mkdir()
        engineer = runtime.engineer_install
        visudo = engineer.VISUDO
        lock_path = self.root / "installer.lock"

        def installer(*command, **_):
            self.assertEqual(command, (fleet_setup.INSTALLER / "install.sh", "prepare-engineer-sudo"))
            # The child installer's package step restored the tools without replacing the conffile.
            with setup_inputs.lock(lock_path, None), patch.object(engineer, "VISUDO", visudo):
                try:
                    engineer.check_sudo()
                except runtime.Invalid as error:
                    raise fleet_setup.SetupError(str(error)) from None

        def dry_plan(*_, **kwargs):
            self.assertTrue(kwargs["dry_run"])
            raise fleet_setup.SetupError("planned")

        with patch.multiple(runtime.installer_io, ROOT_UID=os.getuid(), ROOT_GID=os.getgid()), \
                patch.multiple(engineer, SUDOERS=policy, SUDOERS_D=directory, POLICY_CHECKS=(),
                            SUDO=(sys.executable,), VISUDO=str(self.root / "missing-visudo")), \
             patch.object(fleet_setup, "INSTALLER_LOCK", lock_path), \
             patch.object(fleet_setup.setup_inputs.Staging, "publish", side_effect=AssertionError("published first")):
            error, order = self.hosted_rerun(prove=fleet_setup.prove_sudo_inclusion, run=installer)
            dry = self.hosted_rerun("--dry-run", prove=fleet_setup.prove_sudo_inclusion,
                                    installer=dry_plan, run=installer)
        self.assertIn(f"needs {policy} to include", error)
        self.assertEqual(order, ["check", "install.sh prepare-engineer-sudo"])
        self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)
        self.assertEqual(list(directory.iterdir()), [])
        self.assertEqual(dry, ("planned", ["check"]))

    def test_real_guided_setup_revokes_before_preflight_but_an_explicit_plan_does_not(self):
        self.hosted_rerun()
        live = fleet_setup.INPUTS / "fleet.json"
        config = json.loads(live.read_text())
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        fleet_setup.write_json(live, config)
        state = self.root / "state"
        (state / "identity").mkdir(parents=True)
        (state / "identity/ss-fleet-engineer").write_text("990\n")
        drop_ins = self.root / "sudoers.d"
        drop_ins.mkdir()
        rule = drop_ins / "ss-fleet-engineer"
        rule.write_text(runtime.engineer_install.SUDO_RULE)
        calls = []

        def run_check(config, private, before):
            with fixture_preflight(config, private, before) as (path, _, secrets_dir):
                installer(path, dry_run=True, secrets_dir=secrets_dir, bootstrap_preview=fleet_setup.PAYLOAD)
            return fixture_preflight(config, private, before)

        def installer(path, *, dry_run, bootstrap_preview, **_):
            calls.append(dry_run)
            self.assertTrue(json.loads(path.read_text())["engineer"]["enabled"])
            self.assertEqual(bootstrap_preview, fleet_setup.PAYLOAD)
            try:
                runtime.engineer_install.check_identity(runtime.STATE)  # The real installer's plan calls the same read-only guard.
            except runtime.Invalid as error:
                raise fleet_setup.SetupError(str(error)) from None

        def user(_name):
            return SimpleNamespace(pw_uid=1234, pw_dir=str(state / "engineer"))

        with patch.object(runtime, "STATE", state), patch.object(runtime.engineer_install, "SUDOERS_D", drop_ins), \
             patch.object(runtime.installer_io, "ROOT_DIRECTORY", self.root), \
             patch.object(runtime.installer_io, "ROOT_UID", os.getuid()):
            error, _ = self.hosted_rerun("--dry-run", installer=installer, pwnam=user)
            self.assertIn("outside this fleet", error)
            self.assertEqual(calls, [True])
            self.assertEqual(rule.read_text(), runtime.engineer_install.SUDO_RULE)
            error, order = self.hosted_rerun(installer=installer, pwnam=user, preflight=run_check)
            self.assertIn("outside this fleet", error)
            self.assertFalse(rule.exists())
            self.assertEqual(calls, [True])
            self.assertEqual(order, [], "no fleet operations run after the guard refuses the account")

    def test_guided_root_preflight_refuses_an_unsafe_retained_identity_without_a_drop_in(self):
        self.hosted_rerun()
        live = fleet_setup.INPUTS / "fleet.json"
        config = json.loads(live.read_text())
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        fleet_setup.write_json(live, config)
        before = inputs_snapshot(fleet_setup.INPUTS)
        state = self.root / "state"
        record = state / "identity" / runtime.engineer_install.USER
        record.parent.mkdir(parents=True)
        record.write_text("990\n")
        record.chmod(0o666)
        drop_ins = self.root / "sudoers.d"
        drop_ins.mkdir()
        account = SimpleNamespace(pw_uid=990, pw_dir=str(state / "engineer"))

        def run_check(config, private, before):
            with fixture_preflight(config, private, before) as (path, _, secrets_dir):
                installer(path, dry_run=True, secrets_dir=secrets_dir, bootstrap_preview=fleet_setup.PAYLOAD)
            return fixture_preflight(config, private, before)

        def installer(path, *, dry_run, secrets_dir=None, **_):
            self.assertTrue(dry_run)
            stage = self.root / "stage"
            stage.mkdir(mode=0o700)
            try:
                runtime.main(["plan", "--stage", str(stage), str(path), str(path.with_suffix(".secrets.json")), "false"])
            except runtime.Invalid as error:
                raise fleet_setup.SetupError(str(error)) from None

        with patch.object(runtime, "STATE", state), patch.object(runtime, "ETC", fleet_setup.FLEET_ETC), \
             patch.multiple(runtime.installer_io, ROOT_DIRECTORY=self.root, ROOT_UID=os.getuid()), \
             patch.object(runtime.engineer_install, "SUDOERS_D", drop_ins), \
             patch.object(runtime, "validate", side_effect=lambda *a, **k: validate(*a, **{**k, "check_files": False})), \
             patch.object(fleet_setup.setup_inputs.Staging, "publish", side_effect=AssertionError("published unsafe inputs")):
            error, order = self.hosted_rerun(installer=installer, pwnam=lambda _: account, preflight=run_check)
        self.assertIn("unprotected registration", error)
        self.assertEqual(order, [])
        self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)
        self.assertEqual(list(drop_ins.iterdir()), [])

    def test_guided_plan_refuses_an_unsafe_payload_destination_before_any_fleet_change(self):
        import payload
        self.hosted_rerun()
        live = fleet_setup.INPUTS / "fleet.json"
        stage = self.root / "scratch"
        stage.mkdir()
        rows = [("lib/runtime.py", "lib/runtime.py", "0755", "present")]
        manifest = stage / payload.MANIFEST
        manifest.write_text(payload.MANIFEST_HEADER + "\n")
        app, elsewhere = self.root / "app", self.root / "elsewhere"
        (elsewhere / "lib").mkdir(parents=True)

        def run_check(config, private, before):
            with fixture_preflight(config, private, before) as (path, _, secrets_dir):
                installer(path, dry_run=True, secrets_dir=secrets_dir, bootstrap_preview=fleet_setup.PAYLOAD)
            return fixture_preflight(config, private, before)

        def installer(path, *, dry_run, secrets_dir=None, **_):
            # install.sh --dry-run: its destination check right after the payload snapshot, then its plan.
            self.assertTrue(dry_run)
            try:
                payload.check_destination(rows, app)
                runtime.main(["plan", "--payload-manifest", str(manifest), "--stage", str(stage), str(path),
                              str(path.with_suffix(".secrets.json")), "false"])
            except (runtime.Invalid, ValueError, SystemExit) as error:
                raise fleet_setup.SetupError(str(error)) from None

        def linked():
            app.symlink_to(elsewhere, target_is_directory=True)

        def group_writable():
            (app / "lib").mkdir(parents=True)
            (app / "lib").chmod(0o775)

        def regular_bin():
            # A directory install.sh makes outside the payload list, as a regular file.
            app.mkdir()
            (app / "bin").write_text("not a directory\n")
        for engineer in (False, True):
            for unsafe in (linked, group_writable, regular_bin):
                with self.subTest(engineer=engineer, unsafe=unsafe.__name__):
                    config = json.loads(live.read_text())
                    config["engineer"] = {"enabled": True, "account": "example-engineer"} if engineer else {}
                    fleet_setup.write_json(live, config)
                    before = inputs_snapshot(fleet_setup.INPUTS)
                    if app.is_symlink():
                        app.unlink()
                    shutil.rmtree(app, ignore_errors=True)
                    unsafe()
                    with patch.object(runtime, "APP", app), patch.object(runtime, "ETC", fleet_setup.FLEET_ETC), \
                         patch.multiple(payload.installer_io, ROOT_UID=os.getuid(), ROOT_DIRECTORY=self.root), \
                         patch.object(runtime, "validate",
                                      side_effect=lambda *a, **k: validate(*a, **{**k, "check_files": False})), \
                         patch.object(fleet_setup.setup_inputs.Staging, "publish",
                                      side_effect=AssertionError("published unsafe inputs")):
                        error, order = self.hosted_rerun(installer=installer, preflight=run_check)
                    self.assertIn("Installer payload directory is not protected", error)
                    self.assertEqual(order, [])
                    self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)

    def test_a_refused_hosted_rerun_leaves_the_gateway_and_saved_inputs_untouched(self):
        # A rerun that gives a new enrolment token and changes the answers, refused by the installer's check: the
        # answers, the stored token and the toolchain record are as they were, byte for byte.
        self.hosted_rerun()
        before = inputs_snapshot(fleet_setup.INPUTS)
        token = self.root / "new-token"
        token.write_text("senr1." + "C" * 64 + "\n")
        token.chmod(0o600)
        refused = fleet_setup.SetupError("Site sessions: this VM does not have the address 10.20.0.6.")
        error, order = self.hosted_rerun("--api-enrolment-token-file", str(token), "--name", "Renamed Fleet",
                                         "--toolchains", "python@3.13", preflight=refused)
        self.assertEqual((error, order), (str(refused), []))
        self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)

    def test_disabled_candidate_guards_existing_rule_before_a_later_preflight_failure(self):
        self.hosted_rerun()
        state, directory = self.root / "state", self.root / "sudoers.d"
        identity = state / "identity/ss-fleet-engineer"
        identity.parent.mkdir(parents=True)
        identity.write_text("990\n")
        directory.mkdir(mode=0o755)
        rule = directory / runtime.engineer_install.USER
        account = SimpleNamespace(pw_uid=990, pw_dir=str(state / "engineer"))

        for verified in (False, True):
            with self.subTest(verified=verified):
                rule.write_text(runtime.engineer_install.SUDO_RULE)
                rule.chmod(0o440)

                def pwnam(name):
                    if name == runtime.engineer_install.USER and not verified:
                        raise KeyError(name)
                    return account

                def preflight(config, *_):
                    self.assertFalse((config.get("engineer") or {}).get("enabled", False))
                    self.assertEqual(rule.exists(), verified)
                    raise fleet_setup.SetupError("later preflight failure")

                with patch.object(runtime, "STATE", state), patch.object(runtime.engineer_install, "SUDOERS_D", directory), \
                     patch.object(runtime.installer_io, "ROOT_DIRECTORY", self.root), \
                     patch.multiple(runtime.installer_io, ROOT_UID=os.getuid(), ROOT_GID=os.getgid()):
                    error, order = self.hosted_rerun(preflight=preflight, pwnam=pwnam)
                self.assertEqual((error, order), ("later preflight failure", []))
                self.assertEqual(rule.exists(), verified)

    def test_an_edit_after_the_check_stops_the_run_before_it_is_used_or_installed(self):
        self.hosted_rerun()
        publish = fleet_setup.setup_inputs.Staging.publish

        def publishing(staging):
            publish(staging)
            # An operator adds a secret by hand once setup's check has passed.
            (staging.live / "fleet.secrets" / "added-by-hand").write_text("token\n")
        with patch.object(fleet_setup.setup_inputs.Staging, "publish", publishing):
            error, order = self.hosted_rerun()
        # A secret setup never reads cannot reach the install, which reads only its prepared stage.
        self.assertEqual(error, "stop here")
        self.assertIn("install", order)

        def editing(staging):
            publish(staging)
            # fleet.json, which setup reads to build the install: refused when it does, before the install.
            (staging.live / "fleet.json").write_text('{"edited": "by hand"}\n')
        (fleet_setup.INPUTS / "fleet.secrets" / "added-by-hand").unlink()
        with patch.object(fleet_setup.setup_inputs.Staging, "publish", editing):
            error, order = self.hosted_rerun()
        self.assertIn("fleet.json changed after setup checked", error)
        self.assertNotIn("install", order)

    def test_the_installer_gets_the_checked_inputs_whatever_changes_after_the_last_check(self):
        self.hosted_rerun()
        seen = []

        def edit():
            (fleet_setup.INPUTS / "fleet.json").write_text('{"edited": "by hand"}\n')
            (fleet_setup.INPUTS / "fleet.secrets" / "added-by-hand").write_text("token\n")

        def installing(config_path, **_):
            # While the installer runs: a hand edit and a new secret in the live inputs.
            edit()
            seen.append((config_path, json.loads(Path(config_path).read_text()),
                         sorted(path.name for path in Path(config_path).parent.rglob("*")),
                         (Path(config_path).parent / "fleet.secrets.json").is_file(),
                         stat.S_IMODE(Path(config_path).parent.stat().st_mode)))
        error, _ = self.hosted_rerun(installer=installing)
        self.assertEqual(error, "stop here")
        [(config_path, config, secrets, credentials, mode)] = seen
        self.assertFalse(Path(config_path).is_relative_to(fleet_setup.INPUTS))
        self.assertNotIn("edited", config)
        self.assertEqual(config["slug"], "example-fleet")
        self.assertNotIn("added-by-hand", secrets)
        self.assertTrue(credentials)
        self.assertEqual(mode, 0o700)

    def test_a_hosted_run_checks_then_removes_ingress_isolates_and_installs(self):
        error, order = self.hosted_rerun()
        self.assertEqual(error, "stop here")
        self.assertEqual(order[:5], ["check", "lockdown.sh revoke-metadata", "remove", "lockdown.sh isolate",
                                     "install"])
        self.assertNotIn("api", order)

    def test_a_cleared_grant_is_revoked_before_publishing_and_provisioning(self):
        self.hosted_rerun("--metadata-user", "metadata-reader")
        saved = fleet_setup.INPUTS / "answers.json"
        revoke = Mock()

        def run(*command, **_):
            if command[:2] == (fleet_setup.HERE / "lockdown.sh", "restore-metadata"):
                revoke.assert_called_once_with(command[2])
                self.assertEqual(len(command), 3)
                return
            self.assertEqual(command[:2], (fleet_setup.HERE / "lockdown.sh", "revoke-metadata"))
            self.assertEqual(command[3:], ("--operator", "operator", "--protect-metadata"))
            self.assertEqual(fleet_setup.read_json(saved)["metadataUsers"], ["metadata-reader"])
            revoke(command[2])

        def provision(*_):
            revoke.assert_called_once()
            self.assertEqual(fleet_setup.read_json(saved)["metadataUsers"], [])
            raise runtime.Invalid("Officer account already exists outside the fleet.")

        error, order = self.hosted_rerun("--metadata-user", "", provision=provision, run=run)
        self.assertIn("Officer account already exists outside the fleet", error)
        self.assertEqual(order, ["check", "lockdown.sh revoke-metadata", "remove", "lockdown.sh restore-metadata"])

    def test_an_sdk_switch_with_a_failed_install_restores_metadata_revocations(self):
        config_path = fleet_setup.INPUTS / "fleet.json"
        teams = {"botClientId": "00000000-0000-4000-8000-000000000001",
                 "tenantId": "00000000-0000-4000-8000-000000000002",
                 "users": ["00000000-0000-4000-8000-000000000003"]}
        fleet_setup.write_json(config_path, {"stakeholders": {"teams": teams}})
        self.hosted_rerun()
        config = fleet_setup.read_json(config_path)
        config["rearAdmiral"]["harness"] = {"type": "claude-sdk"}
        fleet_setup.write_json(config_path, config)
        run = Mock()

        def fail_install(config, **_):
            self.assertEqual(fleet_setup.read_json(config)["rearAdmiral"]["harness"]["type"], "claude-sdk")
            self.assertEqual(run.call_args.args[-2:], ("--metadata-user", "ss-atlas"))
            raise fleet_setup.SetupError("service installation failed")

        error, order = self.hosted_rerun(installer=fail_install, run=run)
        self.assertEqual(error, "service installation failed")
        # Setup stops no gateway itself (the installer's own cleanup does, for candidates it started).
        self.assertEqual(order, ["check", "lockdown.sh revoke-metadata", "remove", "lockdown.sh isolate",
                                 "lockdown.sh restore-metadata"])
        first, _, last = run.call_args_list
        self.assertEqual(first.args[3:], ("--operator", "operator", "--protect-metadata",
                                         "--metadata-user", "ss-atlas"))
        self.assertEqual(first.args[2], last.args[2])

    def test_hosted_setup_grants_teams_metadata_to_the_shared_gateway(self):
        self.check_hosted_teams_setup("opencode", runtime.GATEWAY, "gateway")

    def test_hosted_setup_deduplicates_an_explicit_shared_gateway_grant(self):
        self.check_hosted_teams_setup("opencode", runtime.GATEWAY, "gateway",
                                      explicit=(runtime.GATEWAY, "metadata-reader"), key_vault=True)

    def test_hosted_setup_grants_teams_metadata_to_the_claude_sdk_account(self):
        self.check_hosted_teams_setup("claude-sdk", "ss-atlas", "agents/atlas")

    def check_hosted_teams_setup(self, harness, gateway_user, home_path, *, explicit=(), key_vault=False):
        config_path = fleet_setup.INPUTS / "fleet.json"
        state = self.root / "state"
        home = state / home_path
        teams = {"botClientId": "00000000-0000-4000-8000-000000000001",
                 "tenantId": "00000000-0000-4000-8000-000000000002",
                 "users": ["00000000-0000-4000-8000-000000000003"],
                 "attachmentFileHosts": ["example-files.sharepoint.com"]}
        fleet_setup.write_json(config_path, {"stakeholders": {"teams": teams},
                                            "rearAdmiral": {"id": "atlas", "harness": {"type": harness}}})
        database = "history.example.com/agentsview?sslmode=verify-full"
        writer_url = f"postgresql://publisher:fixture@{database}"
        reader_url = f"postgresql://reader:fixture@{database}"
        writer_path, reader_path = self.root / "writer-url", self.root / "reader-url"
        fleet_setup.write_private(writer_path, writer_url + "\n")
        fleet_setup.write_private(reader_path, reader_url + "\n")
        common = ["--inputs", str(fleet_setup.INPUTS), "--non-interactive", "--operator", "operator"]
        first = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                 "--api-url", "https://subspace.example.com", "--api-enrolment-token-file", str(self.token_file),
                 "--irc", "remote", "--irc-host", "irc.example.com", "--irc-auth", "password",
                 "--agentsview-database-url-file", str(writer_path), "--agentsview-reader-url-file", str(reader_path),
                 "--repositories", "https://git.example.com/example/project.git", *CREW]
        if explicit:
            first += ["--metadata-user", ",".join(explicit)]
        if key_vault:
            first += ["--key-vault", "example-vault"]
        events = []
        users = {"operator": SimpleNamespace(pw_uid=1000), "root": SimpleNamespace(pw_uid=0, pw_gid=0)}
        rules = ["--operator", "operator", "--protect-metadata"]
        for uid, user in enumerate(explicit, start=901):
            if user != gateway_user:
                users[user] = SimpleNamespace(pw_uid=uid)
                rules += ["--metadata-user", user]
        rules += ["--metadata-user", gateway_user]

        def useradd(*command):
            self.assertEqual(command[0], "useradd")
            user, user_home = command[-1], command[command.index("--home-dir") + 1]
            uid = 900 if user == gateway_user else 910 + len(users)
            users[user] = SimpleNamespace(pw_uid=uid, pw_dir=str(user_home))

        def run(*command, **_):
            if command[:2] == (fleet_setup.HERE / "lockdown.sh", "isolate"):
                self.assertEqual(command[2:], tuple(rules))
                self.assertEqual(stat.S_IMODE(home.stat().st_mode), 0o700)
                self.assertEqual((state / "identity" / gateway_user).read_text(), "900\n")
                if harness == "claude-sdk":
                    self.assertEqual(stat.S_IMODE(home.parent.stat().st_mode), 0o711)
                events.append("isolate")
            if command[:2] == (fleet_setup.HERE / "lockdown.sh", "apply"):
                self.assertEqual(command[2:], ("--inbound-only", "--operator", "operator", "--timeout", "180"))
                events.append("apply")
            if command[0] == fleet_setup.HERE / "audit.sh":
                events.append("audit")
            if command[:2] == (fleet_setup.HERE / "lockdown.sh", "applied-id"):
                return "0123456789abcdef"
            return ""

        def install(config, *, dry_run=False, prepare=None, result=None, **_):
            events.append("check" if result else "install")
            cfg = fleet_setup.read_json(config)
            private = fleet_setup.read_json(config.with_name("fleet.secrets.json"))
            rendered = validate(cfg, private, check_files=False)
            if result:
                result.write_text(json.dumps(runtime.plan_result(rendered).wire()))
            self.assertEqual(rendered["integrations"]["teams"], teams)
            self.assertEqual(rendered["members"][0]["harness"]["type"], harness)
            self.assertEqual(cfg["api"], {"url": "https://subspace.example.com", "enrolment": True})
            self.assertNotIn("apiToken", private)
            self.assertEqual(private["agentsviewDatabaseUrl"], writer_url)
            self.assertEqual(private["agentsviewReaderUrl"], reader_url)
            self.assertEqual(cfg["irc"]["auth"], "password")
            self.assertEqual(cfg["officerNames"], "plain")
            self.assertEqual(len(rendered["members"][1]["crew"]), 4)

        with setup_stubs.effective_uid(fleet_setup, 0), patch.object(fleet_setup, "say"), \
                patch.object(fleet_setup, "KeyVault", **{"return_value.get.return_value": None}), \
                patch.object(runtime, "STATE", state), patch.object(runtime, "run", side_effect=useradd), \
                patch.object(runtime.people, "REGISTRY_OWNER", os.getuid()), patch.object(runtime.pwd, "getpwnam", users.__getitem__), \
                patch.object(runtime.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=0)), \
                patch.object(runtime.os, "chown"), patch.object(runtime.os, "fchown"), \
                patch.object(stargate_source, "stage_stargate", setup_stubs.staged_checkout({runtime.SUBSPACE_AGENTS_FILE})), \
                patch.object(fleet_setup, "hosted_checks"), patch.object(fleet_setup, "hosted_name_problems", return_value=[]), \
                patch.object(runtime.agentsview, "check_writer") as writer, \
                patch.object(runtime.agentsview, "check_reader") as reader, \
                setup_stubs.host_commands(fleet_setup, side_effect=run), setup_stubs.patch_installer(fleet_setup, side_effect=install):
            fleet_setup.setup(fleet_setup.parse_args([*common, *first, "--dry-run"]))
            self.assertEqual(events, ["check"])
            self.assertFalse(state.exists())
            events.clear()
            fleet_setup.setup(fleet_setup.parse_args([*common, *first]))
            self.assertEqual(events, ["check", "isolate", "install", "apply", "audit"])
            events.clear()
            fleet_setup.setup(fleet_setup.parse_args(common))
            self.assertEqual(events, ["check", "isolate", "install", "apply", "audit"])
            self.assertEqual(writer.call_count, 3)
            self.assertEqual(reader.call_count, 3)

    def test_a_rerun_of_an_installed_fleet_with_fleet_checkout_keeps_its_fleet_api(self):
        # An installed hosted fleet whose fleet.json has fleetCheckout, which needs api.enrolment and stargate.api.
        # A rerun gives no enrolment token (the stored one may be revoked: its officers are enrolled), and both
        # its dry run and its real run plan, check and install the Fleet API, with or without --stargate-api on.
        ref = "a" * 40
        saved, _ = self.answers("--api-url", "https://subspace.example.com", "--stargate-ref", ref, "--no-demo",
                                *CREW)
        fleet_setup.save_answers(saved)
        secrets = fleet_setup.INPUTS / "fleet.secrets"
        secrets.mkdir(mode=0o700)
        (secrets / runtime.ENROLMENT_TOKEN).write_text(HostedApi.token + "\n")
        installed = fleet_setup.INPUTS / "fleet.json"
        installed.write_text(json.dumps({
            "repositories": [{"id": "aicd-io", "url": "https://github.com/example/aicd-io.git"}],
            "fleetCheckout": {"defaultRepository": "aicd-io", "calendar": "*-*-* 03:00:00 UTC"},
            "api": {"url": "https://subspace.example.com", "enrolment": True},
            "stargate": {"ref": ref, "api": {"port": 8484}}}))
        before = installed.read_text()
        for extra in ([], ["--stargate-api", "on"]):
            for dry in (["--dry-run"], []):
                with self.subTest(extra=extra, dry=dry):
                    installed.write_text(before)
                    checked = []

                    def installer(config_path, dry_run=False, secrets_dir=None, quiet=False, result=None, **_):
                        config = json.loads(Path(config_path).read_text())
                        private = json.loads((Path(config_path).parent / "fleet.secrets.json").read_text())
                        cfg = validate(config, private, check_files=False)
                        checked.append((dry_run, cfg["fleetCheckout"]["defaultRepository"],
                                        cfg["stargate"]["api"]["port"], cfg["api"]["enrolment"]))
                        if result:
                            result.write_text(json.dumps(runtime.plan_result(cfg).wire()))
                        else:
                            raise fleet_setup.SetupError("installed")
                    args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", *extra, *dry])
                    with patch.object(fleet_setup.pwd, "getpwnam"), \
                            setup_stubs.effective_uid(fleet_setup, 0), \
                            patch.object(fleet_setup, "say"), patch.object(fleet_setup, "check_outbound"), \
                            patch.object(fleet_setup, "configure_decision_outcome_dms"), \
                            patch.object(stargate_source, "stage_stargate", setup_stubs.staged_checkout({
                                runtime.SUBSPACE_AGENTS_FILE, "src/observability/dashboard/api/v1/server.ts"})), \
                            patch.object(fleet_setup, "hosted_checks") as hosted, \
                            patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                            patch.object(fleet_setup, "hosted_name_problems", return_value=[]), \
                            patch.object(fleet_setup, "local_irc_tls", fixture_local_irc_tls), \
                            patch.object(fleet_setup, "irc_source", return_value="b" * 40), \
                            patch.object(fleet_setup, "ownership_check"), \
                            setup_stubs.host_commands(fleet_setup), patch.object(runtime, "provision_selected_accounts"), \
                            setup_stubs.patch_installer(fleet_setup, installer):
                        if dry:
                            fleet_setup.setup(args)
                        else:
                            with self.assertRaisesRegex(fleet_setup.SetupError, "installed"):
                                fleet_setup.setup(args)
                    # No enrolment token was given, so none was checked.
                    self.assertIsNone(hosted.call_args.args[1])
                    expected = [(True, "aicd-io", 8484, True)] if dry else [(False, "aicd-io", 8484, True),
                                                                            (False, "aicd-io", 8484, True)]
                    self.assertEqual(checked, expected)

    def test_dispatch_switches_in_installed_config_survive_guided_upgrades(self):
        installed = fleet_setup.INPUTS / "fleet.json"
        installed.write_text(json.dumps({"agentDispatch": {"assignmentRequests": False, "readyOffers": False}}))
        saved = {"assignmentRequests": True, "readyOffers": True}
        upgraded, _ = self.answers(saved=saved)
        self.assertFalse(upgraded["assignmentRequests"])
        self.assertFalse(upgraded["readyOffers"])
        changed, _ = self.answers("--assignment-requests", "--ready-for-agents-offers", saved=saved)
        self.assertTrue(changed["assignmentRequests"])
        self.assertTrue(changed["readyOffers"])

    def test_the_hosted_api_replaces_one_on_this_vm_and_is_kept(self):
        answers, _ = self.answers("--api-url", "https://Subspace.Example.com/")
        self.assertEqual((answers["apiUrl"], answers["api"], answers["demo"], answers["agentDispatch"]),
                         ("https://subspace.example.com", False, False, False))
        later, _ = self.answers(saved=answers)
        self.assertEqual((later["apiUrl"], later["api"]), ("https://subspace.example.com", False))
        for extra, message in (
                (["--api-url", "http://subspace.example.com"], "HTTPS origin"),
                (["--api-url", "https://subspace.example.com/tracker"], "HTTPS origin"),
                (["--api-url", ""], "no way back"),
                (["--api-url", "https://subspace.example.com", "--database-url-file", "/root/fleet/database-url"],
                 "leave out --database-url-file"),
                (["--api-url", "https://subspace.example.com", "--demo"], "drop --demo"),
                (["--api-enrolment-token-file", str(self.token_file)], "pass --api-url too")):
            with self.subTest(extra), self.assertRaisesRegex(fleet_setup.SetupError, message):
                self.answers(*extra)
        with self.assertRaisesRegex(fleet_setup.SetupError, "leave out --database-url-file"):
            self.answers("--database-url-file", "/root/fleet/database-url", saved=answers)

    def test_a_fleet_whose_tracker_is_here_switches_only_when_asked(self):
        for saved in ({"api": True, "slug": "example-fleet"},
                      {"api": True, "slug": "example-fleet", "databaseUrlFile": "/root/fleet/database-url"}):
            (fleet_setup.INPUTS / "api.env").write_text("POSTGRES_PASSWORD=example\n")
            with self.subTest(saved), self.assertRaisesRegex(fleet_setup.SetupError, "--switch-to-hosted-api"):
                self.answers("--api-url", "https://subspace.example.com", saved=saved)
            switched, _ = self.answers("--api-url", "https://subspace.example.com", "--switch-to-hosted-api",
                                       saved=saved)
            self.assertNotIn("databaseUrlFile", switched)
            self.assertFalse(switched["api"])
        # A fleet with no API here has no tracker to leave behind.
        (fleet_setup.INPUTS / "api.env").unlink()
        self.assertTrue(self.answers("--api-url", "https://subspace.example.com", saved={"api": False})[0]["apiUrl"])

    def test_the_enrolment_token_goes_to_the_secrets_directory_and_is_never_shown(self):
        _, args = self.answers("--api-url", "https://subspace.example.com",
                               "--api-enrolment-token-file", str(self.token_file))
        self.assertEqual(fleet_setup.enrolment_token(args, {}), HostedApi.token)
        stored = fleet_setup.INPUTS / "fleet.secrets" / runtime.ENROLMENT_TOKEN
        self.assertFalse(stored.exists(), "nothing is kept before the run's checks pass")
        fleet_setup.store_enrolment_token(HostedApi.token)
        self.assertEqual((stored.read_text(), stored.stat().st_mode & 0o777), (HostedApi.token + "\n", 0o600))
        # A later run of a fleet saved as hosted checks no token: the stored one may have expired, and enrolled
        # officers need none. A run that makes a fleet hosted without a token stops, whatever files exist.
        _, later = self.answers("--api-url", "https://subspace.example.com")
        self.assertIsNone(fleet_setup.enrolment_token(later, {"apiUrl": "https://subspace.example.com"}))
        (fleet_setup.FLEET_ETC).mkdir()
        (fleet_setup.FLEET_ETC / "extra-secrets.json").write_text("{}")
        for saved in ({}, {"api": True, "slug": "example-fleet"}):
            with self.subTest(saved), self.assertRaisesRegex(fleet_setup.SetupError, "need the fleet's enrolment token"):
                fleet_setup.enrolment_token(later, saved)
        for text, mode, message in ((HostedApi.token, 0o644, "mode 0600"), ("not-a-token", 0o600, "senr1")):
            self.token_file.write_text(text)
            self.token_file.chmod(mode)
            with self.subTest(message), self.assertRaisesRegex(fleet_setup.SetupError, message) as refused:
                fleet_setup.enrolment_token(args, {})
            self.assertNotIn(HostedApi.token, str(refused.exception))

    def test_only_filing_watches_require_the_hosted_issue_creation_route(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), HostedApi)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        answers = {"apiUrl": f"http://127.0.0.1:{server.server_port}"}
        fleet_setup.hosted_checks({**answers, "incidentMonitoring": [{"mode": "observe"}]}, None)
        with self.assertRaisesRegex(fleet_setup.SetupError, "must advertise idempotent issue creation"):
            fleet_setup.hosted_checks({**answers, "incidentMonitoring": [{"mode": "file-only"}]}, None)
        with patch.object(HostedApi, "monitoring", True):
            fleet_setup.hosted_checks({**answers, "incidentMonitoring": [{"mode": "file-only"}]}, None)

    def test_the_dry_run_checks_the_api_and_the_token_without_using_it(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), HostedApi)
        server.enrolments = 0
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        answers = {"apiUrl": f"http://127.0.0.1:{server.server_port}"}
        output = []
        with patch.object(fleet_setup, "say", side_effect=output.append):
            fleet_setup.hosted_checks(answers, HostedApi.token)
        self.assertIn("checked without using it", "\n".join(output))
        with self.assertRaisesRegex(fleet_setup.SetupError, "refused the enrolment token \\(401: A valid "
                                    "enrolment token is required.\\)") as refused:
            fleet_setup.hosted_checks(answers, "senr1." + "C" * 64)
        self.assertNotIn("senr1.", str(refused.exception))
        self.assertEqual(server.enrolments, 2)
        # Without a token given on this run (a rerun, its stored token maybe expired) only health is checked.
        output.clear()
        with patch.object(fleet_setup, "say", side_effect=output.append):
            fleet_setup.hosted_checks(answers, None)
        self.assertEqual(server.enrolments, 2)
        self.assertIn("Officers already enrolled keep working without one; a new officer", "\n".join(output))
        with self.assertRaisesRegex(fleet_setup.SetupError, "does not answer GET /health"):
            fleet_setup.hosted_checks({"apiUrl": "http://127.0.0.1:9"}, HostedApi.token)
        # A redirect is never followed with the token, and the message names where it pointed.
        HostedApi.redirect = "https://elsewhere.example.net/api/v1/agents/enrol"
        self.addCleanup(setattr, HostedApi, "redirect", None)
        for token in (None, HostedApi.token):
            with self.subTest(token=bool(token)), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "redirect \\(302\\) to elsewhere.example.net"):
                fleet_setup.hosted_checks(answers, token)

    def test_the_officers_names_are_checked_with_the_enrolment_token(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), HostedApi)
        server.enrolments = 0
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        answers, _ = self.answers("--api-url", "https://subspace.example.com")
        answers["apiUrl"] = f"http://127.0.0.1:{server.server_port}"
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        HostedApi.checks = {"ouzel": {"outcome": "refused", "detail": "The name ouzel is taken: agent ouzel of "
                                      "fleet other-fleet has it, and agent names are unique in an organisation."}}
        self.addCleanup(setattr, HostedApi, "checks", None)
        output = []
        with patch.object(fleet_setup, "say", side_effect=output.append):
            problems = fleet_setup.hosted_name_problems(answers, members, HostedApi.token)
        self.assertEqual(server.checked, [
            {"name": "atlas", "rank": "rearAdmiral", "ircNick": "atlas"},
            {"name": "ouzel", "rank": "captain", "ircNick": "ouzel", "ship": "Ouzel"}])
        self.assertEqual(server.enrolments, 0)
        self.assertEqual(problems, ["ouzel: The name ouzel is taken: agent ouzel of fleet other-fleet has it, and "
                                    "agent names are unique in an organisation."])
        with self.assertRaisesRegex(fleet_setup.SetupError, "Pick another name for that officer.*Nothing was changed"):
            fleet_setup.require_names(problems)
        # A spent token, or an API without the route, checks nothing and says so; enrolment still refuses.
        with patch.object(fleet_setup, "say", side_effect=output.append):
            self.assertEqual(fleet_setup.hosted_name_problems(answers, members, "senr1." + "C" * 64), [])
            HostedApi.checks = None
            self.assertEqual(fleet_setup.hosted_name_problems(answers, members, HostedApi.token), [])
        self.assertIn("This enrolment token has expired.", "\n".join(output))
        self.assertIn("predates POST /api/v1/agents/enrol/check", "\n".join(output))

    def test_a_hosted_fleet_is_renamed_with_an_administrators_access_token(self):
        # A fleet installed with fleet-prefixed names against a hosted API, its IRC on this VM. Enrolment made its
        # records: the rear admiral by its name, the captain by its account, the ship with no channel.
        answers, _ = self.answers("--api-url", "https://subspace.example.com", "--irc-auth", "password",
                                  saved={"slug": "example-fleet"})
        self.assertEqual(answers["officerNames"], "prefixed")
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate(runtime.SUBSPACE_AGENTS_COMMIT).pin(), hook={})
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        fleet_setup.save_answers(answers)
        fleet_setup.store_enrolment_token(HostedApi.token)
        api = fixture.Subspace()
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None), members,
                                            answers["admin"])
        cfg = validate({key: value for key, value in config.items() if key != "api"}, secrets, check_files=False)
        fleet_records.register(api.call, fleet_records.fleet_fields(cfg), fleet_records.roster(cfg), lambda _: None)
        for ship in api.ships.values():
            ship["channel"] = None
        ids = sorted(api.agents)
        api.people = ["ouzel"]  # A person whose username is the captain's plain name.
        keys = self.root / "subspace-agents"
        keys.mkdir()
        for name in ("Atlas", "example-fleet-ouzel"):
            (keys / f"{name}.pem").write_text(f"{name} key\n")
            (keys / f"{name}.pem").chmod(0o600)
        # An identity provider's access token, longer than any password the installer reads.
        token = "eyJ" + "x" * 1997
        token_file = self.root / "admin-token"
        token_file.write_text(token + "\n")
        token_file.chmod(0o600)

        def hosted(_origin, bearer, method, path, body=None):
            self.assertEqual(bearer, token)
            return api.call(method, path, body)
        output = []
        for patcher in (patch.object(fleet_setup, "say", side_effect=output.append),
                        patch.object(fleet_setup, "hosted_call", side_effect=hosted),
                        patch.object(fleet_setup, "hosted_checks"),
                        patch.object(fleet_setup, "GATEWAY_KEYS", keys), patch.object(fleet_setup.pwd, "getpwnam"),
                        setup_stubs.effective_uid(fleet_setup, 0), fleet_installer(self.root)):
            self.enterContext(patcher)
        rename = ["--inputs", str(fleet_setup.INPUTS)]
        # Without an administrator's token the dry run cannot ask the API, and says so; the real run stops.
        fleet_setup.rename_officers([*rename, "--dry-run"])
        text = "\n".join(output)
        self.assertIn("without --api-admin-token-file the hosted Subspace API was not asked", text)
        self.assertIn("dry run: the API was not asked, so its names are unchecked", text)
        self.assertNotIn("the names are free", text)
        with self.assertRaisesRegex(fleet_setup.SetupError, "pass --api-admin-token-file"):
            fleet_setup.rename_officers(rename)
        # With it, a person's username is found before anything changes, and no person is named.
        rename += ["--api-admin-token-file", str(token_file)]
        writes = list(api.writes)
        with self.assertRaisesRegex(fleet_setup.SetupError, "ouzel is taken in the Subspace API: a person in the "
                                    "organisation has it as their username.*Nothing was changed"):
            fleet_setup.rename_officers(rename)
        self.assertEqual(api.writes, writes)
        api.people = []
        with setup_stubs.patch_installer(fleet_setup, side_effect=plan_only) as install, setup_stubs.host_commands(fleet_setup), \
                patch.object(fleet_setup, "hosted_checks"), patch.object(fleet_setup, "hosted_name_problems", return_value=[]), \
                patch.object(fleet_setup, "api_down"), patch.object(runtime, "provision_selected_accounts"), \
                patch.object(fleet_setup, "irc_source", return_value="a" * 40):
            fleet_setup.rename_officers(rename)
        self.assertEqual(sum("late" in call.kwargs for call in install.call_args_list), 1)
        applied = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
        self.assertEqual(applied["captains"][0]["serviceTokenClientId"], "example-fleet-ouzel@agents.example.com")
        kept = fleet_setup.read_json(fleet_setup.INPUTS / "generated-secrets.json")
        private = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.secrets.json")
        self.assertEqual(private["ircPasswords"]["ouzel"], kept["irc-ouzel"])
        # The records are renamed in place, and the ship enrolment left without a channel gets its new one.
        self.assertEqual(sorted(api.agents), ids)
        self.assertEqual(api.summary()["agents"], [("atlas", "rearAdmiral", "atlas", None, True),
                                                   ("ouzel", "captain", "ouzel", "Ouzel", True)])
        self.assertEqual(api.summary()["ships"], [("Ouzel", "#ouzel")])
        # Stargate's enrolled keys are kept under the new names (atlas.pem is Atlas.pem on a case-blind disk).
        self.assertEqual(((keys / "atlas.pem").read_text(), (keys / "ouzel.pem").read_text()),
                         ("Atlas key\n", "example-fleet-ouzel key\n"))
        self.assertTrue(fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")["officerRename"]["switched"])
        self.assertIn("Stargate kept the old key files", "\n".join(output))
        self.assertNotIn(token, "\n".join(output))
        # The token file is checked as a password file is, and may be as long as the API reads.
        for text, mode, message in ((token, 0o644, "mode 0600"), ("two words", 0o600, "one bearer token"),
                                    ("x" * (fleet_setup.API_TOKEN_LIMIT + 1), 0o600, "at most 16,384")):
            token_file.write_text(text)
            token_file.chmod(mode)
            with self.subTest(message), self.assertRaisesRegex(fleet_setup.SetupError, message) as refused:
                fleet_setup.bearer_token_file(str(token_file), "--api-admin-token-file", "API administrator token")
            self.assertNotIn(text, str(refused.exception))
        token_file.write_text("x" * fleet_setup.API_TOKEN_LIMIT)
        self.assertEqual(len(fleet_setup.bearer_token_file(str(token_file), "--api-admin-token-file", "token")),
                         fleet_setup.API_TOKEN_LIMIT)

    CAPTAINS = ["draco", "cygnus", "pavo"]
    SLOTS = ["claude-1", "claude-2", "codex-1", "codex-2"]
    CREW = {"draco": ["Kestrel", "Heron", "Wren", "Finch"], "cygnus": ["Osprey", "Plover", "Linnet", "Swift"],
            "pavo": ["Merlin", "Egret", "Robin", "Siskin"]}
    CREW_NAMES = ";".join(f"{captain.title()}={','.join(names)}" for captain, names in CREW.items())

    def installed_crew_fleet(self):
        """A fleet installed before plain officer names and crew names, enrolled with a hosted API, its IRC on this
        VM: three captains, each with the default four crew under their slot names, so that every ship has a
        claude-1, a codex-1 and so on, and each captain's root session pinned with that roster. Returns the API,
        the setup run's patches and what they record: setup's lines, and each fleet installer run."""
        repositories = [{"id": "project", "url": "https://github.com/example/project.git"}]
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", {
            "captains": [{"id": captain} for captain in self.CAPTAINS], "repositories": repositories})
        answers, _ = self.answers("--api-url", "https://subspace.example.com", "--irc-auth", "password",
                                  "--captains", "Draco,Cygnus,Pavo",
                                  "--stargate-ref", runtime.SUBSPACE_AGENTS_COMMIT, saved={"slug": "example-fleet"})
        self.assertEqual(answers["officerNames"], "prefixed")
        members = fleet_setup.roster(answers, "atlas", self.CAPTAINS)
        config = fleet_setup.fleet_config(answers, members, "a" * 40, stargate_source.StagedStargate(
            **answers["stargate"], path=self.root / "unused").pin(), hook={})
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)
        fleet_setup.save_answers(answers)
        fleet_setup.store_enrolment_token(HostedApi.token)
        # The fleet installer's record of the installed fleet, and each captain's pinned root session.
        fleet_setup.FLEET_ETC.mkdir()
        fleet_setup.write_json(fleet_setup.FLEET_ETC / "fleet.json", config)
        for captain in self.CAPTAINS:
            workspace = self.root / "state/agents" / captain / "workspace"
            sessions.SessionRecord(self.root / "sessions", captain).save({
                "sessionID": "ses_fixture", "directory": str(workspace), "project": str(workspace / "project"),
                "crew": self.SLOTS, "confirmed": True})
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None), members,
                                            answers["admin"])
        cfg = validate({key: value for key, value in config.items() if key != "api"}, secrets, check_files=False)
        self.assertEqual([[worker["id"] for worker in person["crew"]] for person in cfg["members"][1:]],
                         [self.SLOTS] * 3)
        api = fixture.Subspace()
        fleet_records.register(api.call, fleet_records.fleet_fields(cfg), fleet_records.roster(cfg), lambda _: None)
        token = "eyJ" + "x" * 97
        token_file = self.root / "admin-token"
        token_file.write_text(token + "\n")
        token_file.chmod(0o600)
        self.rename = ["--inputs", str(fleet_setup.INPUTS), "--api-admin-token-file", str(token_file)]
        output, plans = [], []

        def hosted(_origin, bearer, method, path, body=None):
            self.assertEqual(bearer, token)
            return api.call(method, path, body)
        patches = [
            patch.object(fleet_setup, "say", side_effect=output.append),
            patch.object(fleet_setup, "hosted_call", side_effect=hosted), fleet_installer(self.root, plans),
            patch.object(fleet_setup, "GATEWAY_KEYS", self.root / "subspace-agents"),
            patch.object(fleet_setup.pwd, "getpwnam"), setup_stubs.effective_uid(fleet_setup, 0),
            # The switch is setup's real run, with the VM's commands and the hosted API's own checks stubbed.
            setup_stubs.host_commands(fleet_setup, side_effect=lambda *cmd, **kw: "0123456789abcdef"
                                      if cmd[1:2] == ("applied-id",) else ""),
            patch.object(fleet_setup, "irc_source", return_value="b" * 40),
            patch.object(runtime, "provision_selected_accounts"),
            patch.object(fleet_setup, "api_down"),
            patch.object(fleet_setup, "hosted_checks"), patch.object(fleet_setup, "hosted_name_problems", return_value=[])]
        for patcher in patches:
            self.enterContext(patcher)
        return api, output, plans

    def crew_after_the_switch(self):
        """Each captain's crew as (ID, name) in the fleet.json that setup last handed the fleet installer."""
        config = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
        cfg = validate(config, fleet_setup.read_json(fleet_setup.INPUTS / "fleet.secrets.json"), check_files=False)
        return {person["id"]: [(worker["id"], worker["name"]) for worker in person["crew"]]
                for person in cfg["members"][1:]}

    def test_only_real_rename_revokes_an_unverified_installed_grant_missing_from_saved_inputs(self):
        api, _, _ = self.installed_crew_fleet()
        for root in (fleet_setup.INPUTS, fleet_setup.FLEET_ETC):
            path = root / "fleet.json"
            config = fleet_setup.read_json(path)
            if root == fleet_setup.FLEET_ETC:
                config["engineer"] = {"enabled": True, "account": "example-engineer"}
            else:
                config.pop("engineer", None)
            fleet_setup.write_json(path, config)
        state, directory = self.root / "state", self.root / "sudoers.d"
        identity = state / "identity/ss-fleet-engineer"
        identity.parent.mkdir(parents=True, exist_ok=True)
        identity.write_text("990\n")
        directory.mkdir()
        rule = directory / "ss-fleet-engineer"
        rule.write_text(runtime.engineer_install.SUDO_RULE)
        before = inputs_snapshot(fleet_setup.INPUTS)
        writes = list(api.writes)

        def installer(*_, **kwargs):
            runtime.engineer_install.check_identity(runtime.STATE)

        account = SimpleNamespace(pw_uid=1234, pw_dir=str(state / "engineer"))
        with patch.object(runtime, "STATE", state), patch.object(runtime.engineer_install, "SUDOERS_D", directory), \
             patch.object(runtime.installer_io, "ROOT_DIRECTORY", self.root), \
             patch.object(runtime.installer_io, "ROOT_UID", os.getuid()), \
             patch.object(runtime.pwd, "getpwnam", return_value=account), \
             patch.object(fleet_setup, "installer_plan", side_effect=installer) as plan:
            with self.assertRaisesRegex(fleet_setup.SetupError, "outside this fleet"):
                fleet_setup.rename_officers([*self.rename, "--dry-run"])
            self.assertTrue(rule.exists())
            with self.assertRaisesRegex(fleet_setup.SetupError, "outside this fleet"):
                fleet_setup.rename_officers(self.rename)
            self.assertFalse(rule.exists())
            plan.assert_called_once()
        self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)
        self.assertEqual(api.writes, writes)

    def test_a_fleet_whose_crew_share_ids_across_ships_is_renamed_with_names_unique_in_the_fleet(self):
        api, output, plans = self.installed_crew_fleet()
        snapshot = {path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}
        writes = list(api.writes)
        # The dry run checks what the switch hands the fleet installer, crew names included, and shows each ship's
        # crew as the switch installs them: the new names, each under its installed ID.
        fleet_setup.rename_officers([*self.rename, "--crew-names", self.CREW_NAMES, "--dry-run"])
        text = "\n".join(output)
        self.assertIn("crew after the switch, by ship (name, ID, model family and slot):\n"
                      "  Draco: Kestrel (claude-1, Claude 1); Heron (claude-2, Claude 2); Wren (codex-1, Codex 1); "
                      "Finch (codex-2, Codex 2)\n  Cygnus: Osprey (claude-1, Claude 1); ", text)
        self.assertIn("dry run: the names are free", text)
        # The fleet installer's dry run takes the switch's fleet.json, and keeps its plan to itself.
        self.assertEqual([run[:2] for run in plans], [(True, True)])
        self.assertIn("crew: Merlin (Claude 1, claude-sonnet-5-5, ID claude-1); Egret (Claude 2", plans[0][2])
        self.assertEqual({path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}, snapshot)
        self.assertEqual(api.writes, writes)
        # A name the fleet installer refuses stops the dry run, and the real run before anything changes: here a
        # name that is another member's ID in the same crew, which Stargate's team refuses.
        clash = self.CREW_NAMES.replace("Kestrel", "Codex 1")
        for dry in (["--dry-run"], []):
            with self.subTest(dry=bool(dry)), self.assertRaisesRegex(
                    fleet_setup.SetupError, "Captain draco's crew member Codex 1 \\(claude-1\\) has the same name as "
                    "the ID of Wren \\(codex-1\\).*Nothing was changed"):
                fleet_setup.rename_officers([*self.rename, "--crew-names", clash, *dry])
            self.assertEqual({path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}, snapshot)
            self.assertEqual(api.writes, writes)
        # A name on two ships is refused, naming both.
        with self.assertRaisesRegex(fleet_setup.SetupError, "draco's Heron and pavo's heron are the same"):
            fleet_setup.rename_officers([*self.rename, "--crew-names", self.CREW_NAMES.replace("Siskin", "heron")])
        # The real run renames the officers, then switches: setup runs with the new names, and the fleet installer
        # takes every ship's claude-1 under its own name, its pinned session keeping its roster of IDs.
        plans.clear()
        fleet_setup.rename_officers([*self.rename, "--crew-names", self.CREW_NAMES])
        # The switch prepares once; setup consumes that candidate without checking a second time.
        self.assertEqual([run[:2] for run in plans], [(False, True), (False, False)])
        saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
        self.assertEqual((saved["officerNames"], saved["officerRename"]["switched"]), ("plain", True))
        self.assertEqual(saved["crewIds"], {captain: {slot: slot for slot in self.SLOTS} for captain in self.CAPTAINS})
        self.assertEqual(self.crew_after_the_switch(),
                         {captain: list(zip(self.SLOTS, names, strict=True)) for captain, names in self.CREW.items()})
        self.assertEqual([row[0] for row in api.summary()["agents"]], ["atlas", "cygnus", "draco", "pavo"])

    def stuck_fleet(self):
        """The fleet as a rename-officers run with --crew-names left it before this fix: the officers renamed on
        IRC and in the API, the plain names and crew names saved, and the switch refused by the fleet installer,
        whose crew-name check then compared IDs, so that every ship's claude-1 had the same 'name'."""
        api, output, plans = self.installed_crew_fleet()

        def check_crew_names_by_id(agents):
            seen = {}
            for person in agents:
                for worker in (worker for worker in person["crew"] if worker["named"]):
                    other = seen.get(worker["id"])
                    runtime.require(other is None, f"Crew member {worker['name']} of captain {person['id']} has the "
                                    f"same name as {other}, ignoring case.")
                    seen[worker["id"]] = f"captain {person['id']}'s {worker['name']}"
        # That release checked the switch with the right rule, then installed with the one that compared IDs.
        check_switch, check_crew_names = fleet_setup.check_switch, runtime.check_crew_names

        def correct_check(*args, **kwargs):
            with patch.object(runtime, "check_crew_names", check_crew_names):
                return check_switch(*args, **kwargs)

        def old_install(path, *, result=None, **_):
            if result is not None:
                return
            cfg = runtime.validate(json.loads(path.read_text()), json.loads((path.parent / "secrets.json").read_text()),
                                   check_files=False)
            try:
                check_crew_names_by_id(cfg["members"])
            except runtime.Invalid as error:
                raise fleet_setup.SetupError(str(error)) from None

        with setup_stubs.patch_installer(fleet_setup, side_effect=old_install), \
                patch.object(fleet_setup, "check_switch", side_effect=correct_check), \
                self.assertRaisesRegex(fleet_setup.SetupError, "Crew member Osprey of captain cygnus has the same "
                                       "name as captain draco's Kestrel, ignoring case"):
            fleet_setup.rename_officers([*self.rename, "--crew-names", self.CREW_NAMES])
        saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
        self.assertEqual(saved["officerNames"], "plain")
        self.assertEqual(saved["officerRename"]["from"], {
            officer: f"example-fleet-{officer}" for officer in ["atlas", *self.CAPTAINS]})
        self.assertNotIn("switched", saved["officerRename"])
        self.assertEqual(saved["crewNames"]["cygnus"], dict(zip(self.SLOTS, self.CREW["cygnus"], strict=True)))
        self.assertEqual([row[0] for row in api.summary()["agents"]], ["atlas", "cygnus", "draco", "pavo"])
        output.clear()
        plans.clear()
        return api, output, plans

    def test_a_rename_stopped_at_the_switch_resumes_there_with_no_options(self):
        api, output, plans = self.stuck_fleet()
        writes = list(api.writes)
        # The dry run now checks the switch, and passes.
        fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS), "--dry-run"])
        self.assertIn("  Pavo: Merlin (claude-1, Claude 1); Egret (claude-2, Claude 2); Robin (codex-1, Codex 1); "
                      "Siskin (codex-2, Codex 2)", output)
        self.assertIn("dry run: the real run runs setup again with the new names", "\n".join(output))
        # The real run resumes at the switch: it renames nothing again, runs setup, and records the rename as done.
        output.clear()
        fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS)])
        self.assertIn("have their plain names on IRC and in the API, but setup has not yet finished", "\n".join(output))
        self.assertEqual([run[0] for run in plans], [True, False, False])
        self.assertEqual(api.writes, writes)
        saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
        self.assertTrue(saved["officerRename"]["switched"])
        self.assertEqual(self.crew_after_the_switch()["cygnus"], list(zip(self.SLOTS, self.CREW["cygnus"], strict=True)))
        self.assertIn("desktops: run the host installer again", "\n".join(output))

    def test_rename_proves_sudo_only_after_a_successful_switch_check(self):
        api, _, _ = self.installed_crew_fleet()
        before = inputs_snapshot(fleet_setup.INPUTS)
        writes = list(api.writes)
        with patch.object(fleet_setup, "check_switch", side_effect=fleet_setup.SetupError("plan refused")) as check, \
             patch.object(fleet_setup, "prove_sudo_inclusion", side_effect=fleet_setup.SetupError("policy refused")) as proof:
            with self.assertRaisesRegex(fleet_setup.SetupError, "plan refused"):
                fleet_setup.rename_officers(self.rename)
            proof.assert_not_called()
            check.side_effect = None
            cfg = {"engineer": {"enabled": True, "account": "example-engineer"}, "members": []}
            check.return_value = (SimpleNamespace(config=cfg), [])
            with self.assertRaisesRegex(fleet_setup.SetupError, "policy refused"):
                fleet_setup.rename_officers(self.rename)
            self.assertEqual(check.call_count, 2)
            proof.assert_called_once_with(cfg)
        self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)
        self.assertEqual(api.writes, writes)

    def test_an_ordinary_setup_run_on_a_stuck_rename_installs_the_same_and_leaves_the_rename_to_finish(self):
        api, output, plans = self.stuck_fleet()
        writes = list(api.writes)
        stuck = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
        # A plain re-run, and one that passes the crew's new names again, install what the switch installs: the
        # plain names and each crew member's new name under its installed ID. Neither renames anything, nor
        # records the rename as done, which only rename-officers checks and records.
        for extra in ([], ["--crew-names", self.CREW_NAMES]):
            with self.subTest(extra=bool(extra)):
                fleet_setup.setup(fleet_setup.parse_args(["--non-interactive", "--inputs", str(fleet_setup.INPUTS),
                                                          *extra]))
                self.assertEqual(plans[-1][0], False)
                self.assertEqual(self.crew_after_the_switch(),
                                 {captain: list(zip(self.SLOTS, names, strict=True))
                                  for captain, names in self.CREW.items()})
                saved = fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")
                self.assertEqual({key: saved[key] for key in ("officerNames", "officerRename", "crewNames", "crewIds")},
                                 {key: stuck[key] for key in ("officerNames", "officerRename", "crewNames", "crewIds")})
                self.assertEqual(api.writes, writes)
        # rename-officers then finishes it.
        fleet_setup.rename_officers(["--inputs", str(fleet_setup.INPUTS)])
        self.assertTrue(fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")["officerRename"]["switched"])

    def test_the_hosted_paths_are_the_apis_own(self):
        # The health check, the enrolment check and the REST examples in the officers' instructions name paths
        # the API serves, as its OpenAPI document lists them.
        document = json.loads((Path(fleet_setup.HERE).parents[1] / "subspace-api/openapi.json").read_text())
        for path, method in (("/health", "get"), ("/api/v1/agents/enrol", "post"),
                             ("/api/v1/agents/enrol/check", "post"), ("/api/v1/me", "get"),
                             ("/api/v1/issues", "post"), ("/api/v1/fleets/{reference}/enrolment-tokens", "post")):
            self.assertIn(method, document["paths"].get(path, {}), path)
        source = Path(fleet_setup.__file__).read_text()
        self.assertIn('f"{origin}/health"', source)
        self.assertIn('f"{origin}/api/v1/agents/enrol"', source)
        guidance = roles.REQUEST_GUIDANCE
        self.assertIn("/api/v1/me", guidance)
        self.assertIn("/api/v1/issues", guidance)

    def test_stargate_is_checked_for_subspace_agents_and_the_fleet_api_at_the_chosen_commit(self):
        source = self.root / "stargate"
        git = ["git", "-C", str(source), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"]
        subprocess.run(["git", "init", "--quiet", str(source)], check=True)
        subprocess.run([*git, "config", "uploadpack.allowAnySHA1InWant", "true"], check=True)
        (source / "README.md").write_text("Stargate\n")
        (source / "src").mkdir()
        (source / "src/main.ts").touch()
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "commit", "--quiet", "-m", "before"], check=True)
        before = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
        (source / "src/subspace").mkdir(parents=True)
        (source / runtime.SUBSPACE_AGENTS_FILE).write_text("export {};\n")
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "commit", "--quiet", "-m", "subspaceAgents"], check=True)
        after = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
        (source / "src/observability/dashboard/api/v1").mkdir(parents=True)
        (source / "src/observability/dashboard/api/v1/server.ts").write_text("export {};\n")
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "commit", "--quiet", "-m", "Fleet API"], check=True)
        api = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
        repo = f"file://{source}"
        pinned = stage_stargate(repo, api, self.root / "api-checkout")
        unsupported = stage_stargate(repo, after, self.root / "after-checkout")
        with patch.object(fleet_setup, "say"):
            self.assertFalse(runtime.stargate_features(stage_stargate(repo, before, self.root / "before-checkout").path).has("subspace_agents"))
            self.assertTrue(runtime.stargate_features(unsupported.path).has("subspace_agents"))
            pinned_features, unsupported_features = (runtime.stargate_features(source.path) for source in (pinned, unsupported))
            self.assertTrue(fleet_setup.fleet_api_choice("auto", pinned, pinned_features))
            self.assertFalse(fleet_setup.fleet_api_choice("off", pinned, pinned_features))
            self.assertFalse(fleet_setup.fleet_api_choice("auto", unsupported, unsupported_features))
            # --stargate-api on is checked against the chosen source too, before anything is planned.
            self.assertTrue(fleet_setup.fleet_api_choice("on", pinned, pinned_features))
            with self.assertRaisesRegex(fleet_setup.SetupError, "--stargate-api on, but Stargate .* has no Fleet API"):
                fleet_setup.fleet_api_choice("on", unsupported, unsupported_features)
        # A cached checkout only proves the pair whose source was verified.
        app = self.root / "app"
        cached = stargate_source.checkout_path(app, repo, api)
        subprocess.run(["git", "clone", "--quiet", str(source), str(cached)], check=True)
        (cached / stargate_source.RECEIPT).write_text(f"{repo}\n{api}\n\n")
        missing_repo = "file:///nonexistent/stargate"
        with patch.object(runtime, "APP", app):
            cached_source = stage_fixture_source(repo, api, self.root / "cache-checkout")
            self.assertTrue(fleet_setup.fleet_api_choice("on", cached_source, runtime.stargate_features(cached_source.path)))
            for ref in (api, before):
                with self.assertRaisesRegex(fleet_setup.SetupError, "Could not fetch Stargate"):
                    stage_fixture_source(missing_repo, ref, self.root / f"missing-{ref}")

    def test_the_fleet_installer_gets_an_enrolment_api_and_no_administrator_token(self):
        answers, _ = self.answers("--api-url", "https://subspace.example.com", "--irc", "remote",
                                  "--irc-host", "irc.example.com")
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate(runtime.SUBSPACE_AGENTS_COMMIT).pin(), hook={})
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None), members,
                                            answers["admin"], local_irc=False, certificates=True)
        self.assertEqual(config["api"], {"url": "https://subspace.example.com", "enrolment": True})
        self.assertNotIn("apiToken", secrets)
        cfg = validate(config, secrets, check_files=False)
        self.assertEqual((cfg["api"]["origin"], cfg["api"]["enrolment"], cfg["token"]),
                         ("https://subspace.example.com", True, ""))
        values = fleet_setup.summary(answers, members, False, installed_fleet())
        self.assertEqual((values["SUBSPACE_API"], values["SUBSPACE_HOSTED_API"]), ("0", "https://subspace.example.com"))
        self.assertNotIn("SUBSPACE_HOSTED_API",
                         fleet_setup.summary(self.answers()[0], members, False, installed_fleet()))

    def test_the_host_installers_copy_the_token_for_the_run_only(self):
        # Without an SSH harness, check the text: the token file goes with the operator's password files, which
        # reach the private upload before the receiver runs and are removed however the run ends. --api-url excludes
        # --api-target and --database-url-file before anything is copied.
        root = Path(fleet_setup.HERE).parents[1]
        shell, powershell = (root / "install.sh").read_text(), (root / "install.ps1").read_text()
        operators = ('upload_input irc-operator-password-file', "Send-UploadInput $Upload 'irc-operator-password-file'")
        tokens = ('upload_input api-enrolment-token-file "$api_enrolment_token_file"',
                  "Send-UploadInput $Upload 'api-enrolment-token-file' $ApiEnrolmentTokenFile")
        self.assertIn("agent-skills\n", (root / "subspace-installer/host-payload/roots").read_text())
        for text, check, first_copy, operator, token in (
                (shell, "--api-url|--api-url=*) hosted=true", "upload_input database-url-file", operators[0],
                 tokens[0]),
                (powershell, "if ($hosted) {\n        if ($ApiTarget)", "Send-UploadInput $Upload 'database-url-file'",
                 operators[1], tokens[1])):
            self.assertLess(text.index(check), text.index(first_copy))
            self.assertEqual(text.count(token), 1)
            self.assertLess(text.index(operator), text.index(token))

    def test_a_refused_switch_leaves_the_fleet_as_it_was(self):
        # An installed fleet whose API runs here, with an existing PostgreSQL, tries to switch and is refused.
        saved = {"api": True, "slug": "example-fleet", "name": "Example Fleet", "databaseUrlFile": "/root/fleet/db"}
        fleet_setup.write_json(fleet_setup.INPUTS / "answers.json", saved)
        (fleet_setup.INPUTS / "api.env").write_text("DATABASE_URL='postgresql://example'\n")
        before = {path.name: path.read_bytes() for path in fleet_setup.INPUTS.iterdir() if path.is_file()}
        argv = ["--non-interactive", "--operator", "operator", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40, "--api-url",
                "https://subspace.example.com", "--switch-to-hosted-api", "--api-enrolment-token-file",
                str(self.token_file)]
        for failing in ("capabilities", "hosted_checks"):
            with self.subTest(failing), patch.object(fleet_setup.pwd, "getpwnam"), \
                    setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(runtime, "require_stargate_capabilities", side_effect=runtime.Invalid("refused")
                                 if failing == "capabilities" else None), \
                    patch.object(fleet_setup, "hosted_checks", side_effect=fleet_setup.SetupError("refused")
                                 if failing == "hosted_checks" else None), \
                    setup_stubs.patch_installer(fleet_setup, side_effect=plan_only) as installer, patch.object(fleet_setup, "say"), \
                    self.assertRaises(fleet_setup.SetupError):
                fleet_setup.setup(fleet_setup.parse_args(argv))
            self.assertTrue(all(call.kwargs.get("dry_run") or call.kwargs.get("prepare")
                                for call in installer.call_args_list))
            self.assertEqual({path.name: path.read_bytes() for path in fleet_setup.INPUTS.iterdir() if path.is_file()},
                             before)
            self.assertFalse((fleet_setup.INPUTS / "fleet.secrets").exists())

    def test_a_saved_api_target_gives_way_to_a_hosted_api(self):
        # A fleet once set up with --api-target keeps that in its host state; --api-url sets it aside instead of
        # refusing, and a successful real run forgets it, after the dry-run branch has returned.
        root = Path(fleet_setup.HERE).parents[1]
        shell, powershell = (root / "install.sh").read_text(), (root / "install.ps1").read_text()
        for text, skip, notice, forget, dry in (
                (shell, 'if "$hosted"; then lock_routed_targets installing; else lock_routed_targets saved-api installing; fi',
                 'note "Leaving out the saved --api-target', 'if "$hosted"; then rm -f "$state/api-target"; fi',
                 'say "Dry run complete.'),
                (powershell, 'Invoke-RoutedLocked $true (-not $hosted)',
                 'Write-Host "    Leaving out the saved --api-target',
                 "if ($Hosted) { Remove-Item -Force -ErrorAction SilentlyContinue $apiFile }",
                 "Say 'Dry run complete.")):
            self.assertIn(skip, text)
            self.assertIn(notice, text)
            self.assertLess(text.index(dry), text.index(forget))
        # The explicit option with --api-url is still refused.
        self.assertIn('[ -z "$api_target" ] || die "--api-url names the fleet\'s API, so --api-target does not apply."',
                      shell)

    def test_shared_api_target_checks_the_vms_own_saved_settings(self):
        root = Path(fleet_setup.HERE).parents[1]
        self.assertIn("passthrough+=(--shared-api-target)", (root / "install.sh").read_text())
        self.assertIn("$Passthrough.Add('--shared-api-target')", (root / "install.ps1").read_text())
        base = ["--name", "Example Fleet", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                "--non-interactive", "--shared-api-target"]
        remote = {"irc": "remote", "ircHost": "irc.example.com"}
        for flags, saved in ((["--irc", "remote", "--irc-host", "irc.example.com"], {}), ([], remote)):
            answers = fleet_setup.gather(fleet_setup.parse_args(base + flags), saved)
            self.assertFalse(answers["api"])
            self.assertEqual(answers["ircHost"], "irc.example.com")

        for flags, saved in (
                ([], {"irc": "local", "ircHost": "irc.example.com"}),
                (["--irc", "remote"], {"irc": "local"}),
                (["--irc", "local"], remote),
                *[([], {**remote, "ircHost": host}) for host in
                  ("127.0.0.9", "127.1", "localhost.", "::ffff:127.0.0.1")]):
            with self.subTest(flags=flags, saved=saved), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "--api-target needs remote IRC"):
                fleet_setup.gather(fleet_setup.parse_args(base + flags), saved)
        with self.assertRaisesRegex(fleet_setup.SetupError, "explicit or saved hosted API"):
            fleet_setup.gather(fleet_setup.parse_args(base), {**remote, "apiUrl": "https://api.example.com"})

    def test_a_switch_without_a_token_changes_nothing(self):
        # A fleet whose API runs here, installed (so the fleet installer's extra-secrets.json exists), switches
        # without --api-enrolment-token-file: refused before setup saves anything.
        saved = {"api": True, "slug": "example-fleet", "name": "Example Fleet"}
        fleet_setup.write_json(fleet_setup.INPUTS / "answers.json", saved)
        (fleet_setup.INPUTS / "api.env").write_text("POSTGRES_PASSWORD=example\n")
        fleet_setup.FLEET_ETC.mkdir()
        (fleet_setup.FLEET_ETC / "extra-secrets.json").write_text('{"tokens": {}, "cloud": {}}')
        before = {path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}
        argv = ["--non-interactive", "--operator", "operator", "--rear-admiral", "Atlas", "--captains", "Ouzel",
                "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40, "--api-url",
                "https://subspace.example.com", "--switch-to-hosted-api"]
        for dry in ([], ["--dry-run"]):
            with self.subTest(dry=bool(dry)), patch.object(fleet_setup.pwd, "getpwnam"), \
                    setup_stubs.effective_uid(fleet_setup, 0), \
                    patch.object(fleet_setup, "hosted_checks") as checks, \
                    setup_stubs.patch_installer(fleet_setup) as installer, patch.object(fleet_setup, "say"), \
                    self.assertRaisesRegex(fleet_setup.SetupError, "a switch to it, need the fleet's enrolment token"):
                fleet_setup.setup(fleet_setup.parse_args(argv + dry))
            checks.assert_not_called()
            installer.assert_not_called()
            self.assertEqual({path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}, before)

    def test_the_host_scripts_take_api_url_with_an_equals_sign(self):
        root = Path(fleet_setup.HERE).parents[1]
        self.assertIn("--api-url|--api-url=*) hosted=true ;;", (root / "install.sh").read_text())
        self.assertIn("$_ -ceq '--api-url' -or $_ -clike '--api-url=*'", (root / "install.ps1").read_text())

    def test_a_dry_run_on_the_pinned_release_stops_before_anything_else(self):
        argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral", "Atlas",
                "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                "--api-url", "https://subspace.example.com", "--api-enrolment-token-file", str(self.token_file),
                "--dry-run"]
        with patch.object(fleet_setup.pwd, "getpwnam"), patch.object(runtime, "require_stargate_capabilities",
                side_effect=lambda cfg, source: require_feature(cfg, source, "subspace_agents")), \
                patch.object(fleet_setup, "hosted_checks"), patch.object(fleet_setup, "hosted_name_problems", return_value=[]), \
                patch.object(fleet_setup, "irc_name_problems", return_value=[]), \
                setup_stubs.patch_installer(fleet_setup, side_effect=plan_only) as installer, patch.object(fleet_setup, "say"), \
                self.assertRaisesRegex(fleet_setup.SetupError, "needs a Stargate with its subspaceAgents section"):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        self.assertTrue(installer.call_args.kwargs["dry_run"])
        written = []

        def installer(path, *, secrets_dir=None, **_):
            written.append((json.loads(path.read_text()), sorted(p.name for p in Path(secrets_dir).iterdir())))
            plan_only(path, **_)

        with patch.object(fleet_setup.pwd, "getpwnam"), \
                patch.object(fleet_setup, "hosted_checks") as checks, patch.object(fleet_setup, "say"), \
                setup_stubs.patch_installer(fleet_setup, side_effect=installer):
            fleet_setup.setup(fleet_setup.parse_args(argv))
        checks.assert_called_once()
        self.assertEqual(checks.call_args.args[1], HostedApi.token)
        config, secrets = written[0]
        self.assertEqual(config["api"], {"url": "https://subspace.example.com", "enrolment": True})
        self.assertIn(runtime.ENROLMENT_TOKEN, secrets)
        # The dry run left nothing on the VM: the token went only to its private copy.
        self.assertFalse((fleet_setup.INPUTS / "fleet.secrets").exists())


    FEATURES = frozenset({"channel_status", "independent_status_fleet"})

    def briefing_openapi(self):
        spec = json.loads((Path(__file__).resolve().parents[2] / "subspace-api/openapi.json").read_text())
        route = "/api/v1/fleets/{fleetId}/channel-status/reconcile"
        return {"paths": {route: spec["paths"][route]}}

    def test_hosted_api_checks_for_signed_briefing_schema(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), HostedApi)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        probe = {"apiUrl": f"http://127.0.0.1:{server.server_port}"}
        fleet_setup.hosted_checks(probe, None)
        self.assertIs(probe["channelStatusSupported"], False)
        legacy = {"requestBody": {"content": {"application/json": {"schema": {"properties": {
            "intervalMinutes": {"type": "integer"}, "refresh": {"type": "boolean"},
        }}}}}}
        with patch.object(HostedApi, "channel_status", legacy):
            fleet_setup.hosted_checks(probe, None)
        self.assertIs(probe["channelStatusSupported"], False)
        [operation] = self.briefing_openapi()["paths"].values()
        post = operation["post"]
        with patch.object(HostedApi, "channel_status", post):
            fleet_setup.hosted_checks(probe, None)
        self.assertIs(probe["channelStatusSupported"], True)

    def hosted_plan(self, *flags, supported=True, enabled=FEATURES):
        answers, _ = self.answers("--api-url", "https://subspace.example.com", *flags)
        answers["channelStatusSupported"] = supported
        with patch.object(fleet_setup.pwd, "getpwnam"):
            rear, captains = fleet_setup.check_answers(answers)
        members = fleet_setup.roster(answers, rear, captains)
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), hook={})
        features = runtime.StargateFeatures(self.root, enabled, frozenset(), {}, runtime.APP / "bin/bun",
                                            frozenset(runtime.STARGATE_FEATURES))
        fleet_setup.configure_hosted_channel_status(answers, config, features)
        return config

    def save_fleet(self, config):
        fleet_setup.write_json(fleet_setup.INPUTS / "fleet.json", config)

    def test_rechecks_automatic_status_and_uses_the_signed_fleet_without_an_override(self):
        self.assertNotIn("channelStatus", self.hosted_plan(supported=False)["api"])
        self.assertNotIn("channelStatus", self.hosted_plan(enabled=frozenset({"channel_status"}))["api"])
        config = self.hosted_plan()
        automatic = {"automatic": True, "fleet": None}
        self.assertEqual(config["api"]["channelStatus"], automatic)
        settings = runtime.fleet_sections.api_config(config["api"])
        self.assertEqual(runtime.bind_channel_status(settings, {}, "local-slug"), {"intervalMinutes": 240})
        self.save_fleet(config)
        paused = self.hosted_plan(supported=False)
        self.assertEqual(paused["api"]["channelStatus"], {**automatic, "enabled": False})
        self.assertEqual(self.hosted_plan(enabled=frozenset())["api"]["channelStatus"], paused["api"]["channelStatus"])
        self.save_fleet(paused)
        self.assertEqual(self.hosted_plan()["api"]["channelStatus"], automatic)
        config["harness"] = {"type": "claude-sdk"}
        self.save_fleet(config)
        self.assertEqual(self.hosted_plan()["api"]["channelStatus"], paused["api"]["channelStatus"])

    def test_opt_out_and_reenable_keep_fleet_identity_and_interval(self):
        settings = {"fleet": "registered-fleet", "intervalMinutes": 90}
        self.save_fleet({"api": {"enrolment": True, "channelStatus": settings}})
        with self.assertRaisesRegex(fleet_setup.SetupError, "must advertise signed channel status reconciliation"):
            self.hosted_plan(supported=False)
        paused = self.hosted_plan("--no-channel-status")
        self.assertNotEqual(paused["slug"], settings["fleet"])
        self.assertEqual(paused["api"]["channelStatus"], {**settings, "automatic": False, "enabled": False})
        parsed = runtime.fleet_sections.api_config(paused["api"])
        self.assertIs(parsed["channelStatus"], False)
        self.assertEqual(runtime.registered_fleet({**paused, "api": parsed, "agentDispatch": {"enabled": True}}),
                         "registered-fleet")
        self.save_fleet(paused)
        self.assertEqual(self.hosted_plan()["api"]["channelStatus"], paused["api"]["channelStatus"])
        self.assertEqual(self.hosted_plan("--channel-status")["api"]["channelStatus"], settings)
        with self.assertRaisesRegex(fleet_setup.SetupError, "compatible Stargate pin"):
            self.hosted_plan("--channel-status", enabled=frozenset())

    def test_compatible_dispatch_binding_does_not_need_independent_fleet_support(self):
        self.save_fleet({"agentDispatch": {"enabled": True, "fleet": "registered-fleet"}})
        supported = frozenset({"channel_status"})
        config = self.hosted_plan("--agent-dispatch", enabled=supported)
        self.assertEqual(config["api"]["channelStatus"], {"automatic": True, "fleet": None})
        parsed = runtime.fleet_sections.api_config(config["api"])
        self.assertEqual(runtime.bind_channel_status(parsed, config["agentDispatch"], config["slug"])["fleet"],
                         "registered-fleet")
        config = self.hosted_plan("--agent-dispatch", "--channel-status", enabled=supported)
        self.assertEqual(config["api"]["channelStatus"], {"fleet": None})
        parsed = runtime.fleet_sections.api_config(config["api"])
        self.assertEqual(runtime.bind_channel_status(parsed, config["agentDispatch"], config["slug"])["fleet"],
                         "registered-fleet")

    def test_uuid_override_needs_a_worker_that_accepts_signed_fleet_ids(self):
        fleet = "ABCDEF01-1234-4567-8ABC-0123456789AB"
        self.save_fleet({"api": {"enrolment": True, "channelStatus": {"fleet": fleet}}})
        with self.assertRaisesRegex(fleet_setup.SetupError, "compatible Stargate pin"):
            self.hosted_plan()
        config = self.hosted_plan(enabled=self.FEATURES | {"channel_status_uuid"})
        api = runtime.fleet_sections.api_config(config["api"])
        self.assertEqual(runtime.bind_channel_status(api, {}, "local-slug")["fleet"], fleet.lower())

        self.save_fleet({"agentDispatch": {"enabled": True, "fleet": fleet}})
        with self.assertRaisesRegex(fleet_setup.SetupError, "compatible Stargate pin"):
            self.hosted_plan("--agent-dispatch", "--channel-status")
        config = self.hosted_plan("--agent-dispatch", "--channel-status", enabled=self.FEATURES | {"channel_status_uuid"})
        api = runtime.fleet_sections.api_config(config["api"])
        self.assertEqual(runtime.bind_channel_status(api, config["agentDispatch"], "local-slug")["fleet"], fleet.lower())

    def test_first_explicit_enable_uses_signed_assignment_even_after_initial_opt_out(self):
        for previous in (None, self.hosted_plan("--no-channel-status")):
            with self.subTest(initial_opt_out=previous is not None):
                if previous is not None:
                    self.assertIs(previous["api"]["channelStatus"], False)
                    self.save_fleet(previous)
                enabled = self.hosted_plan("--channel-status")
                parsed = runtime.fleet_sections.api_config(enabled["api"])
                self.assertEqual(runtime.bind_channel_status(parsed, {}, "local-slug"), {"intervalMinutes": 240})

    def test_explicit_reenable_keeps_the_signed_binding_and_rejects_an_unsupported_api(self):
        # A previously automatic fleet can have a local slug unlike the officer's signed assignment.
        self.save_fleet({"api": {"enrolment": True, "channelStatus": {"automatic": True}}})
        paused = self.hosted_plan("--no-channel-status")
        self.assertEqual(paused["api"]["channelStatus"], {"automatic": False, "enabled": False, "fleet": None})
        self.save_fleet(paused)
        with self.assertRaisesRegex(fleet_setup.SetupError, "must advertise signed channel status reconciliation"):
            self.hosted_plan("--channel-status", supported=False)
        enabled = self.hosted_plan("--channel-status")
        self.assertEqual(enabled["api"]["channelStatus"], {"fleet": None})
        parsed = runtime.fleet_sections.api_config(enabled["api"])
        self.assertEqual(runtime.bind_channel_status(parsed, {}, "local-slug"), {"intervalMinutes": 240})

    def test_rename_probes_hosted_capabilities_before_preparing_both_saved_modes(self):
        origin = "https://subspace.example.com"
        answers, _ = self.answers("--api-url", origin)
        spec = self.briefing_openapi()

        def open_api(request, *, timeout):
            payload = {f"{origin}/health": {"status": "ok"}, f"{origin}/openapi.json": spec}[request.full_url]
            return io.BytesIO(json.dumps(payload).encode())

        def prepare(switch, members, *, real, scratch, renaming):
            self.assertTrue(renaming)
            self.assertIs(switch["channelStatusSupported"], True)
            config = fleet_setup.fleet_config(switch, members, "a" * 40, public_stargate().pin(), hook={})
            features = runtime.StargateFeatures(self.root, self.FEATURES, frozenset(), {}, runtime.APP / "bin/bun",
                                                frozenset(runtime.STARGATE_FEATURES))
            fleet_setup.configure_hosted_channel_status(switch, config, features)
            return SimpleNamespace(plan=SimpleNamespace(crew=[]), config=config)

        for saved in ({"automatic": True, "fleet": None}, {"fleet": "registered-fleet", "intervalMinutes": 90}):
            self.save_fleet({"api": {"enrolment": True, "channelStatus": saved}})
            before = inputs_snapshot(fleet_setup.INPUTS)
            with self.subTest(saved=saved), patch.object(fleet_setup.pwd, "getpwnam"), \
                    patch.object(fleet_setup, "update_toolchains"), patch.object(fleet_setup, "select", side_effect=prepare), \
                    patch.object(fleet_setup, "build_opener", return_value=SimpleNamespace(open=open_api)):
                prepared, _ = fleet_setup.check_switch(answers, None, dry_run=True)
                self.assertEqual(prepared.config["api"]["channelStatus"], saved)
            self.assertEqual(inputs_snapshot(fleet_setup.INPUTS), before)


class FirstFleetTests(setup_stubs.OfflineStargateTest):
    """What the first real fleet install found: the Fleet API, the fleet's record, IRC wording and stdin."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        fleet_setup.INPUTS = self.root / "inputs"
        fleet_setup.INPUTS.mkdir(mode=0o700)

    def checkout(self, relative):
        source = self.root / "stargate"
        (source / relative).parent.mkdir(parents=True, exist_ok=True)
        (source / relative).write_text("export {};\n")
        return source

    def test_the_installed_stargate_is_the_checkout_whose_main_the_gateway_runs(self):
        etc = self.root / "etc"
        etc.mkdir(exist_ok=True)
        checkout = stargate_generation("a" * 40, runtime.STARGATE_REPO)
        with patch.object(fleet_setup, "FLEET_ETC", etc), patch.object(runtime, "applied_stargate", return_value=checkout):
            self.assertEqual(fleet_setup.installed_features().path, checkout)

    def test_the_fleet_api_is_found_where_each_supported_stargate_keeps_it(self):
        # v0.40 to v0.43 keep it in src/api/v1; v0.44, v0.45 and commit 5630a5c in src/observability/dashboard/api/v1.
        for relative in ("src/api/v1/server.ts", "src/observability/dashboard/api/v1/server.ts",
                         "src/somewhere/else/api/v1/server.ts"):
            with self.subTest(relative):
                source = self.checkout(relative)
                self.assertTrue(runtime.stargate_features(source).has("fleet_api"))
                shutil.rmtree(source)
        self.assertFalse(runtime.stargate_features(self.checkout("src/main.ts")).has("fleet_api"))

    def test_the_fleet_record_names_the_vm_and_its_fleet_api(self):
        args = fleet_setup.parse_args(["--non-interactive", "--operator", "operator", "--name", "Example Fleet",
                                       "--rear-admiral", "Atlas", "--captains", "Ouzel", "--vm-host", "10.0.0.5"])
        with patch.object(fleet_setup.pwd, "getpwnam"):
            answers = fleet_setup.gather(args, {})
        self.assertEqual(answers["vmHost"], "10.0.0.5")
        with patch.object(fleet_setup.pwd, "getpwnam"):
            kept = fleet_setup.gather(fleet_setup.parse_args(["--non-interactive", "--operator", "operator"]), answers)
            self.assertEqual(kept["vmHost"], "10.0.0.5")
            cleared = fleet_setup.gather(fleet_setup.parse_args(["--non-interactive", "--operator", "operator",
                                                                 "--vm-host", ""]), answers)
            self.assertNotIn("vmHost", cleared)
            with self.assertRaisesRegex(fleet_setup.SetupError, "--vm-host must be a DNS name"):
                fleet_setup.gather(fleet_setup.parse_args(["--non-interactive", "--operator", "operator",
                                                           "--vm-host", "user@host"]), answers)
        members = fleet_setup.roster(answers, "atlas", ["ouzel"])
        api_block = {"url": "http://127.0.0.1:3000", "initiatives": [], "vmHost": answers["vmHost"]}
        config = fleet_setup.fleet_config(answers, members, "a" * 40, public_stargate().pin(), api_block, stargate_api=True, hook={})
        secrets = fleet_setup.fleet_secrets(fleet_setup.Secrets(answers["slug"], None), members,
                                            answers["admin"], "header.payload.signature", certificates=True)
        fields = runtime.fleet_records.fleet_fields(validate(config, secrets, check_files=False))
        self.assertEqual((fields["vmHost"], fields["fleetApiUrl"]), ("10.0.0.5", "http://127.0.0.1:8484"))
        # The host installers pass the --remote host to setup.
        root = Path(fleet_setup.HERE).parents[1]
        self.assertIn('if [ "$KIND" = ssh ]; then passthrough+=(--vm-host "${HOST#*@}"); fi',
                      (root / "install.sh").read_text())
        self.assertIn("$Passthrough.AddRange([string[]]@('--vm-host', ($targetEnv.HOST -split '@', 2)[-1]))",
                      (root / "install.ps1").read_text())

    def test_a_certificate_fleet_is_not_told_to_copy_a_password_bundle(self):
        answers = {"ircAuth": "certificate", "ircHost": "irc.example.com"}
        line = fleet_setup.remote_irc_next_step(answers, None)
        self.assertNotIn("irc-bundle.json", line)
        self.assertIn("/NS lines printed above", line)
        self.assertIn("registered and checked", fleet_setup.remote_irc_next_step(answers, ("ircop", "x", None)))
        self.assertIn("irc-bundle.json", fleet_setup.remote_irc_next_step({"ircAuth": "password"}, None))

    def test_setup_ends_with_a_reminder_to_check_a_shared_servers_history(self):
        values = {"SUBSPACE_CHANNELS": "#starbase #command #ship", "SUBSPACE_FLEET_NAME": "Example Fleet",
                  "SUBSPACE_FLEET_SLUG": "example-fleet", "SUBSPACE_PORTS": ""}
        for server, reminded in (({"irc": "remote", "ircHost": "irc.example.com", "ircAuth": "certificate"}, True),
                                 ({"irc": "local"}, False)):
            answers = {"api": False, "toolchains": "confirmed", "lockdown": False, "operator": "operator",
                       "agentDispatch": False, **server}
            with self.subTest(server["irc"]), patch.object(fleet_setup, "api_down"), \
                    patch.object(fleet_setup, "ownership_check"), patch.object(fleet_setup, "run"), \
                    patch.object(fleet_setup, "summary", return_value=values), patch.object(fleet_setup, "say") as say:
                fleet_setup.finish_setup(fleet_setup.Applied(
                    fleet_setup.parse_args([]), answers, [], {}, None, None, None, "", False, {}, Mock()))
            said = "\n".join(call.args[0] for call in say.call_args_list)
            self.assertEqual("check that irc.example.com saves every channel's history" in said, reminded)

    def test_docker_compose_never_reads_setups_standard_input(self):
        with patch.object(fleet_setup.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "x.y.z")) \
                as ran:
            fleet_setup.compose("exec", "-T", "api", "bun", "run", "auth:dev", capture=True)
            self.assertIs(ran.call_args.kwargs["stdin"], subprocess.DEVNULL)
            fleet_setup.compose("exec", "-T", "api", "psql", input_text="SELECT 1;")
            self.assertIsNone(ran.call_args.kwargs["stdin"])
            self.assertEqual(ran.call_args.kwargs["input"], "SELECT 1;")
            fleet_setup.run("true")
            self.assertIsNone(ran.call_args.kwargs["stdin"])
        # As 'subspace-setup token' runs it: a script piped after it over SSH stays unread.
        script = self.root / "rest.sh"
        script.write_text("echo rest\n")
        fake = self.root / "docker"
        fake.write_text("#!/bin/sh\ncat > /dev/null; echo header.payload.signature\n")
        fake.chmod(0o755)
        with open(script) as stdin, patch.dict(os.environ, {"PATH": f"{self.root}:{os.environ['PATH']}"}):
            saved = os.dup(0)
            os.dup2(stdin.fileno(), 0)
            try:
                fleet_setup.compose("exec", "-T", "api", "bun", "run", "auth:dev", capture=True)
                self.assertEqual(sys.stdin.read(), "echo rest\n")
            finally:
                os.dup2(saved, 0)
                os.close(saved)


PAIRED_CHOICE = "fleet.example.com,eth0,10.20.1.4,10.21.0.0/24"
RENAMED_CHOICE = "fleet2.example.com,eth0,10.20.1.4,10.21.0.0/24"
GRANT = "senr1." + "G" * 64
INVITE = "spair1." + "I" * 64
INITIATIVE = "00000000-0000-4000-8000-0000000000b1"
MISTYPED = "00000000-0000-4000-8000-00000000dead"
API_SOURCE = Path(__file__).resolve().parents[2] / "subspace-api"
PAIRED_IRC = {"host": "fleet.example.com", "port": 6697, "tls": True}
# Given {spec, env} on standard input: checks env, the api.env setup renders, with the API's own provisioning
# configuration on a throwaway SQLite database (argv[2]), then provisions spec there as auth:provision-fleet does as
# root, and prints its result with the grant cut short.
PROVISION_PROBE = """
import { Effect, Schema } from "effect";
import { runCommand } from "API/src/db/command";
import { migrateSqlite } from "API/src/db/sqlite-migrations";
import { FleetProvisionSpec, provisionFleet, provisioningConfiguration } from "API/src/provisioning";
const { spec, env } = JSON.parse(await Bun.stdin.text());
const path = process.argv[2];
const configuration = provisioningConfiguration({ ...env, DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: path });
await Effect.runPromise(migrateSqlite(path, "API/drizzle-sqlite"));
const decoded = Schema.decodeUnknownSync(FleetProvisionSpec, { onExcessProperty: "error" })(spec);
const result = await runCommand(provisionFleet(decoded, configuration.reserved), configuration.database);
console.log(JSON.stringify({ ...result, grant: { ...result.grant, token: result.grant.token.slice(0, 6) } }));
"""


def bun_probe(test, source, stdin, *args):
    with tempfile.TemporaryDirectory() as folder:
        probe = Path(folder) / "probe.ts"
        probe.write_text(source.replace("API/", f"{API_SOURCE}/"))
        result = subprocess.run(["bun", "run", str(probe), *(arg.replace("FOLDER", folder) for arg in args)],
                                input=json.dumps(stdin), capture_output=True, text=True, cwd=API_SOURCE, timeout=120)
    test.assertEqual(result.returncode, 0, result.stderr[-2000:])
    return json.loads(result.stdout.splitlines()[-1])


BUN = unittest.skipUnless(shutil.which("bun") and (API_SOURCE / "node_modules/effect").is_dir(),
                          "needs Bun and the API's installed packages")


class Terminal(io.StringIO):
    def isatty(self):
        return True


class PairingSetupTests(setup_stubs.OfflineStargateTest):
    """A new fleet on a private network, set up for workstation pairing: no development sign-in, officers with
    signed access, the fleet provisioned as root with auth:provision-fleet and the owner's first invite printed
    once, to a terminal."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        fleet_setup.INPUTS = Path(self.directory.name) / "inputs"
        fleet_setup.INPUTS.mkdir(mode=0o700)
        self.argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral",
                     "Atlas", "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                     "--irc-auth", "password", "--no-agent-dispatch", "--admin-email", "aubrey@example.com"]

    def gather(self, *extra, saved=None, argv=None):
        with patch.object(fleet_setup.pwd, "getpwnam"):
            return fleet_setup.gather(fleet_setup.parse_args([*(argv or self.argv), *extra]), saved or {})

    def api_env(self, text):
        (fleet_setup.INPUTS / "api.env").write_text(text)

    def saved(self):
        return fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")

    def test_only_a_new_fleet_on_a_private_network_without_a_chosen_sign_in_is_paired(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        self.assertEqual(answers["signIn"], "pairing")
        mode = fleet_setup.api_mode(answers)
        self.assertEqual((mode.registration, mode.signed, mode.listener), ("root", True, False))
        self.assertEqual({key: mode.environment.get(key) for key in (
            "AUTH_PROVIDERS", "ENABLE_DEV_AUTH", "NODE_ENV", "DEVICE_TOKEN_AUDIENCE", "AGENT_TOKEN_AUDIENCE",
            "AGENT_PORT")}, {"AUTH_PROVIDERS": "pairing", "ENABLE_DEV_AUTH": "false", "NODE_ENV": "production",
                             "DEVICE_TOKEN_AUDIENCE": "https://fleet.example.com",
                             "AGENT_TOKEN_AUDIENCE": "http://127.0.0.1:3000", "AGENT_PORT": ""})
        self.assertEqual(fleet_setup.planned_api_block(answers, mode),
                         {"url": "http://127.0.0.1:3000", "initiatives": [], "enrolment": True})
        hook = fleet_setup.planned_irc_hook(answers, mode)
        self.assertEqual((hook["IRC_AUTH_ORGANISATION"], hook["IRC_AUTH_SERVERS"]),
                         ("pairing:local", "127.0.0.1:6667,127.0.0.1:6697,fleet.example.com:6697"))
        # A rerun keeps the record; one with --agent-listener is refused, as production sign-in has none.
        rerun = self.gather(saved=answers)
        self.assertEqual(rerun["signIn"], "pairing")
        with self.assertRaisesRegex(fleet_setup.SetupError, "--agent-listener requires development sign-in"):
            fleet_setup.api_mode({**rerun, "agentListener": True})
        # An api.env without AUTH_PROVIDERS chooses no sign-in: its other settings stay the operator's.
        self.api_env("SENTRY_DSN=https://key@sentry.example.com/1\n")
        answers = self.gather("--private-network", PAIRED_CHOICE)
        self.assertEqual(answers["signIn"], "pairing")
        self.assertEqual(fleet_setup.api_mode(answers).environment["SENTRY_DSN"], "https://key@sentry.example.com/1")

    def test_other_fleets_keep_their_sign_in(self):
        development = {"AUTH_PROVIDERS": "dev", "ENABLE_DEV_AUTH": "true", "NODE_ENV": "development"}
        # Without a private network, development sign-in, as before.
        answers = self.gather()
        self.assertNotIn("signIn", answers)
        mode = fleet_setup.api_mode(answers)
        self.assertEqual(mode.registration, "development")
        self.assertEqual({key: mode.environment[key] for key in development}, development)
        self.assertEqual(fleet_setup.planned_irc_hook(answers, mode)["IRC_AUTH_ORGANISATION"], "dev:local")
        self.assertIsNone(fleet_setup.paired_irc_address({**answers, "privateNetwork": PAIRED_CHOICE}))
        # An existing fleet that adds a private network: no record, nothing changes.
        rerun = self.gather("--private-network", PAIRED_CHOICE, saved=answers)
        self.assertNotIn("signIn", rerun)
        # A new fleet whose api.env names its own sign-in, pairing included, keeps exactly today's behaviour.
        for providers in ("workos", "workos,pairing", "pairing"):
            with self.subTest(providers=providers):
                self.api_env(f"AUTH_PROVIDERS={providers}\nENABLE_DEV_AUTH=false\nNODE_ENV=production\n"
                             "WORKOS_CLIENT_ID=client_EXAMPLE\nAGENT_TOKEN_AUDIENCE=https://fleet.example.com\n")
                answers = self.gather("--private-network", PAIRED_CHOICE)
                self.assertNotIn("signIn", answers)
                mode = fleet_setup.api_mode(answers)
                self.assertEqual((mode.registration, mode.signed), ("operator", False))
                self.assertEqual(mode.environment["AGENT_TOKEN_AUDIENCE"], "https://fleet.example.com")
                self.assertNotIn("DEVICE_TOKEN_AUDIENCE", mode.environment)
                self.assertIsNone(fleet_setup.planned_api_block(answers, mode))
                self.assertEqual(fleet_setup.planned_irc_hook(answers, mode), {})
        # A paired fleet whose api.env later names another provider too is no longer setup's to provision.
        self.api_env("AUTH_PROVIDERS=pairing,workos\nENABLE_DEV_AUTH=false\nNODE_ENV=production\n"
                     "WORKOS_CLIENT_ID=client_EXAMPLE\n")
        self.assertEqual(fleet_setup.api_mode({**rerun, "signIn": "pairing"}).registration, "operator")

    def test_an_existing_postgresql_is_not_paired_and_says_why(self):
        network = fleet_setup.private_network.Network.parse(PAIRED_CHOICE)
        self.assertFalse(fleet_setup.pairing_setup.chosen({"api": True}, network, {}, True))
        self.assertTrue(fleet_setup.pairing_setup.chosen({"api": True}, network, {}, False))
        url = fleet_setup.INPUTS.parent / "database-url"
        url.write_text("postgresql://subspace@db.example.com/subspace\n")
        answers = {"api": True, "irc": "local", "lockdown": True, "agentDispatch": False, "allowPorts": [],
                   "organisation": "local", "databaseUrlFile": str(url), "privateNetwork": PAIRED_CHOICE}
        with patch.object(fleet_setup.private_network.IngressPlan, "prepare") as prepare, \
                self.assertRaisesRegex(fleet_setup.SetupError, "adds no organisation or person to an existing"):
            fleet_setup.planned_private_ingress(network, answers)
        prepare.assert_not_called()

    def test_a_paired_fleets_owner_is_asked_for_and_fixed_once_provisioned(self):
        argv = [arg for arg in self.argv if arg not in ("--admin-email", "aubrey@example.com")]
        with self.assertRaisesRegex(fleet_setup.SetupError, "pass --admin-email with the owner's own address"):
            self.gather("--private-network", PAIRED_CHOICE, argv=argv)
        # Without a private network the placeholder is development sign-in's, as before.
        self.assertEqual(self.gather(argv=argv)["adminEmail"], "developer@example.com")
        self.assertEqual(self.gather("--private-network", PAIRED_CHOICE)["adminName"], "aubrey")
        named = self.gather("--private-network", PAIRED_CHOICE, "--admin-name", "Aubrey Example")
        self.assertEqual(fleet_setup.pairing_setup.owner(named), {"name": "Aubrey Example",
                                                                 "email": "aubrey@example.com"})
        for name in (" Aubrey", "A\tB", "x" * 121):
            with self.subTest(name=name), self.assertRaisesRegex(fleet_setup.SetupError, "--admin-name must be"):
                self.gather("--private-network", PAIRED_CHOICE, "--admin-name", name)
        with self.assertRaisesRegex(fleet_setup.SetupError, "--admin-name names the owner of a fleet set up"):
            self.gather("--admin-name", "Aubrey Example")
        # Reruns keep the owner, and accept the same flags.
        self.assertEqual(self.gather(saved=named)["adminName"], "Aubrey Example")
        self.assertEqual(self.gather("--admin-name", "Aubrey Example", saved=named)["adminName"], "Aubrey Example")
        # Until a run has provisioned the fleet, its owner and organisation can be corrected, though never to the
        # placeholder.
        corrected = self.gather("--admin-email", "aubrey@example.org", "--organisation", "acme",
                                "--admin-name", "Aubrey Ex", saved=named)
        self.assertEqual((fleet_setup.pairing_setup.owner(corrected), corrected["organisation"]),
                         ({"name": "Aubrey Ex", "email": "aubrey@example.org"}, "acme"))
        with self.assertRaisesRegex(fleet_setup.SetupError, "pass --admin-email with the owner's own address"):
            self.gather("--admin-email", "developer@example.com", saved=named)
        # Once provisioned, they are fixed: every change is named in one refusal.
        provisioned = {**named, "provisioned": True}
        self.assertEqual(self.gather("--admin-name", "Aubrey Example", "--organisation", "local",
                                     saved=provisioned)["adminName"], "Aubrey Example")
        for extra, flags in ((("--organisation", "acme"), "--organisation"),
                             (("--admin-email", "aubrey@example.org", "--admin-name", "Aubrey Ex"),
                              "--admin-email, --admin-name")):
            with self.subTest(extra=extra), self.assertRaisesRegex(
                    fleet_setup.SetupError, "^This fleet is provisioned in organisation local with owner Aubrey "
                    rf"Example <aubrey@example.com>, which setup cannot change: .* Leave out {flags}, or"):
                self.gather(*extra, saved=provisioned)

    def test_a_paired_fleet_has_no_demo(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        self.assertIs(answers["demo"], False)
        self.assertIs(self.gather("--no-demo", saved=answers)["demo"], False)
        with self.assertRaisesRegex(fleet_setup.SetupError, "Demo data needs development sign-in.*leave out --demo"):
            self.gather("--private-network", PAIRED_CHOICE, "--demo")
        with self.assertRaisesRegex(fleet_setup.SetupError, "leave out --demo"):
            self.gather("--demo", saved=answers)
        # Other new fleets keep the demo's default.
        self.assertIs(self.gather()["demo"], True)

    def run_setup(self, *extra, network=PAIRED_CHOICE, provision=None, fail=None):
        """A real run with the API, the installer and the VM's commands stubbed, up to its summary, or until fail, a
        function setup calls, fails. Returns what it said and wrote to standard output, its error, the
        specifications provisioning was given and the installed configurations the installer checked."""
        specs, said, output, checked = [], [], io.StringIO(), []

        def compose(*args, capture=False, input_text=None, **_):
            if "auth:provision-fleet" in args:
                specs.append(json.loads(input_text))
                if provision is not None:
                    return provision(specs[-1])
                return json.dumps({"organisationId": INITIATIVE, "ownerId": INITIATIVE, "ownerCreated": True,
                                   "fleetId": INITIATIVE, "initiativeId": INITIATIVE, "officers": [], "projects": [],
                                   "grant": {"id": INITIATIVE, "token": GRANT, "expiresAt": "2026-12-30T16:00:00Z",
                                             "maxUses": 2}})
            return ""

        def installer(path, **kwargs):
            checked.append(json.loads(path.read_text()))
            plan_only(path, **kwargs)
        ingress = Mock(isolation_args=[], network=fleet_setup.private_network.Network.parse(network))
        with contextlib.ExitStack() as stack:
            for target, name, kwargs in (
                    (fleet_setup.pwd, "getpwnam", {}), (runtime, "directory", {}), (runtime, "account", {}),
                    (fleet_setup.private_network.IngressPlan, "prepare", {"return_value": ingress}),
                    (fleet_setup.private_network, "remove", {}),
                    (fleet_setup, "history_database", {"return_value": None}),
                    (fleet_setup, "compose", {"side_effect": compose}),
                    (fleet_setup, "api_token", {"side_effect": AssertionError("no development token")}),
                    (fleet_setup, "api_call", {"side_effect": AssertionError("no development token")}),
                    (fleet_setup, "say", {"side_effect": said.append}),
                    (fleet_setup, "summary", {"side_effect": fleet_setup.PostActivationError("stop here")})):
                stack.enter_context(patch.object(target, name, **kwargs))
            api_up = stack.enter_context(patch.object(fleet_setup, "api_up", return_value=True))
            seed = stack.enter_context(patch.object(fleet_setup, "seed_demo"))
            stack.enter_context(setup_stubs.effective_uid(fleet_setup, 0))
            stack.enter_context(setup_stubs.patch_installer(fleet_setup, side_effect=installer))
            stack.enter_context(setup_stubs.host_commands(fleet_setup))
            if fail:
                stack.enter_context(patch.object(fleet_setup, fail, side_effect=fleet_setup.SetupError("failed")))
            stack.enter_context(contextlib.redirect_stdout(output))
            stopped = stack.enter_context(self.assertRaises(fleet_setup.SetupError))
            fleet_setup.setup(fleet_setup.parse_args([*self.argv, "--private-network", network, *extra]))
        seed.assert_not_called()
        self.api_started = api_up.called and fail != "api_up"
        return "\n".join(said) + output.getvalue(), str(stopped.exception), specs, checked

    def files_holding(self, secret):
        return sorted(str(path.relative_to(fleet_setup.INPUTS)) for path in fleet_setup.INPUTS.rglob("*")
                      if path.is_file() and secret in path.read_text(errors="replace"))

    def test_a_new_paired_fleet_is_provisioned_as_root_without_development_sign_in(self):
        said, error, specs, checked = self.run_setup("--admin-name", "Aubrey Example")
        self.assertEqual(error, "stop here")
        self.assertEqual(specs, [{
            "organisation": "local",
            "owner": {"name": "Aubrey Example", "email": "aubrey@example.com"},
            "fleet": {"slug": "example-fleet", "name": "Example Fleet", "ircHost": "fleet.example.com", "ircPort": 6697,
                      "ircTls": True, "ircWebsocketUrl": None, "vmHost": None, "fleetApiUrl": None,
                      "starbaseChannel": "#example-fleet-starbase", "commandChannel": "#example-fleet-command"},
            "rearAdmiral": {"name": "atlas", "ircNick": "atlas", "model": "claude-fable-5-2"},
            "captains": [{"name": "ouzel", "ircNick": "ouzel", "model": "claude-opus-5-6", "ship": "Ouzel",
                          "channel": "#ouzel"}],
        }])
        answers = self.saved()
        self.assertEqual((answers["signIn"], answers["initiativeId"], answers["provisioned"], answers["demo"]),
                         ("pairing", INITIATIVE, True, False))
        installed = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
        self.assertEqual(installed["api"], {"url": "http://127.0.0.1:3000", "initiatives": [INITIATIVE],
                                            "enrolment": True})
        self.assertEqual(installed["irc"]["compose"]["channels"], [])  # No demo channels.
        # Workstations reach IRC at the private name; the installer checked the fleet with it, officers on loopback.
        self.assertEqual([config["irc"]["advertise"] for config in checked], [PAIRED_IRC] * len(checked))
        self.assertEqual({config["irc"].get("port", 6667) for config in checked}, {6667})
        self.assertNotIn("apiToken", fleet_setup.read_json(fleet_setup.INPUTS / "fleet.secrets.json"))
        # The grant is in its own file only: never said, printed or in any other file.
        self.assertNotIn(GRANT, said)
        self.assertEqual(self.files_holding(GRANT), [f"fleet.secrets/{runtime.ENROLMENT_TOKEN}"])
        self.assertEqual(stat.S_IMODE((fleet_setup.INPUTS / "fleet.secrets" / runtime.ENROLMENT_TOKEN).stat().st_mode),
                         0o600)
        # The summary tells install.sh the fleet pairs, and that it has no demo.
        with patch.object(fleet_setup.pwd, "getpwnam"):
            members = fleet_setup.roster(answers, *fleet_setup.check_answers(answers))
        values = fleet_setup.summary(answers, members, False, installed)
        self.assertEqual((values["SUBSPACE_SIGN_IN"], values["SUBSPACE_DEMO"]), ("pairing", "0"))
        # A rerun, with the same flags and no --accept-officer-tracker-access-loss: asked nothing, warned of nothing,
        # and the recorded initiative passed on, adopted only when --initiative names it.
        said, error, specs, _ = self.run_setup("--admin-name", "Aubrey Example", "--initiative", INITIATIVE)
        self.assertEqual(error, "stop here")
        self.assertNotIn("tracker access", said)
        self.assertEqual(specs[0]["initiative"], {"id": INITIATIVE, "adopt": True})
        said, error, specs, _ = self.run_setup()
        self.assertEqual(specs[0]["initiative"], {"id": INITIATIVE})
        self.assertEqual(specs[0]["owner"]["name"], "Aubrey Example")

    def test_the_same_command_runs_again_after_a_failure_on_either_side_of_provisioning(self):
        command = ("--admin-name", "Aubrey Example", "--organisation", "acme")
        # Before provisioning: the API did not start. Nothing is provisioned, and the same command runs again.
        _, error, specs, _ = self.run_setup(*command, fail="api_up")
        self.assertEqual((error, specs), ("failed", []))
        self.assertNotIn("provisioned", self.saved())
        _, error, specs, _ = self.run_setup(*command, fail="installer_apply")
        # After it: the installer failed. The fleet is provisioned, and the same command runs again.
        self.assertEqual(error, "failed")
        self.assertEqual([spec["owner"] for spec in specs], [{"name": "Aubrey Example", "email": "aubrey@example.com"}])
        self.assertIs(self.saved()["provisioned"], True)
        _, error, specs, _ = self.run_setup(*command)
        self.assertEqual(error, "stop here")
        self.assertEqual((specs[0]["organisation"], specs[0]["initiative"]), ("acme", {"id": INITIATIVE}))
        # A different owner or organisation now stops the run before anything changes.
        _, error, specs, _ = self.run_setup("--admin-name", "Aubrey Example", "--organisation", "other")
        self.assertRegex(error, "^This fleet is provisioned in organisation acme .* Leave out --organisation, or")
        self.assertEqual((specs, self.api_started), ([], False))
        self.assertEqual(self.saved()["organisation"], "acme")

    def test_a_new_private_name_needs_only_a_rerun(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        mode = fleet_setup.api_mode(answers)
        # api.env as api_up writes it, with the audience and IRC hook for the first name.
        environment = {**mode.environment, **fleet_setup.planned_irc_hook(answers, mode)}
        self.api_env(fleet_setup.render_api_env(environment, signed=mode.signed, original=mode.original,
                                                pin_port=mode.pin_port))
        renamed = self.gather("--private-network", RENAMED_CHOICE, saved=answers)
        mode = fleet_setup.api_mode(renamed)
        self.assertEqual(mode.environment["DEVICE_TOKEN_AUDIENCE"], "https://fleet2.example.com")
        self.assertEqual(fleet_setup.planned_irc_hook(renamed, mode)["IRC_AUTH_SERVERS"],
                         "127.0.0.1:6667,127.0.0.1:6697,fleet2.example.com:6697")
        self.assertEqual(fleet_setup.paired_irc_address(renamed)["host"], "fleet2.example.com")
        network = fleet_setup.private_network.Network.parse(RENAMED_CHOICE)
        with patch.object(fleet_setup.private_network.IngressPlan, "prepare") as prepare, \
                patch.object(fleet_setup, "say"):
            fleet_setup.planned_private_ingress(network, renamed)
        prepare.assert_called_once()
        # With the network off, the audience stays as it is, and workstations have no private name.
        off = self.gather("--private-network", "off", saved=answers)
        mode = fleet_setup.api_mode(off)
        self.assertEqual(mode.environment["DEVICE_TOKEN_AUDIENCE"], "https://fleet.example.com")
        self.assertEqual(fleet_setup.planned_irc_hook(off, mode)["IRC_AUTH_SERVERS"], "127.0.0.1:6667,127.0.0.1:6697")
        self.assertIsNone(fleet_setup.paired_irc_address(off))
        # End to end: the fleet's record and the installed configuration follow the new name.
        (fleet_setup.INPUTS / "api.env").unlink()
        self.run_setup()
        _, error, specs, checked = self.run_setup(network=RENAMED_CHOICE)
        self.assertEqual(error, "stop here")
        self.assertEqual(specs[0]["fleet"]["ircHost"], "fleet2.example.com")
        self.assertEqual({config["irc"]["advertise"]["host"] for config in checked}, {"fleet2.example.com"})

    def test_a_refused_provisioning_keeps_the_recorded_initiative(self):
        self.run_setup()

        def refused(_spec):
            raise fleet_setup.SetupError("docker compose failed with exit code 1.")
        # A mistyped (or archived, or moved) initiative: refused, and the fleet keeps the one it had.
        said, error, specs, _ = self.run_setup("--initiative", MISTYPED, provision=refused)
        self.assertEqual(error, fleet_setup.pairing_setup.REFUSED)
        self.assertIn("--initiative ''", error)
        self.assertIn("Private access stays off until a run succeeds: until then, reach the fleet over SSH.", error)
        self.assertEqual(specs[0]["initiative"], {"id": MISTYPED, "adopt": True})
        self.assertEqual(self.saved()["initiativeId"], INITIATIVE)
        said, error, specs, _ = self.run_setup()
        self.assertEqual((error, specs[0]["initiative"]), ("stop here", {"id": INITIATIVE}))

    def test_an_unreadable_provisioning_never_shows_its_output(self):
        for output in ("not json", json.dumps({"grant": {"token": GRANT}}),
                       json.dumps({"grant": {"token": "senr1.short"}, "initiativeId": INITIATIVE})):
            with self.subTest(output=output[:20]):
                said, error, _, _ = self.run_setup(provision=lambda spec, output=output: output)
                self.assertEqual(error, fleet_setup.pairing_setup.UNREADABLE)
                self.assertNotIn(GRANT, said)
                self.assertEqual(self.files_holding(GRANT), [])
                self.assertNotIn("provisioned", self.saved())

    def test_agent_dispatch_is_refused_for_any_paired_fleet_before_anything_changes(self):
        self.run_setup()
        self.argv.remove("--no-agent-dispatch")
        for network in (PAIRED_CHOICE, "off"):
            with self.subTest(network=network):
                said, error, specs, _ = self.run_setup("--agent-dispatch", network=network)
                self.assertRegex(error, "pass --no-agent-dispatch")
                self.assertEqual((specs, self.api_started), ([], False))

    def test_a_removed_officer_is_named(self):
        self.argv[self.argv.index("Ouzel")] = "Ouzel,Vireo"
        self.run_setup()
        self.argv[self.argv.index("Ouzel,Vireo")] = "Ouzel"
        said, error, specs, _ = self.run_setup()
        self.assertEqual(error, "stop here")
        self.assertIn("WARNING: Vireo left the roster, but their agent records in the Subspace API stay active until "
                      "an administrator deactivates them.", said)
        said, _, _, _ = self.run_setup()
        self.assertNotIn("left the roster", said)

    def finish(self, registration="root", invite_output=None, printed_before=False, terminal=True):
        answers = {"api": True, "toolchains": "none", "lockdown": True, "operator": "operator", "agentDispatch": False,
                   "irc": "local", "localDemo": False, "adminEmail": "aubrey@example.com", "organisation": "acme",
                   "allowPorts": [], "sshFrom": [], "access": "ssh", "signIn": "pairing",
                   **({"ownerInvitePrinted": True} if printed_before else {})}
        values = {"SUBSPACE_CHANNELS": "#starbase #command #ship", "SUBSPACE_FLEET_NAME": "Example Fleet",
                  "SUBSPACE_FLEET_SLUG": "example-fleet", "SUBSPACE_PORTS": ""}
        host, calls, output = Mock(), [], Terminal() if terminal else io.StringIO()
        host.apply_lockdown.return_value = "0123456789abcdef"
        (fleet_setup.INPUTS / "answers.json").unlink(missing_ok=True)

        def compose(*args, **_):
            calls.append(args)
            return invite_output if invite_output is not None else (
                "Created organisation pairing:acme.\nFound owner aubrey, member x.\n"
                f"Single-use pairing invite, valid until 2026-12-30T17:00:00.000Z. Give it only to the owner:\n{INVITE}")
        with patch.object(fleet_setup, "ownership_check"), patch.object(fleet_setup, "run"), \
                patch.object(fleet_setup.private_network, "retire_account"), \
                patch.object(fleet_setup, "summary", return_value=values), \
                patch.object(fleet_setup, "compose", side_effect=compose), \
                patch.object(fleet_setup, "say") as say, patch.object(sys, "stdout", output):
            fleet_setup.finish_setup(fleet_setup.Applied(
                fleet_setup.parse_args([]), answers, [], {}, None, None, {"url": "x"}, "", False, {}, host,
                registration))
        said = [entry.args[0] for entry in say.call_args_list]
        kept = [str(entry) for entry in host.mock_calls] + [
            path.read_text() for path in fleet_setup.INPUTS.rglob("*") if path.is_file()]
        return said, output.getvalue(), calls, kept

    def test_the_owner_invite_is_printed_once_to_a_terminal_and_kept_nowhere(self):
        said, printed, calls, kept = self.finish()
        self.assertEqual(calls, [("exec", "-u", "0", "-T", "api", "bun", "run", "--silent", "auth:owner", "acme")])
        self.assertEqual(printed.count(INVITE), 1)
        self.assertTrue(printed.endswith(f"{INVITE}\n"))
        self.assertFalse(any(INVITE in line for line in said + kept))
        self.assertIn("the owner's invite, for aubrey@example.com", said[-1])
        self.assertIn("agent dispatch is off: it needs development sign-in, which a fleet set up for workstation "
                      "pairing has none of.", said)
        self.assertNotIn("Found owner", printed)  # Only the code, never the rest of auth:owner's output.
        self.assertIs(self.saved()["ownerInvitePrinted"], True)

        def command(line):
            return shlex.split(line.rpartition("in a terminal: " if "in a terminal" in line else "on this VM: ")[2])
        # Once printed, a rerun mints none, and gives this fleet's exact command, which makes no organisation.
        said, printed, calls, _ = self.finish(printed_before=True)
        self.assertEqual((calls, printed.strip()), ([], ""))
        self.assertIn("printed on an earlier run", said[-1])
        exact = command(said[-1])
        self.assertEqual(exact[0], "sudo")
        self.assertEqual(exact[-3:], ["--silent", "auth:owner", "acme"])
        self.assertTrue({"--project-name", "subspace-api", "exec", "-u", "0"} <= set(exact))
        self.assertFalse({"--name", "--email"} & set(exact))
        # Not a terminal, as for a coding agent: no invite is made or printed, and the next run tries again.
        said, printed, calls, _ = self.finish(terminal=False)
        self.assertEqual((calls, printed.strip()), ([], ""))
        self.assertIn("it prints one only to a terminal", said[-1])
        self.assertEqual(command(said[-1]), exact)
        self.assertFalse((fleet_setup.INPUTS / "answers.json").exists())
        # A fleet that is not paired: neither.
        said, printed, calls, _ = self.finish("development")
        self.assertEqual((calls, printed.strip()), ([], ""))
        self.assertFalse(any("invite" in line for line in said))
        self.assertIn("agent dispatch is off; 'subspace-setup --agent-dispatch' switches it on.", said)
        # An unreadable answer: a warning, setup goes on to its lockdown, and the next run tries again, as after a
        # first run that failed late. It never says an invite was printed.
        said, printed, calls, _ = self.finish(invite_output=f"Refused.\n{INVITE[:-1]}")
        self.assertEqual(printed.strip(), "")
        self.assertIn("WARNING: The local API did not return an owner invite.", said)
        self.assertNotIn("earlier run", said[-1])
        self.assertEqual(command(said[-1]), exact)
        self.assertFalse((fleet_setup.INPUTS / "answers.json").exists())

    def test_commands_for_development_sign_in_stop_clearly_on_a_paired_fleet(self):
        fleet_setup.write_json(fleet_setup.INPUTS / "answers.json", {"api": True, "signIn": "pairing", "slug": "x",
                                                                    "officerNames": "plain"})
        self.api_env("AUTH_PROVIDERS=pairing\nENABLE_DEV_AUTH=false\nNODE_ENV=production\n")
        with patch.object(fleet_setup, "compose", side_effect=AssertionError("no development token")):
            for command in (["token"], ["demo"], ["register-fleet", "-"]):
                with self.subTest(command=command), self.assertRaisesRegex(
                        fleet_setup.SetupError, "does not offer development sign-in|no longer offers development"):
                    with patch.object(sys, "stdin", io.StringIO("{}")):
                        fleet_setup.main(command)
        # A paired fleet's officers have plain names already, so rename-officers has nothing to do.
        with patch.object(fleet_setup, "installed_plan", return_value=[]), \
                patch.object(fleet_setup, "say") as say:
            fleet_setup.rename(fleet_setup.rename_parser().parse_args(["--dry-run"]), None)
        self.assertEqual(say.call_args_list[0].args[0], "this fleet's officers already have plain names.")

    def test_setup_assigns_a_paired_fleets_initiative(self):
        lines = []
        with patch.object(fleet_setup, "agent_reader", return_value=(lambda path: {}, None)), \
                patch.object(fleet_setup, "ownership_lines", side_effect=lambda *_, **kw: lines.append(kw) or []):
            for env, signed in (("AUTH_PROVIDERS=pairing\n", "pairing"), ("AUTH_PROVIDERS=pairing\n", None),
                                ("AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\n", None)):
                self.api_env(env)
                fleet_setup.ownership_check({"api": True, "initiativeId": INITIATIVE,
                                             **({"signIn": signed} if signed else {})}, [], {}, adopt=True)
        self.assertEqual([kw["assigns"] for kw in lines], [True, False, True])

    @BUN
    def test_the_api_provisions_the_specification_setup_sends_with_the_settings_it_renders(self):
        _, _, specs, _ = self.run_setup()
        environment = fleet_setup.api_mode(self.saved()).environment
        with tempfile.TemporaryDirectory() as folder:
            def provision(spec):
                return bun_probe(self, PROVISION_PROBE, {"spec": spec, "env": environment}, f"{folder}/tracker.sqlite")
            first = provision(specs[0])
            self.assertTrue(first["ownerCreated"])
            self.assertEqual([officer["name"] for officer in first["officers"]], ["atlas", "ouzel"])
            # A rerun finds the same owner, fleet, officers and initiative.
            again = provision({**specs[0], "initiative": {"id": first["initiativeId"]}})
            self.assertFalse(again["ownerCreated"])
            self.assertEqual({key: again[key] for key in ("ownerId", "fleetId", "initiativeId", "officers")},
                             {key: first[key] for key in ("ownerId", "fleetId", "initiativeId", "officers")})


class OutboundTests(unittest.TestCase):
    """setup stops at once, saying what to open, when the VM cannot reach what the install downloads."""

    def test_the_package_mirrors_come_from_both_apt_source_formats(self):
        with tempfile.TemporaryDirectory() as temp:
            apt = Path(temp)
            (apt / "sources.list.d").mkdir()
            (apt / "sources.list").write_text("# comment\ndeb [arch=amd64] http://mirror.example.com/ubuntu noble main\n"
                                              "deb cdrom:[Ubuntu]/ noble main\n")
            (apt / "sources.list.d/ubuntu.sources").write_text(
                "Types: deb\nURIs: http://archive.example.org/ubuntu/ http://mirror.example.com/ubuntu\n"
                "Suites: noble\n\nTypes: deb\nURIs: http://disabled.example.net/ubuntu\nEnabled: no\n")
            self.assertEqual(fleet_setup.apt_mirrors(apt), ["http://mirror.example.com/ubuntu",
                                                            "http://archive.example.org/ubuntu/"])

    def test_mirrors_are_probed_through_apts_own_proxy(self):
        dump = ('Acquire "";\nAcquire::http::Proxy "http://proxy.example.com:3128/";\n'
                'Acquire::https::Proxy "DIRECT";\n')
        with patch.object(fleet_setup.subprocess, "run",
                          return_value=subprocess.CompletedProcess([], 0, stdout=dump)):
            self.assertEqual(fleet_setup.apt_proxies(), {"http": "http://proxy.example.com:3128/"})
        opened = []

        class Opener:
            def open(self, request, timeout):
                opened.append(request.full_url)
                raise URLError("refused")
        with patch.object(fleet_setup, "build_opener", return_value=Opener()) as build, \
                patch.object(fleet_setup, "urlopen", side_effect=AssertionError("not through the environment")):
            self.assertFalse(fleet_setup.reachable("http://archive.example.org/ubuntu/", "http://proxy.example.com:3128/"))
        self.assertEqual(build.call_args.args[0].proxies, {"http": "http://proxy.example.com:3128/",
                                                           "https": "http://proxy.example.com:3128/"})
        with patch.object(fleet_setup, "apt_mirrors", return_value=["http://archive.example.org/ubuntu/"]), \
                patch.object(fleet_setup, "apt_proxies", return_value={"http": "http://proxy.example.com:3128/"}), \
                patch.object(fleet_setup, "docker_ready", return_value=True):
            self.assertEqual(fleet_setup.outbound_targets({"api": True}), [
                ("GitHub", "https://github.com", None),
                ("the npm registry", "https://registry.npmjs.org", None),
                ("the package mirror", "http://archive.example.org/ubuntu/", "http://proxy.example.com:3128/")])

    def test_no_outbound_access_stops_at_once_and_says_what_to_open(self):
        targets = [("GitHub", "https://github.com", None),
                   ("the package mirror", "http://archive.example.org/ubuntu/", None)]
        with patch.object(fleet_setup, "outbound_targets", return_value=targets), \
                patch.object(fleet_setup, "urlopen", side_effect=URLError("timed out")) as opened, \
                self.assertRaisesRegex(fleet_setup.SetupError, r"no outbound access to GitHub \(github.com\), the "
                                       r"package mirror \(archive.example.org\).*Open outbound HTTPS \(TCP 443\)"):
            check_outbound({"api": True})
        self.assertTrue(all(call.kwargs["timeout"] == fleet_setup.OUTBOUND_TIMEOUT for call in opened.call_args_list))
        # An HTTP error is an answer: the host is reachable.
        refused = HTTPError("https://github.com", 403, "Forbidden", {}, None)
        with patch.object(fleet_setup, "outbound_targets", return_value=targets), \
                patch.object(fleet_setup, "urlopen", side_effect=refused):
            check_outbound({"api": True})
        # Docker's repository only matters when the VM runs containers and has no Docker Compose yet.
        def labels(answers, ready=False):
            with patch.object(fleet_setup, "apt_mirrors", return_value=[]), \
                    patch.object(fleet_setup, "docker_ready", return_value=ready):
                return [label for label, _, _ in fleet_setup.outbound_targets(answers)]
        self.assertNotIn("Docker's package repository", labels({"api": False, "irc": "remote"}))
        self.assertIn("Docker's package repository", labels({"api": True}))
        self.assertNotIn("Docker's package repository", labels({"api": True}, ready=True))
        # The npm registry only when the VM builds the API image, which builds the web app.
        self.assertIn("the npm registry", labels({"api": True}, ready=True))
        self.assertNotIn("the npm registry", labels({"api": False, "irc": "local"}))

    def test_the_release_lookup_says_why_it_failed(self):
        with patch("engineer_releases.GitHubReleases.latest", return_value="v1.0.0"), \
                patch.object(stargate_source, "git", side_effect=subprocess.TimeoutExpired("git", 60)), \
                self.assertRaisesRegex(fleet_setup.SetupError, "Could not look up.*--stargate-ref"):
            latest_stargate()


class HostInstallerTests(unittest.TestCase):
    """The host install.sh, run with a fake ssh that prints its arguments."""

    def test_ssh_puts_options_before_the_host_and_a_command_after_it(self):
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp)
            (work / "bin").mkdir()
            (work / "home/targets/example").mkdir(parents=True)
            (work / "home/targets/example/target.env").write_text("KIND=remote\n")
            fake = work / "bin/ssh"
            fake.write_text('#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n')
            fake.chmod(0o755)
            installer = Path(fleet_setup.HERE).parents[1] / "install.sh"
            environment = {**os.environ, "PATH": f"{work / 'bin'}:{os.environ['PATH']}", "SUBSPACE_HOME": str(work / "home")}

            def ssh(*argv):
                result = subprocess.run(["bash", str(installer), "ssh", "--target", "example", *argv],
                                        env=environment, capture_output=True, text=True, check=True)
                return result.stdout.splitlines()
            config = str(work / "home/targets/example/ssh_config")
            self.assertEqual(ssh("--", "sudo", "uptime"), ["-F", config, "subspace-target", "sudo", "uptime"])
            self.assertEqual(ssh("-L", "8080:127.0.0.1:8080"),
                             ["-L", "8080:127.0.0.1:8080", "-F", config, "subspace-target"])
            self.assertEqual(ssh(), ["-F", config, "subspace-target"])
            # Everything after -- is the remote command's, even words that look like the installer's options.
            self.assertEqual(ssh("--", "df", "-h", "--yes", "--target", "other", "--local"),
                             ["-F", config, "subspace-target", "df", "-h", "--yes", "--target", "other", "--local"])

    def test_a_subspace_home_too_long_for_the_control_socket_shares_no_connections(self):
        # 103 usable socket bytes: $home/cm, "/", %C's 40 and ssh's 17-byte suffix. Counted in bytes, not characters.
        script = (Path(fleet_setup.HERE).parents[1] / "install.sh").read_text()
        function = re.search(r"^remote_connect\(\) \{\n.*?^\}\n", script, re.S | re.M).group(0)
        with tempfile.TemporaryDirectory() as temp:
            # Use relative home names so the byte boundary does not depend on TMPDIR's length.
            spare = 45 - len("/cm")
            paths = []
            for name, multiplexed in (("h" * spare, True), ("i" * spare, True), ("h" * (spare + 1), False),
                                      ("i" * (spare + 1), False), ("é" + "h" * (spare - 1), False)):
                with self.subTest(name=name):
                    home = Path(name)
                    state = home / "targets/example"
                    (Path(temp) / state).mkdir(parents=True)
                    (Path(temp) / state / "known_hosts").write_text("vm.example.com ssh-ed25519 AAAA\n")
                    program = (f"set -euo pipefail\nhome={shlex.quote(str(home))} state={shlex.quote(str(state))}\n"
                               "remote=ops@vm.example.com identity= ssh_proxy= ssh_port=22 host_key=\n"
                               "die() { echo \"$*\" >&2; exit 1; }; say() { :; }; note() { :; }\n"
                               "ssh() { :; }; ssh-keygen() { return 1; }; load_target() { :; }; vm() { :; }\n"
                               f"{function}remote_connect\n")
                    subprocess.run(["bash", "-c", program], cwd=temp, check=True, capture_output=True, text=True,
                                   env={**os.environ, "LC_ALL": "C.UTF-8"})
                    config = (Path(temp) / state / "ssh_config").read_text()
                    if multiplexed:
                        self.assertIn(f'ControlMaster auto\n  ControlPath "{home}/cm/%C"', config)
                        paths.append(re.search(r'ControlPath "(.*)"', config).group(1))
                    else:
                        self.assertIn("ControlMaster no\n  ControlPath none\n", config)
            # Two homes with the same endpoint never share a socket: each its own, or none.
            self.assertEqual(len(set(paths)), 2)

    @unittest.skipUnless(shutil.which("pwsh"), "needs PowerShell (pwsh)")
    def test_install_ps1_ssh_runs_a_command_under_strict_mode(self):
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp)
            (work / "bin").mkdir()
            (work / "home/targets/example").mkdir(parents=True)
            (work / "home/targets/example/target.env").write_text(
                "KIND=remote\nHOST=ops@vm.example.com\nPORT=22\nIDENTITY=\nPROXY=\n")
            fake = work / "bin/ssh.exe"
            fake.write_text('#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n')
            fake.chmod(0o755)
            posix_install_ps1(Path(fleet_setup.HERE).parents[1] / "install.ps1", work / "install.ps1")
            environment = {**os.environ, "PATH": f"{work / 'bin'}:{os.environ['PATH']}", "SUBSPACE_HOME": str(work / "home")}
            config = work / "home/targets/example/ssh_config"
            config.write_text("shared config fixture\n")

            def ssh(words, file=False):
                command = ["pwsh", "-NoProfile", "-File", str(work / "install.ps1"), "ssh", "--target", "example",
                           *words] if file else ["pwsh", "-NoProfile", "-Command",
                                                 f"& '{work / 'install.ps1'}' ssh --target example {' '.join(words)}"]
                result = subprocess.run(command, env=environment, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                args = result.stdout.splitlines()
                self.assertEqual(args[0], "-F")
                invocation = Path(args[1])
                self.assertNotEqual(invocation, config)
                self.assertFalse(invocation.exists(), "only the invocation's config is removed")
                self.assertEqual(config.read_text(), "shared config fixture\n")
                return [args[0], "private-config", *args[2:]]
            host = ["-F", "private-config", "subspace-target"]
            self.assertEqual(ssh(["uptime"]), [*host, "uptime"])
            self.assertEqual(ssh(["--", "uptime"]), [*host, "uptime"])
            self.assertEqual(ssh(["df", "-h"]), [*host, "df", "-h"])
            self.assertEqual(ssh(["-L", "8080:127.0.0.1:8080", "sudo", "uptime", "--yes"]),
                             ["-F", "private-config", "-L", "8080:127.0.0.1:8080", "subspace-target", "sudo", "uptime", "--yes"])
            self.assertEqual(ssh([]), host)
            self.assertEqual(ssh(["--"], file=True), host)
            self.assertEqual(ssh(["--", "df", "-h", "--yes"], file=True), [*host, "df", "-h", "--yes"])

            (config.parent / "summary.env").write_text("SUBSPACE_PORTS=0\nSUBSPACE_AGENTSVIEW=0\n")
            for verb in ("providers", "tunnel"):
                with self.subTest(verb=verb):
                    result = subprocess.run(["pwsh", "-NoProfile", "-File", str(work / "install.ps1"), verb,
                                             "--target", "example"], env=environment, capture_output=True, text=True, timeout=8)
                    self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
                    lines = result.stdout.splitlines()
                    invocation = Path(lines[lines.index("-F") + 1])
                    self.assertNotEqual(invocation, config)
                    self.assertFalse(invocation.exists())
                    self.assertEqual(config.read_text(), "shared config fixture\n")


class PublishedTreeTests(unittest.TestCase):
    def test_a_payload_packed_under_umask_027_is_published_world_readable(self):
        # A checkout made under umask 027 (or on Windows) packs group-only modes, and a file can still be group or
        # other-writable when setup publishes it: the API's own user reads what setup publishes, which only root writes.
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            checkout, payload = root / "checkout", root / "payload"
            previous = os.umask(0o027)  # The checkout's and the extraction's, whatever the runner's own is.
            try:
                (checkout / "subspace-api/src").mkdir(parents=True)
                (checkout / "subspace-api/package.json").write_text("{}\n")
                (checkout / "subspace-api/src/index.ts").write_text("\n")
                (checkout / "subspace-api/entrypoint.sh").write_text("#!/bin/sh\n")
                (checkout / "subspace-api/entrypoint.sh").chmod(0o750)
                payload.mkdir()
                packed = subprocess.run(["tar", "-czf", "-", "-C", str(checkout), "subspace-api"], check=True,
                                        capture_output=True).stdout
                subprocess.run(["tar", "--no-same-owner", "-xzf", "-", "-C", str(payload)], input=packed, check=True)
            finally:
                os.umask(previous)
            source = payload / "subspace-api"
            (source / "writable").write_text("\n")
            (source / "writable").chmod(0o666)
            (source / "entrypoint.sh").chmod(0o750)
            # A sandboxed check user (systemd's RestrictSUIDSGID) cannot set setuid or setgid bits at all.
            with contextlib.suppress(PermissionError):
                (source / "entrypoint.sh").chmod(0o6750)
            self.assertEqual(stat.S_IMODE((source / "package.json").stat().st_mode), 0o640)
            target = root / "api"
            with patch.object(fleet_setup, "run", wraps=fleet_setup.run) as ran:
                fleet_setup.replace_tree(source, target, "node_modules")
            # The publication clears setuid and setgid bits however the runner was able to set them.
            modes = [call.args[2] for call in ran.call_args_list if call.args[:2] == ("chmod", "-R")]
            self.assertIn("a-s,a+rX,go-w", modes)
            modes = {str(path.relative_to(target)): stat.S_IMODE(path.stat().st_mode)
                     for path in (target, *target.rglob("*"))}
            # entrypoint.sh is 0o755 whether or not the runner could set its setuid and setgid bits: where it could,
            # this proves they are cleared; where it could not, the chmod above is checked instead.
            self.assertEqual(modes, {".": 0o755, "src": 0o755, "package.json": 0o644, "src/index.ts": 0o644,
                                     "entrypoint.sh": 0o755, "writable": 0o644})
            # A symbolic link is refused, never followed into a private file it would publish world-readable.
            link = root / "source-link"
            link.symlink_to(source)
            with self.assertRaisesRegex(fleet_setup.SetupError, "symbolic link"):
                fleet_setup.replace_tree(link, target)
            private = root / "private"
            private.write_text("secret\n")
            private.chmod(0o600)
            (source / "linked").symlink_to(private)
            with self.assertRaisesRegex(fleet_setup.SetupError, "symbolic link, linked"):
                fleet_setup.replace_tree(source, target, "node_modules")
            self.assertFalse((root / "api.new").exists())
            self.assertFalse((target / "linked").exists())


class IrcServerTests(unittest.TestCase):
    def test_auth_hook_requires_https_and_a_private_token_file(self):
        import irc_server

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "hook-token"
            path.write_text("a" * 48 + "\n")
            path.chmod(0o600)
            answers = {"authApiUrl": "https://subspace.example.com/", "authApiTokenFile": str(path)}
            with patch.object(fleet_setup, "SECRET_OWNER", os.getuid()):
                self.assertEqual(irc_server.auth_api(answers), ("https://subspace.example.com", "a" * 48, None))
                for origin in ("http://subspace.example.com", "https://subspace.example.com/api",
                               "https://user@subspace.example.com", "https://[2001:db8::1]:443"):
                    with self.subTest(origin), self.assertRaisesRegex(fleet_setup.SetupError, "HTTPS origin"):
                        irc_server.auth_api({**answers, "authApiUrl": origin})
                path.chmod(0o644)
                with self.assertRaisesRegex(fleet_setup.SetupError, "chmod 600"):
                    irc_server.auth_api(answers)

    def test_changing_the_auth_api_origin_requires_a_token_file(self):
        import irc_server

        saved = {"serverName": "irc.example.com", "bind": "10.0.0.4", "humans": ["admiral"],
                 "authApiUrl": "https://subspace.example.com", "authApiTokenFile": "/example/old-token"}
        args = argparse.Namespace(non_interactive=True, server_name=None, bind=None, port=None, history=None,
                                  admin=None, tls_cert=None, tls_key=None, auth_api_ca_file=None,
                                  operator="operator", access=None, ssh_from=None, lockdown=None,
                                  auth_api_url="https://new.example.com", auth_api_token_file=None)
        with self.assertRaisesRegex(fleet_setup.SetupError, "requires --auth-api-token-file"):
            irc_server.gather(args, saved)
        args.auth_api_token_file = "/example/new-token"
        self.assertEqual(irc_server.gather(args, saved)["authApiTokenFile"], "/example/new-token")
        args.auth_api_url = "https://subspace.example.com:443/"
        args.auth_api_token_file = None
        self.assertEqual(irc_server.gather(args, saved)["authApiTokenFile"], "/example/old-token")

    def test_explicit_administrators_replace_the_hq_list_and_keep_irc_accounts(self):
        import irc_server

        saved = {"humans": ["previous-admin", "operator"], "hqAdmins": ["previous-admin"]}
        args = argparse.Namespace(non_interactive=True, server_name="irc.example.com", bind="10.0.0.4",
                                  port=None, history=None, admin="new-admin", tls_cert=None, tls_key=None,
                                  auth_api_ca_file=None, auth_api_url=None, auth_api_token_file=None,
                                  operator="operator", access=None, ssh_from=None, lockdown=None)
        answers = irc_server.gather(args, saved)
        self.assertEqual(answers["hqAdmins"], ["new-admin"])
        self.assertEqual(answers["humans"], ["new-admin", "operator", "previous-admin"])

    def test_private_addresses_only(self):
        import irc_server
        for address in ("10.0.0.4", "192.168.64.2", "100.101.102.103", "fd7a:115c:a1e0::1"):
            self.assertTrue(irc_server.private_ip(address), address)
        for address in ("0.0.0.0", "::", "203.0.113.7", "8.8.8.8", "not-an-ip"):
            self.assertFalse(irc_server.private_ip(address), address)

    def test_fleet_bundles_cannot_take_or_change_accounts(self):
        import irc_server
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(irc_server, "STATE", Path(directory)):
                (Path(directory) / "fleets").mkdir()
                fleet_setup.write_json(Path(directory) / "fleets" / "one.json", {
                    "fleet": "one", "accounts": [{"name": "one-atlas", "password": "p1"}], "channels": []})
                irc_server.conflicts("one", {"accounts": [{"name": "one-atlas", "password": "p1"},
                                                          {"name": "one-ouzel", "password": "p2"}]})
                with self.assertRaises(fleet_setup.SetupError):
                    irc_server.conflicts("one", {"accounts": [{"name": "one-atlas", "password": "changed"}]})
                with self.assertRaises(fleet_setup.SetupError):
                    irc_server.conflicts("two", {"accounts": [{"name": "one-atlas", "password": "p1"}]})

    def test_org_hq_roster_is_shared_and_operator_access_is_opt_in(self):
        import irc_server
        answers = {"humans": ["admin-local", "operator"], "hqAdmins": ["admin-local"]}
        fleets = {
            "one": {"accounts": [{"name": "one-admiral"}, {"name": "one-captain"}]},
            "two": {"rearAdmiral": "two-admiral", "accounts": [{"name": "two-admiral"}]},
        }
        local = {"admin-local", "operator", "one-admiral", "two-admiral", "one-captain"}
        self.assertIsNone(irc_server.org_hq(answers, {"one": fleets["one"]}, local, None))
        api_admins = {"admin-api", "operator"}
        hq = irc_server.org_hq(answers, fleets, local, api_admins)
        self.assertEqual(hq["name"], "#org-hq")
        self.assertEqual(hq["apiAccounts"], ["admin-api"])
        self.assertEqual(hq["privateAccounts"], ["admin-api", "admin-local", "one-admiral", "two-admiral"])
        hq = irc_server.org_hq({**answers, "hqAllOperators": True}, fleets, local, api_admins)
        self.assertIn("operator", hq["privateAccounts"])
        hq = irc_server.org_hq(answers, {"one": fleets["one"]}, local, api_admins)
        self.assertNotIn("two-admiral", hq["privateAccounts"])

    def test_adding_fleets_reconciles_one_persistent_hq_seed(self):
        import irc_server

        def bundle(slug):
            return {"fleet": slug, "rearAdmiral": f"{slug}-admiral",
                    "accounts": [{"name": f"{slug}-admiral", "password": f"{slug}-fixture"}],
                    "channels": [{"name": channel} for channel in (
                        f"#{slug}-starbase", f"#{slug}-{COMMAND_SUFFIX}")],
                    "humans": ["operator"]}

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            (state / "fleets").mkdir()
            (state / "etc").mkdir()
            fleet_setup.write_json(state / "answers.json", {
                "humans": ["admin"], "hqAdmins": ["admin"],
                "bind": "10.0.0.25", "port": 6697, "serverName": "irc.example.com", "history": "sqlite",
            })

            def seed():
                return fleet_setup.read_json(state / "etc/channels.json")

            with patch.object(irc_server, "STATE", state), patch.object(irc_server, "ETC", state / "etc"), \
                    patch.object(irc_server, "ergo_file", fleet_setup.write_private), \
                    patch.object(irc_server, "restart"):
                for slug in ("one", "two", "three"):
                    path = state / "bundle.json"
                    fleet_setup.write_json(path, bundle(slug))
                    irc_server.add(path)
                    rows = [channel for channel in seed() if channel["name"] == "#org-hq"]
                    self.assertEqual(len(rows), int(slug != "one"))
                self.assertEqual(rows[0]["privateAccounts"], ["admin", "one-admiral", "three-admiral", "two-admiral"])
                with patch.object(irc_server, "api_administrators",
                                  side_effect=fleet_setup.SetupError("Admin roster unavailable")):
                    with self.assertRaisesRegex(fleet_setup.SetupError, "Admin roster unavailable"):
                        irc_server.remove("two")
                    self.assertTrue((state / "fleets/two.json").exists())
                with patch.object(irc_server, "api_administrators", return_value={"new-administrator"}), \
                        patch.object(irc_server, "check_running_accounts"), \
                        patch.object(irc_server, "restart",
                                     side_effect=[fleet_setup.SetupError("Restart failed"), None]):
                    with self.assertRaisesRegex(fleet_setup.SetupError, "Restart failed"):
                        irc_server.remove("two")
                self.assertTrue((state / "fleets/two.json").exists())
                self.assertEqual(next(row for row in seed() if row["name"] == "#org-hq"), rows[0])
                irc_server.remove("two")
                irc_server.remove("three")
                hq = next(row for row in seed() if row["name"] == "#org-hq")
                self.assertEqual(hq["privateAccounts"], ["admin", "one-admiral"])

    def test_upgrading_a_local_irc_server_requires_its_legacy_admin_roster(self):
        import irc_server
        with self.assertRaisesRegex(fleet_setup.SetupError, "--admin and the existing administrator"):
            irc_server.api_administrators({"humans": ["admin", "operator"]})

    def test_hq_refresh_revokes_a_demoted_admin_even_if_a_new_grant_collides(self):
        import irc_server

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            endpoint = {"host": "irc.example.com", "port": 6697}
            answers = {"authApiUrl": "https://subspace.example.com", "hqEnabled": True,
                       "serverName": endpoint["host"], "port": endpoint["port"]}
            fleet_setup.write_json(path / "answers.json", answers)
            fleet_setup.write_json(path / "accounts.json", [{"name": "local"}])
            old_seed = {"name": "#org-hq", "apiAccounts": ["unchanged", "demoted"]}
            fleet_setup.write_json(path / "channels.json", [old_seed])
            fleet_setup.write_json(path / "hq-applied.json", old_seed)
            with patch.object(irc_server, "STATE", path), patch.object(irc_server, "ETC", path), \
                    patch.object(irc_server, "read_api_roster",
                                 return_value={"server": endpoint, "multipleFleets": True,
                                               "accounts": ["unchanged", "demoted"]}), \
                    patch.object(irc_server, "running_account_collisions", return_value={"colliding"}), \
                    patch.object(irc_server, "database", return_value=None), \
                    patch.object(irc_server, "render") as render, patch.object(irc_server, "restart") as restart:
                irc_server.refresh_hq()
                restart.assert_not_called()
                with patch.object(irc_server, "read_api_roster", return_value={
                    "server": endpoint, "multipleFleets": True, "accounts": ["unchanged", "local", "colliding"],
                }):
                    irc_server.refresh_hq()
                render.assert_called_once_with(answers, None, {"unchanged"})
                restart.assert_called_once()

    def test_hq_refresh_provisions_only_on_the_nominated_server(self):
        import irc_server

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            primary = "headquarters.example.com"
            answers = {"authApiUrl": "https://subspace.example.com", "serverName": primary, "port": 6697}
            fleet_setup.write_json(path / "answers.json", answers)
            fleet_setup.write_json(path / "accounts.json", [])

            def restart():
                saved = fleet_setup.read_json(path / "answers.json")
                self.assertTrue(saved["hqEnabled"])
                with patch.object(irc_server, "read_api_roster", return_value={"server": None}), \
                        patch.object(irc_server, "api_administrators", return_value={"admin"}):
                    self.assertEqual(irc_server.hq_access(saved, 1), {"admin"})

            with patch.object(irc_server, "STATE", path), patch.object(irc_server, "ETC", path), \
                    patch.object(irc_server, "read_api_roster",
                                 return_value={"server": {"host": primary, "port": 6697},
                                               "multipleFleets": True, "accounts": ["initiative-member"]}), \
                    patch.object(irc_server, "running_account_collisions", return_value=set()), \
                    patch.object(irc_server, "database", return_value=None), \
                    patch.object(irc_server, "render") as render, patch.object(irc_server, "restart", side_effect=restart):
                self.assertIsNone(irc_server.hq_access({**answers, "serverName": "fleet.example.com"}, 2))
                self.assertIsNone(irc_server.hq_access({**answers, "port": 6700}, 2))
                irc_server.refresh_hq()
            render.assert_called_once_with({**answers, "hqEnabled": True}, None, {"initiative-member"})
            self.assertTrue(fleet_setup.read_json(path / "answers.json")["hqEnabled"])

    def test_hq_refresh_reapplies_the_seed_after_an_interrupted_activation(self):
        import irc_server

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            etc = path / "etc"
            etc.mkdir()
            endpoint = {"host": "irc.example.com", "port": 6697}
            answers = {"authApiUrl": "https://subspace.example.com", "hqEnabled": True,
                       "serverName": endpoint["host"], "port": endpoint["port"]}
            new_seed = {"name": "#org-hq", "apiAccounts": ["current"]}
            fleet_setup.write_json(path / "answers.json", answers)
            fleet_setup.write_json(etc / "accounts.json", [])
            fleet_setup.write_json(etc / "channels.json", [new_seed])
            receipt = path / "hq-applied.json"
            fleet_setup.write_json(receipt, new_seed)
            with patch.object(irc_server, "STATE", path), patch.object(irc_server, "ETC", etc), \
                    patch.object(irc_server, "read_api_roster",
                                 return_value={"server": endpoint, "multipleFleets": True,
                                               "accounts": ["current"]}), \
                    patch.object(irc_server, "running_account_collisions", return_value=set()), \
                    patch.object(irc_server, "database", return_value=None), \
                    patch.object(irc_server, "render"), patch.object(irc_server, "restart") as restart:
                # The files can revert to their old contents before Ergo's grants do.
                with self.assertRaisesRegex(fleet_setup.SetupError, "Interrupted"):
                    with irc_server.update_service():
                        self.assertFalse(receipt.exists())
                        raise fleet_setup.SetupError("Interrupted")
                self.assertEqual(irc_server.hq_seed(), new_seed)
                self.assertFalse(receipt.exists())
                irc_server.refresh_hq()
                self.assertEqual(fleet_setup.read_json(receipt), new_seed)
                irc_server.refresh_hq()
                restart.assert_called_once()

    def test_a_legacy_hq_without_a_nomination_only_grants_api_administrators(self):
        import irc_server

        with patch.object(irc_server, "read_api_roster",
                          return_value={"server": None, "multipleFleets": True, "accounts": ["member"]}), \
                patch.object(irc_server, "api_administrators", return_value={"admin"}):
            answers = {"authApiUrl": "https://subspace.example.com"}
            self.assertIsNone(irc_server.hq_access(answers, 1))
            self.assertEqual(irc_server.hq_access(answers, 2), {"admin"})

    def test_a_failed_restart_keeps_hq_marked_for_the_next_refresh(self):
        import irc_server

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            etc = path / "etc"
            etc.mkdir()
            override = etc / "override.yaml"
            override.write_text("Previous service")
            saved = path / "answers.json"
            answers = {"authApiUrl": "https://subspace.example.com"}
            fleet_setup.write_json(saved, answers)
            failure = fleet_setup.SetupError("Restart interrupted")
            with patch.object(irc_server, "STATE", path), patch.object(irc_server, "ETC", etc), \
                    patch.object(irc_server, "check_running_accounts"), \
                    patch.object(irc_server, "restart", side_effect=[failure, failure]):
                with self.assertRaisesRegex(fleet_setup.SetupError, "Restart interrupted"):
                    with irc_server.update_service() as activate:
                        override.write_text("New service may hold HQ grants")
                        activate({**answers, "hqEnabled": True})
            self.assertTrue(fleet_setup.read_json(saved)["hqEnabled"])
            self.assertEqual(override.read_text(), "Previous service")
            self.assertFalse((path / "hq-applied.json").exists())

    def test_refresh_removes_api_grants_after_interrupted_api_disablement(self):
        import irc_server

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            etc = path / "etc"
            etc.mkdir()
            answers = {"hqEnabled": True, "hqAdmins": ["admin"]}
            fleet_setup.write_json(path / "answers.json", answers)
            fleet_setup.write_json(etc / "channels.json", [{"name": "#org-hq", "apiAccounts": ["member"]}])

            def render(answers, db, accounts):
                self.assertEqual(accounts, set())
                fleet_setup.write_json(etc / "channels.json", [{"name": "#org-hq", "privateAccounts": ["admin"]}])

            with patch.object(irc_server, "STATE", path), patch.object(irc_server, "ETC", etc), \
                    patch.object(irc_server, "database", return_value=None), \
                    patch.object(irc_server, "render", side_effect=render), patch.object(irc_server, "restart") as restart:
                irc_server.refresh_hq()
                irc_server.refresh_hq()
                restart.assert_called_once()
            self.assertEqual(fleet_setup.read_json(path / "hq-applied.json")["privateAccounts"], ["admin"])

    def test_api_outage_does_not_block_installing_the_first_fleet(self):
        import irc_server

        answers = {"authApiUrl": "https://subspace.example.com"}
        with patch.object(irc_server, "read_api_roster",
                          side_effect=fleet_setup.SetupError("Roster unavailable")):
            self.assertIsNone(irc_server.hq_access(answers, 1))
            with self.assertRaisesRegex(fleet_setup.SetupError, "Roster unavailable"):
                irc_server.hq_access(answers, 2)

    def test_the_timer_runs_the_shared_server_refresh_command(self):
        import irc_server

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            with patch.object(irc_server, "SYSTEMD", path), patch.object(irc_server, "run") as run:
                irc_server.configure_hq_refresh(True)
                self.assertIn("ExecStart=/usr/local/sbin/subspace-setup irc-server refresh-hq",
                              (path / "subspace-irc-hq-refresh.service").read_text())
                self.assertIn("OnUnitInactiveSec=5min", (path / "subspace-irc-hq-refresh.timer").read_text())
                run.assert_called_with("systemctl", "enable", "--now", "subspace-irc-hq-refresh.timer")
                irc_server.configure_hq_refresh(False)
                run.assert_called_with("systemctl", "disable", "--now", "subspace-irc-hq-refresh.timer")

    def test_fleet_bundles_carry_the_standard_channels(self):
        import irc_server
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            fleet_setup.write_json(state / "answers.json", {"humans": ["admiral"]})
            bundle = {"fleet": "two", "accounts": [{"name": "two-nova", "password": "p1"}],
                      "channels": [{"name": "#two-starbase"}, {"name": "#two-lark"}], "humans": ["admiral"]}
            with patch.object(irc_server, "STATE", state), patch.object(irc_server, "render") as render, \
                    patch("sys.stdin") as stdin:
                stdin.read.return_value = fleet_setup.json.dumps(bundle)
                with self.assertRaisesRegex(fleet_setup.SetupError, f"#two-{COMMAND_SUFFIX}"):
                    irc_server.add("-")
                render.assert_not_called()


@unittest.skipUnless(sys.platform in {"darwin", "linux"}, "install.sh runs on macOS and Linux")
class DesktopAgentsViewTests(unittest.TestCase):
    def configure(self, directory, *args):
        script = Path(__file__).resolve().parents[2] / "install.sh"
        return subprocess.run(
            ["bash", str(script), "desktop", *args],
            env={**os.environ, "SUBSPACE_HOME": str(directory / "state"), "SUBSPACE_DESKTOP_DIR": str(directory)},
            check=False, capture_output=True, text=True,
        )

    def test_provisions_and_replaces_an_owner_only_connection(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            key = folder / "agentsview.key"
            key.touch(mode=0o600)
            key.write_text("fixture-view-key\n")
            path = folder / "agentsview" / "config.json"
            url = "https://fleet.example.com/agentsview"
            result = self.configure(folder, "--agentsview-url", url, "--agentsview-key-file", str(key))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn("fixture-view-key", result.stdout + result.stderr)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(path.read_text()), {"address": url, "apiKey": "fixture-view-key"})

            result = self.configure(folder, "--agentsview-url", url + "/")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(path.read_text())["apiKey"], "fixture-view-key")

            key.chmod(0o644)
            result = self.configure(folder, "--agentsview-url", url, "--agentsview-key-file", str(key))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("accessible only to its owner", result.stderr)
            self.assertEqual(json.loads(path.read_text())["apiKey"], "fixture-view-key")

            for address in ("http://fleet.example.com", "https://fleet.example.com/view{team}/", "https://fleet%zz.example.com/"):
                result = self.configure(folder, "--agentsview-url", address)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(json.loads(path.read_text())["address"], url)

            result = self.configure(folder, "--agentsview-url", "http://127.0.0.1:8080")
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(json.loads(path.read_text())["apiKey"], "fixture-view-key")

            result = self.configure(folder, "--agentsview-url", "http://127.0.0.1:8080", "--agentsview-clear-key")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(path.read_text()), {"address": "http://127.0.0.1:8080", "apiKey": ""})

    def test_applies_the_fleet_choice_to_the_desktop_config(self):
        installer = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / "targets" / "example"
            state.mkdir(parents=True)
            (state / "target.env").write_text("KIND=remote\nHOST=ops@vm.example.com\nPORT=22\nIDENTITY=\nPROXY=\n")
            summary = state / "summary.env"
            config = root / "desktop" / "config.json"
            config.parent.mkdir()
            environment = {**os.environ, "SUBSPACE_HOME": str(root), "SUBSPACE_DESKTOP_DIR": str(config.parent)}
            commands = [["bash", str(installer / "install.sh")]]
            if shutil.which("pwsh"):
                ssh = root / "ssh.exe"
                ssh.write_text("#!/bin/sh\nexit 1\n")
                ssh.chmod(0o755)
                environment["PATH"] = f"{root}:{environment['PATH']}"
                posix_install_ps1(installer / "install.ps1", root / "install.ps1")
                commands.append(["pwsh", "-NoProfile", "-File", str(root / "install.ps1")])

            def provision(choice, *options):
                summary.write_text(
                    "SUBSPACE_FLEET_SLUG=example\nSUBSPACE_IRC_MODE=remote\nSUBSPACE_IRC_HOST=irc.example.com\n"
                    "SUBSPACE_IRC_PORT=6697\nSUBSPACE_ADMIN_ACCOUNT=operator\nSUBSPACE_STARGATE_API=0\n" + choice)
                result = subprocess.run([*command, "desktop", "--target", "example", *options], env=environment,
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

            for command in commands:
                with self.subTest(shell=command[0]):
                    config.unlink(missing_ok=True)
                    universe = config.parent / "fleet-universe"
                    universe.unlink(missing_ok=True)
                    provision("SUBSPACE_AGENTSVIEW=1\n")
                    self.assertFalse(config.exists())
                    self.assertEqual(universe.read_text(), "space\n")
                    provision("SUBSPACE_FLEET_UNIVERSE=movies\n")
                    self.assertEqual(universe.read_text(), "movies\n")
                    provision("SUBSPACE_FLEET_UNIVERSE=business\n")
                    self.assertEqual(universe.read_text(), "business\n")
                    provision("")
                    self.assertEqual(universe.read_text(), "space\n")
                    provision("SUBSPACE_FLEET_UNIVERSE=space\n")
                    self.assertEqual(universe.read_text(), "space\n")
                    original = {"boards": {"irc": False}, "autoRefresh": False}
                    config.write_text(json.dumps(original))
                    provision("SUBSPACE_AGENTSVIEW=0\n")
                    self.assertEqual(json.loads(config.read_text()),
                                     {**original, "boards": {"irc": False, "agentsview": False},
                                      "agentsViewDisabledByInstaller": True})
                    before = config.read_bytes()
                    provision("")  # Older installers exported neither the choice nor a port.
                    self.assertEqual(config.read_bytes(), before)
                    provision("SUBSPACE_AGENTSVIEW=1\n")
                    self.assertEqual(json.loads(config.read_text()),
                                     {**original, "boards": {"irc": False, "agentsview": True}})
                    config.write_text(json.dumps({**original, "boards": {"irc": False, "agentsview": False}}))
                    manual = config.read_bytes()
                    provision("SUBSPACE_AGENTSVIEW=0\n")
                    provision("SUBSPACE_AGENTSVIEW=1\n")
                    self.assertEqual(config.read_bytes(), manual)

                    view = config.parent / "agentsview" / "config.json"
                    view.parent.mkdir(exist_ok=True)
                    address = "https://fleet.example.com/agentsview"
                    saved = {"address": address, "apiKey": "fixture-view-key"}
                    view.write_text(json.dumps(saved))
                    config.unlink()
                    provision("SUBSPACE_AGENTSVIEW=0\n", "--agentsview-url", address + "/")
                    self.assertEqual(json.loads(view.read_text()), saved)
                    self.assertIs(json.loads(config.read_text())["boards"]["agentsview"], False)
                    provision("SUBSPACE_AGENTSVIEW=1\n", "--agentsview-url", address, "--agentsview-clear-key")
                    self.assertEqual(json.loads(view.read_text()), {"address": address, "apiKey": ""})
                    self.assertIs(json.loads(config.read_text())["boards"]["agentsview"], True)

                    default_state = root / "targets" / "subspace-fleet"
                    default_state.mkdir(exist_ok=True)
                    shutil.copyfile(state / "target.env", default_state / "target.env")
                    (default_state / "summary.env").write_text(
                        summary.read_text().replace("SUBSPACE_AGENTSVIEW=1", "SUBSPACE_AGENTSVIEW=0"))
                    before = config.read_bytes()
                    standalone = [*command, "desktop", "--agentsview-url", address]
                    result = subprocess.run(standalone, env=environment, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(config.read_bytes(), before)

                    view.write_text(json.dumps([saved]))
                    result = subprocess.run(standalone, env=environment, capture_output=True, text=True)
                    self.assertNotEqual(result.returncode, 0)


            command = commands[0]
            python = root / "python3"
            python.write_text("#!/bin/sh\nexit 1\n")
            python.chmod(0o755)
            environment["PATH"] = f"{root}:{environment['PATH']}"
            config.write_bytes(manual)
            provision("SUBSPACE_AGENTSVIEW=1\n")
            self.assertEqual(config.read_bytes(), manual)


if __name__ == "__main__":
    argparse.ArgumentParser(description=__doc__).parse_args()
    unittest.main()
