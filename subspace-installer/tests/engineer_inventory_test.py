"""Source inventory reporting policy using local Git and stubbed systemctl and Docker."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_declare as declare  # noqa: E402
import fleet_sections  # noqa: E402
import git_source  # noqa: E402
import engineer_git as git_reader  # noqa: E402
from engineer_repository_lease import FetchError  # noqa: E402
import engineer_inventory as inv  # noqa: E402
import engineer_verify  # noqa: E402
import engineer_observe as observe  # noqa: E402
from engineer_config import check_inventory as validate, inventory_component  # noqa: E402
from fleet_validate import Invalid  # noqa: E402
from engineer_inventory_fixture import (InventoryTestCase, MAIN, Runner, SCHEMES, bun, fetch, gateway_unit, git,  # noqa: E402
                                        image_id, inventory, url)


class InventoryTests(InventoryTestCase):
    def test_bad_release_metadata_cannot_echo_a_url_or_leave_a_matching_pin(self):
        fx = self.fx
        release = "https://example.invalid/repo?token=left'right"
        deployment = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st2, "release": release}})
        config = fx.config(deployment=deployment, fleet=fx.fleet({"stargate": {"ref": fx.st2}}))
        report = inventory(config, Runner(), fetch_upstream=False)
        gateway = report["components"]["stargate"]
        self.assertEqual((gateway["status"], gateway["desiredPin"]), ("unknown", None))
        self.assertIn("unknown: deployment repository pins.json pin for stargate refused: release must be a tag name",
                      gateway["evidence"])
        self.assertNotIn("example.invalid", json.dumps(report))
        self.assertNotIn("left'right", json.dumps(report))

    def test_an_existing_unusable_fleet_file_is_unknown_evidence_for_optional_irc(self):
        fx = self.fx
        fleet = fx.fleet({"irc": fx.remote_irc()})
        config = fx.config(fleet=fleet)
        self.assertNotIn("irc", inventory(config, Runner(), fetch_upstream=False)["components"])
        fleet.write_text("{not JSON")
        malformed = inventory(config, Runner(), fetch_upstream=False)["components"]
        fleet.unlink()
        self.assertNotIn("irc", inventory(config, Runner(), fetch_upstream=False)["components"])
        fleet.symlink_to(fx.root / "untrusted.json")
        refused = inventory(config, Runner(), fetch_upstream=False)["components"]
        for shown in (malformed, refused):
            self.assertEqual(set(shown), {"subspace", "stargate", "irc"}, "no unnamed components are invented")
            self.assertEqual(shown["irc"]["status"], "unknown")
            self.assertIn("unknown: installed fleet.json cannot be read", shown["irc"]["evidence"])

    def test_standard_oss_installation_matches_its_pins(self):
        fx = self.fx
        sub = fx.checkout("subspace", fx.subspace_oss, fx.u2)
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        self.deployed(fx.subspace_oss, fx.u2)  # Subspace is the installed payload: no unit launches it.
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2)}))
        config = fx.config({"subspace": {"checkout": str(sub), "repo": url(fx.subspace_oss), "ref": fx.u2}},
                           units=["subspace-fleet-gateway.service"], fleet=fx.fleet({"stargate": {"ref": fx.st2}}))
        host = inv.host_for(config, runner, schemes=SCHEMES, process=runner.process)
        snapshot = inv.inventory_snapshot(config, host)
        report = snapshot.report["components"]
        target = {"subspace": fx.u2, "stargate": fx.st2}
        check, observed = engineer_verify.revisions(snapshot, target, 1000)
        self.assertTrue(check["ok"])
        self.assertEqual(observed, target)
        self.assertIsNone(engineer_verify.revisions(snapshot.report, target, 1000)[0]["ok"])
        self.assertFalse(engineer_verify.revisions(snapshot, {**target, "subspace": fx.u1}, 1000)[0]["ok"])
        # A local component-only admission can differ from a stale survey declaration.
        stale = fx.config({"subspace": {"repo": url(fx.subspace_oss), "ref": fx.u1}})
        local = inv.installed_snapshot(stale, host, {"subspace": (url(fx.subspace_oss), fx.u2)})
        self.assertEqual(set(local.components), {"subspace"})
        self.assertTrue(engineer_verify.revisions(local, {"subspace": fx.u2}, 1000)[0]["ok"])
        self.assertIsNone(snapshot.components["stargate"].payload_commit)
        for name, commit in (("subspace", fx.u2), ("stargate", fx.st2)):
            with self.subTest(name):
                self.assertEqual(report[name]["sourceModel"], "oss")
                self.assertEqual(report[name]["status"], "match", report[name]["evidence"])
                self.assertIsNone(report[name]["organisationRepository"])
                self.assertEqual(report[name]["incorporatedUpstream"], commit)
        self.assertEqual(report["stargate"]["runningRevision"]["commit"], fx.st2)
        self.assertEqual((report["subspace"]["runningRevision"], report["subspace"]["deployedSource"]["commit"]),
                         (None, fx.u2))
        self.assertEqual(report["stargate"]["desiredPin"]["source"], "installed fleet.json")
        self.assertEqual(report["stargate"]["runningRevision"]["observedBy"], ["unit subspace-fleet-gateway.service"])
        self.assertEqual(report["subspace"]["checkout"]["revision"], fx.u2)
        self.assertNotIn("irc", report)
        self.assertEqual(sum("--full-tree" in call for call in runner.calls), 2, "each checkout is read once")
        fetches = runner.fetches()
        self.assertTrue(fetches)
        self.assertEqual(sum("--filter=tree:0" in call and "--depth=1" in call for call in fetches), 2)
        self.assertEqual(sum("--filter=blob:none" in call and "--refetch" not in call for call in fetches), 4)
        for call in (call for call in runner.calls if call[:1] == ["git"]):
            self.assertEqual(call[1], "--no-optional-locks")
            self.assertTrue(call[2].startswith("--git-dir="))
            self.assertIn(f"safe.directory={call[2].removeprefix('--git-dir=')}", call)
            for setting in ("core.fsmonitor=false", "core.hooksPath=/dev/null", "core.attributesFile=/dev/null"):
                self.assertIn(setting, call)
            self.assertNotIn("safe.directory=*", call)
        for call in fetches:  # the cache allows only its transports
            self.assertIn("protocol.allow=never", call)
            self.assertNotIn("protocol.ext.allow=always", call)
        self.assertFalse([call for call in runner.calls if call[:2] == ["git", "status"]])
        caches = list((fx.root / "state/sources").glob("*.git"))
        self.assertEqual(len(caches), 2, "one cache per OSS remote")
        self.assertTrue(all(cache.stat().st_mode & 0o777 == 0o700 for cache in caches))

    def test_private_deployment_repository_pins_both_components(self):
        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st1)
        repo = fx.deployment({
            "subspace": {"repository": "oss/subspace", "release": "subspace-desktop-v1.0.0", "commit": fx.u1},
            "stargate": {"repository": "oss/stargate", "release": "v1.0.0", "commit": fx.st1}})
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st1)}))
        config = fx.config(units=["subspace-fleet-gateway.service"], deployment=repo,
                           fleet=fx.fleet({"stargate": {"ref": fx.st1}}))
        # The mirror wants st1. A recheck of another admission uses the installed selection instead.
        host = inv.host_for(config, runner, fetch=False, process=runner.process)
        entries = {"stargate": (url(fx.stargate_oss), fx.st2)}
        scoped = inv.installed_snapshot(config, host, entries)
        self.assertEqual(scoped.report["components"]["stargate"]["desiredPin"]["commit"], fx.st2)
        self.assertIsNone(scoped.deployment_head)
        self.assertEqual(scoped.report["components"]["stargate"]["status"], "drift")
        result = inventory(config, runner)
        stargate, subspace = result["components"]["stargate"], result["components"]["subspace"]
        self.assertEqual(result["deploymentRepository"]["head"], git("rev-parse", "HEAD", cwd=repo))
        self.assertIs(result["deploymentRepository"]["localChanges"], False)
        self.assertEqual(stargate["sourceModel"], "private-deployment")
        self.assertEqual(stargate["status"], "match")
        self.assertEqual(stargate["desiredPin"]["release"], "v1.0.0")
        self.assertEqual(subspace["sourceModel"], "private-deployment")
        self.assertEqual(subspace["incorporatedUpstream"], fx.u1)
        self.assertEqual(subspace["status"], "unknown", "nothing observed runs Subspace")
        self.assertIsNone(subspace["runningRevision"])

        with patch.object(git_reader, "worktree_blob", side_effect=PermissionError(13, "Permission denied")):
            unknown = inventory(config, Runner(runner.units), fetch_upstream=False)
        self.assertIsNone(unknown["deploymentRepository"]["localChanges"])
        for component in unknown["components"].values():
            self.assertEqual(component["status"], "unknown")
            self.assertIn("unknown: deployment repository local changes are unknown", component["evidence"])
        with (repo / "pins.json").open("a") as file:
            file.write("\n")
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        drifted = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2)}))
        live = inv.host_for(config, drifted, fetch=False, process=drifted.process)
        self.assertEqual(inv.installed_snapshot(config, live, entries).report["components"]["stargate"]["status"], "match")
        dirty = inventory(config, drifted, fetch_upstream=False)
        self.assertIs(dirty["deploymentRepository"]["localChanges"], True)
        self.assertEqual(dirty["components"]["stargate"]["runningRevision"]["commit"], fx.st2)
        for component in dirty["components"].values():
            self.assertEqual(component["status"], "unknown")
            self.assertIn("unknown: deployment repository has local modifications", component["evidence"])

    def test_existing_two_pin_repository_without_urls_still_resolves(self):
        fx = self.fx
        repo = fx.deployment({
            "subspace": {"repository": "aiconsultancy/subspace", "tag_pattern": "subspace-desktop-v*",
                         "release": "subspace-desktop-v1.0.0", "commit": fx.u1},
            "stargate": {"repository": "aiconsultancy/stargate", "tag_pattern": "v*", "release": "v1.0.0",
                         "commit": fx.st1}})
        config = fx.config(deployment=repo)
        config["components"] = {}
        with patch.object(declare, "GITHUB", "https://github.com/"), \
                patch.multiple(fleet_sections, SUBSPACE_REPO="https://github.com/aiconsultancy/subspace.git",
                               STARGATE_REPO="https://github.com/aiconsultancy/stargate.git"):
            report = inventory(config, Runner(), fetch_upstream=False)["components"]
        self.assertEqual(report["subspace"]["desiredPin"]["repo"], "https://github.com/aiconsultancy/subspace.git")
        self.assertEqual(report["stargate"]["ossOrigin"], "https://github.com/aiconsultancy/stargate.git")
        self.assertEqual({r["sourceModel"] for r in report.values()}, {"private-deployment"})
        self.assertEqual({r["incorporatedUpstream"] for r in report.values()}, {None})

    def test_a_refused_pin_never_echoes_its_value(self):
        fx = self.fx
        # A dummy credential pasted where a commit goes, long enough to cross the old 60-character truncation.
        secret = "ghp_" + "Fixture0NotAToken" * 5
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": secret}})
        result = inventory(fx.config(deployment=repo), Runner(), fetch_upstream=False)
        stargate = result["components"]["stargate"]
        self.assertIn("unknown: deployment repository pins.json pin for stargate refused: commit must be a full commit SHA: "
                      "40 lowercase hexadecimal characters", stargate["evidence"])
        for part in (secret, secret[:12], secret[50:70], "Fixture0NotAToken"):
            self.assertNotIn(part, json.dumps(result))
        with self.assertRaises(FetchError) as raised:
            fetch(url(fx.stargate_oss), secret, fx.root / "cache", Runner())
        self.assertNotIn("Fixture0NotAToken", str(raised.exception))

    def test_pins_name_github_repositories_only(self):
        github = patch.object(declare, "GITHUB", "https://github.com/")
        github.start()
        self.addCleanup(github.stop)
        def pins(entry):
            return declare.pins("subspace", {"subspace": entry})

        self.assertEqual(pins({"repository": "Example-Org/Subspace"}).repo,
                         "https://github.com/Example-Org/Subspace.git")
        for repository in ("../escape", "git@github.com:example-org/subspace.git", False):
            self.assertEqual(pins({"repository": repository}).why, "repository must name a GitHub owner/repository")
        fx = self.fx
        repo = fx.deployment({"subspace": {"repository": "AIConsultancy/Subspace", "commit": fx.u1}})
        config = fx.config(deployment=repo)
        config["components"] = {}
        with patch.object(fleet_sections, "SUBSPACE_REPO", "https://github.com/aiconsultancy/subspace.git"):
            subspace = inventory(config, Runner(), fetch_upstream=False)["components"]["subspace"]
        self.assertEqual((subspace["sourceModel"], subspace["organisationRepository"]), ("private-deployment", None))
        # Nothing writes url, so an entry naming one is refused rather than trusted.
        self.assertIn("url is not read", pins({"repository": "oss/subspace", "url": "https://git.example.com/x.git"}).why)

    def test_reports_never_carry_credentials_in_remote_urls(self):
        fx = self.fx
        remote = "https://fixture:place@holder@git.example.com/example-org/subspace.git"
        result = inventory(fx.config({"subspace": {"repo": remote, "ref": fx.private}}), Runner())
        self.assertNotIn("holder", json.dumps(result))
        self.assertEqual(inv.redact("https://user:p@ss@host/x and ssh://u@h/y"),
                         "<unreadable URL> and <unreadable URL>")
        self.assertEqual(result["components"]["subspace"]["organisationRepository"],
                         git_source.UNREADABLE_URL)

    def test_an_unreadable_url_is_a_fixed_placeholder_everywhere(self):
        fx = self.fx
        # An unmatched IPv6 bracket, which urlsplit refuses; and malformed remotes it parses, with no authority.
        for remote in ("https://user:place-holder@[::1/example-org/subspace.git",
                       "https:///example-org/subspace.git?token=place-holder",
                       "https://user:place-holder@/example-org/subspace.git",
                       "https:example-org/subspace.git?token=place-holder",
                       "https://user:place-holder?secret@example.org/team/repo.git",
                       "https://place-holder#secret@example.org/team/repo.git",
                       "https://place-holder\t@example.org/team/repo.git"):
            with self.subTest(remote=remote):
                subspace = inventory(fx.config({"subspace": {"repo": remote, "ref": fx.private}}), Runner(),
                                     fetch_upstream=False)["components"]["subspace"]
                self.assertNotIn("place-holder", json.dumps(subspace))
                self.assertEqual(subspace["desiredPin"]["repo"], git_source.UNREADABLE_URL)
                self.assertIn(f"engineer.json pins {git_source.UNREADABLE_URL} at {fx.private}", subspace["evidence"])
                if "://" in remote and "\t" not in remote:
                    self.assertEqual(inv.redact(f"fetch {remote} failed"), f"fetch {git_source.UNREADABLE_URL} failed")
        self.assertEqual(git_source.display_url("file:///srv/example.git?x=1"), "file:///srv/example.git")
        self.assertEqual(git_source.display_url("example-org/subspace"), "example-org/subspace")

    def test_every_report_field_and_line_shows_a_remote_without_its_query_or_fragment(self):
        fx = self.fx
        for remote in ("https://git.example.com/example-org/subspace.git?token=place-holder",
                       "https://git.example.com/example-org/subspace.git#place-holder"):
            with self.subTest(remote=remote):
                subspace = inventory(fx.config({"subspace": {"repo": remote, "ref": fx.private}}), Runner(),
                                     fetch_upstream=False)["components"]["subspace"]
                self.assertNotIn("place-holder", json.dumps(subspace))
                self.assertEqual(subspace["desiredPin"]["repo"], "https://git.example.com/example-org/subspace.git")
                self.assertIn("engineer.json pins https://git.example.com/example-org/subspace.git at "
                              f"{fx.private}", subspace["evidence"])
                # Its identity is still unknown: the display value is never compared.
                self.assertEqual((subspace["status"], subspace["sourceModel"]), ("unknown", "unknown"))

    def test_a_github_url_that_names_no_repository_leaves_the_status_unknown(self):
        fx = self.fx
        for remote in ("https://github.com/acme", "https://github.com/acme/subspace/tree/main",
                       "https://github.com:8443/acme/subspace"):
            with self.subTest(remote=remote):
                subspace = inventory(fx.config({"subspace": {"repo": remote, "ref": fx.private}}), Runner(),
                                     fetch_upstream=False)["components"]["subspace"]
                self.assertEqual((subspace["status"], subspace["sourceModel"]), ("unknown", "unknown"))
                self.assertIn("unknown: engineer.json: repository identity unknown", subspace["evidence"])
                self.assertIn("subspace: the desired pin's repository identity is unknown; incorporated upstream "
                              "unknown", subspace["evidence"])

    def test_unknown_desired_repository_does_not_hide_conflicting_lower_repositories(self):
        fx = self.fx
        first = {"repo": "https://github.com/example-first/stargate.git", "ref": fx.st2}
        second = {"repo": "https://github.com/example-second/stargate.git", "ref": fx.st2}
        fleet = fx.fleet({"stargate": first})
        (fx.inputs / "fleet.json").write_text(json.dumps(fx.document({"stargate": second})))
        config = fx.config({"stargate": {"repo": "https://git.example.com/stargate.git?repo=fixture", "ref": fx.st2}},
                           fleet=fleet)
        config["setupInputs"] = str(fx.inputs)
        found = inventory(config, Runner(), fetch_upstream=False)["components"]["stargate"]
        self.assertEqual((found["desiredPin"]["source"], found["desiredPin"]["commit"]), ("engineer.json", fx.st2))
        self.assertEqual(found["status"], "drift")
        self.assertIn("unknown: engineer.json: repository identity unknown", found["evidence"])
        self.assertIn(f"drift: setup inputs fleet.json names {second['repo']}, but installed fleet.json pins {first['repo']}",
                      found["evidence"])

    def test_a_remote_that_urlsplit_would_silently_change_cannot_match(self):
        fx = self.fx
        base = "https://github.com/example-org/subspace.git"
        runner = Runner(containers={"fixture": f"running|one|{fx.u1}"})
        for ch, status in (("", "match"), ("\t", "unknown"), ("\r", "unknown"), ("\n", "unknown")):
            with self.subTest(ch=ch):
                remote = base.replace("github", f"git{ch}hub")
                config = fx.config({"example-service": {"ref": fx.u1, "repo": remote, "oss": base,
                                                        "containers": ["fixture"]}})
                service = inventory(config, runner, fetch_upstream=False)["components"]["example-service"]
                self.assertEqual((service["status"], service["runningRevision"]["commit"]), (status, fx.u1))
                if ch:
                    self.assertIn("unknown: engineer.json: repository identity unknown", service["evidence"])

    def test_wrong_repository_types_are_refused_and_a_release_tag_is_kept_as_written(self):
        fx = self.fx
        deployment = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st1, "release": "../v1"},
                                    "irc": [], "subspace": {"repository": "../escape", "commit": fx.u1}})
        path = fx.fleet({"stargate": {"repo": False, "ref": fx.st1}})
        irc = {"slug": "example", "irc": fx.local_irc("main")}
        (fx.inputs / "fleet.json").write_text(json.dumps(fx.document(irc)))
        (fx.inputs / "answers.json").write_text(json.dumps({"stargateRef": fx.st2}))
        runner = Runner()
        reports = inventory(fx.config(deployment=deployment, fleet=path), runner)["components"]
        report = reports["stargate"]
        self.assertEqual(report["desiredPin"]["commit"], fx.st1)
        self.assertEqual(report["desiredPin"]["release"], "../v1", "display metadata, never dropped")
        self.assertEqual((report["status"], report["sourceModel"], report["incorporatedUpstream"]),
                         ("drift", "private-deployment", fx.st1))
        self.assertIn("unknown: installed fleet.json pin for stargate refused: Invalid Stargate source Git URL.",
                      report["evidence"])
        self.assertFalse(any(fx.st2 in arg for call in runner.fetches() for arg in call))
        self.assertIn("unknown: deployment repository pins.json pin for irc refused: irc is not a JSON object",
                      reports["irc"]["evidence"])
        self.assertIn("unknown: setup inputs fleet.json pin for irc refused: Invalid IRC source full commit SHA.",
                      reports["irc"]["evidence"])
        self.assertIn("unknown: deployment repository pins.json pin for subspace refused: "
                      "repository must name a GitHub owner/repository",
                      reports["subspace"]["evidence"])

    def test_mixed_private_subspace_and_upstream_stargate(self):
        fx = self.fx
        sub = fx.checkout("subspace", fx.fork, fx.private)
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        self.deployed(fx.fork, fx.private)
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2)}))
        config = fx.config({"subspace": {"checkout": str(sub), "repo": url(fx.fork), "ref": fx.private}},
                           units=list(runner.units), fleet=fx.fleet({"stargate": {"ref": fx.st2}}))
        report = inventory(config, runner)["components"]
        self.assertEqual(report["subspace"]["sourceModel"], "private-fork")
        self.assertEqual(report["subspace"]["incorporatedUpstream"], fx.u1)
        self.assertEqual(report["subspace"]["status"], "match")
        self.assertEqual(report["stargate"]["sourceModel"], "oss")
        self.assertEqual(report["stargate"]["status"], "match")

    def test_drift_between_running_and_declared_revisions(self):
        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st1)
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        stale = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st1)}))
        report = inventory(fx.config(units=list(stale.units), fleet=fleet), stale, fetch_upstream=False)
        self.assertEqual(report["components"]["stargate"]["status"], "drift")
        self.assertEqual(report["components"]["stargate"]["runningRevision"]["commit"], fx.st1)

        split = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2),
                        "subspace-fleet-gateway-agent-a.service": fx.gateway(fx.st1)}))
        report = inventory(fx.config(units=list(split.units), fleet=fleet), split, fetch_upstream=False)
        stargate = report["components"]["stargate"]
        self.assertEqual(stargate["status"], "drift")
        self.assertIsNone(stargate["runningRevision"]["commit"])

        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st1}})
        pinned = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st1)}))
        report = inventory(fx.config(units=list(pinned.units), fleet=fleet, deployment=repo), pinned,
                           fetch_upstream=False)
        stargate = report["components"]["stargate"]
        self.assertEqual(stargate["desiredPin"]["commit"], fx.st1)
        self.assertEqual(stargate["status"], "drift", "pins moved but fleet.json was not redeployed")
        self.assertTrue(any("disagrees" in line for line in stargate["evidence"]))

    def test_unreadable_files_now_are_a_diagnostic_beside_a_clean_launch(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2)}))
        # A file the Engineer cannot read, injected so that it holds under root too.
        with patch.object(git_reader, "worktree_blob", side_effect=PermissionError(13, "Permission denied")):
            stargate = inventory(fx.config(units=list(runner.units), fleet=fleet), runner,
                                 fetch_upstream=False)["components"]["stargate"]
        # The launch record, not the checkout now, says what it loaded.
        self.assertEqual((stargate["status"], stargate["runningRevision"]["commit"]), ("match", fx.st2))
        self.assertIn(f"unit subspace-fleet-gateway.service started this invocation at {fx.st2}, clean",
                      stargate["evidence"])
        self.assertTrue(directory.is_dir())

    def test_setup_answers_pin_stargate_on_the_oss_remote(self):
        fx = self.fx
        (fx.inputs / "answers.json").write_text(json.dumps({"stargateRef": fx.st1, "stargateRepo": "ignored"}))
        stargate = inventory(fx.config(), Runner(), fetch_upstream=False)["components"]["stargate"]
        self.assertEqual(stargate["desiredPin"], {"repo": url(fx.stargate_oss), "commit": fx.st1, "release": None,
                                                  "source": "setup answers stargateRef", "kind": "answers"})
        self.assertEqual(stargate["sourceModel"], "oss")

    def test_unknowns_stay_unknown(self):
        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st1)
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st1, state="failed")}),
                        {"subspace-fleet-irc-ergo-1": "running|sha256:abc|<no value>"})
        fleet = fx.fleet({"stargate": {"api": {"port": 1}},
                          "irc": fx.local_irc(fx.u1)})
        (fx.inputs / "answers.json").write_text("{not json")
        config = fx.config({"irc": {"containers": ["subspace-fleet-irc-ergo-1"]}},
                           units=["subspace-fleet-gateway.service", "subspace-fleet-gateway-agent-missing.service"],
                           fleet=fleet)
        config["components"]["subspace"]["checkout"] = str(fx.root / "not-a-checkout")
        result = inventory(config, runner)
        subspace, stargate, irc = (result["components"][n] for n in ("subspace", "stargate", "irc"))
        self.assertEqual((subspace["sourceModel"], subspace["status"]), ("unknown", "unknown"))
        self.assertIsNone(subspace["incorporatedUpstream"])
        self.assertEqual(subspace["checkout"], {"path": str(fx.root / "not-a-checkout"), "revision": None})
        self.assertEqual((stargate["status"], stargate["desiredPin"], stargate["runningRevision"]),
                         ("unknown", None, None))
        self.assertIn(f"unknown: installed fleet.json names no stargate ref: {declare.BUILTIN}", stargate["evidence"])
        self.assertTrue(any("is failed" in line for line in stargate["evidence"]))
        self.assertTrue(any("agent-missing.service failed" in line for line in result["evidence"]))
        self.assertTrue(any("answers" in line and "unreadable" in line for line in result["evidence"]))
        self.assertEqual(irc["runningRevision"], {"commit": None, "imageIds": [image_id("sha256:abc")],
                                                  "observedBy": ["container subspace-fleet-irc-ergo-1"]})
        self.assertEqual((irc["sourceModel"], irc["status"], irc["incorporatedUpstream"]), ("oss", "unknown", fx.u1))
        caches = list((fx.root / "state/sources").glob("*.git"))
        self.assertEqual(len(caches), 1, "Subspace and IRC share the Subspace remote's cache")

    def test_container_revision_label_counts_as_running(self):
        fx = self.fx
        runner = Runner(containers={"irc": f"running|sha256:def|{fx.u1}", "old": "exited|sha256:0|",
                                    "gone-other": "exited|sha256:0|", "broken": git_reader.Result(0, "[]")})
        config = fx.config({"irc": {"containers": ["irc", "old", "gone", "broken"]}},
                           fleet=fx.fleet({"irc": fx.local_irc(fx.u1)}))
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        # A container that could not be inspected is unavailable, not absent: it might run anything, so no commit is
        # the one running, though the observed container's own stays visible.
        self.assertEqual((irc["status"], irc["runningRevision"]["commit"]), ("unknown", None))
        self.assertEqual([seen["commit"] for seen in irc["observations"]], [fx.u1])
        self.assertTrue(any("old (irc) is exited" in line for line in irc["evidence"]))
        self.assertIn("container gone (irc) is absent", irc["evidence"])
        self.assertIn("docker inspect broken failed or returned unexpected output", irc["evidence"])
        self.assertNotIn("unknown: container gone could not be inspected", irc["evidence"])
        self.assertEqual({tuple(call[4:5]) + tuple(call[-1:]) for call in runner.calls
                          if call[0] == observe.DOCKER and call[3] == "inspect"},
                         {("--type=container", name) for name in ("irc", "old", "gone", "broken")}
                         | {("--type=image", image_id("sha256:def"))},
                         "the revision is read from the image the container runs")
        config["components"]["irc"]["containers"] = ["irc", "old", "gone"]
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["status"], "match", "stopped and removed containers run nothing")
        runner.containers["irc"] = f"running|sha256:def|{fx.st1}"
        config["components"]["irc"]["containers"] = ["irc", "gone"]
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["status"], "drift", "absence never hides proven drift")

    def test_container_absence_requires_both_not_found_and_an_exact_successful_listing(self):
        not_found = git_reader.Result(1, "", "Error: No such object: irc")
        denied = git_reader.Result(1, "", "permission denied while trying to connect to the Docker daemon socket")
        daemon_down = git_reader.Result(1, "", "Cannot connect to the Docker daemon")
        missing = observe.ContainerState(observe.MISSING, None)
        # Whatever the inspection's error text says, absence needs a successful listing without the exact name.
        for inspection, listing, found in ((not_found, denied, None), (not_found, daemon_down, None),
                                           (not_found, git_reader.Result(0, "irc\n"), None),
                                           (not_found, git_reader.Result(0, "irc-old,irc\n"), None),
                                           (not_found, git_reader.Result(0, "irc-old\n"), missing),
                                           (denied, git_reader.Result(0, ""), missing),
                                           (daemon_down, git_reader.Result(0, "not a name!\n"), None)):
            calls = []

            def runner(args, env):
                calls.append(args[5])
                return listing if args[5] == "container" else inspection

            with self.subTest(inspection=inspection, listing=listing):
                self.assertEqual(observe.Docker(runner).container("irc"), found)
                self.assertEqual(calls, ["inspect", "container"])

    def test_mixed_known_and_unknown_units_are_unknown(self):
        fx = self.fx
        good = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        bad = fx.src / f"stargate-{'f' * 40}"
        bad.mkdir()  # an installer-style directory that is no checkout
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2),
                         "subspace-fleet-gateway-agent-a.service": ("active", gateway_unit(),
                                                                    f"{bun()} {bad}/{MAIN} start "
                                                                    "--config /etc/x")}))
        report = inventory(fx.config(units=list(runner.units), fleet=fx.fleet({"stargate": {"ref": fx.st2}})),
                           runner, fetch_upstream=False)["components"]["stargate"]
        self.assertEqual(report["status"], "unknown")
        self.assertEqual([seen["commit"] for seen in report["observations"]], [fx.st2, None])
        self.assertIsNone(report["runningRevision"]["commit"])
        # One cause leaves both the revision and the local changes unknown: one line says so.
        unit = "unit subspace-fleet-gateway-agent-a.service"
        self.assertEqual([line for line in report["evidence"] if line.startswith(f"unknown: {unit}:")],
                         [f"unknown: {unit}: revision and local changes unknown"])
        self.assertTrue(good.exists())

    def test_a_roster_that_changes_while_its_gateways_are_sampled_proves_drift_but_never_a_match(self):
        import runtime

        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st1)
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        main, shared = "subspace-fleet-gateway.service", "subspace-fleet-gateway-opencode.service"
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        read_unit = inv.read_unit
        wrote = False

        def installing(unit, *args):
            nonlocal wrote
            if not wrote:  # An install re-adds a retired gateway and retires the old active one.
                runtime.record_units([shared], [main], [])
                wrote = True
            return read_unit(unit, *args)
        for running, status in ((fx.st2, "unknown"), (fx.st1, "drift")):
            wrote = False
            with self.subTest(running=running), patch.object(inv, "read_unit", side_effect=installing), \
                    patch.object(runtime.os, "fchown"), patch.object(runtime, "STATE", fx.root / "state"), \
                    patch.object(runtime, "UNITS", inv.UNITS), \
                    patch.object(runtime, "RETIRED_UNITS", inv.RETIRED_UNITS):
                config = fx.config(units=[main], roster=[main], fleet=fleet)
                fx.roster([main], retired=[shared])
                runner = Runner(fx.started({main: fx.gateway(running), shared: fx.gateway(fx.st2)}))
                report = inventory(config, runner, fetch_upstream=False)["components"]["stargate"]
                self.assertEqual(report["status"], status)
                self.assertEqual([seen["commit"] for seen in report["observations"]], [running, fx.st2])
                self.assertIsNone(report["runningRevision"]["commit"])
                self.assertIn(f"unknown: {inv.ROSTER_CHANGED}", report["evidence"])
        runner = Runner(fx.started({main: fx.gateway(fx.st2)}))
        steady = inventory(fx.config(units=[main], roster=[main], fleet=fleet), runner,
                           fetch_upstream=False)["components"]["stargate"]
        self.assertEqual((steady["status"], steady["runningRevision"]["commit"]), ("match", fx.st2))
        # A handoff that leaves the lists' ordered union as it was: the shared gateway moves from the unit list to the
        # retired list. Each list is compared on its own, so the roster is still unavailable.
        moved = False

        def retiring(unit, *args):
            nonlocal moved
            if not moved:
                runtime.record_units([main], [main, shared], [])
                moved = True
            return read_unit(unit, *args)
        with patch.object(inv, "read_unit", side_effect=retiring), patch.object(runtime.os, "fchown"), \
                patch.object(runtime, "STATE", fx.root / "state"), patch.object(runtime, "UNITS", inv.UNITS), \
                patch.object(runtime, "RETIRED_UNITS", inv.RETIRED_UNITS):
            config = fx.config(units=[main], roster=[main, shared], fleet=fleet)
            runner = Runner(fx.started({main: fx.gateway(fx.st2), shared: fx.gateway(fx.st2)}))
            report = inventory(config, runner, fetch_upstream=False)["components"]["stargate"]
        self.assertEqual(inv.roster_lists(runner)[0], ((main,), (shared,)), "the same union, main then shared")
        self.assertEqual((report["status"], report["runningRevision"]["commit"]), ("unknown", None))
        self.assertIn(f"unknown: {inv.ROSTER_CHANGED}", report["evidence"])

    def test_an_absence_is_omitted_only_when_every_declaration_can_be_read(self):
        fx = self.fx
        runner = Runner(containers={"irc": "exited|sha256:abc|"})  # The local container is confirmed stopped.
        config = fx.config({"irc": {"containers": ["irc"]}}, fleet=fx.fleet({"irc": fx.remote_irc()}))
        self.assertNotIn("irc", inventory(config, runner, fetch_upstream=False)["components"],
                         "a conclusive absence has no report")
        (fx.inputs / "fleet.json").write_text("{not json")
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["status"], "unknown")
        self.assertIn("unknown: setup inputs fleet.json cannot be read", irc["evidence"])
        self.assertIn("container irc (irc) is exited", irc["evidence"])

    def test_the_installer_s_unit_lists_are_the_gateway_roster(self):
        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st1)
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        main, shared = "subspace-fleet-gateway.service", "subspace-fleet-gateway-opencode.service"
        runner = Runner(fx.started({main: fx.gateway(fx.st2), shared: fx.gateway(fx.st1)}))
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})

        def stargate(config):
            return inventory(config, runner, fetch_upstream=False)["components"]["stargate"]
        # A second active gateway engineer.json does not name, at an older revision: the installer's list does.
        report = stargate(fx.config(units=[main], roster=[main, shared], fleet=fleet))
        self.assertEqual(report["status"], "drift")
        self.assertEqual([seen["commit"] for seen in report["observations"]], [fx.st2, fx.st1])
        self.assertIsNone(report["runningRevision"]["commit"])
        # Nor does engineer.json add one the installer no longer runs or retires.
        config = fx.config(units=[main, shared], roster=[main], fleet=fleet)
        self.assertEqual(stargate(config)["status"], "match")
        # A retired gateway still running during a transition counts; once stopped it is only evidence.
        fx.roster([main], retired=[shared])
        self.assertEqual(stargate(config)["status"], "drift")
        runner.units[shared] = fx.gateway(fx.st1, state="inactive")
        report = stargate(config)
        self.assertEqual(report["status"], "match")
        self.assertIn(f"gateway unit {shared} is inactive", report["evidence"])
        # A missing active list cannot hide drift from a still-running retired gateway.
        inv.UNITS.unlink()
        runner.units[shared] = fx.gateway(fx.st1)
        runner.calls.clear()
        report = stargate(config)
        self.assertEqual((report["status"], report["runningRevision"]["commit"]), ("drift", None))
        self.assertEqual([seen["commit"] for seen in report["observations"]], [fx.st1])
        self.assertIn(f"unknown: installer unit list {inv.UNITS} is absent", report["evidence"])
        self.assertIn(f"installer unit list {inv.UNITS} is absent", inventory(config, runner, False)["evidence"])
        self.assertEqual({call[-1] for call in runner.calls if call[0] == observe.SYSTEMCTL}, {shared})
        # The reverse is just as incomplete: a refused retired list keeps the known active gateway visible.
        fx.roster([main], retired=[shared])
        inv.RETIRED_UNITS.chmod(0o666)
        runner.calls.clear()
        report = stargate(config)
        self.assertEqual((report["status"], report["runningRevision"]["commit"]), ("unknown", None))
        self.assertEqual([seen["commit"] for seen in report["observations"]], [fx.st2])
        self.assertTrue(any(line.startswith(f"unknown: installer unit list {inv.RETIRED_UNITS} refused:")
                            for line in report["evidence"]))
        self.assertEqual({call[-1] for call in runner.calls if call[0] == observe.SYSTEMCTL}, {main})

    def test_labelled_and_unlabelled_containers_are_unknown(self):
        fx = self.fx
        runner = Runner(containers={"a": f"running|sha256:a|{fx.u1}", "b": "running|sha256:b|<no value>"})
        config = fx.config({"irc": {"containers": ["a", "b"]}},
                           fleet=fx.fleet({"irc": fx.local_irc(fx.u1)}))
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["status"], "unknown")
        self.assertEqual(irc["runningRevision"], {"commit": None,
                                                  "imageIds": [image_id("sha256:a"), image_id("sha256:b")],
                                                  "observedBy": ["container a", "container b"]})

    def test_bad_pins_json_at_head_and_an_outranking_refusal_are_never_a_match(self):
        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st1)
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st1)}))
        fleet = fx.fleet({"stargate": {"ref": fx.st1}})
        for pins, reason in (("[]", "deployment repository pins.json is unreadable"),
                             ("{not json", "deployment repository pins.json is unreadable"),
                             ({"stargate": {"repository": "oss/stargate", "commit": fx.st1[:7]}},
                              "deployment repository pins.json pin for stargate refused: commit must be a full commit "
                              "SHA: 40 lowercase hexadecimal characters")):
            with self.subTest(pins=pins):
                repo = fx.root / "example-deployment"
                repo.mkdir(exist_ok=True)
                (repo / "pins.json").write_text(pins if isinstance(pins, str) else json.dumps(pins))
                git("init", "--quiet", str(repo))
                git("add", "pins.json", cwd=repo)
                git("commit", "--quiet", "-m", "pins", cwd=repo)
                config = fx.config(units=list(runner.units), fleet=fleet, deployment=repo)
                stargate = inventory(config, runner, fetch_upstream=False)["components"]["stargate"]
                self.assertEqual(stargate["status"], "unknown", stargate["evidence"])
                self.assertIn(f"unknown: {reason}", stargate["evidence"])
                self.assertEqual(stargate["runningRevision"]["commit"], fx.st1)

    def test_setup_inputs_fleet_json_lists_irc(self):
        fx = self.fx
        irc = {"slug": "example", "irc": fx.local_irc(fx.u1)}
        (fx.inputs / "fleet.json").write_text(json.dumps(fx.document(irc)))
        report = inventory(fx.config(), Runner(), fetch_upstream=False)["components"]
        self.assertEqual(report["irc"]["desiredPin"]["kind"], "setup")

    def test_unreadable_top_pin_does_not_hide_conflicting_lower_commits(self):
        fx = self.fx
        deployment = fx.deployment("{not JSON")
        fleet = fx.fleet({"stargate": {"ref": fx.st1}})
        (fx.inputs / "fleet.json").write_text(json.dumps(fx.document({"stargate": {"ref": fx.st2}})))
        runner = Runner()
        config = fx.config(deployment=deployment, fleet=fleet)
        report = inventory(config, runner)["components"]["stargate"]
        self.assertEqual((report["status"], report["desiredPin"], report["incorporatedUpstream"]), ("drift", None, None))
        self.assertIn("unknown: deployment repository pins.json is unreadable", report["evidence"])
        self.assertIn("drift: setup inputs fleet.json disagrees with installed fleet.json", report["evidence"])
        self.assertFalse(runner.fetches())

    def test_a_matching_launch_and_higher_pin_do_not_resolve_the_installers_ref(self):
        fx = self.fx
        default = url(fx.stargate_oss)
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        live = Runner(fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2)}))
        spec = {"stargate": {"repo": default, "ref": fx.st2}}
        for fleet, expected, why in (
                ({}, "unknown", "names no stargate ref"),
                ({"stargate": {"repo": default}}, "unknown", f"names {default} but no stargate ref"),
                ({"stargate": {"repo": default, "ref": fx.st2}}, "match", None)):
            with self.subTest(fleet=fleet):
                config = fx.config(spec, units=list(live.units), fleet=fx.fleet(fleet))
                report = inventory(config, live, fetch_upstream=False)["components"]["stargate"]
                self.assertEqual((report["desiredPin"]["source"], report["desiredPin"]["commit"],
                                  report["runningRevision"]["commit"], report["status"]),
                                 ("engineer.json", fx.st2, fx.st2, expected))
                if why:
                    self.assertIn(f"unknown: installed fleet.json {why}: {declare.BUILTIN}", report["evidence"])

    def test_setup_problems_reach_the_evidence_once(self):
        fx = self.fx
        state = fx.root / "state-file"
        state.write_text("")
        # pins.json in the work tree but not in HEAD's commit: untracked, so it pins nothing.
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st1}})
        git("rm", "--quiet", "--cached", "pins.json", cwd=repo)
        git("commit", "--quiet", "-m", "untrack pins", cwd=repo)
        head = git("rev-parse", "HEAD", cwd=repo)
        config = {**fx.config(deployment=repo), "stateDir": str(state), "trustedOwners": ["no-such-account"]}
        result = inventory(config, Runner())
        evidence = result["evidence"]
        self.assertIn("trustedOwners names no-such-account, which is not an account here", evidence)
        self.assertTrue(any(line.startswith("fetch cache refused:") for line in evidence), evidence)
        self.assertEqual([line for line in evidence if "pins.json" in line],
                         [f"deployment repository {repo}: HEAD {head[:12]} has no pins.json"])
        self.assertEqual(result["deploymentRepository"]["localChanges"], False)
        stargate = result["components"]["stargate"]
        self.assertIsNone(stargate["desiredPin"])
        self.assertEqual(stargate["status"], "unknown")
        self.assertIn("unknown: deployment repository pins.json is unknown", stargate["evidence"])

    def test_provenance_needs_both_identities_and_a_known_difference_for_a_fork(self):
        State = declare.State
        oss = "https://github.com/aiconsultancy/stargate.git"
        pin = declare.Declaration("engineer.json", "engineer", State.PIN, oss, self.fx.st1)
        self.assertEqual(inv.provenance(pin, oss).model, "oss")
        self.assertEqual(inv.provenance(pin._replace(repo="https://github.com/Aiconsultancy/Stargate"), oss).model,
                         "oss", "the same repository, spelt otherwise, is no fork")
        self.assertEqual(inv.provenance(pin._replace(repo="https://github.com/example-org/stargate.git"), oss),
                         inv.Provenance("https://github.com/example-org/stargate.git", "private-fork", None))
        unknown = inv.provenance(pin, "https://")
        self.assertEqual(unknown.model, "unknown")
        self.assertIn("the OSS origin's identity is unknown", unknown.why)

    def test_a_value_python_cannot_parse_is_refused_by_field_alone(self):
        from fleet_validate import ip, url
        for check, value in ((lambda v: ip(v, "irc.compose.tlsBind"), "synthetic-secret-host"),
                             (lambda v: url(v, "API base URL"), "https://[synthetic-secret"),
                             (lambda v: url(v, "API base URL"), "https://api.example.com:synthetic-secret/")):
            with self.subTest(value=value), self.assertRaises(Invalid) as refused:
                check(value)
            self.assertNotIn("synthetic-secret", str(refused.exception))
        fx = self.fx
        irc = fx.local_irc(fx.u1, tlsBind="synthetic-secret-bind")
        found = declare.irc_fleet("installed fleet.json", "installed", declare.decode_fleet(fx.document({"irc": irc})))
        self.assertIs(found.state, declare.State.REFUSED)
        self.assertNotIn("synthetic-secret", found.why)

    def test_missing_repository_identity_is_unknown_not_drift(self):
        commit = self.fx.st1
        State = declare.State
        known = declare.Declaration("known", "engineer", State.PIN, "https://git.example.com/team/stargate.git", commit)
        unknown = declare.Declaration("missing", "deployment", State.PIN, None, commit)
        seen = [observe.Observation("unit fixture", commit, False)]

        def assess(*declared):
            return tuple(inv.assess(inv.decide("stargate", declared, True), observe.Observed(seen)))

        for pins in ([known, unknown], [unknown, known], [unknown]):
            with self.subTest(pins=pins):
                self.assertEqual(assess(*pins), ("unknown", [], ["missing: repository identity unknown"]))
        other = known._replace(repo="https://git.example.com/elsewhere/stargate.git", source="other")
        elsewhere = ("other names https://git.example.com/elsewhere/stargate.git, but known pins "
                     "https://git.example.com/team/stargate.git")
        # "Disagrees with" is a different commit alone; a repository mismatch names both repositories.
        self.assertEqual(assess(known, other), ("drift", [elsewhere], []))
        self.assertEqual(assess(known, known._replace(commit="b" * 40, source="older")),
                         ("drift", ["older disagrees with known"], []))
        self.assertEqual(assess(known, other._replace(commit="b" * 40)),
                         ("drift", [elsewhere, "other disagrees with known"], []))
        # The same commit from another repository: off GitHub, /repo and /repo.git may be different repositories.
        bare = known._replace(repo="https://git.example.com/team/stargate", source="bare")
        self.assertEqual(assess(known, bare), ("drift", ["bare names https://git.example.com/team/stargate, but known "
                                                         "pins https://git.example.com/team/stargate.git"], []))
        github = known._replace(repo="https://github.com/team/stargate.git")
        self.assertEqual(assess(github, github._replace(repo="https://github.com/Team/Stargate", source="alias")),
                         ("match", [], []))
        # A refused or unavailable declaration is unknown wherever it ranks. A pin and a not-deployed declaration
        # conflict in either order.
        refused = declare.Declaration("higher", "deployment", State.REFUSED,
                                      why="commit must be a full commit SHA: 40 lowercase hexadecimal characters")
        unpinned = declare.Declaration("top", "installed", State.UNPINNED, why=declare.LATEST)
        unreadable = declare.Declaration("deployment repository pins.json", "deployment", State.UNAVAILABLE,
                                         why="unreadable")
        gone = declare.Declaration("installed fleet.json", "installed", State.NOT_DEPLOYED)
        conflict = ("installed fleet.json says it is not deployed here, but known pins it",)
        reversed_conflict = ("known pins it, but installed fleet.json says it is not deployed here",)
        present, absent = inv.Expectation.PRESENT, inv.Expectation.ABSENT
        # A source that cannot be used is an explicit unknown, wherever it ranks.
        refusal = (f"higher pin for stargate refused: {refused.why}",)
        no_pin = ("nothing selects a desired pin",)
        for declared, expected in (([refused, known], (present, None, (), refusal + no_pin, None, known)),
                                   ([known, refused], (present, known, (), refusal, None, known)),
                                   ([unpinned, known], (present, None, (), no_pin, None, known)),
                                   ([known, unpinned], (present, known, (), (), None, known)),
                                   ([unreadable, known], (present, None, (), ("unreadable",) + no_pin, None, known)),
                                   ([], (present, None, (), no_pin)),
                                   ([gone, known], (absent, None, reversed_conflict, (),
                                                    "installed fleet.json", known)),
                                   ([known, gone], (present, known, conflict, (), None, known))):
            with self.subTest(declared=declared):
                self.assertEqual(inv.decide("stargate", declared, True), inv.Decision(*expected))
        # Expected absent, it is omitted only on a conclusive absence: its one Assessment decides, so a conflicting
        # or unusable declaration, a live observation or an unavailable target keeps its report.
        self.assertEqual(inv.decide("stargate", [unreadable], False).expect, inv.Expectation.SILENT)
        self.assertEqual(inv.decide("stargate", [unreadable], True).expect, present)
        empty, running = observe.Observed(), observe.Observed((observe.Observation("unit x", None, None),))

        def omitted(declared, live):
            decision = inv.decide("stargate", declared, False)
            return inv.omitted(decision, inv.assess(decision, live))
        self.assertEqual([omitted(declared, live) for declared, live in (
            ([unreadable], running), ([known], empty), ([gone], empty), ([gone], running),
            ([gone], observe.Observed(unavailable=("unit x cannot be read",))),
            ([gone, known], empty), ([gone, unreadable], empty), ([gone, refused], empty))],
            [True, False, True, False, False, False, False, False])
        self.assertEqual(inv.assess(inv.decide("stargate", [gone, known], False), empty),
                         ("drift", list(reversed_conflict), []))
        self.assertEqual(assess(known, gone),
                         ("drift", ["installed fleet.json says it is not deployed here, but known pins it"], []))
        self.assertEqual(assess(known, refused), ("unknown", [], list(refusal)), "the refusal is an unknown reason")
        # A dirty running checkout is drift even when no pin can be decided.
        dirty = [observe.Observation("unit fixture", commit, True)]
        self.assertEqual(inv.assess(inv.decide("stargate", (refused, known), True), observe.Observed(dirty)),
                         ("drift", ["unit fixture has local modifications to tracked files"], list(refusal + no_pin)))

    def test_observations_are_compared_with_the_reference_decide_uses(self):
        # The desired pin names no repository it can identify, so the highest-ranked known one is the reference: an
        # installed payload recorded from another repository is drift, worded as a declaration's mismatch is.
        commit, State = self.fx.u2, declare.State
        desired = declare.Declaration("deployment repository pins.json", "deployment", State.PIN, "https://", commit)
        fork = "https://git.example.com/example-org/subspace.git"
        lower = declare.Declaration("engineer.json", "engineer", State.PIN, fork, commit)
        decision = inv.decide("subspace", [desired, lower], True)
        self.assertIs(decision.reference, lower)
        oss = "https://github.com/aiconsultancy/subspace.git"
        unknown = ["deployment repository pins.json: repository identity unknown"]
        for repo, expected in ((fork, ("unknown", [], unknown)),
                               (oss, ("drift", [f"installed payload came from {oss}, but engineer.json pins {fork}"], unknown))):
            with self.subTest(repo=repo):
                payload = observe.Observed((observe.Observation("installed payload", commit, False, repo),))
                self.assertEqual(tuple(inv.assess(decision, payload)), expected)
        # With no known identity at all, nothing is compared.
        alone = inv.decide("subspace", [desired], True)
        payload = observe.Observed((observe.Observation("installed payload", commit, False, oss),))
        self.assertEqual(inv.assess(alone, payload).status, "unknown")

    def test_only_a_missing_or_null_engineer_json_repo_is_the_built_in_remote(self):
        builtin, commit = "https://github.com/aiconsultancy/stargate.git", self.fx.st1
        for spec in ({"ref": commit}, {"ref": commit, "repo": None}):
            with self.subTest(spec=spec):
                self.assertEqual(declare.engineer(inventory_component("stargate", spec), builtin).repo, builtin)
        for blank in ("", " "):
            refused = declare.engineer(inventory_component("stargate", {"ref": commit, "repo": blank}), builtin)
            self.assertEqual((refused.state, refused.why), (declare.State.REFUSED,
                             "components.stargate.repo must be a remote or null, not blank"))
            refused = inventory_component("stargate", {"ref": commit, "oss": blank})
            self.assertEqual(refused.why, "components.stargate.oss must be a remote or null, not blank")

    def test_the_final_report_masks_ambiguous_tokens_but_preserves_scp_drift_evidence(self):
        fx = self.fx
        scp = "git@github.com:example-org/stargate.git"
        https = "https://example.com/team/stargate.git"
        for bad in (f"{https}?user=synthetic%40example.org", f"{https}#synthetic%40example.org",
                    "https://example.com:synthetic-port/team/stargate.git"):
            with self.subTest(remote=bad):
                config = fx.config({"stargate": {"repo": scp, "ref": fx.st2, "oss": bad}},
                                   fleet=fx.fleet({"stargate": {"repo": https, "ref": fx.st2}}))
                config["fleet"] = f"fixture {bad} beside {scp}"
                result = inventory(validate(config), Runner(), fetch_upstream=False)
                report = result["components"]["stargate"]
                self.assertEqual((report["status"], report["ossOrigin"], report["desiredPin"]["repo"]),
                                 ("drift", git_source.UNREADABLE_URL, scp))
                self.assertIn(f"drift: installed fleet.json names {https}, but engineer.json pins {scp}", report["evidence"])
                self.assertEqual(result["fleet"], f"fixture {git_source.UNREADABLE_URL} beside {scp}")
                self.assertNotIn("synthetic", json.dumps(result))

    def test_configured_remote_display_hides_nested_urls_and_userinfo_in_paths(self):
        fx = self.fx
        for path in ("https://nested.example/repo", "user:placeholder@nested.example/repo",
                     "user%3Aplaceholder%40nested.example/repo"):
            with self.subTest(path=path):
                remote = f"https://example.com/{path}"
                config = fx.config({"subspace": {"repo": remote, "oss": remote, "ref": fx.u2}})
                report = inventory(validate(config), Runner(), fetch_upstream=False)["components"]["subspace"]
                self.assertEqual((report["desiredPin"]["repo"], report["ossOrigin"]),
                                 (git_source.UNREADABLE_URL, git_source.UNREADABLE_URL))
                self.assertNotIn("nested.example", json.dumps(report))

    def test_a_short_fork_pin_over_a_valid_pin_claims_no_source(self):
        fx = self.fx
        repo = fx.deployment({"subspace": {"repository": "example-org/subspace", "commit": fx.private[:7]}})
        runner = Runner()
        config = fx.config({"subspace": {"repo": url(fx.subspace_oss), "ref": fx.u2}}, deployment=repo)
        subspace = inventory(config, runner)["components"]["subspace"]
        self.assertEqual((subspace["status"], subspace["sourceModel"], subspace["organisationRepository"],
                          subspace["incorporatedUpstream"], subspace["desiredPin"]),
                         ("unknown", "unknown", None, None, None))
        self.assertTrue(any(line.startswith("unknown: deployment repository pins.json pin for subspace refused: commit must be")
                            for line in subspace["evidence"]), subspace["evidence"])
        self.assertFalse(runner.fetches(), "nothing is fetched without a desired pin")

    def test_an_engineer_json_repo_without_a_ref_pins_nothing(self):
        fx = self.fx
        config = fx.config({"subspace": {"repo": url(fx.subspace_oss)}})
        subspace = inventory(config, Runner(), fetch_upstream=False)["components"]["subspace"]
        self.assertIn(f"unknown: engineer.json names {url(fx.subspace_oss)} but no subspace ref: {declare.UNKNOWN_PIN}",
                      subspace["evidence"])
        self.assertIsNone(subspace["desiredPin"])

    def test_a_malformed_engineer_json_stops_the_command_with_its_reason(self):
        path = self.fx.root / "engineer.json"
        path.write_text(json.dumps({**self.fx.config(), "components": []}))
        path.chmod(0o600)
        with self.assertRaisesRegex(SystemExit, "engineer-inventory: components must be an object"):
            inv.main(["--config", str(path)])

    def test_inventory_cli_ignores_the_daemons_missing_or_malformed_fallback_units(self):
        fx = self.fx
        unit = "subspace-fleet-gateway.service"
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        runner = Runner(fx.started({unit: fx.gateway(fx.st2)}))
        config = fx.config(units=[unit], fleet=fx.fleet({"stargate": {"ref": fx.st2}}))
        path = fx.root / "engineer.json"
        path.touch(mode=0o600)
        host = inv.host_for(config, runner, fetch=False, process=runner.process)
        outputs = []
        for data in (config, {**config, "units": {}}, {key: value for key, value in config.items() if key != "units"}):
            path.write_text(json.dumps(data))
            with patch.object(inv, "host_for", return_value=host), redirect_stdout(StringIO()) as out:
                inv.main(["--config", str(path), "--no-fetch"])
            outputs.append(json.loads(out.getvalue()))
        self.assertEqual(outputs[1:], outputs[:1] * 2)
        self.assertEqual(outputs[0]["components"]["stargate"]["runningRevision"]["commit"], fx.st2)


if __name__ == "__main__":
    unittest.main()
