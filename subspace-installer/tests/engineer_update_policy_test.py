#!/usr/bin/env python3
"""The Engineer's update policy: settings differences, kept defaults and when to ask a person."""

import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_repo import merge_settings  # noqa: E402
from engineer_update_policy import (DECISION_ROOTS, Change, Override, Reason, Situation, TestedOption,  # noqa: E402
                                    decision_reason, input_paths_from, preserve_defaults, set_default_at,
                                    settings_diff)
from engineer_update_runner import with_settings  # noqa: E402
from engineer_updates import kept_defaults  # noqa: E402
from fixture import example_config, officer_secrets  # noqa: E402
import runtime  # noqa: E402

# The map the runtime publishes in its effective-config report (engineer_effective.effective_report).
INPUT_PATHS = input_paths_from(json.loads(json.dumps(runtime.EFFECTIVE_INPUT_PATHS)))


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
        self.assertEqual(settings_diff(before, after, {"nested": {"explicit": 0}}, {}), {
            ("added",): Change("added", after=True), ("gone",): Change("removed", before=True),
            ("implicit",): Change("changed-default", 1, True),
            ("nested", "explicit"): Change("changed-explicit", 1, False)})

    def test_keeps_an_old_default_only_when_nothing_else_moves(self):
        before = {"stargate": {"exampleTimeout": 30}, "irc": {"auth": "password"}}
        candidate = {"stargate": {"exampleTimeout": 10}, "irc": {"auth": "password"}}

        def validate(inputs):
            return {"stargate": {"exampleTimeout": inputs.get("stargate", {}).get("exampleTimeout", 10)},
                    "irc": {"auth": "password"}}

        self.assertEqual(preserve_defaults(before, candidate, {}, validate, {}),
                         ({("stargate", "exampleTimeout"): 30}, {}))
        moving = lambda inputs: {**validate(inputs), "irc": {"auth": "certificate"}}  # noqa: E731
        preserved, remaining = preserve_defaults(before, candidate, {}, moving, {})
        self.assertEqual((preserved, list(remaining)), ({}, [("stargate", "exampleTimeout")]))
        self.assertEqual(preserve_defaults(before, candidate, {}, lambda inputs: None, {})[0], {})
        redacted = {"proxy": {"key": "[redacted]"}}
        self.assertEqual(preserve_defaults(redacted, {"proxy": {"key": "other"}}, {}, validate, {})[0], {})

    def test_a_setting_validate_moves_is_explicit_when_its_raw_input_is_set(self):
        # validate() reports githubPolicy.protectedBranches as protectedBranches: its raw input decides the label.
        before, after = {"protectedBranches": ["main"]}, {"protectedBranches": ["main", "release/*"]}
        explicit = {"githubPolicy": {"protectedBranches": ["main", "release/*"]}}
        def kind(inputs, paths=INPUT_PATHS):
            return settings_diff(before, after, inputs, paths)[("protectedBranches",)].kind

        self.assertEqual(kind(explicit), "changed-explicit")
        self.assertEqual(kind({}), "changed-default")
        self.assertEqual(kind({"protectedBranches": ["x"]}), "changed-default",
                         "a raw key of the effective name is not the input that sets it")
        self.assertEqual(kind(explicit, {}), "changed-default", "without the runtime's map, only the effective path")
        # A reshaped setting (repository names canonicalised) is explicit when its whole raw input is set.
        reshaped = {"peerMergeAuthors": {"owner/repo": ["app"]}}
        changed = settings_diff({}, reshaped, {"githubPolicy": {"peerMergeAuthors": {"project": ["app"]}}}, INPUT_PATHS)
        self.assertEqual({change.kind for change in changed.values()}, {"added"})
        changed = settings_diff({"peerMergeAuthors": {"owner/repo": ["a"]}}, reshaped,
                                {"githubPolicy": {"peerMergeAuthors": {"project": ["app"]}}}, INPUT_PATHS)
        self.assertEqual(changed[("peerMergeAuthors", "owner/repo")].kind, "changed-explicit")

    def test_the_runtime_reports_each_moved_setting_from_the_raw_input_it_names(self):
        # Every entry of the runtime's own map, through the real validate(): setting the raw input it names changes
        # what is reported at its root, to the input's own value when the map says the shape is the same.
        config, secrets = example_config(), officer_secrets()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"},
                                  {"id": "other", "url": "https://github.com/example/other.git"}]
        raw = {"protectedBranches": ["trunk"], "captainMergeRepositories": ["Example/Project"],
               "captainMergeTargets": {"Example/Other": "trunk"},
               "peerMergeAuthors": {"Example/Project": [{"app": "example-reviewer", "botUserId": 4242}]},
               "workflowRepositories": ["Example/Project"]}
        self.assertEqual(raw.keys(), INPUT_PATHS.keys(), "a value for every entry the runtime names")

        def validate(policy):
            return runtime.validate({**config, "githubPolicy": policy}, secrets, check_files=False, checkout_rows=[],
                                    engine_rows={})

        full = validate(raw)
        for root, entry in INPUT_PATHS.items():
            with self.subTest(root=root):
                self.assertEqual(entry.input, ("githubPolicy", root))
                value = raw[root]
                without = {key: other for key, other in raw.items() if key != root}
                if root == "captainMergeRepositories":  # peerMergeAuthors may only name merge repositories
                    without.pop("peerMergeAuthors")
                self.assertNotEqual(full.get(root), validate(without).get(root), "the raw input sets the root")
                self.assertEqual(full[root] == value, entry.same_shape, (full[root], value))

    def test_a_kept_default_is_written_where_the_real_validator_reads_it(self):
        # kept_defaults -> with_settings (the pair's inputs) -> validate(), as the planner's selection is used.
        config, secrets = example_config(), officer_secrets()

        def validate(inputs):
            try:
                return runtime.validate(inputs, secrets, check_files=False, checkout_rows=[], engine_rows={})
            except runtime.Invalid:
                return None

        candidate = validate(config)
        before = {**candidate, "protectedBranches": ["main"]}
        preserved, remaining = preserve_defaults(before, candidate, config, validate, INPUT_PATHS)
        self.assertEqual(preserved, {("githubPolicy", "protectedBranches"): ["main"]})
        self.assertNotIn(("protectedBranches",), remaining)
        selected = kept_defaults(before, candidate, config, validate, INPUT_PATHS).selected
        self.assertEqual(selected, {"settings": {"githubPolicy.protectedBranches": ["main"]}})
        edited = with_settings(config, selected["settings"])
        self.assertEqual(validate(edited)["protectedBranches"], ["main"])
        # The deployment's fleet.json takes the same raw path.
        written = json.loads(json.dumps(config))
        self.assertEqual(merge_settings(written, preserved), ("githubPolicy.protectedBranches",))
        self.assertEqual(validate(written)["protectedBranches"], ["main"])
        # A reshaped setting is never written back: its changed default stays for a person.
        reshaped = {**candidate, "workflowRepositories": ["example/elsewhere"]}
        preserved, remaining = preserve_defaults(reshaped, candidate, config, validate, INPUT_PATHS)
        self.assertEqual((preserved, list(remaining)), ({}, [("workflowRepositories",)]))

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
