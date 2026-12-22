"""Deployment review evidence must identify the entire tested pair."""

from copy import deepcopy
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_updates import Planner  # noqa: E402


class HistoryTests(unittest.TestCase):
    def setUp(self):
        def revision(name):
            return {"repository": f"https://github.com/example/{name}", "commit": "a" * 40}

        self.base = {"deployment": revision("deployment"),
                     "components": {name: revision(name) for name in ("subspace", "stargate")}}
        self.prior = SimpleNamespace(id=1, base=deepcopy(self.base), selected=deepcopy(self.base))
        self.step = SimpleNamespace(result={"unchanged": True}, external={})
        self.planner = SimpleNamespace(store=SimpleNamespace(step=lambda *_: self.step))

    def test_incomplete_or_unknown_pair_never_authorises_republication(self):
        for remote in (None, "invalid"):
            for snapshot in (self.prior.base, self.prior.selected):
                if remote is None:
                    del snapshot["components"]["stargate"]
                else:
                    snapshot["components"]["stargate"] = {"repository": remote, "commit": "b" * 40}
            self.assertFalse(Planner.changed_installation(self.prior, self.base))
            self.assertIsNone(Planner.deployment_receipt(self.planner, self.prior))

    def test_unchanged_is_bound_to_the_recorded_base(self):
        self.assertIs(Planner.deployment_receipt(self.planner, self.prior), self.step)
        self.prior.selected["deployment"]["commit"] = "b" * 40
        self.assertIsNone(Planner.deployment_receipt(self.planner, self.prior))


if __name__ == "__main__":
    unittest.main()
