"""Deployment review evidence must identify the entire tested pair."""

from copy import deepcopy
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_inventory import RunningRevision, running_revision
from engineer_observe import Observation, Observed
from engineer_plan_history import changed_installation, recorded_revision
from engineer_update_deploy import Checkpoint, Pending
from engineer_updates import Planner, PlanState, UnprovedBaseline  # noqa: E402


class HistoryTests(unittest.TestCase):
    def setUp(self):
        def revision(name):
            return {"repository": f"https://github.com/example/{name}", "commit": "a" * 40}

        self.base = {"deployment": revision("deployment"),
                     "components": {name: revision(name) for name in ("subspace", "stargate")}}
        self.prior = SimpleNamespace(id=1, base=deepcopy(self.base), selected=deepcopy(self.base))
        self.step = SimpleNamespace(result={"unchanged": True}, external={})
        self.planner = SimpleNamespace(store=SimpleNamespace(step=lambda *_: self.step))

    def test_rediscovered_superseded_release_gets_a_queued_retest(self):
        target = deepcopy(self.base["components"])
        target["subspace"]["commit"] = "c" * 40
        previous = self.prior
        previous.state = PlanState.SUPERSEDED
        previous.base["settingsDigest"] = "older"
        rolling = SimpleNamespace(target=deepcopy(self.base["components"]))
        rolling.target["subspace"]["commit"] = "b" * 40
        self.planner.steps = SimpleNamespace(guarded_deployment=True, resolve=Mock(return_value=target))
        store = self.planner.store
        store.find = Mock(side_effect=[previous, None])
        store.create = Mock()
        Planner.discover(self.planner, "fleet", self.base, rolling=rolling)
        retest = {name: {**entry, "retestOf": previous.id} for name, entry in target.items()}
        store.create.assert_called_once_with("fleet", retest, self.base, defer=True)
        self.planner.steps.resolve.side_effect = OSError("offline")
        with self.assertRaises(UnprovedBaseline):
            Planner.discover(self.planner, "fleet", self.base, rolling=rolling)
        store.create.assert_called_once()

    def test_incomplete_or_unknown_pair_never_authorises_republication(self):
        for fields in (("base",), ("selected",), ("base", "selected")):
            for remote in (None, "invalid"):
                prior = deepcopy(self.prior)
                for field in fields:
                    pair = getattr(prior, field)["components"]
                    if remote is None:
                        del pair["stargate"]
                    else:
                        pair["stargate"]["repository"] = remote
                self.assertFalse(changed_installation(prior, self.base))
                self.assertIsNone(Planner.deployment_receipt(self.planner, prior))

    def test_unchanged_is_bound_to_the_recorded_base(self):
        self.assertIs(Planner.deployment_receipt(self.planner, self.prior), self.step)
        self.prior.selected["deployment"]["commit"] = "b" * 40
        self.assertIsNone(Planner.deployment_receipt(self.planner, self.prior))


class EvidenceTests(unittest.TestCase):
    def test_running_revision_requires_clean_consensus_and_known_origins_to_agree(self):
        repo, commit = "https://github.com/example/subspace", "a" * 40
        payload = Observation("payload", commit, False, repo + ".git")
        gateway = Observation("gateway", commit, False)
        self.assertEqual(running_revision(Observed((payload, gateway))), RunningRevision(commit, repo))
        self.assertEqual(running_revision(Observed((gateway,))), RunningRevision(commit, None))
        for evidence in (
            Observed(),
            Observed((payload, gateway), unavailable=("one target could not be read",)),
            Observed((payload, gateway._replace(commit="b" * 40))),
            Observed((payload, gateway._replace(local_changes=True))),
            Observed((payload, gateway._replace(local_changes=None))),
            Observed((payload, gateway._replace(repo="unknown origin"))),
            Observed((payload, gateway._replace(repo="https://github.com/example/other"))),
        ):
            with self.subTest(evidence=evidence):
                self.assertIsNone(running_revision(evidence))

    def test_only_a_positive_integer_pull_number_marks_a_checkpoint_published(self):
        self.assertTrue(Checkpoint.published({"pull": 2}))
        for invalid in (None, {}, {"pull": True}, {"pull": "3"}, {"pull": 0}, {"pull": -1}):
            with self.subTest(invalid=invalid):
                self.assertFalse(Checkpoint.published(invalid))

    def test_an_intent_needs_its_input_digest_engineer_branch_base_and_exact_head(self):
        valid = Checkpoint("b" * 64, branch="engineer/pins-fixture", base="main", pending=Pending("a" * 40)).wire()
        self.assertIsNotNone(Checkpoint.intent(valid))
        for bad in ({"branch": "main"}, {"pending": {"intended": "HEAD"}}, {"base": None}, {"pull": False}, {"inputs": "legacy"}):
            with self.subTest(bad=bad):
                self.assertIsNone(Checkpoint.intent({**valid, **bad}))

    def test_receipt_identity_uses_the_canonical_repository(self):
        entry = {"repository": "git@github.com:Example/Repo.git", "commit": "a" * 40}
        self.assertTrue(recorded_revision(entry, "https://github.com/example/repo"))
        self.assertFalse(recorded_revision(entry, "https://github.com/other/repo"))
        self.assertFalse(recorded_revision({**entry, "repository": "bad"}, "other"))


if __name__ == "__main__":
    unittest.main()
