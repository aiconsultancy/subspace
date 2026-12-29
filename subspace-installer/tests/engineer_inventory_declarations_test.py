"""Offline tests: Source inventory declarations and their precedence."""

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_declare as declare  # noqa: E402
import engineer_inventory as inv  # noqa: E402
from engineer_config import check_inventory as validate  # noqa: E402
from engineer_config import read_inventory_config  # noqa: E402
from engineer_model import GATEWAY  # noqa: E402
from engineer_source_cache import FetchError, SourceCache  # noqa: E402
from engineer_inventory_fixture import Runner, SourceInventoryTestCase, git, inventory, url  # noqa: E402


class DeclarationEvidenceTests(SourceInventoryTestCase):
    def test_pins_without_a_commit_are_unresolved_with_or_without_a_repository(self):
        for entry, remote in (({}, None), ({"repository": "oss/subspace"}, url(self.fx.subspace_oss))):
            with self.subTest(entry=entry):
                pin = declare.pins("subspace", {"subspace": entry})
                self.assertEqual((pin.state, pin.repo, pin.commit), (declare.State.UNRESOLVED, remote, None))
                self.assertIn("no subspace ref", pin.describe("subspace"))
                self.assertNotIn("names None", pin.describe("subspace"))

    def test_a_bad_custom_pin_does_not_prevent_reporting_a_stale_gateway(self):
        fx = self.fx
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        stale = Runner(self.fx.started({GATEWAY: self.launcher(fx.st1)}))
        config = fx.config({"example-tool": {"ref": fx.u1[:7], "containers": ["not-observed"]},
                            "malformed-tool": {"ref": fx.u1, "containers": "example", "checkout": str(fx.fork)}},
                           units=[GATEWAY], fleet=fleet)
        config["components"]["null-component"] = None
        path = fx.root / "engineer.json"
        path.write_text(json.dumps(config))
        reports = inventory(read_inventory_config(path), stale, fetch_upstream=False)["components"]
        self.assertEqual((reports["stargate"]["status"], reports["stargate"]["runningRevision"]["commit"]),
                         ("drift", fx.st1))
        custom = reports["example-tool"]
        self.assertEqual((custom["status"], custom["desiredPin"]), ("unknown", None))
        self.assertIn("unknown: engineer.json pin for example-tool refused: components.example-tool.ref must be a "
                      "full lowercase commit SHA or null", custom["evidence"])
        refused = reports["null-component"]
        self.assertEqual((refused["status"], refused["desiredPin"], refused["checkout"], refused["observations"]),
                         ("unknown", None, None, []))
        self.assertIn("unknown: engineer.json pin for null-component refused: components.null-component must be an object",
                      refused["evidence"])
        malformed = reports["malformed-tool"]
        self.assertEqual((malformed["status"], malformed["desiredPin"], malformed["checkout"], malformed["observations"]),
                         ("unknown", None, None, []))
        self.assertIn("unknown: engineer.json pin for malformed-tool refused: components.malformed-tool.containers must "
                      "be a list of strings", malformed["evidence"])
        self.assertEqual(custom["observations"], [])
        self.assertFalse(any(call[0] == "docker" for call in stale.calls))


    def test_an_engineer_repo_without_a_ref_blocks_a_match_against_an_agreeing_pin(self):
        fx = self.fx
        runner = Runner(fx.started({GATEWAY: self.launcher(fx.st2)}))
        deployment = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st2}})
        config = fx.config(units=[GATEWAY], deployment=deployment)
        self.assertEqual(inventory(config, runner, fetch_upstream=False)["components"]["stargate"]["status"], "match")
        remote = url(fx.stargate_oss)
        for pin in ({"repo": remote}, {"repo": remote, "ref": None}):
            config["components"]["stargate"] = pin
            report = inventory(validate(config), runner, fetch_upstream=False)["components"]["stargate"]
            self.assertEqual((report["status"], report["desiredPin"]["commit"]), ("unknown", fx.st2))
            self.assertIn(f"unknown: engineer.json names {remote} but no stargate ref: {declare.UNKNOWN_PIN}",
                          report["evidence"])


    def test_setup_answers_give_stargate_a_remote(self):
        fx = self.fx
        fork = fx.root / "example-org/stargate.git"
        git("clone", "--quiet", "--bare", str(fx.stargate_oss), str(fork))
        private = fx.commit(fork, "policy.ts", "example-org rule\n")
        self.answers({"stargate": {"repo": url(fork), "ref": private}})
        config = fx.config()
        stargate = inventory(config, Runner())["components"]["stargate"]
        self.assertEqual(stargate["desiredPin"], {"repo": url(fork), "commit": private, "release": None,
                                                  "source": "setup answers stargate", "kind": "answers"})
        self.assertEqual((stargate["sourceModel"], stargate["organisationRepository"]), ("private-fork", url(fork)))
        self.assertEqual(stargate["incorporatedUpstream"], fx.st2)
        # The older stargateRef is read only when stargate is absent: with both, it is not a second declaration.
        self.answers({"stargate": {"ref": fx.st2}, "stargateRef": fx.st1})
        stargate = inventory(config, Runner(), fetch_upstream=False)["components"]["stargate"]
        self.assertEqual((stargate["desiredPin"]["commit"], stargate["desiredPin"]["source"]),
                         (fx.st2, "setup answers stargate"))
        self.assertFalse(any("stargateRef" in line for line in stargate["evidence"]))
        self.answers({"stargateRef": fx.st1})
        stargate = inventory(config, Runner(), fetch_upstream=False)["components"]["stargate"]
        self.assertEqual((stargate["desiredPin"]["repo"], stargate["desiredPin"]["source"]),
                         (url(fx.stargate_oss), "setup answers stargateRef"))
        # An answer that selects the latest release is unpinned, not malformed: nothing lower stands in for it.
        for answer in ({"stargate": {"ref": None}}, {"stargate": {"ref": "latest"}}, {"stargateRef": "latest"}):
            with self.subTest(answer=answer):
                self.answers(answer)
                stargate = inventory(config, Runner(), fetch_upstream=False)["components"]["stargate"]
                self.assertIsNone(stargate["desiredPin"])
                self.assertTrue(any(line.endswith("the latest release applies, unknown here") and "refused" not in line
                                    for line in stargate["evidence"]))


    def test_an_unpinned_answer_s_repository_is_compared_with_the_pin(self):
        """The installed fleet pins a private fork; the saved answers select the public repository's latest release:
        the fleet.json pin is still desired, and the answers' known repository disagrees with it."""
        fx = self.fx
        fork = fx.root / "example-org/stargate.git"
        git("clone", "--quiet", "--bare", str(fx.stargate_oss), str(fork))
        fleet = fx.fleet({"stargate": {"repo": url(fork), "ref": fx.st2}})
        runner = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}))
        for answer, status in (({"stargate": {"ref": "latest"}}, "drift"),
                               ({"stargate": {"repo": url(fork), "ref": fx.st2}}, "match")):
            with self.subTest(answer=answer):
                self.answers(answer)
                stargate = self.stargate(runner, fleet, setupInputs=str(fx.inputs))
                self.assertEqual((stargate["desiredPin"]["repo"], stargate["desiredPin"]["source"]),
                                 (url(fork), "installed fleet.json"))
                self.assertEqual(stargate["status"], status, stargate["evidence"])
        self.assertNotIn("names", " ".join(stargate["evidence"]))
        self.answers({"stargate": {"ref": "latest"}})
        self.assertIn(f"drift: setup answers stargate names {url(fx.stargate_oss)}, but installed fleet.json pins "
                      f"{url(fork)}", self.stargate(runner, fleet, setupInputs=str(fx.inputs))["evidence"])


    def test_known_repositories_are_compared_whatever_the_top_declaration_is(self):
        fx = self.fx
        forks = []
        for name in ("a", "b"):
            fork = fx.root / f"example-org-{name}/stargate.git"
            git("clone", "--quiet", "--bare", str(fx.stargate_oss), str(fork))
            forks.append(url(fork))
        runner = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}))
        fleet = fx.fleet({"stargate": {"repo": forks[1], "ref": fx.st2}})
        # engineer.json names fork A without a ref: unresolved and on top, so nothing is desired, but the fleet's pin at
        # fork B is a known, different repository.
        stargate = self.stargate(runner, fleet, components={"subspace": {"ref": None},
                                                             "stargate": {"repo": forks[0], "ref": None}})
        self.assertIsNone(stargate["desiredPin"])
        self.assertEqual(stargate["status"], "drift")
        self.assertIn(f"drift: installed fleet.json names {forks[1]}, but engineer.json names {forks[0]}",
                      stargate["evidence"])
        # An explicit repo without a ref still names a repository for drift comparisons, even though its revision
        # is unavailable like the one in an omitted section.
        fleet = fx.fleet({"stargate": {"repo": forks[0]}})
        stargate = self.stargate(runner, fleet)
        self.assertIn(f"unknown: installed fleet.json names {forks[0]} but no stargate ref: {declare.BUILTIN}",
                      stargate["evidence"])
        self.assertEqual(stargate["status"], "unknown")
        self.answers({"stargate": {"repo": forks[1], "ref": fx.st2}})
        stargate = self.stargate(runner, fleet, setupInputs=str(fx.inputs))
        self.assertEqual(stargate["status"], "drift")
        self.assertIn(f"drift: setup answers stargate names {forks[1]}, but installed fleet.json names {forks[0]}",
                      stargate["evidence"])
        fleet = fx.fleet({})
        self.assertIn(f"unknown: installed fleet.json names no stargate ref: {declare.BUILTIN}",
                      self.stargate(runner, fleet)["evidence"])


    def test_a_local_irc_answer_names_no_repository(self):
        """Guided setup builds local IRC from the payload it ships, a private clone included: irc local is no claim
        about the repository, so a fork's pin and its running image match."""
        fx = self.fx
        self.answers({"irc": "local"})
        config = fx.config({"irc": {"repo": url(fx.fork), "ref": fx.private, "containers": ["ergo"]}})
        runner = Runner(containers={"ergo": f"running|ergo|{fx.private}"})
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual((irc["desiredPin"]["repo"], irc["desiredPin"]["source"]), (url(fx.fork), "engineer.json"))
        self.assertEqual(irc["status"], "match", irc["evidence"])
        self.assertFalse(any("setup answers irc names" in line for line in irc["evidence"]))


    def test_a_malformed_lower_ref_under_a_matching_pin_is_not_a_match(self):
        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        self.answers({"stargate": {"ref": "abc1234"}})
        stargate = self.stargate(Runner(self.fx.started({GATEWAY: fx.gateway(fx.st2)})),
                                 fx.fleet({"stargate": {"ref": fx.st2}}))
        self.assertEqual((stargate["desiredPin"]["commit"], stargate["status"]), (fx.st2, "unknown"))
        # Each declaration is rendered once, even when it is why the status is unknown.
        self.assertEqual([line for line in stargate["evidence"] if "setup answers stargate" in line],
                         ["unknown: setup answers stargate pin for stargate refused: Invalid Stargate source full commit SHA."])


    def test_an_unavailable_input_rules_out_a_match_but_not_drift(self):
        fx = self.fx
        real = fx.fleet({"stargate": {"ref": fx.st2}})
        refused = fx.root / "etc/linked.json"
        refused.symlink_to(real)
        current = Runner(self.fx.started({GATEWAY: fx.gateway(fx.st2)}))
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        stargate = self.stargate(current, refused, components={"stargate": {
                                                                            "ref": fx.st2}})
        self.assertEqual(stargate["status"], "unknown")
        self.assertIn("unknown: installed fleet.json cannot be read", stargate["evidence"])
        fx.checkout("stargate", fx.stargate_oss, fx.st1)
        stale = Runner(self.fx.started({GATEWAY: fx.gateway(fx.st1)}))
        stargate = self.stargate(stale, refused, components={"stargate": {"ref": fx.st2}})
        self.assertEqual(stargate["status"], "drift")
        # A gateway systemd could not describe might run anything; any other unit is never read.
        lost = Runner(self.fx.started({GATEWAY: fx.gateway(fx.st2)}))
        unrelated = "subspace-fleet-dashboard.service"
        report = inventory(fx.config(units=[GATEWAY, unrelated], fleet=real), lost, fetch_upstream=False)
        stargate = report["components"]["stargate"]
        self.assertEqual(stargate["runningRevision"]["commit"], fx.st2)
        self.assertFalse([call for call in lost.calls if call[-1] == unrelated])
        missing = "subspace-fleet-gateway-agent-lost.service"
        config = fx.config(units=[GATEWAY, missing], fleet=real)
        stargate = inventory(config, lost, fetch_upstream=False)["components"]["stargate"]
        self.assertEqual(stargate["status"], "unknown")
        self.assertIn(f"unknown: systemctl show {missing} failed", stargate["evidence"])


    def test_invalid_component_names_and_units_are_counted_not_echoed(self):
        fx = self.fx
        repo = fx.deployment({"../escape\n": {"repository": "oss/subspace", "commit": fx.u2},
                              "stargate": {"repository": "oss/stargate", "commit": fx.st2}})
        # engineer.json's units are the repair daemon's fallback alone. The malformed installer entry is counted
        # as an evidence gap, without echoing its text.
        config = fx.config(deployment=repo, roster=[GATEWAY, "../escape.service"])
        config["units"] = [GATEWAY, "../escape.service", 7]
        checked = validate(config)
        runner = Runner()
        result = inv.inventory(checked, inv.host_for(checked, runner, False, process=runner.process))
        self.assertEqual(set(result["components"]), {"subspace", "stargate"})
        self.assertIn("deployment repository pins.json names 1 component(s) whose name is not valid; they are not "
                      "read", result["evidence"])
        self.assertNotIn("units[", json.dumps(result))
        self.assertTrue(any("has 1 malformed line(s)" in line for line in result["evidence"]))
        text = json.dumps(result)
        for raw in ("Bad Name", "escape"):
            self.assertNotIn(raw, text)


    def test_a_proof_is_kept_for_the_exact_url_it_was_made_at(self):
        """Two https URLs remote_key() equates, served by different repositories: proving a commit at one is no
        proof at the other."""
        fx = self.fx
        other = fx.remote("other/subspace.git")
        fx.commit(other, "README.md", "a different server\n")
        cache = SourceCache(fx.root / "cache", Runner(), schemes=("https", "file"))
        (fx.root / "cache").mkdir(mode=0o700)
        for served, unserved in (("https://git.example.com/team/subspace.git", "https://git.example.com/team/subspace"),
                                 ("https://github.com/team/subspace.git", "https://github.com:8443/team/subspace.git")):
            with self.subTest(unserved=unserved):
                cache.config += [(f"url.{url(fx.subspace_oss)}.insteadOf", served),
                                 (f"url.{url(other)}.insteadOf", unserved)]
                self.assertEqual(cache.merge_base(served, fx.u2, served), fx.u2)
                with self.assertRaisesRegex(FetchError, "could not fetch"):
                    cache.merge_base(unserved, fx.u2, served)


    def test_direct_upgrade_advances_a_guided_resolution_without_overriding_explicit_pins(self):
        fx = self.fx
        fx.checkout("stargate", fx.stargate_oss, fx.st2)
        runner = Runner(fx.started({GATEWAY: fx.gateway(fx.st2)}))
        fleet = fx.fleet({"stargate": {"resolvedRef": fx.st2}})
        self.answers({"stargate": {"ref": "latest"}})
        setup = fx.inputs / "fleet.json"
        setup.write_text(json.dumps(fx.document({"stargate": {"resolvedRef": fx.st1}})))
        report = self.stargate(runner, fleet)
        self.assertEqual(report["status"], "match", report["evidence"])
        self.assertEqual(report["desiredPin"]["commit"], fx.st2)
        setup.write_text(json.dumps(fx.document({"stargate": {"ref": fx.st1}})))
        self.assertEqual(self.stargate(runner, fleet)["status"], "drift")

    def test_an_installed_fleet_json_without_stargate_has_an_unknown_revision(self):
        fx = self.fx
        self.answers({"stargate": {"ref": fx.st1}})
        stargate = inventory(fx.config(fleet=fx.fleet({"irc": fx.remote_irc()})), Runner(),
                             fetch_upstream=False)["components"]["stargate"]
        self.assertIsNone(stargate["desiredPin"], "a lower setup answer never wins over the installer's own pin")
        self.assertIn(f"unknown: installed fleet.json names no stargate ref: {declare.BUILTIN}", stargate["evidence"])
        # A missing fleet.json makes no declaration: the setup answer decides.
        stargate = inventory(fx.config(), Runner(), fetch_upstream=False)["components"]["stargate"]
        self.assertEqual(stargate["desiredPin"]["commit"], fx.st1)


    def test_a_component_only_a_dirty_pins_json_names_is_reported_unknown(self):
        fx = self.fx
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st2},
                              "irc": {"repository": "oss/subspace", "commit": fx.u2}})
        (repo / "pins.json").write_text("{}")  # a local edit
        result = inventory(fx.config(deployment=repo), Runner(), fetch_upstream=False)
        irc = result["components"]["irc"]
        self.assertEqual(irc["status"], "unknown")
        self.assertIn("unknown: deployment repository has local modifications", irc["evidence"])


    def test_a_document_nested_too_deeply_is_unavailable_never_a_crash(self):
        fx = self.fx
        fleet = fx.root / "etc/fleet.json"
        fleet.parent.mkdir(exist_ok=True)
        fleet.write_text("[" * 100_000 + "]" * 100_000)  # under the size limit
        result = inventory(fx.config(fleet=fleet), Runner(), fetch_upstream=False)
        self.assertIn(f"installed fleet.json {fleet} is unreadable: not JSON", result["evidence"])
        stargate = result["components"]["stargate"]
        self.assertEqual(stargate["status"], "unknown")
        self.assertIn("unknown: installed fleet.json cannot be read", stargate["evidence"])


    def test_a_malformed_section_is_refused_never_absent(self):
        fx = self.fx
        for value in ([], None):
            with self.subTest(value=value):
                fleet = fx.fleet({"stargate": {"ref": fx.st2}, "irc": value})
                result = inventory(fx.config(fleet=fleet), Runner(), fetch_upstream=False)["components"]
                self.assertEqual((result["irc"]["status"], result["irc"]["desiredPin"]), ("unknown", None))
                stargate = inventory(fx.config(fleet=fx.fleet({"stargate": value})), Runner(),
                                     fetch_upstream=False)["components"]["stargate"]
                self.assertEqual((stargate["status"], stargate["desiredPin"]), ("unknown", None))


    def test_remote_fleet_conflicts_with_higher_unresolved_irc_declaration(self):
        fx = self.fx
        fleet = fx.fleet({"irc": fx.remote_irc()})
        config = fx.config({"irc": {"repo": url(fx.subspace_oss), "ref": None}}, fleet=fleet)
        irc = inventory(config, Runner(), fetch_upstream=False)["components"]["irc"]
        self.assertEqual((irc["status"], irc["desiredPin"]), ("drift", None))
        self.assertIn("drift: installed fleet.json says it is not deployed here, but engineer.json declares it deployed",
                      irc["evidence"])


    def test_a_remote_fleet_json_under_a_higher_irc_pin_is_drift_and_says_why(self):
        fx = self.fx
        repo = fx.deployment({"irc": {"repository": "oss/subspace", "commit": fx.u1}})
        config = fx.config({"irc": {"containers": ["irc"]}}, deployment=repo, fleet=fx.fleet({"irc": fx.remote_irc()}))
        # A stale container still runs the pinned image after the installed fleet moved to remote IRC.
        irc = inventory(config, Runner(containers={"irc": f"running|sha256:def|{fx.u1}"}),
                        fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["status"], "drift")
        self.assertIn("installed fleet.json says irc is not deployed here", irc["evidence"])
        self.assertIn("drift: installed fleet.json says it is not deployed here, but deployment repository pins.json "
                      "pins it", irc["evidence"])
        self.assertNotIn(None, irc["evidence"])
        self.assertNotIn("null", json.dumps(irc["evidence"]))


    def test_setup_answers_choose_local_or_remote_irc(self):
        fx = self.fx
        self.answers({"irc": "remote"})
        self.assertNotIn("irc", inventory(fx.config(), Runner(), fetch_upstream=False)["components"])
        self.answers({"irc": "local"})
        irc = inventory(fx.config(), Runner(), fetch_upstream=False)["components"]["irc"]
        self.assertIn(f"setup answers irc for irc: {declare.LOCAL_IRC}", irc["evidence"])
        self.assertEqual((irc["status"], irc["desiredPin"]), ("unknown", None))
        # The fleet configs alone give its source: their irc.compose ref outranks the answer.
        irc = {"slug": "example", "irc": fx.local_irc(fx.u1)}
        (fx.inputs / "fleet.json").write_text(json.dumps(fx.document(irc)))
        irc = inventory(fx.config(), Runner(), fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["desiredPin"]["source"], "setup inputs fleet.json")
        self.answers({"irc": ["local"]})
        irc = inventory(fx.config(), Runner(), fetch_upstream=False)["components"]["irc"]
        self.assertIn("unknown: setup answers irc pin for irc refused: irc must be local or remote", irc["evidence"])


    def test_a_component_nothing_declares_is_unknown_with_that_reason(self):
        fx = self.fx
        config = fx.config({"subspace": {"ref": None}})
        subspace = inventory(config, Runner(), fetch_upstream=False)["components"]["subspace"]
        self.assertEqual((subspace["status"], subspace["desiredPin"]), ("unknown", None))
        self.assertIn("unknown: nothing selects a desired pin", subspace["evidence"])


    def test_a_missing_stargate_section_and_an_empty_one_are_the_same(self):
        fx = self.fx
        reports = [inventory(fx.config(fleet=fx.fleet(fleet)), Runner(), fetch_upstream=False)["components"]["stargate"]
                   for fleet in ({}, {"stargate": {}})]
        self.assertEqual([(r["status"], r["desiredPin"], r["evidence"]) for r in reports][0],
                         [(r["status"], r["desiredPin"], r["evidence"]) for r in reports][1])
        self.assertIn(f"unknown: installed fleet.json names no stargate ref: {declare.BUILTIN}", reports[0]["evidence"])


    def test_local_irc_without_a_repository_does_not_claim_its_producer(self):
        fx = self.fx
        for commit in (fx.u1, "f" * 40):
            with self.subTest(commit=commit):
                compose = {key: value for key, value in fx.local_irc(commit)["compose"].items() if key != "repo"}
                config = fx.config(fleet=fx.fleet({"irc": {**fx.local_irc(commit), "compose": compose}}))
                runner = Runner()
                irc = inventory(config, runner)["components"]["irc"]
                self.assertEqual((irc["desiredPin"]["repo"], irc["desiredPin"]["commit"], irc["sourceModel"]),
                                 (None, commit, "unknown"))
                self.assertIsNone(irc["incorporatedUpstream"])
                self.assertIn(f"installed fleet.json pins {commit}, naming no remote: {declare.AMBIGUOUS_IRC}", irc["evidence"])
                self.assertFalse(runner.fetches(), "nothing is fetched from an ambiguous origin")


    def test_one_read_of_each_repository_per_inventory_keyed_by_its_path_as_written(self):
        fx = self.fx
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st2}})
        runner = Runner()
        config = fx.config(deployment=repo, fleet=fx.fleet({"stargate": {"ref": fx.st2}}))
        config["components"]["stargate"]["checkout"] = f"{repo}/./"
        host = inv.host_for(config, runner, False, schemes=("file",), process=runner.process)
        for _ in range(2):
            inv.inventory(config, host)
        self.assertEqual(sum("--full-tree" in call for call in runner.calls), 2, "once in each inventory")
        seen = inv.Repositories(host, {repo: ("pins.json",)}).snapshot(repo)
        with self.assertRaises(TypeError):
            seen.blobs["pins.json"] = ("changed", None)


    def test_a_release_tag_is_display_metadata_kept_as_written(self):
        for raw, expected in (("release/v1.2.3", ("pin", self.fx.u1, "release/v1.2.3")),
                              ("../bad", ("pin", self.fx.u1, "../bad")), (None, ("pin", self.fx.u1, None)),
                              ([], ("refused", None, None))):
            with self.subTest(raw=raw):
                made = declare.pins("subspace", {"subspace": {
                    "repository": "example/subspace", "commit": self.fx.u1, "release": raw}})
                self.assertEqual((made.state, made.commit, made.release), expected)


    def test_cached_reads_never_resolve_parent_traversal_and_read_each_repository_once(self):
        repo = self.fx.deployment({})
        runner = Runner()
        traversal = repo / "symlink" / ".."
        cache = inv.Repositories(inv.host_for(self.fx.config(), runner, False, process=runner.process),
                                 {repo: ("pins.json",), traversal: ("pins.json",)})
        seen = cache.snapshot(repo)
        with patch.object(inv, "read_repository", side_effect=AssertionError("an unchecked path was opened")):
            refused = cache.snapshot(traversal)
            self.assertIsNone(refused.head.commit)
            self.assertIn("not a plain absolute path", refused.blobs["pins.json"][1])
            # One finished snapshot per path: the blobs were decided before the first read, never widened later.
            self.assertIs(cache.snapshot(f"{repo}/"), seen)
        self.assertEqual(set(seen.blobs), {"pins.json"})
        self.assertEqual(sum("--full-tree" in call for call in runner.calls), 1)


    def test_cli_refuses_parent_traversal_before_opening_config(self):
        with patch.object(inv, "read_inventory_config", side_effect=AssertionError("an unchecked path was opened")):
            for name in ("link/../engineer.json", "/etc/link/../engineer.json"):
                with self.subTest(name=name), self.assertRaisesRegex(SystemExit, "--config must not contain"):
                    inv.main(["--config", name, "--no-fetch"])



if __name__ == "__main__":
    unittest.main()
