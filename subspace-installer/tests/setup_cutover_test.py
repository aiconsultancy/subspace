"""Guided setup's source selection, cutover and rename against disposable local Git repositories, beside the rest
of setup's cutover tests in setup_test.py."""

import contextlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import stargate_source_fixture as stargate_fixture  # noqa: E402
from stargate_source_fixture import BUN_DIGEST, FORK, REPO, SourcePreflightCase, stage_stargate  # noqa: E402
import setup_stubs  # noqa: E402
import stargate_source as source_tools  # noqa: E402
import engineer_git  # noqa: E402

setup = stargate_fixture.load_setup()
runtime = setup.runtime
run_plan = setup.installer_plan
real_irc_source = setup.irc_source  # setup_stubs replaces it while this module's tests run.
NETWORK = setup.private_network.Network.parse("fleet.example.com,eth0,10.20.1.4,10.21.0.0/24")


def setUpModule():
    stargate_fixture.install_stubs()


class SetupCutoverTest(SourcePreflightCase):
    def payload_irc(self, name, populate):
        """A payload's subspace-irc folder populated by populate, and the Subspace commit that tracks it as it is."""
        payload = self.root / name
        source = payload / "subspace-irc"
        (source / "nested").mkdir(parents=True)
        (source / "compose.yaml").write_bytes(b"services: {}\r\n")
        (source / "nested/helper").write_text("fixture\n")
        (source / "nested/helper").chmod(0o755)
        populate(source)
        tracked = self.root / f"{name}-subspace"
        shutil.copytree(payload, tracked, symlinks=True)
        isolated = ["-c", "core.excludesFile=/dev/null", "-c", "core.autocrlf=false", "-c", "user.name=Fixture",
                    "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false"]
        self.git(tracked, "init", "--quiet")
        self.git(tracked, *isolated, "add", "--all", "--force")
        self.git(tracked, *isolated, "commit", "--quiet", "-m", "Fixture Subspace")
        return payload, tracked, self.git(tracked, "rev-parse", "HEAD")

    def verified(self, repository, commit):
        return engineer_git.read_subtree(repository, {0, os.getuid()}, engineer_git.run, commit, "subspace-irc",
                                         check=setup.fleet_sections.canonical_irc_tree)

    def test_setup_and_the_verifier_accept_the_same_projection(self):
        def populate(source):
            # Ignore files are not consulted: a comment-only edit, or one ignoring a shipped file, changes nothing.
            (source / ".gitignore").write_text("# a comment-only edit\nnested/\ncompose.yaml\n")
        payload, tracked, commit = self.payload_irc("accepted", populate)
        (payload / "subspace-irc/nested/.env").write_text("never tracked, and left out at any depth\n")
        excludes = self.root / "excludes"
        excludes.write_text("compose.yaml\nhelper\n")
        config = self.root / "gitconfig"
        config.write_text(f"[core]\nexcludesFile = {excludes}\nautocrlf = true\nfileMode = false\n")
        self.assertIsNone(setup.fleet_sections.irc_payload_problem(payload / "subspace-irc"))
        work = self.root / "generated-irc"
        with patch.object(setup, "PAYLOAD", payload), patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": str(config)}):
            revision = real_irc_source(work)
        tree = self.verified(tracked, commit)
        self.assertIsNotNone(tree)
        self.assertEqual(setup.fleet_sections.irc_payload_commit(tree), revision)
        listed = self.git(work, "ls-tree", "-r", revision)
        self.assertIn("100755 blob", listed)
        self.assertIn("subspace-irc/nested/helper", listed)
        self.assertNotIn("nested/.env", listed)
        blob = self.git(work, "rev-parse", f"{revision}:subspace-irc/compose.yaml")
        self.assertEqual(blob, engineer_git.object_id("blob", b"services: {}\r\n"))

    def test_setup_and_the_verifier_reject_the_same_projections(self):
        for name, populate in (("symlink", lambda source: (source / "link").symlink_to("compose.yaml")),
                               ("attributes", lambda source: (source / ".gitattributes").write_text("* text\n")),
                               ("module", lambda source: (source / ".gitmodules").write_text("\n"))):
            with self.subTest(name):
                payload, tracked, commit = self.payload_irc(name, populate)
                # Setup still commits the folder, as before, but then declares no payload derivation.
                self.assertIsNotNone(setup.fleet_sections.irc_payload_problem(payload / "subspace-irc"))
                with patch.object(setup, "PAYLOAD", payload):
                    real_irc_source(self.root / f"{name}-irc")
                self.assertIsNone(self.verified(tracked, commit))
        missing = self.root / "missing/subspace-irc"
        missing.mkdir(parents=True)
        (missing / "README").write_text("no compose file\n")
        self.assertIsNotNone(setup.fleet_sections.irc_payload_problem(missing))
        answers = {"slug": "example", "name": "Example", "crew": {}, "operator": "operator", "admin": "admin",
                   "demo": False, "irc": "local"}
        for derived in (False, True):
            compose = setup.fleet_config(answers, [{"id": "atlas"}], "a" * 40, {"repo": REPO, "ref": self.commit},
                                         hook={}, irc_derived=derived)["irc"]["compose"]
            self.assertEqual(compose.get("payloadDerived", False), derived)

    def test_annotated_tag_object_is_refused_before_any_live_write(self):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.tag])
        before = self.snapshot()
        with self.assertRaisesRegex(setup.SetupError, "is not a commit SHA"):
            setup.setup(args)
        self.assertEqual(self.fetches, [REPO])
        self.assertEqual(self.snapshot(), before)
        self.install.assert_not_called()
        self.save.assert_not_called()

    def test_warm_cache_only_reuses_the_verified_repo_and_pin(self):
        self.installed_fleet(self.commit)
        cached = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "cache")))
        self.apply(cached)  # The unchanged repository and commit: its cache is reused offline.
        self.remotes[REPO] = self.root / "unreachable"
        with patch.object(source_tools, "CA_BUNDLE", self.root / "missing-ca"):
            source = setup.stage_selected(source_tools.StargateRequest(REPO, self.commit),
                                          directory=self.root / "warm")
        self.assertTrue((source.path / "fixture").is_file())
        self.assertEqual(self.fetches, [REPO, cached.as_uri()])
        before = self.snapshot()
        args = setup.parse_args([*self.argv, "--stargate-repo", FORK, "--stargate-ref", self.commit])
        count = len(self.fetches)
        # The other repository is asked (its release, then the commit), never the warm cache of this one.
        with self.assertRaisesRegex(setup.SetupError, f"Could not fetch Stargate .*{re.escape(FORK)}"):
            setup.setup(args)
        self.assertNotIn(cached.as_uri(), self.fetches[count:])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(source_tools.verify_installed(REPO, self.commit, cached, bun_digest=BUN_DIGEST).repo, REPO)
        with self.assertRaisesRegex(runtime.Invalid, "does not match the selected source"):
            source_tools.verify_installed(FORK, self.commit, cached, bun_digest=BUN_DIGEST)
        self.install.assert_not_called()
        self.save.assert_not_called()

    def switched_back(self):
        """Install REPO at the commit, then FORK at the same commit, which is applied: (REPO's generation, FORK's)."""
        self.installed_fleet(self.commit)
        first = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "first")))
        self.apply(first)
        self.remotes[FORK] = self.repo
        second = self.publish(self.build(stage_stargate(FORK, self.commit, self.root / "second")))
        self.apply(second)
        del self.fetches[:]
        return first, second

    def test_switching_back_proves_the_commit_at_a_repository_that_no_longer_serves_it(self):
        first, second = self.switched_back()
        self.remotes[REPO] = self.root / "unreachable"  # It stopped serving the commit; its old receipt remains.
        before, selectors = self.snapshot(), sorted((runtime.APP / "src").glob("*.current"))
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.commit])
        with self.assertRaisesRegex(setup.SetupError, f"Could not fetch Stargate .*{re.escape(REPO)}"):
            setup.setup(args)
        self.assertNotIn(first.as_uri(), self.fetches, "the old generation is not the proof")
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(sorted((runtime.APP / "src").glob("*.current")), selectors)
        self.assertEqual(runtime.applied_stargate(), second)
        self.install.assert_not_called()
        self.save.assert_not_called()

    def test_switching_back_to_a_repository_that_still_serves_the_commit_asks_it(self):
        first, _ = self.switched_back()
        source = setup.stage_selected(source_tools.StargateRequest(REPO, self.commit),
                                      directory=self.root / "back")
        self.assertEqual((source.repo, source.ref), (REPO, self.commit))
        self.assertEqual(self.fetches, [REPO])
        self.assertNotIn(first.as_uri(), self.fetches)

    def test_returning_to_an_older_commit_of_the_same_repository_proves_it_is_still_served(self):
        # X, then Y of the same repository: X's selector and generation stay (prune removes only Y's peers).
        self.installed_fleet(self.commit)
        older = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "older")))
        self.apply(older)
        (self.repo / "fixture").write_text("Newer source\n")
        self.git(self.repo, "commit", "--quiet", "-am", "Newer source")
        newer = self.publish(self.build(stage_stargate(REPO, self.git(self.repo, "rev-parse", "HEAD"),
                                                       self.root / "newer")))
        self.apply(newer)
        self.assertTrue(older.is_dir())
        # The repository no longer serves X: its history was replaced.
        replaced = self.root / "replaced"
        shutil.copytree(self.repo, replaced, ignore=shutil.ignore_patterns(".git"))
        self.git(replaced, "init", "--quiet")
        self.git(replaced, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit",
                 "--quiet", "--allow-empty", "-m", "Replaced history")
        self.remotes[REPO] = replaced
        del self.fetches[:]
        before, selectors = self.snapshot(), sorted((runtime.APP / "src").glob("*.current"))
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.commit])
        with self.assertRaisesRegex(setup.SetupError, f"Could not fetch Stargate .*{re.escape(REPO)}"):
            setup.setup(args)
        self.assertNotIn(older.as_uri(), self.fetches, "the older generation is not the proof")
        self.assertEqual((self.snapshot(), sorted((runtime.APP / "src").glob("*.current"))), (before, selectors))
        self.install.assert_not_called()
        self.save.assert_not_called()

    def test_rendered_settings_alone_do_not_vouch_for_the_running_source(self):
        # A failed REPO -> FORK install: FORK's generation is published and rendered, but REPO's still runs.
        self.installed_fleet(self.commit)
        running = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "running")))
        self.apply(running)
        self.remotes[FORK] = self.repo
        rendered = self.publish(self.build(stage_stargate(FORK, self.commit, self.root / "rendered")))
        self.render(rendered)
        self.assertEqual(runtime.installed_stargate(), source_tools.StargatePin(REPO, self.commit))
        self.remotes[FORK] = self.root / "unreachable"
        del self.fetches[:]
        with self.assertRaisesRegex(setup.SetupError, f"Could not fetch Stargate .*{re.escape(FORK)}"):
            setup.stage_selected(source_tools.StargateRequest(FORK, self.commit),
                                 directory=self.root / "next")
        self.assertNotIn(rendered.as_uri(), self.fetches)
        # A launch record from an earlier start, or none, establishes nothing either.
        self.invocation = "2" * 32
        self.assertIsNone(runtime.installed_stargate())
        runtime.fleet_sections.launch_record(runtime.PRIMARY_GATEWAY).unlink()
        self.invocation = "1" * 32
        self.assertIsNone(runtime.installed_stargate())

    def test_the_running_source_needs_the_live_process_and_a_settled_unit(self):
        self.installed_fleet(self.commit)
        running = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "running")))
        self.apply(running)
        pin = source_tools.StargatePin(REPO, self.commit)
        self.assertEqual(runtime.installed_stargate(), pin)
        # The record and InvocationID agree, but the main process runs another generation: a restart without a
        # daemon-reload ran newly rendered settings while ExecStartPre measured the unit file's checkout.
        self.remotes[FORK] = self.repo
        self.running = self.publish(self.build(stage_stargate(FORK, self.commit, self.root / "other")))
        self.assertIsNone(runtime.installed_stargate())
        self.running = running
        # Three samples bracket the evidence (the first, the Engineer's recheck and a final one after the receipt):
        # a job queued in any, a missing Job property, another state, start or main process: nothing is running.
        for change in ({"Job": "4321"}, {"Job": None}, {"ActiveState": "reloading"}, {"InvocationID": "3" * 32},
                       {"MainPID": "4343"}):
            for sample in (0, 2) if "ActiveState" in change else range(3):  # The recheck compares the start alone.
                with self.subTest(change=change, sample=sample):
                    self.samples = [{}] * sample + [change]
                    self.assertIsNone(runtime.installed_stargate())
        self.assertEqual(runtime.installed_stargate(), pin)
        # A receipt that relabels the running generation as another repository's.
        receipt = running / source_tools.RECEIPT
        original = receipt.read_text()
        receipt.write_text(original.replace(REPO, FORK, 1))
        self.assertIsNone(runtime.installed_stargate())
        receipt.write_text(original)
        # Without invocation evidence the launch record is not read at all.
        self.running = None
        with patch.object(runtime.engineer_observe, "read_launch", side_effect=AssertionError("read")):
            self.assertIsNone(runtime.installed_stargate())
        self.running = running
        # An untrusted record, or a FIFO in its place, establishes nothing, without hanging.
        with patch.object(runtime.engineer_observe.engineer_trust, "INSTALLER_OWNERS", frozenset()):
            self.assertIsNone(runtime.installed_stargate())
        record = runtime.fleet_sections.launch_record(runtime.PRIMARY_GATEWAY)
        record.unlink()
        os.mkfifo(record)
        found = []
        reader = threading.Thread(target=lambda: found.append(runtime.installed_stargate()), daemon=True)
        reader.start()
        reader.join(10)
        self.assertFalse(reader.is_alive(), "a FIFO record must not block")
        self.assertEqual(found, [None])

    def test_a_fifo_receipt_is_a_cache_miss_without_hanging(self):
        self.installed_fleet(self.commit)
        running = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "running")))
        self.apply(running)
        pin = source_tools.StargatePin(REPO, self.commit)
        receipt = running / source_tools.RECEIPT
        receipt.unlink()
        os.mkfifo(receipt)
        # The running generation's receipt, then the cached one's (its selected generation is the same here).
        for read in (runtime.installed_stargate, lambda: source_tools.previous_source(runtime.APP, REPO, self.commit,
                                                                                      pin)[1]):
            found = []
            reader = threading.Thread(target=lambda: found.append(read()), daemon=True)
            reader.start()
            reader.join(10)
            self.assertFalse(reader.is_alive(), "a FIFO receipt must not block")
            self.assertEqual(found, [None])
        # A cache miss is proved at the remote, which still serves the commit.
        del self.fetches[:]
        with patch.object(runtime, "installed_stargate", return_value=pin):
            staged = stage_stargate(REPO, self.commit, self.root / "proved")
        self.assertEqual((staged.repo, self.fetches), (REPO, [REPO]))

    def test_rename_checks_the_installed_resolution_without_losing_automatic_upgrades(self):
        self.installed_fleet(self.commit)
        self.remotes[runtime.STARGATE_REPO] = self.repo
        answers = json.loads((self.inputs / "answers.json").read_text())
        answers["stargate"] = {"repo": runtime.STARGATE_REPO, "ref": "latest"}
        for root, ref in ((self.inputs, "a" * 40), (self.etc, self.commit)):
            path = root / "fleet.json"
            fleet = json.loads(path.read_text())
            fleet["stargate"] = {"repo": runtime.STARGATE_REPO, "resolvedRef": ref}
            path.write_text(json.dumps(fleet))
        scratch = self.root / "switch"
        scratch.mkdir()
        with patch.object(setup, "latest_stargate", side_effect=AssertionError("upgrade during rename")):
            checked, _ = setup.check_switch(answers, setup.Scratch(scratch), dry_run=True)
        self.assertEqual(checked.config["stargate"], {"repo": runtime.STARGATE_REPO, "resolvedRef": self.commit})
        self.assertIsNone(setup.gather(setup.parse_args(self.argv), answers)["stargateRequest"].ref)

    def test_rename_rejects_an_unavailable_pin_even_with_the_api_off(self):
        self.installed_fleet("a" * 40)
        before = self.snapshot()
        with self.assertRaisesRegex(setup.SetupError, "Could not fetch Stargate"):
            setup.rename_officers(["--inputs", str(self.inputs), "--no-api-records"])
        self.assertEqual(self.fetches, [REPO])
        self.assertEqual(self.snapshot(), before)
        self.install.assert_not_called()
        self.save.assert_not_called()

    def test_repo_without_pin_is_only_allowed_for_public_source(self):
        with self.assertRaisesRegex(runtime.Invalid, r"requires stargate\.ref"):
            runtime.stargate_source({"repo": FORK}, runtime.STARGATE_REF, "Stargate source")
        self.assertEqual(setup.resolve_stargate(setup.stargate_request(None, self.commit, {"repo": FORK})).pin(),
                         {"repo": FORK, "ref": self.commit})

    def test_feature_checks_and_installer_share_the_staged_checkout(self):
        source = setup.stage_selected(source_tools.StargateRequest(REPO, self.commit),
                                      directory=self.root / "stage")
        self.assertTrue((source.path / "fixture").is_file())

        def result(*command, **_):
            path = command[command.index("--plan-result") + 1]
            path.write_text(json.dumps(runtime.PlanResult(None, (), False, False, False).wire()))

        with patch.object(setup, "run", side_effect=result) as command:
            run_plan(self.inputs / "fleet.json", self.inputs / "fleet.secrets.json", source)
        self.assertEqual(command.call_args.args[1:8], ("--dry-run", "--config", self.inputs / "fleet.json", "--secrets",
                                                       self.inputs / "fleet.secrets.json", "--stargate-checkout",
                                                       source.path))
        self.assertEqual(self.fetches, [REPO])

    def test_missing_prerequisites_are_reported_without_fetching(self):
        with patch.object(source_tools.shutil, "which", return_value=None), \
                self.assertRaisesRegex(setup.SetupError, "Install git"):
            setup.stage_selected(source_tools.StargateRequest(REPO, self.commit),
                                 directory=self.root / "stage")
        with patch.object(source_tools, "CA_BUNDLE", self.root / "missing-ca"), self.assertRaisesRegex(runtime.Invalid, "Install ca-certificates"):
            stage_stargate(REPO, self.commit, self.root / "stage")
        self.assertFalse(self.fetches)

    def test_guided_cutover_refuses_a_changed_registry_before_any_live_operation(self):
        registry = self.etc / "fleet-checkouts.json"
        prepare = setup.installer_prepare

        def change_registry(*args, **kwargs):
            checked = prepare(*args, **kwargs)
            runtime.write_private(registry, b'[{"id":"added","url":"https://github.com/example/added.git"}]')
            return checked

        before = list(self.inputs.iterdir())
        argv = [arg for arg in self.argv if arg != "--no-api"]
        # A new fleet on a private network, so set up for workstation pairing: it needs its owner's address.
        args = setup.parse_args([*argv, "--stargate-repo", REPO, "--stargate-ref", self.commit,
                                 "--irc-auth", "password", "--no-decision-outcome-dms",
                                 "--admin-email", "aubrey@example.com"])
        ingress = SimpleNamespace(quiesce=unittest.mock.Mock())
        with patch.object(setup, "installer_prepare", side_effect=change_registry), \
                patch.object(setup.private_network.Network, "parse", return_value=NETWORK), \
                patch.object(setup, "planned_private_ingress", return_value=ingress), \
                patch.object(setup, "api_up") as api, patch.object(setup, "gateway_cutover") as gateway, \
                patch.object(setup, "installer_apply") as apply, setup_stubs.host_commands(setup), \
                self.assertRaisesRegex(setup.SetupError, "checkout registry changed after prepare"):
            setup.setup(args)
        for operation in (api, gateway, ingress.quiesce, apply):
            operation.assert_not_called()
        self.assertEqual(list(self.inputs.iterdir()), before)

    def test_prepare_refuses_an_installed_pin_changed_after_setup_read_it(self):
        # Setup reads the installed inputs (the pin among them) before prepare's child captures its own baseline:
        # a change in between is refused by prepare, not adopted as its baseline.
        installed = self.etc / "fleet.json"
        prepare = setup.installer_prepare
        seen = []

        def change_pin(*args, **kwargs):
            seen.append(kwargs.get("installed_baseline"))
            fleet = runtime.read_json(installed, private=True) if installed.exists() else {}
            pinned = {**fleet, "stargate": {"repo": REPO, "ref": "c" * 40}}
            runtime.write_private(installed, json.dumps(pinned).encode())
            return prepare(*args, **kwargs)

        before = list(self.inputs.iterdir())
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.commit,
                                 "--irc-auth", "password", "--no-decision-outcome-dms"])
        with patch.object(setup, "installer_prepare", side_effect=change_pin), \
                patch.object(setup, "api_up") as api, patch.object(setup, "gateway_cutover") as gateway, \
                patch.object(setup, "installer_apply") as apply, setup_stubs.host_commands(setup), \
                self.assertRaisesRegex(setup.SetupError, "changed while setup was reading them"):
            setup.setup(args)
        self.assertTrue(seen and seen[0] is not None, "setup hands prepare its own capture")
        for operation in (api, gateway, apply):
            operation.assert_not_called()
        self.assertEqual(list(self.inputs.iterdir()), before)

    def test_guided_cutover_refuses_a_reservations_only_change_before_any_live_operation(self):
        reservations = self.etc / "repository-sources.json"
        prepare = setup.installer_prepare

        def reserve(*args, **kwargs):
            checked = prepare(*args, **kwargs)
            runtime.write_private(reservations, b'{"other":{"url":"https://github.com/example/other.git",'
                                                b'"private":false}}')
            return checked

        argv = [arg for arg in self.argv if arg != "--no-api"]
        # A new fleet on a private network, so set up for workstation pairing: it needs its owner's address.
        args = setup.parse_args([*argv, "--stargate-repo", REPO, "--stargate-ref", self.commit,
                                 "--irc-auth", "password", "--no-decision-outcome-dms",
                                 "--admin-email", "aubrey@example.com"])
        ingress = SimpleNamespace(quiesce=unittest.mock.Mock())
        with patch.object(setup, "installer_prepare", side_effect=reserve), \
                patch.object(setup.private_network.Network, "parse", return_value=NETWORK), \
                patch.object(setup, "planned_private_ingress", return_value=ingress), \
                patch.object(setup, "api_up") as api, patch.object(setup, "gateway_cutover") as gateway, \
                patch.object(setup, "installer_apply") as apply, setup_stubs.host_commands(setup), \
                self.assertRaisesRegex(setup.SetupError, "Installed fleet inputs changed after prepare"):
            setup.setup(args)
        for operation in (api, gateway, ingress.quiesce, apply):
            operation.assert_not_called()
        # The one reservation rule, at preflight, cutover and render: an installed ID keeps its URL and visibility.
        runtime.write_private(reservations, b'{"project":{"url":"https://github.com/example/old.git","private":false}}')
        with self.assertRaisesRegex(runtime.Invalid, "immutable for an installed ID"):
            runtime.check_repository_reservations({"project": {"url": "https://github.com/example/new.git",
                                                               "private": False}})

    def test_a_rejected_preflight_leaves_the_live_source_tree_untouched(self):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.commit])
        sources = sorted((runtime.APP / "src").iterdir())
        with patch.object(setup, "irc_source", real_irc_source), patch.object(setup, "FLEET_APP", runtime.APP), \
                patch.object(setup, "installer_prepare",
                             side_effect=setup.SetupError("preflight refused")) as prepare, \
                self.assertRaisesRegex(setup.SetupError, "preflight refused"):
            setup.setup(args)
        # The payload's IRC checkout was made in the private scratch and handed to prepare, never published.
        checkout = prepare.call_args.kwargs["irc_checkout"]
        self.assertEqual(checkout.name, "irc-source")
        self.assertFalse(checkout.is_relative_to(runtime.APP))
        self.assertEqual(sorted((runtime.APP / "src").iterdir()), sources)

    def finish_install(self):
        """install.sh's EXIT trap, and the installer's install_fleet() after it."""
        script = (setup.INSTALLER / "install.sh").read_text()
        finish = re.search(r"(?ms)^finish_install\(\) \{\n.*?^\}\n", script).group(0)
        return finish, script[script.index("install_fleet() {"):]

    def finish_program(self, finish, child, *, activated="false", invocations="", submitted="false", stop=0):
        """A shell that runs finish_install on child's failure, with runtime.py stop-gateways answering stop."""
        return (f"app={self.root} scratch= impeccable_stage= installer_lock_busy=false invocations={invocations} "
                f"services_submitted={submitted} activated={activated} cleanup_incomplete=false\n"
                f"python3() {{ echo \"$*\" >> {self.root / 'calls'}; return {stop}; }}\n"
                f"{finish}trap finish_install EXIT\n{child}  # a child fails\n")

    def test_a_failure_after_activation_is_retried_never_rolled_back(self):
        # install.sh: once activate-stargate has passed readiness, a failing fleetctl register exits 76, and a child's
        # own 76 before the commit point is an ordinary failure, as a child's 75 is.
        finish, install = self.finish_install()
        activation = re.search(r'activate-stargate\s+"\$\{render_options\[@\]\}"\s+"\$inputs"\s+activated=true', install)
        self.assertLess(activation.start(), re.search(r'"\$app/lib/fleetctl\.py"\s+register', install).start())
        for activated, child, code, notice in (("true", "false", runtime.POST_ACTIVATION_EXIT, True),
                                               ("false", "false", 1, False),
                                               ("true", "exit 76", runtime.POST_ACTIVATION_EXIT, True),
                                               ("false", "exit 76", 1, False)):
            with self.subTest(activated=activated, child=child):
                result = subprocess.run(["bash", "-euc", self.finish_program(finish, child, activated=activated)],
                                        capture_output=True, text=True)
                self.assertEqual((result.returncode, "gateway is active, but a later step failed" in result.stderr),
                                 (code, notice), result.stderr)
        # Setup: a PostActivationError, which the cutover's cleanup lets through without restoring anything.
        cutover = SimpleNamespace(fd=7, release=unittest.mock.Mock())
        prepared = SimpleNamespace(directory=self.root / "stage", late_path=self.root / "stage/late.json")
        commands = []

        def run(*args, **_):
            commands.append([str(arg) for arg in args])
            return runtime.POST_ACTIVATION_EXIT if args[0] == setup.INSTALLER / "install.sh" else 0

        with patch.object(setup, "run", side_effect=run), self.assertRaises(setup.PostActivationError):
            with setup.gateway_cutover(cutover, self.root / "revocations.nft"):
                setup.installer_apply(prepared, {}, cutover)
        self.assertEqual([command[0] for command in commands], [str(setup.INSTALLER / "install.sh")],
                         "no gateway stop and no metadata restore")
        cutover.release.assert_not_called()

    def test_ctrl_c_returns_the_exit_traps_classified_status_to_the_parent(self):
        finish, _ = self.finish_install()
        script = (setup.INSTALLER / "install.sh").read_text()
        traps = "trap 'exit 130' INT TERM HUP\ntrap finish_install EXIT"
        self.assertIn(traps, script)
        for activated, stop, expected in (("true", 0, runtime.POST_ACTIVATION_EXIT),
                                          ("false", 1, runtime.CLEANUP_INCOMPLETE_EXIT), ("false", 0, 130)):
            with self.subTest(activated=activated, stop=stop):
                marker = self.root / "child-sleeping"
                marker.unlink(missing_ok=True)
                program = self.finish_program(finish, "bash -c 'touch \"$MARKER\"; exec sleep 60'",
                                              activated=activated, invocations="fixture.json", stop=stop)
                with subprocess.Popen(["bash", "-euc", program.replace("trap finish_install EXIT", traps)],
                                      start_new_session=True, env={**os.environ, "MARKER": str(marker)},
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as parent:
                    try:
                        deadline = time.monotonic() + 5
                        while not marker.exists() and parent.poll() is None and time.monotonic() < deadline:
                            time.sleep(.01)
                        self.assertTrue(marker.exists(), "the child did not reach its foreground command")
                        os.killpg(parent.pid, signal.SIGINT)
                        _, stderr = parent.communicate(timeout=5)
                        self.assertEqual(parent.returncode, expected, stderr)
                    finally:
                        if parent.poll() is None:
                            os.killpg(parent.pid, signal.SIGKILL)

    def test_a_step_after_a_successful_apply_fails_as_post_activation_with_exit_76(self):
        # lockdown.sh apply, after the apply succeeded: post-activation, which nothing undoes.
        commands = []

        def run(*args, **_):
            commands.append([str(arg) for arg in args])
            if args[1:2] == ("apply",):
                raise setup.SetupError("lockdown.sh apply failed with exit code 1.")
            return ""

        answers = {"api": True, "irc": "local", "toolchains": "keep", "lockdown": True, "operator": "operator",
                   "sshFrom": [], "allowPorts": [], "access": "ssh", "agentDispatch": False}
        applied = setup.Applied(SimpleNamespace(initiative=None, verify_toolchains=False, demo_network_port=None,
                                                shared_api_target=None),
                                answers, [], {}, None, None, None, "", False, {"slug": "as-applied"},
                                setup.host_upload.SetupResults(), "development")
        values = {"SUBSPACE_CHANNELS": "#starbase #command #ship", "SUBSPACE_FLEET_NAME": "Example Fleet",
                  "SUBSPACE_FLEET_SLUG": "example-fleet", "SUBSPACE_PORTS": ""}
        # The steps go by the apply's own fleet.json, never the live file reopened.
        runtime.write_private(setup.FLEET_ETC / "fleet.json", b'{"slug": "changed since"}')
        stderr = io.StringIO()
        with patch.object(setup, "run", side_effect=run), patch.object(setup, "ownership_check") as ownership, \
                patch.object(setup, "summary", return_value=values), patch.object(setup, "irc_secret"), \
                patch.object(setup.private_network, "retire_account"), \
                patch.object(setup, "main", side_effect=lambda _: setup.finish_applied(applied)), \
                contextlib.redirect_stderr(stderr):
            self.assertEqual(setup.cli([]), runtime.POST_ACTIVATION_EXIT)
        self.assertIn("The new Stargate gateway is active, but a step after the fleet installer failed: lockdown.sh "
                      "apply failed", stderr.getvalue())
        # The summary's own reports, then the lockdown; no stop and no metadata restore.
        self.assertEqual([command[1] for command in commands], ["memory-summary", "status", "apply"])
        self.assertEqual(ownership.call_args.args[2], {"slug": "as-applied"})
        with patch.object(setup, "main", side_effect=setup.SetupError("refused")), \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(setup.cli([]), 1)

    def services_program(self, *, failing):
        """install.sh's start_services, prepare_services and submit_services, with finish_install, where systemctl
        and runtime.py record their calls and the step failing fails."""
        script = (setup.INSTALLER / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for name in ("finish_install", "start_services", "prepare_services", "submit_services",
                                         "contains", "validate_unit_names", "activate_units", "prepare_fleet_cutover",
                                         "unit_enablement_links", "reload_pending_units", "reload_unit_files"))
        etc, state, systemd = self.root / "etc", self.root / "state", self.root / "systemd"
        for directory in (etc / "staged-proxy", state, systemd):
            directory.mkdir(parents=True, exist_ok=True)
        unit = f"{runtime.PREFIX}gateway.service"
        (etc / "units").write_text(f"{unit}\n")
        (systemd / unit).write_text("[Install]\n")
        (etc / "staged-proxy/proxy.json").write_text("{}\n")
        calls = self.root / "calls"
        calls.unlink(missing_ok=True)
        return (f"app={self.root} etc={etc} state={state} scratch= impeccable_stage= installer_lock_busy=false "
                f"invocations={self.root / 'invocations.json'} services_submitted=false activated=false "
                "cleanup_incomplete=false no_systemd=false\n"
                "service_units=() service_publisher= after_cutover=() engineer_unit_names=() unit_files_reloaded=false\n"
                f"python3() {{ echo \"python3 $*\" >> {calls}; [[ \"$*\" != *\"{failing}\"* ]]; }}\n"
                f"systemctl() {{ echo \"systemctl $*\" >> {calls}; [[ \"$*\" != *\"{failing}\"* ]]; }}\n"
                f"grep() {{ command grep \"${{@:1:2}}\" {systemd}/\"${{3##*/}}\"; }}\n"
                f"{functions}trap finish_install EXIT\nstart_services\n")

    def test_cleanup_judges_by_evidence_and_counts_every_gateway_once_a_restart_is_submitted(self):
        # A failure inside start_services before the start reaches systemd (here the staged proxy's activation)
        # asks runtime.py to stop only the gateways whose invocation changed since render (an automatic restart runs
        # the candidate's settings); from a restart submission on, every recorded gateway counts (--all).
        invocations = self.root / "invocations.json"
        for failing, every in (("activate-proxy", False), ("enable", False), ("start -- subspace-fleet-gateway", False),
                               ("restart -- subspace-fleet-gateway", True)):
            if every:
                (self.root / "state/pending").touch()
            with self.subTest(failing=failing):
                result = subprocess.run(["bash", "-euc", self.services_program(failing=failing)],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 1, result.stderr)
                stops = [line.split()[3:] for line in (self.root / "calls").read_text().splitlines()
                         if "stop-gateways" in line]
                self.assertEqual(stops, [[str(invocations), *(["--all"] if every else [])]])
        # install.sh records the invocations before render writes the gateways' settings.
        install = self.finish_install()[1]
        recorded = re.search(r'record-invocations\s+"\$scratch/gateway-invocations\.json"', install)
        self.assertLess(recorded.start(), re.search(r"runtime\.py\"\s+render\b", install).start())

    def test_an_interrupted_apply_records_its_outcome_before_acting_on_the_interrupt(self):
        # Ctrl-C reaches setup and the installer alike. From the launch until the outcome is classified, setup only
        # notes it: a SIGINT while waiting, just as wait() returns, or a second one while setup says so, neither stops
        # it. The installer's status decides; only a pre-activation failure whose cleanup is complete restores.
        cutover = SimpleNamespace(fd=7, release=unittest.mock.Mock())
        prepared = SimpleNamespace(directory=self.root / "stage", late_path=self.root / "stage/late.json")

        def interrupt():
            os.kill(os.getpid(), signal.SIGINT)

        for status, error, restored in ((runtime.CLEANUP_INCOMPLETE_EXIT, setup.CleanupIncompleteError, False),
                                        (130, setup.SetupError, True), (-9, setup.CleanupIncompleteError, False),
                                        (0, setup.PostActivationError, False),
                                        (RuntimeError("lost the child"), setup.CleanupIncompleteError, False)):
            with self.subTest(status=status):
                commands, said, child = [], [], unittest.mock.MagicMock()
                child.__enter__.return_value = child
                if isinstance(status, Exception):
                    popen = unittest.mock.Mock(side_effect=status)
                else:
                    def wait(status=status):
                        interrupt()  # While the installer runs its own cleanup.
                        interrupt()  # And as wait() returns.
                        return status
                    child.wait.side_effect = wait
                    popen = unittest.mock.Mock(return_value=child)

                def say(message):
                    said.append(message)
                    if message.startswith("interrupted"):
                        interrupt()  # A second Ctrl-C while setup says so.

                with patch.object(setup, "run_to_completion", setup_stubs.REAL["run_to_completion"]), \
                        patch.object(setup.subprocess, "Popen", popen), patch.object(setup, "say", side_effect=say), \
                        patch.object(setup, "run", side_effect=lambda *args, **_: commands.append(args)), \
                        self.assertRaises(error) as raised:
                    with setup.gateway_cutover(cutover, self.root / "revocations.nft"):
                        setup.installer_apply(prepared, {}, cutover)
                self.assertNotIsInstance(raised.exception, KeyboardInterrupt)
                if error is setup.SetupError:
                    self.assertNotIsInstance(raised.exception,
                                             (setup.CleanupIncompleteError, setup.PostActivationError))
                self.assertEqual(any("restore-metadata" in map(str, command) for command in commands), restored)
                if status == -9:
                    self.assertIn("outcome is unknown", str(raised.exception))
                    self.assertIn("Check the fleet's gateway units, then run setup again", str(raised.exception))
                if status == runtime.CLEANUP_INCOMPLETE_EXIT:
                    self.assertIn("Stop them with systemctl", str(raised.exception))
                if not isinstance(status, Exception):
                    self.assertTrue(any(line.startswith("interrupted") for line in said))
                self.assertIs(signal.getsignal(signal.SIGINT), signal.default_int_handler, "the handler is back")

    def test_sigint_at_handler_restoration_or_after_apply_uses_the_recorded_permission(self):
        prepared = SimpleNamespace(directory=self.root / "stage", late_path=self.root / "stage/late.json")
        handler = signal.getsignal(signal.SIGINT)
        real_signal = signal.signal
        for status, at_restore, restored, expected in (
                (0, True, False, setup.PostActivationError), (76, True, False, setup.PostActivationError),
                (77, True, False, setup.CleanupIncompleteError), (130, True, True, setup.SetupError),
                (0, False, False, KeyboardInterrupt)):
            with self.subTest(status=status, at_restore=at_restore):
                cutover = SimpleNamespace(fd=7, restore_revocations=True)
                commands = []

                def restore_handler(signum, new):
                    previous = real_signal(signum, new)
                    if at_restore and signum == signal.SIGINT and new is handler:
                        signal.raise_signal(signal.SIGINT)
                    return previous

                with patch.object(setup, "run_to_completion", return_value=status), \
                        patch.object(signal, "signal", side_effect=restore_handler), \
                        patch.object(setup, "run", side_effect=lambda *args: commands.append(args)), \
                        self.assertRaises(expected):
                    with setup.gateway_cutover(cutover, self.root / "revocations.nft"):
                        setup.installer_apply(prepared, {}, cutover)
                        signal.raise_signal(signal.SIGINT)
                self.assertEqual(bool(commands), restored)
                self.assertEqual(cutover.restore_revocations, restored)

    def test_sigint_just_before_restoration_is_not_lost_after_success(self):
        prepared = SimpleNamespace(directory=self.root / "stage", late_path=self.root / "stage/late.json")
        cutover = SimpleNamespace(fd=7, restore_revocations=True)
        handler = signal.getsignal(signal.SIGINT)
        real_signal = signal.signal

        def restore_handler(signum, new):
            if signum == signal.SIGINT and new is handler:
                signal.raise_signal(signal.SIGINT)  # The deferring handler is still installed.
            return real_signal(signum, new)

        with patch.object(setup, "run_to_completion", return_value=0), \
                patch.object(signal, "signal", side_effect=restore_handler), patch.object(setup, "run") as restore, \
                self.assertRaises(setup.PostActivationError):
            with setup.gateway_cutover(cutover, self.root / "revocations.nft"):
                setup.installer_apply(prepared, {}, cutover)
        restore.assert_not_called()

    def test_an_unreadable_invocation_counts_as_changed_and_the_others_are_still_stopped(self):
        primary, secondary = f"{runtime.PREFIX}gateway.service", f"{runtime.PREFIX}gateway-opencode.service"
        for failure in (subprocess.TimeoutExpired("systemctl", 5), OSError("no systemctl")):
            with self.subTest(failure=type(failure).__name__), \
                    patch.object(runtime.subprocess, "run", side_effect=failure):
                self.assertIsNone(runtime.invocation_id(primary))
        invocations = self.root / "invocations.json"
        runtime.write_private(invocations, json.dumps({primary: "before", secondary: "before"}).encode())
        runtime.write_private(self.etc / "gateway-checks.json", json.dumps(
            [["ss-fleet-gateway", str(self.etc / (unit.removeprefix(runtime.PREFIX).removesuffix(".service") + ".json"))]
             for unit in (primary, secondary)]).encode())

        def show(command, **_):
            if "--property=Job" in command:
                return subprocess.CompletedProcess(command, 0, "", "")
            if command[-1] == primary:
                raise subprocess.TimeoutExpired(command, 5)
            return subprocess.CompletedProcess(command, 0, "Job=\nInvocationID=restarted\n", "")

        stopped = []
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime.subprocess, "run", side_effect=show), \
                patch.object(runtime, "stop_units", side_effect=lambda units: stopped.append(units) or True), \
                contextlib.redirect_stdout(io.StringIO()):
            runtime.stop_gateways(invocations)
        self.assertEqual(stopped, [[primary, secondary]], "the unreadable one and the changed one alike")

    def test_pending_start_without_an_invocation_is_cancelled_and_checked(self):
        unit = runtime.PRIMARY_GATEWAY
        before = self.root / "invocations.json"
        runtime.write_private(before, b"{}")
        job = subprocess.CompletedProcess([], 0, "Job=123\nInvocationID=\n", "")
        with (patch.object(runtime, "gateway_record", return_value=[SimpleNamespace(unit=unit)]),
              patch.object(runtime.subprocess, "run", return_value=job),
              patch.object(runtime, "stop_units", return_value=True) as stop,
              self.assertRaisesRegex(runtime.Invalid, "could not all be confirmed stopped")):
            runtime.stop_gateways(before)
        stop.assert_called_once_with([unit])

    def test_cleanup_reads_mains_gateway_record_and_leaves_its_live_gateways_running(self):
        # main's record: [user, settings] rows, each unit named by its settings file. With it, a render failure before
        # the new record is written stops nothing and fails no cleanup (no exit 77); after render wrote this
        # installer's record, a later pre-commit failure still leaves the unchanged live officer gateways running.
        record, invocations = self.etc / "gateway-checks.json", self.root / "invocations.json"
        old = [["ss-fleet-gateway", str(self.etc / "gateway.json")],
               ["ss-ouzel", str(self.etc / "gateway-agent-ouzel.json")]]
        primary, ouzel = f"{runtime.PREFIX}gateway.service", f"{runtime.PREFIX}gateway-agent-ouzel.service"
        live = {primary: "live-primary", ouzel: "live-ouzel"}
        stopped = []
        with patch.object(runtime, "ETC", self.etc), \
                patch.object(runtime, "invocation_id", side_effect=lambda unit: live.get(unit, "")), \
                patch.object(runtime, "stop_units", side_effect=lambda units: stopped.append(units) or True), \
                contextlib.redirect_stdout(io.StringIO()):
            record.unlink(missing_ok=True)
            self.assertIsNone(runtime.gateway_record())
            runtime.write_private(record, json.dumps(old).encode())
            self.assertEqual([check.unit for check in runtime.gateway_record()], [primary, ouzel])
            runtime.record_invocations(invocations)
            self.assertEqual(runtime.read_json(invocations, private=True), live)
            runtime.stop_gateways(invocations)  # Render failed before writing its record.
            # Render wrote this installer's record, with a new secondary that never ran, then a step failed.
            runtime.write_private(record, json.dumps(
                [*old, ["ss-fleet-gateway", str(self.etc / "gateway-opencode.json")]]).encode())
            runtime.stop_gateways(invocations)
            # Only a truly corrupt record leaves the candidates unknown (exit 77).
            runtime.write_private(record, b'[["only one field"]]')
            with self.assertRaisesRegex(runtime.Invalid, "candidate gateways are unknown"):
                runtime.stop_gateways(invocations)
            runtime.write_private(record, json.dumps([*old, ["ss-ouzel", str(self.etc / "engine-ouzel.json")]]).encode())
            with self.assertRaisesRegex(runtime.Invalid, "candidate gateways are unknown"):
                runtime.stop_gateways(invocations)
        self.assertEqual(stopped, [[primary], [primary]], "only the corrupt rosters stop unchanged live gateways")

    def test_first_gateway_retry_after_saving_config_but_before_render(self):
        invocations = self.root / "invocations.json"
        runtime.write_private(self.etc / "fleet.json", b"{}")
        units = SimpleNamespace(returncode=0, stdout="other.service enabled enabled\n")

        def systemctl(command, **_):
            if command[1] == "list-unit-files":
                self.assertIn("--type=service", command)
                self.assertNotIn("subspace-fleet-gateway*.service", command)
                return units
            return SimpleNamespace(returncode=0, stdout="")

        with (patch.object(runtime, "UNITS", self.etc / "units"),
              patch.object(runtime, "RETIRED_UNITS", self.etc / "retired-units"),
              patch.object(runtime, "SYSTEMD", self.root),
              patch.object(runtime.subprocess, "run", side_effect=systemctl)):
            runtime.record_invocations(invocations)
            self.assertEqual(json.loads(invocations.read_text()), {})
            units.stdout += "subspace-fleet-gateway.service disabled enabled\n"
            self.assertFalse(runtime.first_gateway_install())
            units.stdout, units.returncode = "", 1
            self.assertFalse(runtime.first_gateway_install())

    def test_a_missing_installed_roster_blocks_render_and_an_empty_or_missing_candidate_is_unknown(self):
        record = self.etc / "gateway-checks.json"
        invocations = self.root / "invocations.json"
        runtime.write_private(invocations, b"{}")
        with (patch.object(runtime, "ETC", self.etc), patch.object(runtime, "first_gateway_install", return_value=False),
              patch.object(runtime, "stop_units", return_value=True)):
            with self.assertRaisesRegex(runtime.Invalid, "missing; refusing to render"):
                runtime.record_invocations(invocations)
            with self.assertRaisesRegex(runtime.Invalid, "candidate gateways are unknown"):
                runtime.stop_gateways(invocations, every=True)
            runtime.write_private(record, b"[]")
            with self.assertRaisesRegex(runtime.Invalid, "candidate gateways are unknown"):
                runtime.stop_gateways(invocations, every=True)

    def test_guided_failure_keeps_revocations_while_a_restart_could_load_candidate_settings(self):
        finish, _ = self.finish_install()
        for recorded, expected in (("", 1), (self.root / "invocations.json", runtime.CLEANUP_INCOMPLETE_EXIT)):
            with self.subTest(recorded=recorded):
                program = self.finish_program(finish, "false", invocations=recorded)
                result = subprocess.run(["bash", "-euc", "action=apply-prepared\n" + program],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, expected, result.stderr)

    def test_cleanup_confirms_every_candidate_stopped_before_revocations_are_restored(self):
        # install.sh: with no invocations recorded (a failure before render), nothing is stopped. After, the
        # installer asks runtime.py to stop the gateways by evidence (--all once a restart was submitted), and exits
        # 77 unless each is confirmed stopped; a child's own 77 is an ordinary failure.
        finish, _ = self.finish_install()
        calls, invocations = self.root / "calls", self.root / "invocations.json"
        stop_call = [f"{self.root}/lib/runtime.py", "stop-gateways", str(invocations)]
        for recorded, submitted, stop, child, code, called in (
                ("", "false", 0, "false", 1, None), (invocations, "false", 0, "false", 1, stop_call),
                (invocations, "true", 0, "false", 1, [*stop_call, "--all"]),
                (invocations, "true", 1, "false", runtime.CLEANUP_INCOMPLETE_EXIT, [*stop_call, "--all"]),
                ("", "false", 0, "exit 77", 1, None)):
            with self.subTest(recorded=recorded, submitted=submitted, stop=stop, child=child):
                calls.unlink(missing_ok=True)
                program = self.finish_program(finish, child, invocations=recorded, submitted=submitted, stop=stop)
                result = subprocess.run(["bash", "-euc", program], capture_output=True, text=True)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(calls.read_text().split() if calls.exists() else None, called)
        # runtime.py stop-gateways, by evidence: the primary restarted after render (between render and the start's
        # submission, say, before a proxy failure) runs the candidate's settings, so it is stopped and confirmed;
        # the unchanged live secondary and the new one that never ran are left alone. Once a restart was submitted,
        # each counts.
        primary, healthy, new = (f"{runtime.PREFIX}gateway{suffix}.service"
                                 for suffix in ("", "-opencode", "-agent-ouzel"))
        checks = [[user, str(self.etc / (unit.removeprefix(runtime.PREFIX).removesuffix(".service") + ".json"))]
                  for user, unit in (("ss-fleet-gateway", primary), ("ss-fleet-gateway", healthy), ("ss-ouzel", new))]
        runtime.write_private(self.etc / "gateway-checks.json", json.dumps(checks).encode())
        runtime.write_private(invocations, json.dumps({primary: "before", healthy: "live"}).encode())
        now = {primary: "restarted", healthy: "live", new: ""}
        stopped, confirmed = [], [True]
        with patch.object(runtime, "gateway_job_clear", return_value=True), patch.object(runtime, "ETC", self.etc), patch.object(runtime, "invocation_id", side_effect=now.get), \
                patch.object(runtime, "stop_units", side_effect=lambda units: stopped.append(units) or confirmed[0]), \
                contextlib.redirect_stdout(io.StringIO()):
            runtime.stop_gateways(invocations)
            runtime.stop_gateways(invocations, every=True)
            confirmed[0] = False  # A unit that does not stop.
            with self.assertRaisesRegex(runtime.Invalid, "could not all be confirmed stopped"):
                runtime.stop_gateways(invocations)
            now[healthy] = None  # One that cannot be read counts as changed.
            confirmed[0] = True
            runtime.stop_gateways(invocations)
        self.assertEqual(stopped, [[primary], [primary, healthy, new], [primary], [primary, healthy]])
        # A record that cannot be read leaves the candidates unknown: the primary is stopped as a best effort, and
        # the cleanup still fails (install.sh exits 77, above).
        runtime.write_private(self.etc / "gateway-checks.json", b"not json")
        stopped.clear()
        with patch.object(runtime, "ETC", self.etc), \
                patch.object(runtime, "stop_units", side_effect=lambda units: stopped.append(units) or True), \
                self.assertRaisesRegex(runtime.Invalid, "candidate gateways are unknown"):
            runtime.stop_gateways(invocations)
        self.assertEqual(stopped, [[primary]])
        # Setup restores the revocations after an ordinary failure, the installer's own cleanup done, and after one
        # before the apply started anything (isolation, docker, the API); never after exit 77, and it stops nothing.
        cutover = SimpleNamespace(fd=7, release=unittest.mock.Mock())
        prepared = SimpleNamespace(directory=self.root / "stage", late_path=self.root / "stage/late.json")
        for exit_code, error, restored in ((1, setup.SetupError, True),
                                           (runtime.CLEANUP_INCOMPLETE_EXIT, setup.CleanupIncompleteError, False),
                                           (-9, setup.CleanupIncompleteError, False), (None, setup.SetupError, True)):
            with self.subTest(exit_code=exit_code):
                cutover.restore_revocations = True
                commands = []

                def run(*args, **_):
                    commands.append([str(arg) for arg in args])
                    return exit_code if args[0] == setup.INSTALLER / "install.sh" else ""

                with patch.object(setup, "run", side_effect=run), self.assertRaises(error):
                    with setup.gateway_cutover(cutover, self.root / "revocations.nft"):
                        if exit_code is None:
                            raise setup.SetupError("lockdown.sh isolate failed.")
                        setup.installer_apply(prepared, {}, cutover)
                self.assertFalse(any("stop-gateways" in command or "systemctl" in command for command in commands))
                self.assertEqual(any("restore-metadata" in command for command in commands), restored)

    def test_rename_proves_the_new_identity_joins_the_audit_channel_before_the_api_changes(self):
        channel = "#example-fleet-audit"
        sent = []
        ca = self.root / "irc-files/caFile"
        ca.parent.mkdir()
        ca.write_text("prepared CA\n")

        class Server:
            """An IRC server that answers in turn: sign-in, then the channel's modes, then the JOIN."""

            def __init__(self, host, port, ca_file=None, client_pem=None):
                assert Path(ca_file) == ca and ca.read_text() == "prepared CA\n"
                self.replies = iter(script)

            def send(self, line):
                sent.append(line)
                if line.startswith("NICK "):
                    self.nick = line.split()[1]

            def until(self, *commands):
                reply = next(self.replies)
                assert reply[1] in commands, (reply, commands)
                return (self.nick, *reply[1:]) if reply[0] == "self" else reply

            def close(self):
                pass

        signed = [("", "CAP", ["*", "ACK", "sasl"]), ("", "AUTHENTICATE", ["+"]), ("", "903", ["*", "ok"]),
                  ("", "001", ["atlas", "welcome"]), ("", "324", ["atlas", channel, "+ins"])]
        cfg = {"irc": {"mode": "remote", "auth": "certificate", "host": "irc.example.com", "port": 6697,
                       "auditChannel": channel, "caFile": str(ca)}, "members": [{"id": "atlas", "account": "atlas"}]}
        answers = {"irc": "remote", "ircHost": "irc.example.com", "ircPort": 6697, "ircAuth": "certificate"}
        bundle = self.root / "irc-certs/atlas.pem"
        bundle.parent.mkdir()
        bundle.write_text("fixture new certificate\n")
        checked = SimpleNamespace(config={}, private={}, prepared=SimpleNamespace(irc_bundle=lambda _: bundle.read_text()))
        cases = (([*signed, ("self", "JOIN", [channel])], None),
                 ([*signed, ("self", "JOIN", ["#another-channel"])], "atlas signs in .* but cannot join"),
                 ([*signed[:3], ("", "001", ["different-nick"])], "did not accept the gateway nickname atlas"),
                 ([*signed, ("", "473", ["me", channel, "Cannot join channel (+i)"])],
                  "atlas signs in to irc.example.com but cannot join the Fleet Audit channel #example-fleet-audit"),
                 ([("", "CAP", ["*", "ACK", "sasl"]), ("", "AUTHENTICATE", ["+"]), ("", "904", ["*", "failed"])],
                  "atlas does not sign in to irc.example.com"))
        with patch.object(setup.irc_accounts, "Connection", Server), \
                patch.object(runtime, "validate", return_value=cfg):
            for script, refusal in cases:
                with self.subTest(refusal=refusal):
                    sent.clear()
                    if refusal is None:
                        setup.require_audit_access(answers, checked)
                        self.assertIn("NICK atlas", sent)
                        self.assertEqual([line.split()[0] for line in sent[-3:]], ["MODE", "JOIN", "PART"])
                    else:
                        with self.assertRaisesRegex(setup.SetupError, f"{refusal}.*Nothing in the API or the gateway"):
                            setup.require_audit_access(answers, checked)
                        self.assertNotIn(f"PART {channel} :subspace-setup", sent)
                        self.assertFalse(any(line.startswith("PRIVMSG") for line in sent))

    def test_rename_checks_assignment_requests_before_writing(self):
        bridge = self.repo / runtime.SUBSPACE_AGENTS_FILE
        bridge.parent.mkdir(parents=True)
        bridge.touch()
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add bridge without assignment requests")
        ref = self.git(self.repo, "rev-parse", "HEAD")
        self.installed_fleet(ref, "--crew-claude", "1", "--crew-names", "Ouzel=Rigel",
                             "--repositories", "https://github.com/example/project.git")
        path = self.inputs / "answers.json"
        answers = json.loads(path.read_text())
        answers.update(apiUrl="https://api.example.com", agentDispatch=True, readyOffers=False, decisionOutcomeMode="off",
                       usageGuard={"enabled": False}, mockupPreviews={"enabled": False}, captainPeerMessages=False)
        path.write_text(json.dumps(answers))
        before = self.snapshot()

        def installer(path, *, stargate, **kwargs):
            self.assertEqual(kwargs["audit"], "installed", "rename chooses the identity the preflight audits with")
            config = json.loads(path.read_text())
            private = json.loads(path.with_suffix(".secrets.json").read_text())
            checked = runtime.validate(config, private, check_files=False)
            try:
                runtime.require_stargate_capabilities(checked, runtime.stargate_features(stargate.path))
            except runtime.Invalid as error:
                raise setup.SetupError(str(error)) from None

        self.install.side_effect = installer
        with patch.object(setup, "hosted_checks"), \
                self.assertRaisesRegex(setup.SetupError, "needs a Stargate revision with assignment requests"):
            setup.rename_officers(["--inputs", str(self.inputs), "--no-api-records"])
        self.assertEqual(self.snapshot(), before)
        self.save.assert_not_called()
        self.install.assert_called_once()

    def test_rename_checks_morning_summary_after_auto_enabling_decision_dms(self):
        fixtures = {
            runtime.SUBSPACE_AGENTS_FILE: "",
            runtime.USAGE_GUARD_SOURCE: "",
            "src/config/composition.ts": "assignmentRequests: Schema.optional\ndecisionOutcomeDms: Schema.optional\n",
            "src/config/settings-schema.ts": "settingsStruct({ socketPath: absolutePath })",
            "src/transports/irc/config.ts": "decisionOutcomeSender: Schema.optional",
            "src/app/morning-summary.ts": '"socketPath" in dispatch.api',
            "scripts/officer-files.ts": "",
            "scripts/officer-rest-files.ts": "",
            "scripts/markdown-preview.ts": "",
            "scripts/officer-stdio.ts": "",
            "scripts/officer-tools-contract.json": '{"files": 1, "preview": 1, "sandboxFiles": 1}',
        }
        for name, content in fixtures.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add DMs but not combined initiative summaries")
        self.installed_fleet(self.git(self.repo, "rev-parse", "HEAD"))
        path = self.inputs / "answers.json"
        answers = json.loads(path.read_text())
        answers.update(api=True, agentDispatch=False, decisionOutcomeMode="auto", usageGuard={"enabled": False},
                       mockupPreviews={"enabled": False})
        path.write_text(json.dumps(answers))
        path = self.inputs / "fleet.json"
        fleet = json.loads(path.read_text())
        fleet["agentDispatch"] = {"enabled": False, "morningSummary": {"scope": "initiative", "timezone": "UTC"}}
        path.write_text(json.dumps(fleet))
        before = self.snapshot()

        def installer(path, **kwargs):
            self.assertTrue(kwargs["dry_run"])
            dispatch = json.loads(path.read_text())["agentDispatch"]
            self.assertFalse(dispatch.get("decisionOutcomeDms", False))
            self.assertEqual(dispatch["morningSummary"]["scope"], "initiative")
            kwargs["result"].write_text(json.dumps(runtime.PlanResult(None, (), False, False, False).wire()))

        self.install.side_effect = installer
        with patch.object(setup, "planned_api_block", return_value={"url": "http://127.0.0.1:8000", "enrolment": True}):
            (self.root / "switch").mkdir()
            setup.check_switch(answers, setup.Scratch(self.root / "switch"), dry_run=True)
        self.assertEqual(self.snapshot(), before)
        self.save.assert_not_called()
        self.install.assert_called_once()
        self.assertIn("lacks compatible decision DMs or morning summary support",
                      " ".join(call.args[0] for call in setup.say.call_args_list))

    def test_guided_candidate_failure_does_not_change_live_inputs_ingress_or_gateway(self):
        self.installed_fleet(self.commit)
        (self.etc / "gateway.json").write_text('{"entrypoint":"/opt/subspace-fleet/src/old/src/main.ts"}\n')
        before = self.snapshot()
        self.enterContext(patch.object(setup.private_network.Network, "parse", return_value=object()))
        ingress = self.enterContext(patch.object(setup, "planned_private_ingress")).return_value
        remove = self.enterContext(patch.object(setup, "remove_ingress"))
        run = self.enterContext(setup_stubs.host_commands(setup))
        api = self.enterContext(patch.object(setup, "api_up"))
        self.enterContext(patch.object(setup, "irc_name_problems", return_value=[]))
        self.enterContext(patch.object(setup, "local_irc_tls"))

        def installer(path, *, dry_run=False, prepare=None, **_):
            if not dry_run:
                self.assertIsNotNone(prepare)
                raise setup.SetupError("fixture dependency install failed")

        self.install.side_effect = installer
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.commit])
        with self.assertRaisesRegex(setup.SetupError, "dependency install failed"):
            setup.setup(args)
        self.assertEqual(self.snapshot(), before)
        ingress.quiesce.assert_not_called()
        remove.assert_not_called()
        run.assert_not_called()
        api.assert_not_called()
        self.save.assert_not_called()


if __name__ == "__main__":
    unittest.main()
