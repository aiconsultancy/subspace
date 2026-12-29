"""Offline tests: Docker and installed payload evidence."""

import contextlib
import io
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_git as git_reader  # noqa: E402
import engineer_inventory as inv  # noqa: E402
import engineer_observe as observe  # noqa: E402
import engineer_model as model  # noqa: E402
from engineer_model import GATEWAY  # noqa: E402
from engineer_inventory_fixture import Runner, SourceInventoryTestCase, git, inventory, url  # noqa: E402


class DockerPayloadEvidenceTests(SourceInventoryTestCase):
    def payload_irc_config(self, remote, parent, revision, checkout=None):
        self.deployed(remote, parent)
        local = self.fx.local_irc(revision, payloadDerived=True)
        local["compose"].pop("repo")
        return self.fx.config({
            "subspace": {"checkout": str(checkout) if checkout else None, "repo": url(remote), "ref": parent},
            "irc": {"derivedFrom": "subspace", "ref": revision, "containers": ["irc"]},
        }, fleet=self.fx.fleet({"irc": local}))

    def test_historical_irc_payload_revision_vector(self):
        self.assertEqual(inv.fleet_sections.irc_payload_commit("36b9616eabd1b2519545ea1018c73f1bfa07ce9a"),
                         "55a49cf56f3e7fcb5c223bafc582f31bdb92dc14")

    def test_payload_irc_matches_offline(self):
        remote, parent = self.fx.subspace_oss, self.fx.u1
        tree = git("rev-parse", f"{parent}:subspace-irc", cwd=remote)
        revision = inv.fleet_sections.irc_payload_commit(tree)
        config = self.payload_irc_config(remote, parent, revision, checkout=remote)
        runner = Runner(containers={"irc": f"running|irc-image|{revision}"})
        report = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual((report["status"], report["sourceModel"]), ("match", "payload-derived"), report["evidence"])
        self.assertIn(f"irc: derived from subspace {parent}", report["evidence"])
        self.assertIsNone(report["desiredPin"]["repo"])
        self.assertFalse(runner.fetches())

    def test_payload_irc_requires_all_three_values(self):
        fx = self.fx
        # Make the original synthetic IRC commit independently with Git, then change the source subtree.
        tree = git("rev-parse", f"{fx.u1}:subspace-irc", cwd=fx.subspace_oss)
        root = git("mktree", cwd=fx.subspace_oss, input=f"040000 tree {tree}\tsubspace-irc\n")
        identity = "Subspace setup <setup@example.com> 946684800 +0000"
        revision = git("hash-object", "-t", "commit", "--stdin", cwd=fx.subspace_oss,
                       input=f"tree {root}\nauthor {identity}\ncommitter {identity}\n\nsubspace-irc from setup payload\n")
        changed = fx.commit(fx.subspace_oss, "subspace-irc/compose.yaml", "services: {new: {}}\n")
        for parent, declared, label, expected in ((changed, revision, revision, "unknown"),
                                                  (fx.u1, revision, "a" * 40, "drift"),
                                                  (fx.u1, "a" * 40, revision, "drift")):
            with self.subTest(parent=parent, declared=declared, label=label):
                config = self.payload_irc_config(fx.subspace_oss, parent, declared, checkout=fx.subspace_oss)
                runner = Runner(containers={"irc": f"running|irc-image|{label}"})
                with patch.object(inv, "read_subtree", wraps=inv.read_subtree) as proof:
                    report = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
                self.assertEqual((report["status"], report["sourceModel"]), (expected, "unknown"), report["evidence"])
                self.assertIsNone(report["incorporatedUpstream"])
                self.assertFalse(runner.fetches())
                # Known drift: no proof work, and no unknown finding beside it.
                self.assertEqual(proof.called, expected != "drift")
                self.assertEqual(bool(report["findings"]["unknown"]), expected != "drift")

    def test_payload_irc_rejects_noncanonical_entries_even_with_matching_labels(self):
        fx = self.fx
        # A .gitignore is an ordinary file under the projection contract; these names are not.
        for name in ("nested/.env", "nested/__pycache__/cached", "nested/.gitattributes", "nested/.gitmodules"):
            with self.subTest(name=name):
                remote = fx.remote("case-" + name.replace("/", "-") + ".git")
                fx.commit(remote, "subspace-irc/compose.yaml", "services: {}\n")
                parent = fx.commit(remote, "subspace-irc/" + name, "fixture\n")
                revision = inv.fleet_sections.irc_payload_commit(git("rev-parse", f"{parent}:subspace-irc", cwd=remote))
                config = self.payload_irc_config(remote, parent, revision, checkout=remote)
                runner = Runner(containers={"irc": f"running|irc-image|{revision}"})
                report = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
                self.assertEqual((report["status"], report["sourceModel"]), ("unknown", "unknown"))
                self.assertFalse(runner.fetches())

    def test_payload_irc_uses_the_verified_fork_tree_without_fetching_the_irc_pin(self):
        fx = self.fx
        tree = git("rev-parse", f"{fx.private}:subspace-irc", cwd=fx.fork)
        revision = inv.fleet_sections.irc_payload_commit(tree)
        config = self.payload_irc_config(fx.fork, fx.private, revision)
        runner = Runner(containers={"irc": f"running|irc-image|{revision}"})
        reports = inventory(config, runner)["components"]
        report = reports["irc"]
        self.assertEqual((report["status"], report["organisationRepository"], report["incorporatedUpstream"]),
                         ("match", url(fx.fork), fx.u1), report["evidence"])
        self.assertEqual(report["incorporatedUpstream"], reports["subspace"]["incorporatedUpstream"])
        self.assertTrue(runner.fetches())
        self.assertFalse(any(revision in arg for call in runner.fetches() for arg in call))

    @staticmethod
    @contextlib.contextmanager
    def restored(directory):
        """Leave directory searchable again for the fixture's cleanup."""
        try:
            yield
        finally:
            directory.chmod(0o700)

    def test_docker_is_asked_of_the_local_daemon_and_any_other_shape_is_unavailable(self):
        calls, answers = [], iter([{"Name": "/ergo", "State": "running", "Image": "sha256:" + "a" * 64},
                                   {"Name": "/ergo", "State": {"Status": "running"}, "Image": "sha256:" + "a" * 64},
                                   {"Config": "labels"}])

        def runner(args, env=None, **_):
            calls.append((args, env))
            return git_reader.Result(0, json.dumps(next(answers)) + "\n")
        with patch.dict(os.environ, {"DOCKER_HOST": "tcp://docker.example.com:2376", "DOCKER_CONTEXT": "remote"}):
            evidence = []
            refused = observe.observe_containers("irc", ["ergo"], runner, evidence)
            unlabelled = observe.observe_containers("irc", ["ergo"], runner, evidence)
        self.assertEqual(refused.unavailable, ["container ergo could not be inspected"], "a State that is no object")
        self.assertEqual([seen.commit for seen in unlabelled.observations], [None], "a Config that is no object")
        for args, env in calls:
            self.assertEqual(args[:5], [*observe.SUDO, observe.DOCKER, "--host", observe.DOCKER_HOST])
            self.assertFalse({"DOCKER_HOST", "DOCKER_CONTEXT"} & env.keys(), "never the caller's daemon or context")


    def test_docker_answers_count_only_in_the_shapes_docker_gives(self):
        image = "sha256:" + "c" * 64
        named = {"Name": "/ergo"}
        for answers, state in (([{**named, "State": {"Status": "zombie"}, "Image": image}], None),
                               ([{**named, "State": {"Status": ["running"]}, "Image": image}], None),
                               ([{**named, "State": {"Status": {"running": 1}}, "Image": image}], None),
                               ([{**named, "State": {"Status": "running"}, "Image": "sha256:abc"}], None),
                               # Inspect also matches an ID or its prefix: an answer for another name is no answer.
                               ([{"Name": "/ergo-old", "State": {"Status": "running"}, "Image": image}], None),
                               ([{"State": {"Status": "exited"}, "Image": image}], None),
                               ([{**named, "State": {"Status": "running"}, "Image": image}],
                                ("running", image, None, None)),
                               ([{**named, "State": {"Status": "exited"}, "Image": image}],
                                ("exited", image, None, None))):
            with self.subTest(answers=answers):
                docker = observe.Docker(lambda *_, answers=iter(answers), **__: git_reader.Result(
                    0, json.dumps(next(answers))))
                self.assertEqual(docker.container("ergo"), state)
        labelled = {"Config": {"Labels": {observe.REVISION_LABEL: self.fx.u1}},
                    "GraphDriver": {"Name": "overlay2", "Data": {"UpperDir": "/var/lib/docker/overlay2/example/diff"}}}
        for answer, revision in (({"Id": image, **labelled}, self.fx.u1),
                                 ({"Id": "sha256:" + "d" * 64, **labelled}, None), (labelled, None)):
            with self.subTest(answer=answer):
                docker = observe.Docker(lambda *_, answer=answer, **__: git_reader.Result(0, json.dumps(answer)))
                self.assertEqual(docker.revision(image), revision, "only an answer about that very image counts")


    def test_a_container_answer_docker_never_gives_is_unavailable_and_other_components_are_reported(self):
        fx = self.fx
        answer = git_reader.Result(0, json.dumps({"State": {"Status": ["running"]}, "Image": "sha256:" + "c" * 64}))
        runner = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}), containers={"ergo": answer})
        config = fx.config({"irc": {"containers": ["ergo"]}}, units=list(runner.units),
                           fleet=fx.fleet({"stargate": {"ref": fx.st2}, "irc": fx.local_irc(fx.u1)}))
        report = inventory(config, runner, fetch_upstream=False)["components"]
        self.assertEqual(report["irc"]["status"], "unknown")
        self.assertEqual(report["stargate"]["status"], "match")
        self.assertIn("subspace", report)


    def test_a_disputed_container_is_never_inspected_and_other_components_are_reported(self):
        fx = self.fx
        runner = Runner(self.fx.started({GATEWAY: self.launcher(fx.st2)}),
                        containers={"shared": f"running|sha256:def|{fx.u1}"})
        config = fx.config({"subspace": {"containers": ["shared"]}, "irc": {"containers": ["shared"]}},
                           units=list(runner.units), fleet=fx.fleet({"stargate": {"ref": fx.st2}}))
        report = inventory(config, runner, fetch_upstream=False)["components"]
        self.assertEqual(report["stargate"]["status"], "match")
        for name in ("subspace", "irc"):
            self.assertIn(f"components.{name}.containers names a container assigned to another component",
                          "\n".join(report[name]["evidence"]))
            self.assertEqual(report[name]["observations"], [])
        self.assertNotIn("shared", [arg for call in runner.calls if "inspect" in call for arg in call])

    def test_the_installed_payload_record_is_deployed_evidence(self):
        fx = self.fx
        clean = {"repo": url(fx.subspace_oss), "commit": fx.u2, "localChanges": False}
        config = fx.config({"subspace": {"ref": fx.u2}})
        for record, status in ((clean, "match"), ({**clean, "commit": fx.u1}, "drift"),
                               ({**clean, "repo": "https://github.com/example-org/subspace.git"}, "drift"),
                               ({**clean, "repo": None}, "unknown"),
                               ({**clean, "localChanges": True}, "drift"), ({**clean, "localChanges": None}, "unknown"),
                               ({**clean, "commit": None, "localChanges": None}, "unknown"), ("{", "unknown"),
                               ({"commit": fx.u2}, "unknown"), ({**clean, "localChanges": 1}, "unknown"),
                               (None, "unknown")):
            with self.subTest(record=record):
                payload = self.payload(record, inv.BOOTSTRAP_CHECKOUT)
                runner = Runner()
                snapshot = inv.inventory_snapshot(config, inv.host_for(config, runner, fetch=False, process=runner.process))
                subspace = snapshot.report["components"]["subspace"]
                self.assertEqual(snapshot.components["subspace"].payload_commit, fx.u2 if status == "match" else None)
                self.assertEqual(subspace["status"], status)
                deployed = subspace["deployedSource"]
                self.assertEqual(deployed["path"], str(payload / "source.json"))
                self.assertEqual(subspace["observations"], [], "deployed evidence is not a live observation")
                self.assertIsNone(subspace["runningRevision"])
                if record is None:
                    self.assertEqual(deployed["state"], "absent")
                    self.assertIn("unknown: nothing was observed running or deployed", subspace["evidence"])
                elif isinstance(record, dict) and len(record) == 3 and record["repo"] is None:
                    self.assertIn("unknown: installed payload: repository identity unknown", subspace["evidence"])
                elif isinstance(record, dict) and len(record) == 3 and type(record["localChanges"]) is not int:
                    self.assertEqual((deployed["state"], deployed["commit"]), ("read", record["commit"]))
                else:
                    self.assertEqual(deployed["state"], "unavailable")
                if isinstance(record, dict) and record.get("commit") == fx.u1:
                    self.assertIn(f"drift: installed payload revision is {fx.u1[:12]}, desired {fx.u2[:12]}",
                                  subspace["evidence"], "a deployed record never says it runs")
        # The reapply tree engineer.json names is not the installed payload: its record is never read.
        self.payload(clean, inv.BOOTSTRAP_CHECKOUT)
        reapply = self.payload({**clean, "commit": fx.u1})
        config = fx.config({"subspace": {"checkout": str(reapply), "ref": fx.u2}})
        subspace = inventory(config, Runner(), fetch_upstream=False)["components"]["subspace"]
        self.assertEqual((subspace["status"], subspace["deployedSource"]["commit"]), ("match", fx.u2))
        # Local changes in the deployed payload are drift even when nothing can decide the pin.
        self.payload({**clean, "localChanges": True}, inv.BOOTSTRAP_CHECKOUT)
        config = fx.config({"subspace": {"ref": None, "repo": url(fx.subspace_oss)}})
        subspace = inventory(config, Runner(), fetch_upstream=False)["components"]["subspace"]
        self.assertEqual((subspace["status"], subspace["desiredPin"]), ("drift", None))


    def test_the_revision_is_the_images_label_not_the_containers(self):
        fx = self.fx
        config = fx.config({"irc": {"containers": ["irc"]}},
                           fleet=fx.fleet({"irc": fx.local_irc(fx.u1)}))
        for images, revision in (({"sha256:def": fx.u1}, fx.u1), ({}, None), ({"sha256:def": ""}, None)):
            with self.subTest(images=images):
                runner = Runner(containers={"irc": f"running|sha256:def|{fx.u2}"}, images=images)
                irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
                self.assertEqual(irc["runningRevision"]["commit"], revision, "the container's own label is ignored")
                self.assertEqual(irc["status"], "match" if revision else "unknown")

    def test_running_irc_revision_uses_the_exact_platform_manifest_not_a_moved_tag(self):
        # Docker 29.10.2 containerd acceptance sample: the container's old .Image is not resolvable, and its
        # image reference resolves to an index unless inspected with --platform. Variant was absent.
        fx = self.fx
        stale = "sha256:495c019671155e3d8efdac339277073ca2d5d100d00c3ba22075f2939f93c9dc"
        image = "sha256:e8aa87606f6cc50c3c0c7eb187892a8e73932102997abc36c8cf7137ba0d99b7"
        index = "sha256:ba472bd18a91b26d4e747c517e06d39b86661418e8ab30115a21a59ac1d3e3be"
        revision = "55a49cf56f3e7fcb5c223bafc582f31bdb92dc14"
        other = "sha256:" + "a" * 64
        tag = "subspace-fleet-irc-irc"
        container = {"Name": "/irc", "State": {"Status": "running"}, "Image": stale,
                     "Config": {"Image": tag, "Labels": {observe.REVISION_LABEL: fx.u2}}}
        platform = {"os": "linux", "architecture": "arm64"}
        manifest = {"mediaType": "application/vnd.oci.image.manifest.v1+json", "digest": image,
                    "platform": platform, "size": 2000}
        index_desc = {"mediaType": "application/vnd.oci.image.index.v1+json", "digest": index, "size": 856}
        correct = {"Labels": {observe.REVISION_LABEL: revision}}
        wrong = {"Labels": {observe.REVISION_LABEL: fx.u2}}
        selected = {"Id": image, "Descriptor": manifest, "Config": correct, "Os": "linux", "Architecture": "arm64"}
        tagged = {"Id": index, "Descriptor": index_desc, "RepoDigests": [f"{tag}@{index}"], "Config": correct,
                  "Os": "linux", "Architecture": "arm64"}
        containerd = {**container, "ImageManifestDescriptor": manifest, "Driver": "io.containerd.snapshotter.v1"}
        config = fx.config({"irc": {"containers": ["irc"]}}, fleet=fx.fleet({"irc": fx.local_irc(revision)}))
        platform_call = ("image", "inspect", "--platform=linux/arm64", "--format", "{{json .}}", "--", tag)
        def direct(digest):
            return ("inspect", "--type=image", "--format", "{{json .}}", "--", digest)

        unsupported = git_reader.Result(125, "", "unknown flag: --platform")
        classic = {"Id": stale, "Config": correct,
                   "GraphDriver": {"Name": "overlay2", "Data": {"UpperDir": "/var/lib/docker/overlay2/example/diff"}}}
        unproved_index = {key: value for key, value in tagged.items() if key != "Descriptor"}
        for case, running, answers, expected in (
                ("classic", container, {direct(stale): classic}, revision),
                ("explicit image manifest", {**container, "Image": image}, {direct(image): selected}, revision),
                ("direct Id conflicts with descriptor", container, {direct(stale): {
                    **classic, "Descriptor": manifest, "Config": wrong}}, None),
                ("direct Id with untyped descriptor", container, {direct(stale): {
                    **classic, "Descriptor": {"digest": stale}}}, None),
                ("containerd", containerd, {platform_call: selected}, revision),
                ("descriptor without Id", containerd, {platform_call: {key: value for key, value in selected.items()
                                                                       if key != "Id"}}, revision),
                ("Id conflicts with descriptor", containerd, {platform_call: {**selected, "Id": other}}, None),
                ("descriptor conflicts with Id", containerd, {platform_call: {**selected,
                    "Descriptor": {**manifest, "digest": other}, "Config": wrong}}, None),
                ("untyped response with matching Id", containerd, {platform_call: {**selected,
                    "Descriptor": {"digest": image}}}, None),
                ("no response descriptor with matching Id", containerd, {platform_call: {
                    key: value for key, value in selected.items() if key != "Descriptor"}}, None),
                ("moved", containerd, {platform_call: {**selected, "Id": other,
                                                       "Descriptor": {**manifest, "digest": other}, "Config": wrong}}, None),
                ("index without descriptor", {**container, "Image": index}, {direct(index): tagged}, None),
                ("both descriptors absent", {**container, "Image": index}, {direct(index): unproved_index}, None),
                ("old snapshotter response", {**container, "Image": index}, {direct(index): {
                    **unproved_index, "GraphDriver": {"Name": "overlayfs", "Data": None}}}, None),
                ("untyped container manifest", {**containerd, "ImageManifestDescriptor": {"digest": image,
                                                                                         "platform": platform}}, {}, None),
                ("invalid reference", {**containerd, "Config": {"Image": tag + "\0"}}, {}, None),
                ("missing platform", {**containerd, "ImageManifestDescriptor": {**manifest, "platform": None}}, {}, None),
                ("unsupported platform inspect", containerd, {platform_call: unsupported}, None)):
            with self.subTest(case=case):
                calls = []
                class Inspects(Runner):
                    def __call__(self, args, *rest, **options):
                        if "--type=container" in args:
                            value = running
                        elif "--type=image" in args or args[5:7] == ["image", "inspect"]:
                            call = tuple(args[5:])
                            calls.append(call)
                            value = answers.get(call)
                        else:
                            return super().__call__(args, *rest, **options)
                        if isinstance(value, git_reader.Result):
                            return value
                        return (git_reader.Result(1, "", "No such image") if value is None
                                else git_reader.Result(0, json.dumps(value)))

                report = inventory(config, Inspects(), fetch_upstream=False)["components"]["irc"]
                running_revision = report["runningRevision"]
                self.assertEqual(running_revision["commit"] if running_revision else None, expected)
                self.assertEqual(report["status"], "match" if expected else "unknown")
                self.assertEqual(calls, list(answers))
                if case == "containerd":
                    self.assertEqual(report["runningRevision"]["imageIds"], [image])
                if case == "unsupported platform inspect":
                    self.assertIn(f"container irc runs image {image} with no verified platform revision", report["evidence"])


    def test_the_stock_local_irc_container_is_inspected_through_sudo(self):
        # The installer names the compose project's IRC container (engineer_install.settings), whose image carries
        # the IRC checkout's revision (runtime.render_irc); the Engineer reads Docker only via its sudo grant.
        fx = self.fx
        config = fx.config({"irc": {"containers": [model.IRC_CONTAINER]}}, fleet=fx.fleet({"irc": fx.local_irc(fx.u1)}))
        for label, status in ((fx.u1, "match"), (fx.u2, "drift")):
            with self.subTest(label=label):
                sent = []

                class Sent(Runner):
                    def __call__(self, args, *rest, **options):
                        sent.append(list(args))
                        return super().__call__(args, *rest, **options)

                runner = Sent(containers={model.IRC_CONTAINER: f"running|sha256:def|{label}"})
                irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
                self.assertEqual((irc["status"], irc["runningRevision"]["commit"]), (status, label))
                docker = [args for args in sent if observe.DOCKER in args]
                self.assertTrue(docker and all(args[:3] == [*observe.SUDO, observe.DOCKER] for args in docker))
                self.assertTrue(all(args[5] in ("inspect", "container") for args in docker), "read-only commands")

    def test_root_only_declarations_are_read_through_the_engineer_s_sudo_grant(self):
        # As on a stock install, the service account cannot reach the installed fleet.json (root's, mode 0600, here
        # behind a directory it cannot search); the fixed-scope sudo read applies the same rules, so the pinned IRC
        # container reaches match, and a refused or failed privileged read stays unknown.
        fx = self.fx
        fleet = fx.fleet({"irc": fx.local_irc(fx.u1)})
        fleet.chmod(0o600)
        config = fx.config({"irc": {"containers": [model.IRC_CONTAINER]}}, fleet=fleet)
        privileged = []

        class Root(Runner):
            def __call__(self, args, *rest, **options):
                if tuple(args[:2]) != observe.SUDO or observe.DOCKER in args:
                    return super().__call__(args, *rest, **options)
                privileged.append(args[2:])
                fleet.parent.chmod(0o700)  # What root can do.
                try:
                    with contextlib.redirect_stdout(io.StringIO()) as out:
                        observe.main(args[5:])
                except SystemExit:
                    return git_reader.Result(1, "", "refused")
                finally:
                    fleet.parent.chmod(0o000)
                return git_reader.Result(0, out.getvalue())

        fleet.parent.chmod(0o000)
        with patch.object(observe, "PRIVILEGED_INPUTS", (fleet,)), self.restored(fleet.parent):
            runner = Root(containers={model.IRC_CONTAINER: f"running|sha256:def|{fx.u1}"})
            irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
            if os.geteuid() != 0:
                self.assertEqual(privileged, [["/usr/bin/python3", "-B", str(observe.APP / "lib/engineer_observe.py"),
                                               "read", str(fleet), privileged[0][-1]]])
            self.assertEqual((irc["status"], irc["desiredPin"]["source"]), ("match", "installed fleet.json"))
            fleet.parent.chmod(0o700)
            fleet.chmod(0o666)  # The same refusal rules as root: writable by others.
            fleet.parent.chmod(0o000)
            irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
            self.assertEqual(irc["status"], "unknown")
            self.assertIn("unknown: installed fleet.json cannot be read", irc["evidence"])
            self.assertEqual(len(privileged), 2 if os.geteuid() != 0 else 0)
        with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit):
            observe.main(["read", "/etc/shadow", "0"])  # Nothing outside the fixed inputs.
        self.assertEqual(out.getvalue(), "")

    def test_a_paused_container_runs_its_image_and_one_in_transition_is_unavailable(self):
        fx = self.fx
        config = fx.config({"irc": {"containers": ["irc"]}}, fleet=fx.fleet({"irc": fx.local_irc(fx.u1)}))
        for state, status, commit in (("paused", "match", fx.u1), ("restarting", "unknown", None),
                                      ("removing", "unknown", None)):
            with self.subTest(state=state):
                irc = inventory(config, Runner(containers={"irc": f"{state}|sha256:def|{fx.u1}"}),
                                fetch_upstream=False)["components"]["irc"]
                self.assertEqual((irc["status"], (irc["runningRevision"] or {}).get("commit")), (status, commit))
                if commit is None:
                    self.assertIn(f"unknown: container irc (irc) is {state}, so what it runs is not settled",
                                  irc["evidence"])


    def test_irc_observes_only_container_images_even_during_unit_start(self):
        fx = self.fx
        checkout = fx.checkout("irc", fx.subspace_oss, fx.u1)
        unit = "subspace-fleet-irc.service"
        compose = f"docker compose --project-directory {checkout}/subspace-irc up --detach --wait --wait-timeout 240 --build"
        fleet = fx.fleet({"irc": fx.local_irc(fx.u1)})
        config = fx.config({"irc": {"containers": ["irc"]}}, units=[unit], fleet=fleet)
        runner = Runner(self.fx.started({unit: ("activating", compose)}),
                        containers={"irc": f"running|sha256:def|{fx.u1}"})
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual((irc["status"], irc["runningRevision"]["observedBy"]), ("match", ["container irc"]))


    def test_installed_remote_irc_expects_its_local_containers_absent(self):
        fx = self.fx
        fleet = fx.fleet({"irc": fx.remote_irc()})
        # Nothing configured to inspect, or a container that has stopped: IRC is not deployed here, as declared.
        runner = Runner(containers={"irc": f"exited|sha256:def|{fx.u1}"})
        self.assertNotIn("irc", inventory(fx.config(fleet=fleet), runner)["components"])
        self.assertFalse(any(call[:1] == [observe.DOCKER] for call in runner.calls))
        config = fx.config({"irc": {"containers": ["irc"]}}, fleet=fleet)
        self.answers({})
        self.assertNotIn("irc", inventory(config, runner)["components"])
        self.answers({"irc": None})
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual((irc["status"], irc["observations"]), ("unknown", []))
        self.assertIn("unknown: setup answers irc pin for irc refused: irc must be local or remote", irc["evidence"])
        # A local setup answer deploys IRC even without choosing a commit.
        self.answers({"irc": "local"})
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual((irc["status"], irc["desiredPin"], irc["observations"]), ("drift", None, []))
        self.assertIn("drift: setup answers irc declares it deployed, but installed fleet.json says it is not deployed here",
                      irc["evidence"])
        # A conflicting lower pin remains drift even when nothing runs.
        (fx.inputs / "fleet.json").write_text(json.dumps(fx.document({"irc": fx.local_irc(fx.u1)})))
        irc = inventory(config, runner, fetch_upstream=False)["components"]["irc"]
        self.assertEqual((irc["status"], irc["observations"]), ("drift", []))
        self.assertIn("drift: setup inputs fleet.json pins it, but installed fleet.json says it is not deployed here",
                      irc["evidence"])
        # A running local container adds drift; an unreadable one adds uncertainty without hiding the conflict.
        irc = inventory(config, Runner(containers={"irc": f"running|sha256:def|{fx.u1}"}),
                        fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["status"], "drift")
        self.assertIn("drift: container irc is running, but installed fleet.json says it is not deployed here",
                      irc["evidence"])
        irc = inventory(config, Runner(containers={"irc": git_reader.Result(1, "", "Cannot connect")}),
                        fetch_upstream=False)["components"]["irc"]
        self.assertEqual(irc["status"], "drift")
        self.assertIn("unknown: container irc could not be inspected", irc["evidence"])


    def test_deployed_and_running_revisions_that_disagree_are_drift_without_a_pin(self):
        fx = self.fx
        self.payload({"repo": url(fx.subspace_oss), "commit": fx.u1, "localChanges": False}, inv.BOOTSTRAP_CHECKOUT)
        config = fx.config({"subspace": {"containers": ["api"]}})
        subspace = inventory(config, Runner(containers={"api": f"running|sha256:a|{fx.u2}"}),
                             fetch_upstream=False)["components"]["subspace"]
        self.assertEqual((subspace["status"], subspace["desiredPin"]), ("drift", None))
        self.assertEqual(subspace["runningRevision"]["commit"], fx.u2, "what runs, never what was deployed")
        self.assertIn("drift: observed 2 different revisions running or deployed", subspace["evidence"])



if __name__ == "__main__":
    unittest.main()
