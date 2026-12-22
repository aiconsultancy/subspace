#!/usr/bin/env python3
"""Exercise the recovery proposal boundary against a synthetic Decisions service."""

from dataclasses import replace
import unittest

from engineer_deploys_test import Store
from engineer_decisions_test import ADMIN, PROJECT, question
import engineer_decisions as api
import engineer_deploy_choices as choices
import engineer_deploy_remote as remote
import engineer_deploy_status as status
from engineer_plans import digest
from engineer_updates import Decisions

RECORDER = "00000000-0000-4000-8000-0000000000cc"


class Service:
    base = "https://example.com"

    def __init__(self):
        self.row, self.sends, self.lost = None, 0, False

    def matches(self, project, tag):
        if self.row and not self.lost and project == self.row["projectId"] and tag in self.row["tags"]:
            yield self.row

    def create(self, body, *, before_send):
        before_send()
        self.sends += 1
        self.row = dict(body, id="decision", version=1, recordedByUserId=RECORDER, identifier="D-00001-TEST")
        if self.lost:
            raise api.DecisionsUnavailable("reply lost")
        return self.row

    def get(self, identity):
        return dict(self.row)

    def accept(self, option="certificate"):
        self.row.update(version=2, madeByType="human", madeByUserId=ADMIN, acceptedByUserId=ADMIN,
                        status="accepted", madeByAgentName=None, madeByAgentRank=None, madeByAgentModel=None,
                        selectedOptionId=option)


class Recovery(Store):
    def setUp(self):
        super().setUp()
        self.client = Service()
        self.service = Decisions(self.client, PROJECT, ADMIN, ("Chief Engineer", "example-model"),
                                 lambda: "2026-12-20", RECORDER)
        self.question = question()
        self.options = [o.id for o in self.question.options]
        self.choice = choices.Choice(self.submit()[0], 1, digest(self.plan.selected), self.question.key)
        choices.settle(self.db, self.choice, self.options, expected="queued", state="failed")

    def reconcile(self, administrator=lambda who: who == ADMIN):
        return remote.reconcile(self.db, self.service, self.choice, self.question, administrator=administrator)

    def test_lost_reply_and_delayed_search_never_duplicate_a_send(self):
        self.client.lost = True
        with self.assertRaises(api.DecisionsUnavailable):
            self.reconcile()
        with self.assertRaises(api.CreateUncertain):
            self.reconcile()
        self.client.lost = False
        self.assertIsInstance(self.reconcile(), api.Pending)
        self.assertEqual(self.client.sends, 1)
        self.assertNotEqual(self.question.tag, self.client.row["tags"][0])
        self.assertEqual(status.snapshot(self.db, {})["pendingDecisions"], ["D-00001-TEST"])
        self.client.accept()
        self.assertEqual(self.reconcile(), "certificate")
        self.assertEqual(status.snapshot(self.db, {})["pendingDecisions"], [])
        self.assertEqual(self.db.execute("SELECT source, answerer FROM deploy_decisions").fetchone(),
                         ("subspace", ADMIN))

    def test_proven_refusal_allows_resubmission(self):
        def refused(body, *, before_send):
            before_send()
            raise api.ProposalRefused(403, "denied")

        self.client.create = refused
        with self.assertRaises(api.ProposalRefused):
            self.reconcile()
        del self.client.create
        self.assertIsInstance(self.reconcile(), api.Pending)
        self.assertEqual(self.client.sends, 1)

    def test_unverified_hit_is_rediscovered_and_floors_are_per_id(self):
        item = remote.proposal(self.db, self.service, self.choice, self.question)
        self.client.create(item.body, before_send=lambda: remote.reserve(self.db, item, remote.time.time))
        self.client.row.update(recordedByUserId="other", version=8)
        with self.assertRaises(api.InvalidDecision):
            self.reconcile()
        self.client.row.update(recordedByUserId=RECORDER, version=7)
        with self.assertRaises(api.InvalidDecision):
            self.reconcile()
        self.client.row.update(id="right", version=1, identifier=None)
        self.assertIsInstance(self.reconcile(), api.Pending)
        self.client.row.update(identifier="D-00002-TEST")
        self.assertIsInstance(self.reconcile(), api.Pending)
        self.assertEqual(status.snapshot(self.db, {})["pendingDecisions"], ["D-00002-TEST"])
        self.client.row.update(status="withdrawn", version=2)
        self.assertIsInstance(self.reconcile(), api.Closed)
        self.assertEqual(status.snapshot(self.db, {})["pendingDecisions"], [])
        self.assertEqual(self.client.sends, 1)

    def test_standing_answer_survives_remote_outage(self):
        self.reconcile()
        choices.answer_local(self.db, self.choice, "keep-release", "root")
        self.service = None
        self.assertEqual(self.reconcile(), "keep-release")

    def test_missing_search_hit_after_detail_outage_and_reordered_options(self):
        def outage(_identity):
            raise api.DecisionsUnavailable()

        self.client.get = outage
        with self.assertRaises(api.DecisionsUnavailable):
            self.reconcile()
        del self.client.get
        self.client.lost = True
        self.question = replace(self.question, options=tuple(reversed(self.question.options)))
        self.client.accept()
        self.assertEqual(self.reconcile(), "certificate")
        self.assertEqual(self.client.sends, 1)

    def test_search_only_discovery_prevents_duplicate_post(self):
        item = remote.proposal(self.db, self.service, self.choice, self.question)
        self.client.create(item.body, before_send=lambda: remote.reserve(self.db, item, remote.time.time))
        self.client.row.update(recordedByUserId="other")
        with self.assertRaises(api.InvalidDecision):
            self.reconcile()
        with self.assertRaises(api.CreateUncertain):
            remote.reserve(self.db, item, remote.time.time)
        self.client.lost = True
        self.client.row.update(recordedByUserId=RECORDER)
        self.assertIsInstance(self.reconcile(), api.Pending)
        self.assertEqual(self.client.sends, 1)
        self.client.row.update(version=2**63)
        with self.assertRaises(api.InvalidDecision):
            self.reconcile()

    def test_same_selector_in_rebuilt_journal_has_new_tag(self):
        def tag():
            return remote.proposal(self.db, self.service, self.choice, self.question).tag

        first = tag()
        self.assertEqual(first, tag())
        with self.db:
            self.db.execute("DELETE FROM deploy_proposals")
        self.assertNotEqual(first, tag())

    def test_assignee_or_model_change_still_verifies_original_offer(self):
        self.reconcile()
        self.service = replace(self.service, agent=("Chief Engineer", "updated-model"), assignee_id=None)
        self.client.accept()
        self.assertEqual(self.reconcile(), "certificate")

    def test_unrelated_tag_match_cannot_hide_a_verified_proposal(self):
        item = remote.proposal(self.db, self.service, self.choice, self.question)
        self.client.create(item.body, before_send=lambda: remote.reserve(self.db, item, remote.time.time))
        other = dict(self.client.row, id="other", recordedByUserId="wrong")
        self.client.matches = lambda *_: iter([other, self.client.row])
        self.client.get = lambda identity: other if identity == "other" else self.client.row
        self.assertIsInstance(self.reconcile(), api.Pending)
        self.assertEqual(self.client.sends, 1)

    def test_local_before_first_pass_needs_no_post(self):
        choices.answer_local(self.db, self.choice, "keep-release", "root")
        self.assertEqual(self.reconcile(), "keep-release")
        self.assertEqual(self.client.sends, 0)

    def test_invalid_or_unprivileged_answer_cannot_authorise_recovery(self):
        self.reconcile()
        self.client.accept()
        valid = dict(self.client.row)
        for override in (dict(id="other"), dict(projectId="elsewhere"), dict(tags=[]), dict(recordedByUserId="other"),
                         dict(acceptedByUserId="other"), dict(selectedOptionId="unknown"), dict(choices={})):
            self.client.row = {**valid, **override}
            with self.assertRaises(api.InvalidDecision):
                self.reconcile()
        self.client.row = valid
        with self.assertRaises(api.InvalidDecision):
            self.reconcile(lambda _: None)
        self.assertIsNone(choices.current_answer(self.db, self.choice))

    def test_first_local_answer_stands_and_conflict_is_reported_once(self):
        self.reconcile()
        choices.answer_local(self.db, self.choice, "keep-release", "root")
        self.client.accept()
        for _ in range(2):
            self.assertEqual(remote.sync(self.db, self.service, self.choice, self.question,
                                         administrator=lambda who: who == ADMIN), "keep-release")
        self.assertEqual(self.db.execute("SELECT count(*) FROM deploy_answers WHERE disposition='conflict'").fetchone(),
                         (1,))

    def test_new_attempt_during_read_rejects_late_answer(self):
        self.reconcile()
        self.client.accept()

        def moved(_who):
            self.submit(retry=True)
            return True

        with self.assertRaises(api.InvalidDecision):
            self.reconcile(moved)
        self.assertIsNone(choices.current_answer(self.db, self.choice))

    def test_project_change_or_older_version_cannot_replace_the_attachment(self):
        self.reconcile()
        self.client.row.update(version=5, tags=[])
        with self.assertRaises(api.InvalidDecision):
            self.reconcile()
        self.client.accept()
        with self.assertRaises(api.InvalidDecision):
            self.reconcile()
        self.service = replace(self.service, project_id="other")
        with self.assertRaises(api.InvalidDecision):
            self.reconcile()
        self.assertEqual(self.client.sends, 1)


if __name__ == "__main__":
    unittest.main()
