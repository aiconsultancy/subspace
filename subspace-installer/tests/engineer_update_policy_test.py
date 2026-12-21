#!/usr/bin/env python3
"""The Engineer's update policy: settings differences, kept defaults and when to ask a person."""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_update_policy import (DECISION_ROOTS, Change, Override, Reason, Situation, TestedOption,  # noqa: E402
                                    decision_reason, preserve_defaults, set_default_at, settings_diff)


class PolicyTests(unittest.TestCase):
    def test_a_default_is_set_only_where_nothing_is_and_the_path_can_hold_it(self):
        data = {"irc": {"auth": None}, "scalar": 1}
        self.assertIs(set_default_at(data, ("stargate", "limits"), {"b": 1, "a": 2}), True)
        self.assertEqual(list(data["stargate"]["limits"]), ["a", "b"], "objects are written with sorted keys")
        self.assertIs(set_default_at(data, ("irc", "auth"), "password"), False, "an explicit null is kept")
        self.assertIsNone(set_default_at(data, ("scalar", "inner"), 2))
        self.assertEqual(data["irc"], {"auth": None})

    def test_reports_added_removed_implicit_and_explicit_with_typed_values(self):
        before = {"gone": True, "implicit": 1, "nested": {"explicit": 1}}
        after = {"added": True, "implicit": True, "nested": {"explicit": False}}
        self.assertEqual(settings_diff(before, after, {"nested": {"explicit": 0}}), {
            ("added",): Change("added", after=True), ("gone",): Change("removed", before=True),
            ("implicit",): Change("changed-default", 1, True),
            ("nested", "explicit"): Change("changed-explicit", 1, False)})

    def test_keeps_an_old_default_only_when_nothing_else_moves(self):
        before = {"stargate": {"exampleTimeout": 30}, "irc": {"auth": "password"}}
        candidate = {"stargate": {"exampleTimeout": 10}, "irc": {"auth": "password"}}

        def validate(inputs):
            return {"stargate": {"exampleTimeout": inputs.get("stargate", {}).get("exampleTimeout", 10)},
                    "irc": {"auth": "password"}}

        self.assertEqual(preserve_defaults(before, candidate, {}, validate), ({("stargate", "exampleTimeout"): 30}, {}))
        moving = lambda inputs: {**validate(inputs), "irc": {"auth": "certificate"}}  # noqa: E731
        preserved, remaining = preserve_defaults(before, candidate, {}, moving)
        self.assertEqual((preserved, list(remaining)), ({}, [("stargate", "exampleTimeout")]))
        self.assertEqual(preserve_defaults(before, candidate, {}, lambda inputs: None)[0], {})
        redacted = {"proxy": {"key": "[redacted]"}}
        self.assertEqual(preserve_defaults(redacted, {"proxy": {"key": "other"}}, {}, validate)[0], {})

    def test_asks_only_for_real_choices_unported_overrides_or_data_at_risk(self):
        same = TestedOption("a", {"stargate": {"exampleTimeout": 30}})
        self.assertIsNone(decision_reason(Situation()))
        self.assertIsNone(decision_reason(Situation(options=(same, TestedOption("b", {"stargate": {
            "exampleTimeout": 10}})))))
        for root, settings in (("irc", {"irc": {"auth": "certificate"}}),
                               ("sites", {"sites": [{"host": "example.com", "allow": ["10.0.0.0/8"]}]})):
            with self.subTest(root=root):
                self.assertIn(root, DECISION_ROOTS)
                before = {**settings, root: {"auth": "password"} if root == "irc" else [
                    {"host": "example.com", "allow": ["0.0.0.0/0"]}]}
                options = (TestedOption("old", before), TestedOption("new", settings))
                self.assertIs(decision_reason(Situation(options=options)), Reason.BEHAVIOUR_CHOICE)
                self.assertIs(decision_reason(Situation(options=options, old_behaviour_refused=True)),
                              Reason.OLD_BEHAVIOUR_UNAVAILABLE)
        self.assertIsNone(decision_reason(Situation(overrides=(Override(1, False, False),))))
        self.assertIsNone(decision_reason(Situation(overrides=(Override(2, False, True),))))
        self.assertIs(decision_reason(Situation(overrides=(Override(2, False, False),))), Reason.UNPORTED_OVERRIDE)
        self.assertIs(decision_reason(Situation(overrides=(Override(2, False, False),), recovery_discards_writes=True)),
                      Reason.DATA_RECOVERY)


if __name__ == "__main__":
    unittest.main()
