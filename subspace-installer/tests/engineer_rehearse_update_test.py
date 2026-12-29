#!/usr/bin/env python3
"""The planner rehearsal harness, with fake steps only: the real run needs a disposable guest with bubblewrap."""

from contextlib import closing, contextmanager, nullcontext, redirect_stderr, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer_rehearse_update as rehearsal  # noqa: E402
from engineer_decisions import Option, Question  # noqa: E402
from engineer_model import UPDATE_SCRATCH  # noqa: E402
from engineer_plans import digest  # noqa: E402
from engineer_update_policy import Reason  # noqa: E402
from engineer_updates import Steps, done  # noqa: E402

INSTALLED = ("b2b05b8bf" + "0" * 31, "9e99375e" + "0" * 32)
CANDIDATE = ("450bd6fc21e469eb615af2e5fa76cd54e8eaf06c", "9e99375e94ca858f136aaec3af888f2e39ede340")
DEPLOYMENT = ("https://10.50.60.11:8443/fleet/deployment.git", "d" * 40)
CHOICE = Question(Reason.BEHAVIOUR_CHOICE, rehearsal.SCOPE, "Keep the current tested pair",
                  "Prepare the candidate (tested choices 0)",
                  (Option("prepare", "Prepare candidate", "Candidate pair checks passed."),
                   Option("keep", "Keep current", "Current pair checks passed.")),
                  "keep", "The current installation continues unchanged.", (("irc", "auth"),), tested_pair=True)
RECEIPTS = [{"name": "installer-plan", "status": "exited", "exitCode": 0}]


def arguments(**overrides):
    values = {"yes": True, "subspace_repo": "https://10.50.60.11:8443/oss/subspace.git",
              "stargate_repo": "https://10.50.60.11:8443/oss/stargate.git", "installed": INSTALLED,
              "candidate": CANDIDATE, "stargate_release": "v0.2.0", "synthetic_release_tag": "subspace-desktop-v1.1.0",
              "deployment": None, "answer": "prepare", "scratch": UPDATE_SCRATCH}
    return SimpleNamespace(**{**values, **overrides})


class Inputs:
    bun_digest, installed = "b" * 64, None

    def wire(self):
        return {"fleet": {"fleet": "example"}}


class PinnedCache:
    """A source cache whose one deployment commit has pins.json, or none at all."""

    def __init__(self, pins):
        self.pins = pins

    @contextmanager
    def work_store(self, _repository, *, pins=()):
        def objects(*argv, binary=False):
            if self.pins is None:
                return SimpleNamespace(ok=False, stdout="")
            body = {name: {"repository": "https://github.com/example/" + name, "commit": commit}
                    for name, commit in self.pins.items()}
            return SimpleNamespace(ok=True, stdout=json.dumps(body) if argv[0] == "show" else "")
        yield SimpleNamespace(objects=objects)


def fake_steps(args, cache=None):
    calls = []

    def effective(_base, _target, answers):
        calls.append(("effective", dict(answers)))
        return done({"remaining": ["irc.auth"], "question": CHOICE})

    def pair_test(selected):
        calls.append(("pair-test", selected))
        return done({"receipts": RECEIPTS})

    target = {name: {"repository": getattr(args, f"{name}_repo"), "tag": "", "commit": commit}
              for name, commit in zip(("subspace", "stargate"), args.candidate)}
    deploy = rehearsal.deployment_stand_in(cache, args) if args.deployment else None
    return Steps(lambda _base: target, lambda _base, _target: {}, effective, pair_test, deploy_repo=deploy), calls


class RehearsalTests(unittest.TestCase):
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = self.enterContext(closing(sqlite3.connect(self.state / "engineer.sqlite3")))

    def drive(self, args, steps):
        base = rehearsal.base_for(args, Inputs(), digest)
        results = rehearsal.drive(self.db, steps, base=base, state=self.state, option=args.answer, clock=lambda: 1_000_000)
        return results, rehearsal.plan_evidence(self.db, results[-1].get("plan"), rehearsal.rehearsal_label(args))

    def test_the_real_planner_reaches_ready_with_a_local_answer_and_records_the_rehearsal(self):
        args = arguments()
        steps, calls = fake_steps(args)
        results, evidence = self.drive(args, steps)
        self.assertEqual([result["state"] for result in results], ["deciding", "ready"])
        self.assertEqual(evidence["rehearsal"], {
            "standIns": ["release-catalogue", "baseline"], "skipped": ["integrate"],
            "syntheticReleaseTag": {"name": "subspace-desktop-v1.1.0", "commit": CANDIDATE[0],
                                    "note": rehearsal.SYNTHETIC}})
        self.assertIn("never push", rehearsal.SYNTHETIC)
        self.assertEqual(evidence["selected"]["components"]["subspace"]["commit"], CANDIDATE[0])
        self.assertEqual(evidence["selectedDigest"], digest(evidence["selected"]))
        self.assertEqual(evidence["pairReceipts"], RECEIPTS)
        self.assertEqual(evidence["base"]["components"]["subspace"]["commit"], INSTALLED[0])
        self.assertEqual(evidence["decisions"][0]["answer"], "prepare")
        self.assertIn(("pair-test", evidence["selected"]), calls)
        self.assertEqual({step["name"].partition(":")[0] for step in evidence["steps"]},
                         {"resolve", "compare", "effective", "decide", "pair-test"})

    def test_a_keep_answer_is_not_ready(self):
        args = arguments(answer="keep")
        results, evidence = self.drive(args, fake_steps(args)[0])
        self.assertEqual(evidence["state"], "blocked")
        self.assertIsNone(evidence["selected"])

    def test_the_deployment_stand_in_selects_the_merged_commit_that_pins_the_candidate(self):
        args = arguments(deployment=DEPLOYMENT)
        steps, _ = fake_steps(args, PinnedCache(dict(zip(("subspace", "stargate"), CANDIDATE))))
        results, evidence = self.drive(args, steps)
        self.assertEqual(evidence["state"], "ready")
        self.assertEqual(evidence["selected"]["deployment"], {"repository": DEPLOYMENT[0], "commit": DEPLOYMENT[1]})
        self.assertIn("deploy-repo", evidence["rehearsal"]["standIns"])
        deploy = next(step for step in evidence["steps"] if step["name"] == "deploy-repo")
        self.assertEqual(deploy["result"]["standIn"], rehearsal.UNPROVEN)

    def test_r4_an_unmerged_deployment_commit_is_not_called_merged(self):
        # PinnedCache's store holds the commit and its pins but no branch at all: nothing proves it merged.
        args = arguments(deployment=DEPLOYMENT)
        step = rehearsal.deployment_stand_in(PinnedCache(dict(zip(("subspace", "stargate"), CANDIDATE))), args)
        outcome = step(None, None, None)
        result = getattr(outcome, "result", None) or getattr(outcome, "value", None) or outcome
        self.assertIn("reachability from the default branch not proven", json.dumps(result, default=str))

    def test_the_deployment_stand_in_refuses_other_pins_or_a_missing_commit(self):
        args = arguments(deployment=DEPLOYMENT)
        for pins in ({"subspace": INSTALLED[0], "stargate": CANDIDATE[1]}, None):
            with self.subTest(pins=pins):
                step = rehearsal.deployment_stand_in(PinnedCache(pins), args)
                outcome = step(None, None, None)
                self.assertEqual(outcome.state.value, "blocked")
                self.assertIsNone(outcome.selected)

    def test_a_state_directory_with_an_update_journal_is_refused(self):
        from engineer_evidence import Failure
        from engineer_plans import PlanStore

        rehearsal.refuse_used_state(self.state)  # an empty journal file is not one
        PlanStore(self.db)
        with self.assertRaises(Failure):
            rehearsal.refuse_used_state(self.state)


class ResolutionTests(unittest.TestCase):
    """The real release resolution over local file:// mirrors, as the guests hold them."""

    def setUp(self):
        from engineer_git import run as git_run
        from engineer_inventory_fixture import GitTagCatalogue, url
        from engineer_source_cache import SourceCache
        from engineer_update_fixture import UpdateFixture

        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fx = UpdateFixture(root / "repos")
        self.candidate = self.fx.release("1.1.0", stargate=("v0.2.0", self.fx.st2))
        (root / "cache").mkdir(mode=0o700)
        self.cache = SourceCache(root / "cache", git_run, schemes=("file",))
        self.catalogue = GitTagCatalogue(self.cache)
        self.args = arguments(subspace_repo=url(self.fx.subspace_oss), stargate_repo=url(self.fx.stargate_oss),
                              candidate=(self.candidate, self.fx.st2))

    def test_the_newest_mirrored_release_and_its_recommended_stargate_are_the_candidate(self):
        found = []
        target = rehearsal.mirror_resolve(self.cache, self.args, self.catalogue, found)({})
        self.assertEqual({name: entry["commit"] for name, entry in target.items()},
                         {"subspace": self.candidate, "stargate": self.fx.st2})
        self.assertEqual((target["subspace"]["tag"], target["stargate"]["tag"]), ("subspace-desktop-v1.1.0", "v0.2.0"))
        self.assertTrue(found[0]["matches"])

    def test_resolution_that_picks_another_commit_is_refused(self):
        for candidate, tag in (((self.fx.base, self.fx.st2), "subspace-desktop-v1.1.0"),
                               ((self.candidate, self.fx.st1), "subspace-desktop-v1.1.0"),
                               ((self.candidate, self.fx.st2), "subspace-desktop-v1.0.9")):
            with self.subTest(candidate=candidate, tag=tag):
                found, args = [], arguments(**{**vars(self.args), "candidate": candidate,
                                                 "synthetic_release_tag": tag})
                with self.assertRaises(rehearsal.ResolvedElsewhere):
                    rehearsal.mirror_resolve(self.cache, args, self.catalogue, found)({})
                self.assertFalse(found[0]["matches"])


class EntryTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        # The --state chain is checked from this test's own directory down, as the tester's.
        self.enterContext(patch.multiple(rehearsal, STATE_ROOT=str(self.root), STATE_OWNER=os.getuid()))
        self.args = arguments(marker=self.root / "marker", lock=self.root / "lock", out=self.root / "evidence",
                              state=self.root / "state", fixtures=self.root, bun=self.root / "bun",
                              bun_cache=self.root)

    def rehearse(self, **patches):
        def run(*argv, timeout, capture):
            return SimpleNamespace(returncode=0, stdout=f"{argv[0]} 1.0\n")

        output, errors = StringIO(), StringIO()
        with redirect_stdout(output), redirect_stderr(errors):
            patches.setdefault("make_steps", lambda args, _inputs, _state, _found: nullcontext(fake_steps(args)[0]))
            code = rehearsal.rehearse(self.args, run=run, clock=lambda: 0, **patches)
        return code, output.getvalue(), errors.getvalue()

    def test_without_the_disposable_marker_nothing_is_created(self):
        code, _, errors = self.rehearse()
        self.assertEqual(code, 1)
        self.assertIn("disposable VM marker", errors)
        self.assertFalse(self.args.out.exists() or self.args.state.exists())

    def test_any_scratch_is_accepted(self):
        self.args.scratch = self.root / "scratch"
        with patch("engineer_acceptance_update.require_disposable"), \
                patch.object(rehearsal, "read_inputs", return_value=Inputs()):
            code, _, errors = self.rehearse()
        self.assertEqual((code, errors), (0, ""))

    def test_credential_bearing_inputs_are_refused_before_any_evidence(self):
        secret = "ghp_" + "x" * 36
        for field, value in (("subspace_repo", f"https://user:{secret}@example.com/subspace.git"),
                             ("stargate_repo", f"https://x-access-token:{secret}@example.com/stargate.git"),
                             ("stargate_repo", f"https://example.com/stargate.git?access_token={secret}"),
                             ("subspace_repo", f"file:///srv/{secret}/subspace.git"),
                             ("deployment", (f"https://{secret}@example.com/deploy.git", "a" * 40)),
                             ("deployment", ("https://example.com/deploy.git", secret)),
                             ("stargate_release", secret)):
            with self.subTest(field=field, value=value), \
                    patch("engineer_acceptance_update.require_disposable") as disposable:
                setattr(self.args, field, value)
                with self.assertRaises(SystemExit) as refused:
                    self.rehearse()
                setattr(self.args, field, vars(arguments())[field])
                self.assertIn("the value is not shown", str(refused.exception))
                self.assertNotIn(secret, str(refused.exception))
                self.assertEqual(disposable.call_count, 0)
                self.assertFalse(self.args.out.exists() or self.args.state.exists())
        self.assertIsNone(rehearsal.refuse_credentials(arguments(deployment=("https://example.com/deploy.git", "a" * 40)),
                                                       "test"))

    def test_a_replaceable_state_ancestor_is_refused_before_anything_is_created(self):
        (self.root / "real").mkdir()
        (self.root / "linked").symlink_to(self.root / "real")
        (self.root / "shared").mkdir()
        os.chmod(self.root / "shared", 0o775)
        for ancestor, expect in (("linked", "is not a root-owned"), ("shared", "is not a root-owned")):
            self.args.state = self.root / ancestor / "rehearsal"
            with self.subTest(ancestor=ancestor), \
                    patch("engineer_acceptance_update.require_disposable") as disposable, \
                    self.assertRaises(SystemExit) as refused:
                self.rehearse()
            self.assertIn(f"--state {self.args.state} could be replaced", str(refused.exception))
            self.assertEqual(disposable.call_count, 0)
            self.assertFalse(os.path.lexists(self.args.state) or self.args.out.exists())
        with patch.object(rehearsal, "STATE_OWNER", os.getuid() + 1), self.assertRaises(SystemExit) as refused:
            self.args.state = self.root / "real" / "rehearsal"
            self.rehearse()
        self.assertIn("could be replaced", str(refused.exception))  # not owned by root (here, the tester)
        self.assertFalse(os.path.lexists(self.args.state))

    def test_a_swapped_state_is_caught_after_its_directory_is_made(self):
        from engineer_evidence import Failure

        (self.root / "state").mkdir()
        real = os.stat

        def swapped(path, *rest, **kwargs):  # the parent seen after creation is another directory
            info = real(path, *rest, **kwargs)
            if str(path) == str(self.root / "state") and "dir_fd" not in kwargs:
                return real(self.root, *rest, **kwargs)
            return info

        with patch("os.stat", swapped), self.assertRaisesRegex(Failure, "was swapped"):
            rehearsal.anchored_mkdtemp(self.root / "state", "rehearsal-")
        self.assertTrue(rehearsal.anchored_mkdtemp(self.root / "state", "rehearsal-").is_dir())

    def test_r4_a_symlink_then_dotdot_state_is_refused_before_anything_is_made(self):
        other = self.root / "other"
        (other / "deep").mkdir(parents=True)
        os.chmod(other, 0o777)
        self.addCleanup(os.chmod, other, 0o700)
        (self.root / "link").symlink_to(other / "deep")
        self.args.state = Path(f"{self.root}/link/../rehearsal")
        with patch("engineer_acceptance_update.require_disposable"), \
                patch.object(rehearsal, "read_inputs", return_value=Inputs()):
            try:
                code, _, errors = self.rehearse()
                refused = None
            except SystemExit as error:
                refused = error
        self.assertIsNotNone(refused, "a --state through a link and .. was accepted")
        self.assertIn("--state", str(refused))
        self.assertFalse(os.path.lexists(other / "rehearsal"))

    def test_without_yes_it_refuses(self):
        self.args.yes = False
        with self.assertRaises(SystemExit):
            self.rehearse()

    def test_a_rehearsal_writes_its_evidence_and_says_it_is_one(self):
        with patch("engineer_acceptance_update.require_disposable"), \
                patch.object(rehearsal, "read_inputs", return_value=Inputs()):
            code, output, errors = self.rehearse()
        self.assertEqual((code, errors), (0, ""))
        line = json.loads(output.splitlines()[0])
        self.assertEqual((line["state"], line["rehearsal"]["standIns"]), ("ready", ["release-catalogue", "baseline"]))
        [run] = [path for path in self.args.out.iterdir() if path.is_dir()]
        plan = json.loads((run / "plan.json").read_text())
        self.assertEqual(plan["selectedDigest"], line["selectedDigest"])
        self.assertEqual(line["rehearsal"]["syntheticReleaseTag"]["name"], "subspace-desktop-v1.1.0")
        inputs = json.loads((run / "inputs.json").read_text())
        self.assertEqual(inputs["candidate"]["subspace"], CANDIDATE[0])
        self.assertEqual(inputs["syntheticReleaseTag"], {"name": "subspace-desktop-v1.1.0", "commit": CANDIDATE[0],
                                                         "note": rehearsal.SYNTHETIC})
        self.assertEqual(json.loads((run / "versions.json").read_text())["git"], "git 1.0")
        self.assertEqual((run / "outcome.txt").read_text(), "passed\n")
        shared = "".join(path.read_text() for path in run.iterdir()) + output
        for leak in ("https://", "10.50.60.11", "repository", "receipts\"", "remaining"):
            self.assertNotIn(leak, shared)  # the planner's raw results and the repository URLs stay private
        self.assertEqual(plan["selected"]["components"]["subspace"], {"commit": CANDIDATE[0]})

    def test_r7_an_exception_message_and_planted_urls_never_reach_the_shared_output(self):
        secret = "https://user:password@example.com/private.git"

        @contextmanager
        def raising(*_):
            raise RuntimeError(f"planner result {{'repository': '{secret}'}} at /srv/private/path")
            yield

        with patch("engineer_acceptance_update.require_disposable"), \
                patch.object(rehearsal, "read_inputs", return_value=Inputs()):
            code, output, errors = self.rehearse(make_steps=raising)
        self.assertEqual(code, 1)
        [run] = [path for path in self.args.out.iterdir() if path.is_dir()]
        shared = "".join(path.read_text() for path in run.iterdir()) + output + errors
        for leak in ("example.com", "password", "/srv/private", "planner result"):
            self.assertNotIn(leak, shared)
        self.assertIn("failed: plan: RuntimeError", shared)
        [private] = [path for path in (self.root / "evidence-private").iterdir() if path.is_dir()]
        self.assertIn("/srv/private/path", (private / "failure-plan.txt").read_text())

    def test_r7_a_planted_url_in_a_projected_field_is_refused(self):
        _, plan_spec, _ = rehearsal.update_specs({"standIns": rehearsal.STAND_INS, "skipped": rehearsal.SKIPPED})
        for planted in ({"state": "https://user:password@example.com/x"}, {"steps": [{"name": "file:///srv/x"}]},
                        {"selected": {"components": {"subspace": {"commit": CANDIDATE[0],
                                                                  "repository": "https://example.com/x"}}}},
                        {"raw": {"result": {}}}):
            with self.subTest(planted=planted), self.assertRaises(rehearsal.Unshareable):
                rehearsal.closed(planted, plan_spec, "plan.json")



class GuardTests(unittest.TestCase):
    def test_an_untrusted_archive_is_refused_before_any_sibling_is_imported(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        marker = root / "imported"
        (root / "engineer_prepare_update.py").write_text(f"open({str(marker)!r}, 'w').close()\n")
        with patch.dict(sys.modules), self.assertRaises(SystemExit) as refused:
            sys.modules.pop("engineer_prepare_update", None)
            rehearsal.guard(str(root / "engineer_rehearse_update.py"))
        self.assertIn("not a root-owned file or directory", str(refused.exception))
        self.assertFalse(marker.exists())

    def test_every_directory_from_the_root_down_and_each_sibling_is_checked(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (root / "sibling.py").write_text("")
        owner = os.getuid()
        # The temporary directory's ancestors are root's (or a sticky /tmp, which only root may exempt): refused.
        self.assertIsNotNone(rehearsal.untrusted_path(str(root), ("sibling.py",), owner))
        self.assertIn("missing.py cannot be inspected", rehearsal.untrusted_path("/", ("missing.py",)))


class CleanArchiveTests(unittest.TestCase):
    def archive(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for top in ("lib", "tests"):
            (root / "subspace-installer" / top).mkdir(parents=True)
            (root / "subspace-installer" / top / f"engineer_{top}.py").write_text("")
        return root / "subspace-installer" / "tests"

    def test_r6_a_clean_archive_passes(self):
        self.assertIsNone(rehearsal.unclean_archive(str(self.archive())))

    def test_r6_planted_bytecode_is_refused(self):
        for plant in ("lib/__pycache__", "tests/__pycache__", "lib/pkg/__pycache__"):
            with self.subTest(plant=plant):
                tests = self.archive()
                (tests.parent / plant).mkdir(parents=True)
                self.assertIn("is bytecode, not proved source", rehearsal.unclean_archive(str(tests)))
        tests = self.archive()
        (tests.parent / "lib" / "stale.pyc").write_bytes(b"")
        self.assertIn("stale.pyc is bytecode", rehearsal.unclean_archive(str(tests)))

    def test_r6_a_planted_stdlib_named_module_is_refused(self):
        for plant in ("lib/json.py", "tests/subprocess.py"):
            with self.subTest(plant=plant):
                tests = self.archive()
                (tests.parent / plant).write_text("")
                self.assertIn("shadows the standard library module", rehearsal.unclean_archive(str(tests)))
        tests = self.archive()
        (tests.parent / "lib" / "email").mkdir()
        self.assertIn("shadows the standard library module email", rehearsal.unclean_archive(str(tests)))

    def test_r6_the_sibling_is_loaded_from_the_proved_file_not_sys_path(self):
        tests, decoy = self.archive(), Path(self.enterContext(tempfile.TemporaryDirectory()))
        marker = decoy / "decoy-imported"
        (decoy / "engineer_prepare_update.py").write_text(f"open({str(marker)!r}, 'w').close()\n"
                                                         "def guard(invoked):\n    return 'decoy'\n")
        (tests / "engineer_prepare_update.py").write_text("def guard(invoked):\n    return 'proved'\n")
        with patch.dict(sys.modules), patch.object(sys, "path", [str(decoy), *sys.path]), \
                patch.object(rehearsal, "untrusted_path", return_value=None):
            sys.modules.pop("engineer_prepare_update", None)
            self.assertEqual(rehearsal.guard(str(tests / "engineer_rehearse_update.py")), "proved")
            self.assertEqual(sys.modules["engineer_prepare_update"].__file__, str(tests / "engineer_prepare_update.py"))
        self.assertFalse(marker.exists())
        self.assertFalse((tests / "__pycache__").exists())  # and no bytecode was written beside it


class RealStepsTests(unittest.TestCase):
    def test_the_source_cache_is_temporary_and_under_the_scratch_for_the_whole_run(self):
        from engineer_scratch import Scratch

        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (root / "scratch").mkdir(mode=0o700)
        (root / "state").mkdir(mode=0o700)
        scratch = Scratch(root / "scratch", (root / "scratch").stat().st_dev, Path.stat)
        seen = {}

        def production_steps(_args, _inputs, cache, given, _state, _found):
            seen.update(cache=cache, scratch=given)
            return "steps"

        with patch("engineer_scratch.bounded_scratch", return_value=scratch), \
                patch.object(rehearsal, "production_steps", production_steps):
            with rehearsal.real_steps(arguments(scratch=root / "scratch", ca=None), None, root / "state", []) as steps:
                self.assertEqual(steps, "steps")
                self.assertTrue(seen["cache"].root.is_relative_to(scratch.path), seen["cache"].root)
                self.assertTrue(seen["cache"].root.is_dir())
                self.assertTrue(seen["cache"].temporary)
                self.assertIs(seen["scratch"], scratch)
        self.assertFalse(seen["cache"].root.exists())  # gone with the run's scratch directory


class ParserTests(unittest.TestCase):
    REQUIRED = ["--yes", "--fixtures", "f", "--bun", "b", "--bun-cache", "c", "--scratch", "s",
                "--subspace-repo", "file:///m", "--stargate-repo", "file:///n", "--installed", *INSTALLED,
                "--candidate", *CANDIDATE]

    def test_a_synthetic_release_tag_is_required_and_must_be_a_stable_subspace_tag(self):
        parse = rehearsal.parser()
        args = parse.parse_args([*self.REQUIRED, "--synthetic-release-tag", "subspace-desktop-v0.20.2"])
        self.assertEqual((args.synthetic_release_tag, args.scratch), ("subspace-desktop-v0.20.2", Path("s")))
        self.assertEqual(rehearsal.parser(handoff=True).get_default("scratch"), UPDATE_SCRATCH)
        self.assertEqual((parse.prog, rehearsal.parser(handoff=True, description="the handoff").description),
                         ("engineer_rehearse_update.py", "the handoff"))
        with redirect_stderr(StringIO()), self.assertRaises(SystemExit):  # the update rehearsal names its scratch
            parse.parse_args([arg for arg in self.REQUIRED if arg not in ("--scratch", "s")]
                             + ["--synthetic-release-tag", "subspace-desktop-v0.20.2"])
        for extra in ([], ["--synthetic-release-tag", "subspace-desktop-v0.20.2-rc1"],
                      ["--synthetic-release-tag", "v0.20.2"]):
            with self.subTest(extra=extra), redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                parse.parse_args([*self.REQUIRED, *extra])


if __name__ == "__main__":
    unittest.main()
