"""Offline tests: Stargate gateway roster and launch evidence."""

import contextlib
import io
import os
import json
from pathlib import Path
import pwd
import select
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_inventory as inv  # noqa: E402
import engineer_observe as observe  # noqa: E402
import engineer_trust as trust  # noqa: E402
import fleet_sections  # noqa: E402
import runtime  # noqa: E402
from engineer_model import GATEWAY, SUDO  # noqa: E402
from engineer_git import Result  # noqa: E402
from engineer_inventory_fixture import (MAIN, Runner, SourceInventoryTestCase, bun, gateway_unit,  # noqa: E402
                                        git, head, inventory, invocation)


class GatewayEvidenceTests(SourceInventoryTestCase):
    def test_sudo_helper_prints_only_a_valid_process_sample(self):
        command = [sys.executable, "-B", observe.__file__, "process"]
        sample = subprocess.run([*command, str(os.getpid())], capture_output=True, text=True, timeout=5, check=True)
        self.assertEqual(json.loads(sample.stdout), json.loads(json.dumps(observe.process_command(os.getpid())._asdict())))
        refused = subprocess.run([*command, "self"], capture_output=True, timeout=5)
        self.assertEqual((refused.returncode, refused.stdout), (1, b""))

    def test_private_main_process_is_sampled_through_the_existing_sudo_grant(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        units = fx.started({GATEWAY: self.launcher(fx.st2)})

        class Protected(Runner):
            def __call__(self, args, env=None, **options):
                if tuple(args[:2]) == SUDO:
                    return Result(0, json.dumps(self.process(args[-1])._asdict()))
                return super().__call__(args, env, **options)

        runner = Protected(units)
        config = fx.config(fleet=fleet, units=list(units))
        with patch.object(observe, "process_command", return_value=None):
            result = inv.inventory(config, inv.host_for(config, runner, fetch=False))
        self.assertEqual(result["components"]["stargate"]["status"], "match")

    def test_next_launch_is_diagnostic_and_never_replaces_the_running_revision(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        state, _, running = self.launcher(fx.st2)
        settings = fx.root / "etc/gateway.json"
        record = fleet_sections.next_launch_path(settings)
        old = fx.checkout("stargate", fx.stargate_oss, fx.st1)
        record.write_text(json.dumps({"entrypoint": str(old / MAIN)}))
        definition = " ".join(fleet_sections.gateway_unit_argv(observe.APP, settings))
        runner = Runner(fx.started({GATEWAY: (state, definition, running)}))
        report = self.stargate(runner, fleet)
        self.assertEqual((report["status"], report["runningRevision"]["commit"]), ("match", fx.st2))
        self.assertIn(f"unit {GATEWAY}'s next launch runs {old} at {fx.st1}, not the running {fx.st2[:12]}, "
                      f"not the desired {fx.st2[:12]}", report["evidence"])
        # A next launch at the running revision says nothing; a stopped unit's is still read from its record.
        record.write_text(json.dumps({"entrypoint": str(running.split()[1])}))
        report = self.stargate(runner, fleet)
        self.assertFalse(any("next launch runs" in line for line in report["evidence"]), report["evidence"])
        record.write_text(json.dumps({"entrypoint": str(old / MAIN)}))
        report = self.stargate(Runner(fx.started({GATEWAY: ("inactive", definition, "")})), fleet)
        self.assertIn(f"unit {GATEWAY}'s next launch runs {old} at {fx.st1}, not the desired {fx.st2[:12]}",
                      report["evidence"])
        record.write_text("{broken")
        report = self.stargate(runner, fleet)
        self.assertEqual(report["status"], "match")
        self.assertTrue(any("next launch is unknown" in line for line in report["evidence"]))

    def test_a_published_installer_roster_with_sockets_still_establishes_a_match(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        runner = Runner(fx.started({GATEWAY: self.launcher(fx.st2)}))
        config = fx.config(fleet=fleet, units=[GATEWAY])
        sockets = ["subspace-fleet-repo-refresh.socket", "subspace-fleet-crew-mapping.socket"]
        with (patch.multiple(runtime, UNITS=inv.UNITS, RETIRED_UNITS=inv.RETIRED_UNITS),
              patch.object(runtime, "write", side_effect=lambda path, text, **_: path.write_text(text))):
            runtime.record_units([GATEWAY, sockets[0]], sockets, [])
        report = inventory(config, runner, fetch_upstream=False)
        self.assertEqual(report["components"]["stargate"]["status"], "match")
        self.assertFalse(any("malformed" in line for line in report["evidence"]))
        self.assertFalse(any(call[-1] in sockets for call in runner.calls))

    @unittest.skipIf(os.geteuid() == 0, "needs a non-root reader")
    def test_root_only_unit_lists_use_the_privileged_reader_and_keep_its_refusals(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        config = fx.config(fleet=fleet, units=[GATEWAY])
        retired = "subspace-fleet-gateway-retired.service"
        fx.roster([GATEWAY], retired=[retired])
        # Keep the declaration readable; only the 0600 unit lists are behind the fixture's privilege boundary.
        protected = fx.root / "root-only"
        protected.mkdir(mode=0o700)
        paths = {fleet_sections.UNITS: protected / "units", fleet_sections.RETIRED_UNITS: protected / "retired-units"}
        for src, dst in zip((inv.UNITS, inv.RETIRED_UNITS), paths.values()):
            src.replace(dst)
            dst.chmod(0o600)
        privileged = []

        class Protected(Runner):
            def __call__(self, args, *rest, **options):
                if tuple(args[:2]) != SUDO:
                    return super().__call__(args, *rest, **options)
                path = Path(args[6])
                privileged.append(path)
                assert args[5] == "read" and args[7] == ",".join(str(uid) for uid in sorted(fx.owners))
                if path == paths[retired_path] and refuse:
                    return Result(1, "", "sudo refused")
                protected.chmod(0o700)
                try:
                    with contextlib.redirect_stdout(io.StringIO()) as out:
                        observe.main(args[5:])
                finally:
                    protected.chmod(0o000)
                return Result(0, out.getvalue())

        units_path, retired_path = fleet_sections.UNITS, fleet_sections.RETIRED_UNITS
        units = fx.started({GATEWAY: self.launcher(fx.st2)})
        units[retired] = fx.gateway(fx.st2, "inactive")[:2]
        runner = Protected(units)
        allowed = tuple(paths.get(path, path) for path in observe.PRIVILEGED_INPUTS)
        with (contextlib.ExitStack() as cleanup, patch.multiple(inv, UNITS=paths[units_path], RETIRED_UNITS=paths[retired_path]),
              patch.multiple(fleet_sections, UNITS=paths[units_path], RETIRED_UNITS=paths[retired_path]),
              patch.object(observe, "PRIVILEGED_INPUTS", allowed)):
            cleanup.callback(protected.chmod, 0o700)
            protected.chmod(0o000)
            for kind in ("trusted", "sudo refused", "untrusted"):
                with self.subTest(kind=kind):
                    refuse = kind == "sudo refused"
                    if kind == "untrusted":
                        protected.chmod(0o700)
                        paths[retired_path].chmod(0o666)
                        protected.chmod(0o000)
                    privileged.clear()
                    report = inventory(config, runner, fetch_upstream=False)["components"]["stargate"]
                    self.assertEqual(privileged, list(paths.values()) * 2, "re-read both lists after sampling")
                    self.assertEqual(report["status"], "match" if kind == "trusted" else "unknown")
                    if kind != "trusted":
                        self.assertTrue(any(line.startswith(f"unknown: installer unit list {paths[retired_path]} refused:")
                                            for line in report["evidence"]))

    def test_a_gateway_is_observed_through_its_running_process(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        stale = Runner(self.fx.started({GATEWAY: self.launcher(fx.st1)}))
        stargate = self.stargate(stale, fleet)
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("drift", fx.st1),
                         "the gateway still runs the old revision after fleet.json moved")
        self.assertEqual(stargate["observations"][0]["by"], f"unit {GATEWAY}")
        self.assertIn(f"drift: unit {GATEWAY} revision is {fx.st1[:12]}, desired {fx.st2[:12]}", stargate["evidence"])
        current = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}))
        self.assertEqual(self.stargate(current, fleet)["status"], "match")
        # A process that cannot be read, or is replaced while it is read, is unavailable, never guessed.
        unreadable = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}))
        unreadable.process = lambda pid: None
        restarted = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}))
        pids = iter(range(1000, 1010))
        restarted.pid = lambda unit: next(pids)
        for runner, reason in ((unreadable, "'s running process cannot be read or is not a launch the installer makes"),
                               (restarted, " changed or could not be rechecked while sampling its process and launch record")):
            with self.subTest(runner=runner):
                stargate = self.stargate(runner, fleet)
                self.assertEqual(stargate["status"], "unknown")
                self.assertIn(f"unknown: unit {GATEWAY}{reason}", stargate["evidence"])


    def test_same_pin_restart_between_process_and_launch_reads_is_unavailable(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        next_invocation = "e" * 32
        events = []

        class RestartingRunner(Runner):
            restarted = False

            def __call__(self, args, env=None, **kwargs):
                result = super().__call__(args, env, **kwargs)
                if self.restarted and args[0] == observe.SYSTEMCTL:
                    return result._replace(stdout=result.stdout.replace(invocation(GATEWAY), next_invocation))
                return result

            def process(self, pid):
                events.append("process")
                return super().process(pid)

        runner = RestartingRunner(fx.started({GATEWAY: self.launcher(fx.st2)}))
        read_launch = observe.read_launch

        def read_after_restart(unit):
            events.append("record")
            runner.restarted = True  # Leave PID unchanged to exercise the invocation check, even on PID reuse.
            self.assertIsNone(fx.launch(unit, checkout, invocation_id=next_invocation))
            return read_launch(unit)

        with patch.object(observe, "read_launch", side_effect=read_after_restart):
            report = self.stargate(runner, fleet)
        self.assertEqual(events, ["process", "record"])
        self.assertEqual((report["status"], report["observations"], report["runningRevision"]), ("unknown", [], None))
        self.assertIn(f"unknown: unit {GATEWAY} changed or could not be rechecked while sampling its process and launch record",
                      report["evidence"])


    def test_gateway_roster_does_not_inherit_the_inventorys_other_trusted_owners(self):
        runner = Runner(self.fx.started({GATEWAY: self.launcher(self.fx.st2)}))
        with patch.object(trust, "INSTALLER_OWNERS", frozenset()):
            report = self.stargate(runner, self.fx.fleet({"stargate": {"ref": self.fx.st2}}))
        self.assertFalse(any(call[-1] == GATEWAY for call in runner.calls))
        self.assertEqual((report["status"], report["observations"]), ("unknown", []))
        self.assertTrue(any(line.startswith(f"unknown: installer unit list {inv.UNITS} refused:")
                            for line in report["evidence"]))


    def test_only_the_launches_the_installer_makes_show_what_runs(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        unit = fx.gateway(fx.st2)
        exact = f"{bun()} {checkout}/{MAIN} start --config /etc/stargate.json"
        # The checkout appears only as a --config argument: the process runs something else.
        command = f"{bun()} /opt/other/{MAIN} start --config {checkout}/x.json"
        elsewhere = Runner(self.fx.started({GATEWAY: (*unit[:2], command)}))
        stargate = self.stargate(elsewhere, fleet)
        self.assertEqual((stargate["status"], stargate["observations"]), ("unknown", []))
        self.assertIn(f"unknown: unit {GATEWAY} runs /opt/other/{MAIN}, not {MAIN} in a checkout of stargate",
                      stargate["evidence"])
        # Any other shape for a unit that names the checkout is unavailable: no command line, an absolute wrapper,
        # a shell, another launcher, extra options.
        for command in (f"/usr/bin/env bun {checkout}/{MAIN} start --config /etc/stargate.json",
                        f"/bin/sh -c {exact.replace(' ', '_')}", f"node -r /opt/hook.js {checkout}/{MAIN}",
                        f"{bun()} --no-install {checkout}/{MAIN}",
                        f"{bun()} {checkout}/{MAIN} start --config stargate.json",
                        f"{bun()} {checkout}/../stargate-{fx.st2}/{MAIN} start --config /etc/x"):
            with self.subTest(command=command):
                evidence = self.stargate(Runner(self.fx.started({GATEWAY: (*unit[:2], command)})), fleet)["evidence"]
                self.assertIn(f"unknown: unit {GATEWAY}'s running process cannot be read or is not a launch the "
                              "installer makes", evidence)
        # Another Bun than the one its launch record measured, by identity, whatever path it shows.
        for command in (f"bun {checkout}/{MAIN} start --config /etc/x",
                        f"/opt/bin/bun {checkout}/{MAIN} start --config /etc/x"):
            with self.subTest(command=command):
                stargate = self.stargate(Runner(self.fx.started({GATEWAY: (*unit[:2], command)})), fleet)
                self.assertEqual([seen["commit"] for seen in stargate["observations"]], [None])
                self.assertTrue(any("does not run the Bun its launch record measured" in line
                                    for line in stargate["evidence"]), stargate["evidence"])
        # A second relevant unit beside a matching one keeps the status unknown.
        second = "subspace-fleet-gateway-agent-a.service"
        wrapped = f"/usr/bin/env bun {checkout}/{MAIN} start --config x"
        both = Runner(self.fx.started({GATEWAY: unit, second: (*unit[:2], wrapped)}))
        stargate = self.stargate(both, fleet)
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("unknown", None))
        self.assertIn(f"unknown: unit {second}'s running process cannot be read or is not a launch the installer "
                      "makes", stargate["evidence"])


    def test_a_gateway_unit_is_known_by_name_and_its_process_by_executable_and_exact_arguments(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        unit = fx.gateway(fx.st2)
        entry, config = f"{fx.src}/stargate-{fx.st2}/{MAIN}", "/etc/stargate.json"
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        self.assertEqual(self.stargate(Runner(self.fx.started({GATEWAY: unit})), fleet)["status"], "match")
        installed = fleet_sections.identity(os.stat(bun()))
        # argv[0] and the path it shows name the installer's Bun, but the executable behind the process is another
        # file; a replaced Bun still running (shown as deleted) is the one its launch record measured.
        for process, commit in ((observe.Process(bun(), [bun(), entry, "start", "--config", config],
                                                 fleet_sections.identity(os.stat(fx.root / "inputs"))), None),
                                (observe.Process(f"{bun()} (deleted)", [bun(), entry, "start", "--config", config],
                                                 installed), fx.st2)):
            with self.subTest(process=process):
                runner = Runner(self.fx.started({GATEWAY: unit}))
                runner.process = lambda pid, process=process: process
                stargate = self.stargate(runner, fleet)
                self.assertEqual([seen["commit"] for seen in stargate["observations"]], [commit])
        # An argument vector the installer's launch never has: an empty argument, a wrapper or an extra option.
        for process in (observe.Process(bun(), [bun(), entry, "start", "--config", config, ""], installed),
                        observe.Process(bun(), [bun(), entry, "", "start", "--config", config], installed),
                        observe.Process(bun(), ["/usr/bin/env", bun(), entry, "start", "--config", config], installed),
                        observe.Process(bun(), [bun(), entry, "start", "--config", config, "--inspect"], installed)):
            with self.subTest(process=process):
                runner = Runner(self.fx.started({GATEWAY: unit}))
                runner.process = lambda pid, process=process: process
                stargate = self.stargate(runner, fleet)
                self.assertEqual((stargate["status"], stargate["observations"]), ("unknown", []))
        # A unit the installer does not name as a gateway (GATEWAY_UNIT) is never read, whatever its process runs.
        other = Runner(self.fx.started({"example-other.service": ("active", unit[2])}))
        stargate = self.stargate(other, fleet)
        self.assertEqual((stargate["status"], stargate["observations"]), ("unknown", []))
        self.assertIn("unknown: nothing was observed running or deployed", stargate["evidence"])
        # A checkout the installer no longer owns alone, even one a trustedOwners account owns, is still attributed by
        # the root-owned launch record of its clean launch; its trust now is a diagnostic.
        runner = Runner(self.fx.started({GATEWAY: unit}))
        checkout = Path(entry).parent.parent
        root = os.geteuid() == 0
        if root:  # As root, an account trustedOwners names owns it now; otherwise its group can write it.
            os.chown(checkout, pwd.getpwnam("nobody").pw_uid, -1)
        else:
            checkout.chmod(0o775)
        try:
            stargate = self.stargate(runner, fleet, trustedOwners=["nobody"] if root else [])
        finally:
            os.chown(checkout, 0, -1) if root else checkout.chmod(0o755)
        self.assertEqual([seen["commit"] for seen in stargate["observations"]], [fx.st2])
        self.assertTrue(any(f"unit {GATEWAY} runs {checkout}" in line and "the installer alone does not own it now"
                            in line for line in stargate["evidence"]), stargate["evidence"])


    def test_a_process_is_read_from_its_executable_and_exact_argument_vector(self):
        # Wait for exec before sampling /proc. The fork can still show the parent's command line.
        argv = [sys.executable, "-c", "import time; print('ready', flush=True); time.sleep(30)", ""]
        child = subprocess.Popen(argv, stdout=subprocess.PIPE)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        self.assertTrue(select.select([child.stdout], [], [], 10)[0], "child startup timed out")
        self.assertEqual(child.stdout.readline(), b"ready\n")
        seen = observe.process_command(child.pid)
        self.assertEqual(seen[:2], (os.path.realpath(sys.executable), argv))
        self.assertIsNone(observe.process_command(2 ** 22 + 1), "no such process")


    def test_only_the_installers_entrypoint_counts_and_only_if_its_commit_tracks_it(self):
        fx = self.fx
        # Another script the commit tracks, or one it does not, is not the gateway the installer launches.
        other = fx.commit(fx.stargate_oss, "src/other.ts", "other\n")
        checkout = fx.checkout("stargate", fx.stargate_oss, other)
        (checkout / "local.ts").write_text("untracked\n")
        self.assertEqual(head(checkout).local_changes, False, "untracked files are not local changes")
        fleet = fx.fleet({"stargate": {"ref": other}})
        for script in ("src/other.ts", "local.ts"):
            with self.subTest(script=script):
                command = f"{bun()} {checkout}/{script} start --config /etc/x"
                runner = Runner(self.fx.started({GATEWAY: (*fx.gateway(other)[:2], command)}))
                stargate = self.stargate(runner, fleet)
                self.assertEqual((stargate["status"], stargate["observations"]), ("unknown", []))
                self.assertIn(f"unknown: unit {GATEWAY} runs {checkout}/{script}, not {MAIN} in a checkout of "
                              "stargate", stargate["evidence"])
        # The installer's entrypoint in a commit that does not track it (only in the work tree) is not counted.
        bare = fx.remote("oss/stargate-without-main.git")
        commit = fx.commit(bare, "README.md", "no gateway\n")
        checkout = fx.checkout("stargate", bare, commit)
        (checkout / MAIN).parent.mkdir()
        (checkout / MAIN).write_text("untracked\n")
        self.assertEqual(str(fx.launch(GATEWAY, checkout)), f"The gateway checkout's commit does not track {MAIN}.")
        stargate = self.stargate(Runner(self.fx.started({GATEWAY: fx.gateway(commit)})),
                                 fx.fleet({"stargate": {"ref": commit}}))
        self.assertEqual((stargate["status"], [seen["commit"] for seen in stargate["observations"]]),
                         ("unknown", [None]))
        self.assertTrue(any(f"runs {checkout}" in line and "it has no launch record" in line
                            for line in stargate["evidence"]), stargate["evidence"])


    def test_a_running_commit_comes_only_from_a_clean_launch_record_of_the_current_invocation(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        unit = self.launcher(fx.st2)
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        stargate = self.stargate(Runner(self.fx.started({GATEWAY: unit})), fleet)
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("match", fx.st2))
        self.assertIn(f"unit {GATEWAY} started this invocation at {fx.st2}, clean", stargate["evidence"])
        record = fleet_sections.launch_record(GATEWAY)
        for label, launch_it, why in (
                ("stale invocation", lambda: fx.launch(GATEWAY, checkout, invocation_id="f" * 32),
                 "its launch record is from another start"),
                ("wrong checkout", lambda: record.write_text(fleet_sections.encode_launch(fleet_sections.decode_launch(
                    record.read_text())._replace(path=str(fx.src / f"stargate-{fx.st1}")))),
                 "its launch record names another checkout"),
                ("record missing", lambda: record.unlink(), "it has no launch record"),
                ("not a record", lambda: record.write_text('{"invocation": 1}'), "is not one")):
            with self.subTest(label):
                runner = Runner(self.fx.started({GATEWAY: unit}))
                launch_it()
                stargate = self.stargate(runner, fleet)
                self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("unknown", None))
                self.assertTrue(any(f"now at {fx.st2} (clean)" in line and why in line
                                    for line in stargate["evidence"]), stargate["evidence"])


    def test_a_record_of_local_changes_at_launch_is_drift(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        unit = self.launcher(fx.st2)
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        runner = Runner(self.fx.started({GATEWAY: unit}))
        fx.launch(GATEWAY, checkout, clean=False)  # It applies to this process, and says the checkout was dirty.
        stargate = self.stargate(runner, fleet)
        self.assertEqual(stargate["status"], "drift")
        self.assertEqual([(seen["commit"], seen["localChanges"]) for seen in stargate["observations"]],
                         [(fx.st2, True)], "its revision, with local changes, as the payload record's")
        self.assertIsNone(stargate["runningRevision"]["commit"],
                          "a target with local changes runs more than its commit")
        self.assertIn(f"unit {GATEWAY} started this invocation at {fx.st2} with local changes", stargate["evidence"])
        self.assertIn(f"drift: unit {GATEWAY} has local modifications to tracked files", stargate["evidence"])
        # A record that does not apply says nothing, whatever it records.
        fx.launch(GATEWAY, checkout, invocation_id="f" * 32, clean=False)
        stargate = self.stargate(runner, fleet)
        self.assertEqual([(seen["commit"], seen["localChanges"]) for seen in stargate["observations"]], [(None, None)])
        self.assertEqual(stargate["status"], "unknown")


    def test_a_checkout_moved_after_its_launch_keeps_the_launch_s_evidence(self):
        fx = self.fx
        for launched, status in ((fx.st2, "match"), (fx.st1, "drift")):
            with self.subTest(launched=launched):
                checkout = fx.checkout("stargate", fx.stargate_oss, launched)
                runner = Runner(self.fx.started({GATEWAY: self.launcher(launched)}))
                moved = checkout.with_name(f"moved-{launched}")
                checkout.rename(moved)  # Its argv and launch record still name the path it started from.
                stargate = self.stargate(runner, fx.fleet({"stargate": {"ref": fx.st2}}))
                self.assertEqual((stargate["status"], [seen["commit"] for seen in stargate["observations"]]),
                                 (status, [launched]))
                self.assertTrue(any(f"runs {checkout}, now at an unknown revision" in line
                                    for line in stargate["evidence"]), stargate["evidence"])


    def test_only_the_unit_states_systemd_defines_count(self):
        fx = self.fx
        unit = self.launcher(fx.st2)
        runner = Runner(self.fx.started({GATEWAY: ("hibernating", *unit[1:])}))  # A valid PID, invocation and record.
        stargate = self.stargate(runner, fx.fleet({"stargate": {"ref": fx.st2}}))
        self.assertEqual((stargate["status"], stargate["observations"]), ("unknown", []))
        self.assertIn(f"unknown: gateway unit {GATEWAY} is in an unknown state without a main process to sample",
                      stargate["evidence"])


    def test_evidence_that_is_not_utf_8_is_unavailable(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        runner = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}))
        record = fleet_sections.launch_record(GATEWAY)
        record.write_bytes(record.read_bytes().replace(b'"invocation"', b'"invocation\xff"'))
        stargate = self.stargate(runner, fleet)
        self.assertEqual((stargate["status"], [seen["commit"] for seen in stargate["observations"]]),
                         ("unknown", [None]))
        self.assertTrue(any(f"{record} is not UTF-8 text" in line for line in stargate["evidence"]),
                        stargate["evidence"])
        payload = self.payload(None)
        (payload / "source.json").write_bytes(b'{"repo": null, "commit": null, "localChanges": false, "x": "\xff"}')
        self.assertEqual(observe.deployed_source(payload, trust.trusted_uids()).why,
                         f"{payload / 'source.json'} is not UTF-8 text")
        deployment = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st2}})
        (deployment / "pins.json").write_bytes(b'{"stargate": {"repository": "oss/stargate\xff"}}')
        git("commit", "--quiet", "-am", "pins", cwd=deployment)
        report = inventory(fx.config(deployment=deployment), Runner(), fetch_upstream=False)
        self.assertTrue(any("pins.json at" in line and "is not UTF-8 text" in line for line in report["evidence"]
                            + report["components"]["stargate"]["evidence"]), report)


    def test_changes_after_launch_are_diagnostics_and_drift_elsewhere_still_shows(self):
        fx = self.fx
        unit = self.launcher(fx.st2)
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        runner = Runner(self.fx.started({GATEWAY: unit}))  # Launched clean.
        (checkout / MAIN).write_text("edited after launch\n")
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        stargate = self.stargate(runner, fleet)
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("match", fx.st2),
                         "the launch record binds what it loaded; a lazily loaded module is the documented limit")
        self.assertIn(f"unit {GATEWAY} runs {checkout}, now at {fx.st2} (with local changes) (a diagnostic: its launch "
                      "record decides)", stargate["evidence"])
        # Dirty at launch: drift, with HEAD and the local changes now as diagnostics.
        stargate = self.stargate(Runner(self.fx.started({GATEWAY: unit})), fleet)
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("drift", None))
        self.assertTrue(any(f"now at {fx.st2} (with local changes) (a diagnostic: its launch record decides)"
                            in line for line in stargate["evidence"]), stargate["evidence"])
        # Drift another observation proves still shows: a second gateway launched on the old revision.
        old = "subspace-fleet-gateway-agent-a.service"
        stargate = self.stargate(Runner(self.fx.started({GATEWAY: unit, old: self.launcher(fx.st1)})), fleet)
        self.assertEqual(stargate["status"], "drift")
        self.assertIn(f"drift: unit {old} revision is {fx.st1[:12]}, desired {fx.st2[:12]}", stargate["evidence"])
        self.assertEqual([(seen["by"], seen["commit"], seen["localChanges"]) for seen in stargate["observations"]],
                         [(f"unit {GATEWAY}", fx.st2, True), (f"unit {old}", fx.st1, False)])
        self.assertIsNone(stargate["runningRevision"]["commit"], "no consensus across revisions or local changes")


    def test_a_gateway_is_known_by_the_installers_name_and_a_changed_definition_is_a_diagnostic(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        unit = self.launcher(fx.st2)
        changed = ("active", "/usr/local/bin/my-gateway --flag", unit[2])
        stargate = self.stargate(Runner(self.fx.started({GATEWAY: changed})), fleet)
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("match", fx.st2),
                         "its live process is still classified")
        self.assertIn(f"gateway unit {GATEWAY}'s definition is not the installer's gateway unit command",
                      stargate["evidence"])
        self.assertTrue(fleet_sections.GATEWAY_UNIT.fullmatch("subspace-fleet-gateway-opencode.service"))
        self.assertFalse(fleet_sections.GATEWAY_UNIT.fullmatch("subspace-fleet-dashboard.service"))


    def test_a_consensus_commit_needs_every_relevant_target_observed(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        unit = self.launcher(fx.st2)
        lost = "subspace-fleet-gateway-agent-a.service"
        runner = Runner(self.fx.started({GATEWAY: unit,
                                         lost: ("active", unit[1], "/usr/bin/env bun x start --config y")}))
        stargate = self.stargate(runner, fleet)
        self.assertEqual([(seen["by"], seen["commit"]) for seen in stargate["observations"]],
                         [(f"unit {GATEWAY}", fx.st2)], "the observed unit's own commit stays visible")
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("unknown", None))


    def test_a_secondary_with_trailing_space_is_an_incomplete_roster_not_a_match(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        secondary = "subspace-fleet-gateway-opencode.service "
        for running, status in ((fx.st2, "unknown"), (fx.st1, "drift")):
            with self.subTest(status=status):
                runner = Runner(fx.started({GATEWAY: self.launcher(running)}))
                report = inventory(fx.config(fleet=fleet, roster=[GATEWAY, secondary]), runner, fetch_upstream=False)
                found = report["components"]["stargate"]
                self.assertEqual((found["status"], found["runningRevision"]["commit"]), (status, None))
                self.assertEqual([seen["commit"] for seen in found["observations"]], [running])
                self.assertTrue(any("has 1 malformed line(s)" in line for line in report["evidence"]))
                self.assertFalse(any(call[-1] == secondary for call in runner.calls))


    def test_a_gateway_in_transition_is_sampled_or_blocks_consensus(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        unit = self.launcher(fx.st2)
        # A deactivating unit's main process still runs what it loaded: sampled, as an active one's is.
        for state in ("deactivating", "reloading", "activating"):
            with self.subTest(state=state):
                stargate = self.stargate(Runner(self.fx.started({GATEWAY: (state, *unit[1:])})), fleet)
                self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("match", fx.st2))
        # Nothing runs in a stopped unit; one in transition with no main process yet, or in an unknown state, is
        # unavailable, so no consensus forms.
        for state, status in (("inactive", "unknown"), ("failed", "unknown")):
            with self.subTest(state=state):
                stargate = self.stargate(Runner(self.fx.started({GATEWAY: (state, *unit[1:])})), fleet)
                self.assertEqual(stargate["status"], status)
                self.assertIn(f"gateway unit {GATEWAY} is {state}", stargate["evidence"])
                self.assertIn("unknown: nothing was observed running or deployed", stargate["evidence"])
        for state in ("activating", "deactivating", ""):
            with self.subTest(state=state):
                stargate = self.stargate(Runner(self.fx.started({GATEWAY: (state, unit[1], "")})), fleet)
                self.assertEqual(stargate["status"], "unknown")
                self.assertIn(f"unknown: gateway unit {GATEWAY} is {state or 'in an unknown state'} without a main "
                              "process to sample", stargate["evidence"])
        # Active without a main process is not confirmed absent: nothing can be sampled, so nothing forms a consensus,
        # even beside a gateway that is observed.
        active = self.stargate(Runner(self.fx.started({GATEWAY: ("active", unit[1], "")})), fleet)
        self.assertEqual(active["status"], "unknown")
        self.assertIn(f"unknown: gateway unit {GATEWAY} is active without a main process to sample", active["evidence"])
        shared = "subspace-fleet-gateway-opencode.service"
        runner = Runner(self.fx.started({GATEWAY: ("active", unit[1], ""), shared: unit}))
        both = self.stargate(runner, fleet)
        self.assertEqual([seen["commit"] for seen in both["observations"]], [fx.st2])
        self.assertEqual((both["status"], both["runningRevision"]["commit"]), ("unknown", None))


    def test_a_configured_checkout_is_never_attributed_a_running_revision(self):
        """A configured checkout can move under a running process: only the installer's revision-addressed checkout
        identifies what runs."""
        fx = self.fx
        live = fx.root / "stargate-live"
        git("clone", "--quiet", str(fx.stargate_oss), str(live))
        git("checkout", "--quiet", "--detach", fx.st1, cwd=live)
        command = f"{bun()} {live}/{MAIN} start --config /etc/stargate.json"
        config = fx.config({"stargate": {"checkout": str(live)}}, units=[GATEWAY],
                           fleet=fx.fleet({"stargate": {"ref": fx.st1}}))
        stargate = inventory(config, Runner(self.fx.started({GATEWAY: ("active", gateway_unit(), command)})),
                             fetch_upstream=False)["components"]["stargate"]
        self.assertEqual((stargate["status"], stargate["observations"]), ("unknown", []))
        self.assertEqual(stargate["checkout"], {"path": str(live), "revision": fx.st1})
        self.assertIn(f"unknown: unit {GATEWAY} runs {live}/{MAIN}, not {MAIN} in a checkout of stargate",
                      stargate["evidence"])


    def test_only_a_work_tree_the_installer_checked_out_attributes_a_revision(self):
        fx = self.fx
        configured = fx.root / f"srv/stargate-{fx.st2}"  # named like the installer's, but configured elsewhere
        configured.parent.mkdir()
        fx.checkout("stargate", fx.stargate_oss, fx.st2).rename(configured)
        bare = fx.src / f"stargate-{fx.st1}"
        git("clone", "--quiet", "--bare", str(fx.stargate_oss), str(bare))
        git("--git-dir", str(bare), "update-ref", "--no-deref", "HEAD", fx.st1)
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        for checkout, configured_path, seen in ((configured, str(configured), []), (bare, None, [None])):
            with self.subTest(checkout=checkout):
                command = f"{bun()} {checkout}/{MAIN} start --config /etc/stargate.json"
                config = fx.config({"stargate": {"checkout": configured_path}}, units=[GATEWAY], fleet=fleet)
                stargate = inventory(config, Runner(self.fx.started({GATEWAY: ("active", gateway_unit(), command)})),
                                     fetch_upstream=False)["components"]["stargate"]
                self.assertEqual([seen["commit"] for seen in stargate["observations"]], seen)
                self.assertEqual(stargate["status"], "unknown")
        # A bare repository's launch is never recorded (measure_launch), so nothing is attributed to it.
        self.assertTrue(any(f"{bare}" in line and "it has no launch record" in line
                            for line in stargate["evidence"]), stargate["evidence"])


    def test_a_subspace_checkout_never_shows_what_runs_through_another_components_launch(self):
        fx = self.fx
        sub = fx.checkout("subspace", fx.subspace_oss, fx.u2)
        unit = "subspace-fleet-irc.service"
        command = f"docker compose --project-directory {sub}/subspace-irc up --detach"
        config = fx.config({"subspace": {"checkout": str(sub), "ref": fx.u2}}, units=[unit])
        subspace = inventory(config, Runner(self.fx.started({unit: ("activating", command)})),
                             fetch_upstream=False)["components"]["subspace"]
        self.assertEqual((subspace["observations"], subspace["runningRevision"]), ([], None))



if __name__ == "__main__":
    unittest.main()
