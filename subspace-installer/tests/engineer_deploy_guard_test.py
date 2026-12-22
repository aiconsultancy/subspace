#!/usr/bin/env python3
"""Exercise the deploy executor's installation-lease guard (engineer_deploy_guard.py) with the apply driver
(engineer_deploy_apply.tick) on an isolated SQLite journal. The lease is the real engineer_reapplier.Lease, its
descriptors sent by the real broker (engineer_reapply_unit.send_lease) over fixture lock files; contenders are real
processes taking the same locks. The apply, identity, pause and recovery-store ports are fakes."""

from contextlib import contextmanager
from dataclasses import replace
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_apply import Handoff, Installed, Outcome, Ports, Prior, tick  # noqa: E402
import engineer_deploy_guard as guards  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
import engineer_reapplier as reapplier  # noqa: E402
import engineer_reapply_unit as broker  # noqa: E402
import engineer_retirement as retirement  # noqa: E402

COMPONENTS = ("auth-proxy", "subspace")
CONFIG = {"fleet": "fleet-a", "components": {name: {} for name in COMPONENTS}, "shared": {"irc": "fleet-b"}}
PREVIOUS = {"auth-proxy": Prior.ABSENT, "subspace": "b" * 40}
ENTRY, GENERATION, RECOVERY_ID = "0123456789abcdef", "gen-0001", "rp-fixture-0001"
CONTEND = ("import fcntl, sys\nwith open(sys.argv[1], 'a') as lock:\n    try:\n"
           "        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
           "    except BlockingIOError:\n        sys.exit(75)\n")


class Crash(BaseException):
    """The driver's process stops here, as on a reboot."""


class Pause:
    def __init__(self):
        self.generation = GENERATION

    def owns(self, generation):
        return generation == self.generation


class Store:
    def __init__(self):
        self.pinned, self.answer = [], True

    def retain(self, handoff):
        self.pinned.append(handoff.recovery)
        return self.answer


class Installation:
    """The installed revisions and the last apply's receipt, kept in a file: a durable receipt apart from the
    journal's intent, as a real adapter keeps its own."""

    def __init__(self, path, guard_of):
        self.path, self.guard_of, self.applied, self.crash, self.during = path, guard_of, [], None, None
        if not path.exists():
            self.save({name: None if value is Prior.ABSENT else value for name, value in PREVIOUS.items()}, None)

    def save(self, revisions, receipt):
        self.path.write_text(json.dumps({"revisions": revisions, "receipt": receipt}))

    def load(self):
        found = json.loads(self.path.read_text())
        return {name: Prior.ABSENT if value is None else value for name, value in found["revisions"].items()}, \
            found["receipt"]

    def observe(self, components, include_deployment):
        revisions, receipt = self.load()
        return Installed({name: revisions[name] for name in components}, receipt)

    def apply(self, intent):
        guard = self.guard_of()
        revisions, _ = self.load()
        if guard.lease() != intent.lease or revisions != dict(intent.baseline):
            return  # Checked atomically with the first effect: not ours to do.
        self.applied.append(intent.id)
        if self.during:
            self.during()
        updated = {name: intent.pins[name] for name in intent.pins}
        if self.crash == "partial":
            self.save({**{name: None if value is Prior.ABSENT else value for name, value in revisions.items()},
                       COMPONENTS[0]: updated[COMPONENTS[0]]}, None)
            raise Crash
        self.save(updated, intent.id)
        if self.crash == "after":
            raise Crash


class Identities:
    def needed(self, handoff, revisions):
        return False

    def observe(self, handoff):
        return retirement.IdentityState("e" * 64, True, 1, 2, None)

    def disable(self, retire):
        raise AssertionError("not needed")


class Guarded(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.locks = (self.root / "setup.lock", self.root / "install.lock")
        self.db = sqlite3.connect(self.root / "engineer.sqlite3")
        self.addCleanup(lambda: self.db.close())
        self.time, self.pause, self.store, self.guard = 1000, Pause(), Store(), None
        self.installation = Installation(self.root / "installed.json", lambda: self.guard)
        self.deploy = self.applying()

    def clock(self):
        return self.time

    def applying(self):
        plans = PlanStore(self.db, self.clock)
        inputs = {"components": {name: {"repository": f"https://github.com/example-oss/{name}", "commit": "a" * 40}
                                 for name in (*COMPONENTS, "irc")}}
        plan = plans.create("scope-guard", inputs, {})
        self.assertTrue(plans.transition(plans.get(plan.id), PlanState.READY, selected=inputs))
        deploy_id = deploys.submit(self.db, plan.id, digest(inputs), config=CONFIG, clock=self.clock)[0]
        deploys.transition(self.db, deploy_id, "quiescing", clock=self.clock, phase_inputs={"entry": ENTRY})
        deploys.transition(self.db, deploy_id, "capturing", clock=self.clock)
        deploys.transition(self.db, deploy_id, "applying", clock=self.clock,
                           previous={"auth-proxy": None, "subspace": "b" * 40},
                           recovery={"handle": RECOVERY_ID, "dataPoint": "dp-fixture-0001"})
        return deploy_id

    def handoff(self, deploy, admit):
        return Handoff(ENTRY, GENERATION, deploy["scope"], digest(deploy["target"]), RECOVERY_ID, COMPONENTS,
                       dict(PREVIOUS))

    def spawn(self, args, **kwargs):
        """The broker sends real locked descriptors over the channel, as its root helper does."""
        with patch.multiple(broker, SETUP_LOCK=self.locks[0], INSTALL_LOCK=self.locks[1], ROOT=os.geteuid()):
            broker.send_lease(kwargs["stdin"])
        holder = MagicMock()
        holder.wait.return_value = 0
        return holder

    @contextmanager
    def held(self, handoff=None):
        """A real installation lease and the guard over it, for one tick."""
        with reapplier.Lease(self.spawn) as lease, guards.held(
                lease, self.locks, pause=self.pause, store=self.store, handoff=handoff or self.handoff,
                db=self.db) as guard:
            self.guard = guard
            yield guard

    def tick(self, **held):
        with self.held(**held) as guard:
            return tick(self.db, self.deploy, Ports(guard, self.installation, Identities()), clock=self.clock)

    def contend(self, which=1):
        """Whether a real other process could take the lock at which (0 setup, 1 installer) now."""
        return subprocess.run([sys.executable, "-c", CONTEND, str(self.locks[which])]).returncode == 0

    def journal(self):
        return [self.db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
                for table in ("deploys", "deploy_steps", "deploy_controls", "runs", "reports")]

    def state(self):
        return deploys.get(self.db, id=self.deploy, clock=self.clock)["state"]

    def step(self):
        return self.db.execute("SELECT state, receipt FROM deploy_steps WHERE deploy=? AND step=?",
                               (self.deploy, f"apply:{ENTRY}")).fetchone()

    def test_one_owner_holds_both_locks_from_intent_through_the_settled_receipt(self):
        seen = []
        self.installation.during = lambda: seen.append((self.contend(0), self.contend(1), self.step()))
        self.assertIs(self.tick(), Outcome.MIGRATING)
        self.assertEqual(seen, [(False, False, ("running", None))], "contenders refused while the intent runs")
        self.assertEqual(self.step(), ("done", self.installation.applied[0]))
        self.assertEqual(self.installation.load()[1], self.installation.applied[0], "the durable receipt")
        self.assertEqual(self.store.pinned and set(self.store.pinned), {RECOVERY_ID}, "retained throughout")
        self.assertTrue(self.contend(0) and self.contend(1), "released once the lease ends")

    def test_a_lock_held_by_another_installer_denies_with_nothing_written(self):
        holder = subprocess.Popen([sys.executable, "-c", "import fcntl, sys, time\n"
                                   "lock = open(sys.argv[1], 'a')\nfcntl.flock(lock, fcntl.LOCK_EX)\n"
                                   "print('held', flush=True)\ntime.sleep(60)\n", str(self.locks[1])],
                                  stdout=subprocess.PIPE, text=True)
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        self.assertEqual(holder.stdout.readline().strip(), "held")
        before = self.journal()
        with self.held() as guard:
            self.assertIsNone(guard.lease())
            self.assertIs(tick(self.db, self.deploy, Ports(guard, self.installation, Identities()), clock=self.clock),
                          Outcome.DENIED)
        self.assertEqual((self.journal(), self.installation.applied, self.store.pinned), (before, [], []))

    def test_apply_needs_the_pause_and_recovery_the_lease_alone(self):
        self.pause.generation = "gen-other"  # The pause has another owner.
        before = self.journal()
        self.assertIs(self.tick(), Outcome.STALE)
        self.assertEqual((self.journal(), self.installation.applied), (before, []))
        self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'failed', '{}')",
                        (self.deploy, f"apply:{ENTRY}"))
        self.db.commit()  # A contradictory record: recovery is due, and needs no pause.
        self.assertIs(self.tick(), Outcome.RECOVERING)
        self.assertEqual((self.state(), self.installation.applied), ("recovering", []))

    def test_an_unknown_or_mismatched_capture_or_retention_fails_closed(self):
        before = self.journal()
        for handoff, outcome in ((lambda deploy, admit: None, Outcome.STALE),
                                 (lambda deploy, admit: replace(self.handoff(deploy, admit), recovery="rp-other-0001"),
                                  Outcome.STALE),
                                 (lambda deploy, admit: 1 / 0, Outcome.BLOCKED)):
            with self.subTest(handoff=handoff):
                self.assertIs(self.tick(handoff=handoff), outcome)
                self.assertEqual((self.journal(), self.installation.applied), (before, []))
        self.store.answer = None  # The recovery store cannot say the point is pinned.
        self.assertIs(self.tick(), Outcome.BLOCKED)
        self.assertEqual((self.state(), self.step(), self.installation.applied), ("applying", None, []),
                         "no intent and no effect (the driver may record its retirement check)")

    def test_ownership_is_the_held_locks_not_a_token_alone(self):
        with self.held() as guard:
            token = guard.lease()
            self.assertRegex(token, r"^[0-9a-f]{32}$")
            self.assertTrue(guard.guarded(token, None, lambda: True))
            self.assertFalse(guard.guarded("f" * 32, None, lambda: True), "another token")
            self.assertTrue(guard.guarded(token, GENERATION, lambda: True), "the pause's own generation")
            self.pause.generation = "gen-other"
            ran = []
            self.assertFalse(guard.guarded(token, GENERATION, lambda: ran.append(1)), "apply needs the pause")
            self.assertTrue(guard.guarded(token, None, lambda: True), "recovery needs the lease alone")
            self.pause.owns = lambda generation: 1 / 0
            self.assertFalse(guard.guarded(token, GENERATION, lambda: ran.append(1)), "an unknown pause")
            self.assertEqual(ran, [])
            del self.pause.owns
            self.pause.generation = GENERATION
            self.assertFalse(guard.guarded(token, GENERATION, lambda: guard.guarded(token, None, lambda: True)),
                             "one section at a time")
            self.db.execute("INSERT INTO status (key, value) VALUES ('x', '1')")
            self.assertFalse(guard.guarded(token, None, lambda: True), "never across a caller's transaction")
            self.db.rollback()
            moved = self.locks[1].with_name("moved.lock")
            self.locks[1].rename(moved)
            self.locks[1].touch()  # The path now names a lock nobody holds.
            self.assertIsNone(guard.lease())
            self.assertFalse(guard.guarded(token, None, lambda: True))
            moved.replace(self.locks[1])
            self.assertEqual(guard.lease(), token)
        self.assertIsNone(guard.lease(), "ended with its lifetime")
        self.assertFalse(guard.guarded(token, None, lambda: True))
        with self.held() as again:
            self.assertNotIn(again.lease(), (None, token), "a new owner, a new token")

    def test_a_durable_receipt_settles_under_the_next_owner_without_a_second_effect(self):
        self.installation.crash = "after"  # Applied, receipt saved, then the process stops before settling.
        with self.assertRaises(Crash):
            self.tick()
        self.assertEqual(self.step(), ("running", None))
        self.assertTrue(self.contend(1), "the stopped owner's lease is gone")
        applied = list(self.installation.applied)
        self.assertIs(self.tick(), Outcome.MIGRATING)
        self.assertEqual(self.installation.applied, applied, "never applied again")
        self.assertEqual(self.step(), ("done", applied[0]))

    def test_an_interrupted_effect_is_neither_replayed_nor_acknowledged(self):
        self.installation.crash = "partial"
        with self.assertRaises(Crash):
            self.tick()
        applied = list(self.installation.applied)
        self.installation.crash = None
        self.assertIs(self.tick(), Outcome.RECOVERING)
        self.assertEqual((self.installation.applied, self.step()), (applied, ("running", None)))
        self.assertEqual(self.state(), "recovering")


if __name__ == "__main__":
    unittest.main()
