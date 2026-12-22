#!/usr/bin/env python3
"""Exercise the deploy executor's installation-lease guard (engineer_deploy_guard.py) with the apply driver
(engineer_deploy_apply.tick) on an isolated SQLite journal. The lease is the real engineer_reapplier.Lease, its
descriptors sent by the real broker (engineer_reapply_unit.send_lease) over fixture lock files; contenders are real
processes taking the same locks. The apply, identity, pause and recovery-store ports are fakes."""

from array import array
from contextlib import contextmanager
from dataclasses import replace
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_apply import Handoff, Installed, Outcome, Ports, Prior, tick  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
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
    """A pause whose hold() keeps another writer (take) from changing the generation until the block ends."""

    def __init__(self):
        self.generation, self.holding, self.entering = GENERATION, False, None

    def owns(self, generation):
        return generation == self.generation

    @contextmanager
    def hold(self, generation):
        if self.entering:
            self.entering()
        if generation != self.generation or self.holding:
            yield False
            return
        self.holding = True
        try:
            yield True
        finally:
            self.holding = False

    def take(self, generation):
        """Another pause writer: refused while a hold is held."""
        if self.holding:
            return False
        self.generation = generation
        return True


class Store:
    def __init__(self):
        self.pinned, self.answer = [], True

    def retain(self, handoff):
        self.pinned.append(handoff.recovery)
        return self.answer


class Installation:
    """The installed revisions and the last apply's receipt, kept in a file apart from the journal's intent, as a
    real adapter keeps its own receipt. A simulated persistence only: a plain write, no fsync, so it stands for a
    receipt that survived a process stop (the Crash fixture), not for crash durability of a real store."""

    def __init__(self, path, guard_of, pause):
        self.path, self.guard_of, self.pause = path, guard_of, pause
        self.applied, self.crash, self.during = [], None, None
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
        if (guard.lease() != intent.lease or self.pause.generation != intent.generation
                or revisions != dict(intent.baseline)):
            return  # Checked together, atomically with the first effect: not ours to do.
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
        self.installation = Installation(self.root / "installed.json", lambda: self.guard, self.pause)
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
        seen, settled, transition = [], [], deploys.transition
        self.installation.during = lambda: seen.append((self.contend(0), self.contend(1), self.step()))

        def settling(db, deploy_id, state, **fields):
            if state is DeployState.MIGRATING:
                settled.append((self.contend(0), self.contend(1), self.step()))
            return transition(db, deploy_id, state, **fields)
        with patch.object(deploys, "transition", settling):
            self.assertIs(self.tick(), Outcome.MIGRATING)
        self.assertEqual(seen, [(False, False, ("running", None))], "contenders refused while the intent runs")
        self.assertEqual(settled, [(False, False, ("done", self.installation.applied[0]))],
                         "and while the receipt settles into the journal")
        self.assertEqual(self.step(), ("done", self.installation.applied[0]))
        self.assertEqual(self.installation.load()[1], self.installation.applied[0], "the durable receipt")
        self.assertEqual(self.store.pinned and set(self.store.pinned), {RECOVERY_ID}, "retained throughout")
        self.assertTrue(self.contend(0) and self.contend(1), "released once the lease ends")

    def test_a_lock_held_by_another_installer_denies_with_nothing_written(self):
        holder = subprocess.Popen([sys.executable, "-c", "import fcntl, sys, time\n"
                                   "lock = open(sys.argv[1], 'a')\nfcntl.flock(lock, fcntl.LOCK_EX)\n"
                                   "print('held', flush=True)\ntime.sleep(60)\n", str(self.locks[1])],
                                  stdout=subprocess.PIPE, text=True)
        self.addCleanup(holder.stdout.close)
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
            self.pause.hold = lambda generation: 1 / 0
            self.assertFalse(guard.guarded(token, GENERATION, lambda: ran.append(1)), "a pause that cannot be held")
            self.assertEqual(ran, [])
            del self.pause.hold
            self.pause.generation = GENERATION
            self.assertFalse(guard.guarded(token, GENERATION, lambda: guard.guarded(token, None, lambda: True)),
                             "one section at a time")
            self.db.execute("INSERT INTO status (key, value) VALUES ('x', '1')")
            self.assertFalse(guard.guarded(token, None, lambda: True), "never across a caller's transaction")
            self.db.rollback()
            self.assertEqual(guard.lease(), token, "none of those refusals ends it")
        self.assertIsNone(guard.lease(), "ended with its lifetime")
        self.refused(guard, token)
        with self.held() as again:
            self.assertNotIn(again.lease(), (None, token), "a new owner, a new token")

    def refused(self, guard, token):
        """Permanently refused: no callback runs, and a tick writes, applies and retains nothing."""
        ran, before = [], self.journal()
        self.assertFalse(guard.guarded(token, None, lambda: ran.append(1)))
        self.assertFalse(guard.guarded(token, GENERATION, lambda: ran.append(1)))
        handoff = self.handoff(deploys.get(self.db, id=self.deploy), True)
        self.assertEqual((guard.retain(handoff), guard.fenced(handoff), guard.handoff(None, True)), (None, None, None))
        self.assertIs(tick(self.db, self.deploy, Ports(guard, self.installation, Identities()), clock=self.clock),
                      Outcome.DENIED)
        self.assertEqual((ran, self.journal(), self.installation.applied, self.store.pinned), ([], before, [], []))

    def test_a_replaced_lock_file_ends_the_token_for_good_even_once_restored(self):
        for which in (0, 1):
            with self.subTest(which=which), self.held() as guard:
                token = guard.lease()
                moved = self.locks[which].with_name("moved.lock")
                self.locks[which].rename(moved)
                self.locks[which].touch()  # The path now names a lock nobody holds.
                self.assertIsNone(guard.lease())
                moved.replace(self.locks[which])  # The original file, and its lock, are back.
                self.assertFalse(guard.holding())
                self.refused(guard, token)

    def test_the_leases_own_exit_or_a_closed_descriptor_ends_it(self):
        with reapplier.Lease(self.spawn) as lease, guards.held(lease, self.locks, pause=self.pause, store=self.store,
                                                                handoff=self.handoff, db=self.db) as guard:
            self.guard, token = guard, guard.lease()
            lease.__exit__()  # The owner closes its descriptions early; the guard is still in scope.
            self.assertIsNone(guard.lease())
            self.assertTrue(self.contend(1), "the locks really are free")
            self.refused(guard, token)
        with reapplier.Lease(self.spawn) as lease, guards.held(lease, self.locks, pause=self.pause, store=self.store,
                                                                handoff=self.handoff, db=self.db) as guard:
            token = guard.lease()
            os.close(lease.descriptors[1])  # Closed behind the lease's back: its array still names it.
            self.assertIsNone(guard.lease())
            del lease.descriptors[1]
            self.refused(guard, token)

    def test_only_two_distinct_descriptors_of_the_lock_files_in_order_make_a_lease(self):
        with reapplier.Lease(self.spawn) as lease:
            setup, install = lease.descriptors
            other = os.open(self.root / "other.lock", os.O_WRONLY | os.O_CREAT, 0o600)
            self.addCleanup(os.close, other)
            same = os.dup(setup)
            self.addCleanup(os.close, same)
            for descriptors in ((), (setup,), (setup, setup), (setup, same), (install, setup), (setup, other),
                                (setup, install, other)):
                with self.subTest(descriptors=descriptors):
                    lease.descriptors[:] = array("i", descriptors)
                    with guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                     db=self.db) as guard:
                        self.guard = guard
                        self.refused(guard, None)
            lease.descriptors[:] = array("i", (setup, same))
            with guards.held(lease, (self.locks[0], self.locks[0]), pause=self.pause, store=self.store,
                             handoff=self.handoff, db=self.db) as guard:  # One lock twice is not the two locks.
                self.guard = guard
                self.refused(guard, None)
            lease.descriptors[:] = array("i", (setup, install))
            with guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                             db=self.db) as guard:
                self.guard, token = guard, guard.lease()
                self.assertIsNotNone(token, "a live token before the descriptors change")
                copy = os.dup(install)
                self.addCleanup(os.close, copy)
                lease.descriptors[:] = array("i", (setup, copy))  # The same files, but not the descriptions it took.
                self.assertIsNone(guard.lease())
                lease.descriptors[:] = array("i", (setup, install))
                self.refused(guard, token)
            refused = reapplier.Lease(self.spawn)  # Not entered: refused by the broker's own state, FREE never set.
            for given in (refused, SimpleNamespace(lock=reapplier.LockState.FREE, descriptors=[setup, install])):
                with self.subTest(given=type(given).__name__), guards.held(
                        given, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                        db=self.db) as guard:
                    self.guard = guard
                    self.refused(guard, None)

    def test_swapping_a_fresh_grants_descriptors_ends_its_live_token(self):
        with reapplier.Lease(self.spawn) as lease, guards.held(lease, self.locks, pause=self.pause, store=self.store,
                                                                handoff=self.handoff, db=self.db) as guard:
            self.guard, token = guard, guard.lease()
            self.assertRegex(token, r"^[0-9a-f]{32}$", "live before the swap")
            lease.descriptors.reverse()  # The same two descriptions, in the wrong order.
            self.assertIsNone(guard.lease())
            lease.descriptors.reverse()
            self.refused(guard, token)

    def test_a_guard_that_read_a_released_grant_never_claims_the_next(self):
        def regrant(lease, made):  # Guard A is between steps: the grant it read is released, granted again, to B.
            if not made:
                made.append(None)
                lease.__exit__()
                lease.__enter__()
                made.append(guards.InstallationGuard(lease, self.locks, pause=self.pause, store=self.store,
                                                     handoff=self.handoff, db=self.db))

        def before_validation(lease, made):
            read = guards.identity
            return patch.object(guards, "identity", lambda descriptor: (regrant(lease, made), read(descriptor))[1])

        def before_claim(lease, made):
            return patch.object(lease, "claim", lambda acquisition: (
                regrant(lease, made), reapplier.Lease.claim(lease, acquisition))[1])
        for step in (before_validation, before_claim):
            with self.subTest(step=step.__name__):
                lease, made = reapplier.Lease(self.spawn), []
                with lease:
                    first = lease.acquisition
                    with step(lease, made):
                        stale = guards.InstallationGuard(lease, self.locks, pause=self.pause, store=self.store,
                                                         handoff=self.handoff, db=self.db)
                    fresh = made[1]
                    self.assertIsNot(lease.acquisition, first)
                    self.assertIsNone(stale.lease(), "A read grant 1, which is gone")
                    self.assertIsNotNone(fresh.lease(), "B holds grant 2's claim")
                    third = guards.InstallationGuard(lease, self.locks, pause=self.pause, store=self.store,
                                                     handoff=self.handoff, db=self.db)
                    self.assertIsNone(third.lease(), "A neither overwrote nor cleared it: grant 2 is not claimed twice")
                    self.assertIsNotNone(fresh.lease())

    def exiting(self, lease, ask, at="observe", crash=None):
        """A tick in which ask(lease) asks for the lease's exit at the effect or at the observation after it, which
        then finds the components changed under it (not ours), so the section still writes the move to recovering.
        Contenders are sampled after the ask and at every journal transition; then once the section has ended."""
        asked, settled, transition = [], [], deploys.transition
        observe, self.installation.crash = self.installation.observe, crash

        def asking(where):
            if where == at and not asked:
                ask(lease)
                asked.append((self.contend(0), self.contend(1), lease.current(lease.acquisition)))

        def observing(components, include_deployment):
            if not self.installation.applied:
                return observe(components, include_deployment)
            asking("observe")
            return Installed({name: "c" * 40 for name in components}, None)  # Changed by someone else.
        self.installation.during = lambda: asking("effect")

        def settling(db, deploy_id, state, **fields):
            settled.append((state, self.contend(0), self.contend(1)))
            return transition(db, deploy_id, state, **fields)
        with patch.object(deploys, "transition", settling), patch.object(self.installation, "observe", observing), \
                guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                            db=self.db) as guard:
            self.guard = guard
            try:
                outcome = tick(self.db, self.deploy, Ports(guard, self.installation, Identities()), clock=self.clock)
            except Crash:
                outcome = Crash
            released = self.contend(0), self.contend(1), list(lease.descriptors), lease.acquisition
            refused = guard.guarded(guard.lease(), None, lambda: True)
        return outcome, asked, settled, released, refused

    def test_a_lease_exit_from_another_thread_waits_for_the_section_to_settle(self):
        exits = []

        def other_thread(lease):
            exiting = threading.Thread(target=lambda: exits.append(lease.__exit__()))
            self.addCleanup(exiting.join, 10)
            exiting.start()
            deadline = time.monotonic() + 10
            while lease.current(lease.acquisition) and time.monotonic() < deadline:
                time.sleep(0.01)  # Until the exit is asked for: it then waits on the section's pin.
            exits.append(exiting)
        with reapplier.Lease(self.spawn) as lease:
            outcome, asked, settled, released, refused = self.exiting(lease, other_thread)
            exits[0].join(10)
            self.assertEqual(outcome, Outcome.RECOVERING, "the observation's own write still lands")
            self.assertEqual(asked, [(False, False, False)], "asked: no new work, the locks still held")
            self.assertEqual(settled, [(DeployState.RECOVERING, False, False)], "held through the journal write")
            self.assertEqual(released, (True, True, [], None), "released as soon as the section ended")
            self.assertEqual((exits[1:], exits[0].is_alive(), refused), ([None], False, False))

    def test_a_lease_exit_from_inside_work_completes_as_the_section_unwinds(self):
        regrant = []

        def from_work(lease):  # Its answers are checked after the tick: the driver turns a raise into unknown.
            started = time.monotonic()
            lease.__exit__()  # Returns at once: waiting for its own section would deadlock.
            busy = None
            try:
                lease.__enter__()  # No new grant while the section runs.
            except reapplier.LeaseBusy as error:
                busy = error
            regrant.append((type(busy), lease.lock, lease.current(lease.acquisition), time.monotonic() - started < 1))
        for at, crash, expected, journal in (("observe", None, Outcome.RECOVERING, [DeployState.RECOVERING]),
                                             ("effect", "after", Crash, [])):
            with self.subTest(at=at, crash=crash):
                self.setUp()
                with reapplier.Lease(self.spawn) as lease:
                    outcome, asked, settled, released, refused = self.exiting(lease, from_work, at, crash)
                    self.assertEqual(outcome, expected)
                    self.assertEqual(asked, [(False, False, False)])
                    self.assertEqual(regrant.pop(), (reapplier.LeaseBusy, reapplier.LockState.FREE, False, True),
                                     "refused, leaving the ending grant as it was")
                    self.assertEqual(settled, [(state, False, False) for state in journal])
                    self.assertEqual((released, refused), ((True, True, [], None), False),
                                     "released when the section ends, even by an exception")
                    self.assertIs(lease.__enter__(), lease)
                    self.assertIs(lease.lock, reapplier.LockState.FREE, "a new grant once it has")

    def test_a_failed_reacquisition_keeps_no_earlier_free_and_one_failed_close_still_closes_the_rest(self):
        lease = reapplier.Lease(self.spawn)
        with lease:
            self.assertIs(lease.lock, reapplier.LockState.FREE)
        lease.spawn = MagicMock(side_effect=OSError(5, "Input/output error"))
        with lease, guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                db=self.db) as guard:
            self.assertEqual((lease.lock, lease.acquisition, guard.lease()), (reapplier.LockState.UNKNOWN, None, None))
        lease.spawn = self.spawn
        lease.__enter__()
        os.close(lease.descriptors[0])  # Closed behind the lease's back: its own close of it fails.
        with self.assertRaises(OSError):
            lease.__exit__()
        self.assertEqual((list(lease.descriptors), lease.acquisition, self.contend(1)), ([], None, True))

    def guard_over(self, lease):
        return guards.InstallationGuard(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                        db=self.db)

    def test_an_old_exit_that_wakes_after_the_next_grant_leaves_it_alone(self):
        lease, exits = reapplier.Lease(self.spawn), []
        lease.__enter__()
        first = lease.acquisition
        exiting = threading.Thread(target=lambda: exits.append(lease.__exit__()))
        self.addCleanup(exiting.join, 10)
        with lease._lifecycle:  # The old exit cannot wake until the next grant is taken: the race, made certain.
            with lease.pinned(first) as pinned:
                exiting.start()
                deadline = time.monotonic() + 10
                while not first.closing and time.monotonic() < deadline:
                    lease._lifecycle.wait(0.01)  # Lets the exit in, to ask for the release and wait on this pin.
                self.assertTrue(pinned and first.closing and exiting.is_alive())
            self.assertTrue(first.closed and lease.acquisition is None, "the pin's end released grant 1")
            self.assertIs(lease.__enter__(), lease)
            second = lease.acquisition
        exiting.join(10)
        self.assertEqual((exits, exiting.is_alive()), ([None], False), "the old exit has woken and returned")
        self.assertTrue(lease.current(second), "grant 2 is still current")
        self.assertEqual((self.contend(0), self.contend(1)), (False, False), "and its locks still held")
        guard = self.guard_over(lease)
        self.assertIsNotNone(guard.lease(), "a guard can claim grant 2")
        lease.__exit__()
        self.assertEqual((guard.lease(), self.contend(0), self.contend(1)), (None, True, True))

    def test_an_exit_during_an_acquire_cancels_it_and_closes_what_it_received(self):
        lease = reapplier.Lease(self.spawn)

        def cancelled(args, **kwargs):
            holder = self.spawn(args, **kwargs)  # The broker has sent the locked descriptors.
            lease.__exit__()  # An exit arrives before they are published.
            return holder
        lease.spawn = cancelled
        with lease, guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                db=self.db) as guard:
            self.guard = guard
            self.assertEqual((lease.lock, lease.why, lease.acquisition, list(lease.descriptors)),
                             (reapplier.LockState.UNKNOWN, f"{reapplier.LEASE_UNAVAILABLE}: released while being "
                              "acquired", None, []))
            self.assertEqual((self.contend(0), self.contend(1)), (True, True), "the received descriptors are closed")
            self.refused(guard, None)
        lease.spawn = self.spawn
        with lease:
            self.assertIs(lease.lock, reapplier.LockState.FREE, "a genuine acquisition afterwards")

    def test_an_acquire_overlapping_another_or_a_held_grant_is_refused_leaving_it_untouched(self):
        lease, overlapping = reapplier.Lease(self.spawn), []

        def overlapped(args, **kwargs):
            holder = self.spawn(args, **kwargs)
            with self.assertRaises(reapplier.LeaseBusy):
                lease.acquire()  # A second acquire while the first holds the reservation.
            overlapping.append((lease.lock, lease.acquisition, list(lease.descriptors)))
            return holder
        lease.spawn = overlapped
        with lease:
            self.assertEqual(overlapping, [(reapplier.LockState.UNKNOWN, None, [])])
            self.assertIs(lease.lock, reapplier.LockState.FREE, "the first acquire still completes")
            guard, grant, descriptors = self.guard_over(lease), lease.acquisition, tuple(lease.descriptors)
            token = guard.lease()
            self.assertIsNotNone(token)
            with self.assertRaises(reapplier.LeaseBusy):
                lease.__enter__()  # Entered again while its grant is held.
            self.assertEqual((lease.acquisition, tuple(lease.descriptors), lease.lock, guard.lease()),
                             (grant, descriptors, reapplier.LockState.FREE, token), "the held grant is untouched")
            self.assertEqual((self.contend(0), self.contend(1)), (False, False))
        self.assertEqual((guard.lease(), self.contend(0), self.contend(1)), (None, True, True))

    def test_one_guard_per_acquisition_even_nested_or_after_the_first_ends(self):
        nested = []

        def second():  # A second wrapper over the same acquisition, made while the first is inside its effect.
            with guards.held(self.guard_lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                             db=self.db) as other:
                ran, before = [], self.journal()
                nested.append((other.lease(), other.guarded(other.lease(), None, lambda: ran.append(1)),
                               other.retain(self.handoff(deploys.get(self.db, id=self.deploy), True)),
                               other.handoff(None, True), ran))
                self.assertIs(tick(self.db, self.deploy, Ports(other, self.installation, Identities()),
                                   clock=self.clock), Outcome.DENIED)
                self.assertEqual(self.journal(), before)
        self.installation.during = second
        with reapplier.Lease(self.spawn) as lease:
            self.guard_lease = lease
            with guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                             db=self.db) as guard:
                self.guard = guard
                self.assertIs(tick(self.db, self.deploy, Ports(guard, self.installation, Identities()),
                                   clock=self.clock), Outcome.MIGRATING)
            self.assertEqual(nested, [(None, False, None, None, [])], "the nested wrapper never served")
            self.assertEqual(len(self.installation.applied), 1)
            with guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                             db=self.db) as late:
                self.assertIsNone(late.lease(), "the acquisition stays claimed after its guard ends")
        with self.held() as fresh:
            self.assertIsNotNone(fresh.lease(), "a genuinely new acquisition can be claimed")
        reused, grants = reapplier.Lease(self.spawn), []
        for _ in range(2):  # The same Lease object, entered again: each grant is a new acquisition.
            with reused:  # Left unclosed, as if leaked: only the acquisition can tell the grants apart.
                grants.append((tuple(reused.descriptors), guards.InstallationGuard(
                    reused, self.locks, pause=self.pause, store=self.store, handoff=self.handoff, db=self.db)))
                self.assertIsNotNone(grants[-1][1].lease())
                if len(grants) == 2:
                    self.assertEqual(grants[0][0], grants[1][0], "the same descriptor numbers and files")
                    self.assertIsNone(grants[0][1].lease(), "an earlier grant's guard never serves a later one")

    def test_losing_the_lease_or_the_state_while_the_pause_is_held_runs_nothing(self):
        def end_lease():
            self.guard_lease.__exit__()

        def end_guard():
            self.guard.close()

        def open_transaction():
            self.db.execute("INSERT INTO status (key, value) VALUES ('x', '1')")

        for hook in (end_lease, end_guard, open_transaction):
            with self.subTest(hook=hook.__name__):
                self.setUp()
                before, entered = self.journal(), []
                self.pause.entering = lambda: entered.append(hook())
                with reapplier.Lease(self.spawn) as lease:
                    self.guard_lease = lease
                    with guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                     db=self.db) as guard:
                        self.guard = guard
                        outcome = tick(self.db, self.deploy, Ports(guard, self.installation, Identities()),
                                       clock=self.clock)
                self.db.rollback()
                self.assertEqual(len(entered), 1, "lost inside the pause's callback")
                self.assertIn(outcome, (Outcome.DENIED, Outcome.BLOCKED))
                self.assertEqual((self.journal(), self.installation.applied, self.step()), (before, [], None),
                                 "no intent, effect or receipt")

    def test_no_other_pause_writer_changes_the_generation_through_effect_and_settlement(self):
        taken, transition = [], deploys.transition
        self.installation.during = lambda: taken.append(("effect", self.pause.take("gen-other")))

        def settling(db, deploy_id, state, **fields):
            if state is DeployState.MIGRATING:
                taken.append(("settle", self.pause.take("gen-other")))
            return transition(db, deploy_id, state, **fields)
        with patch.object(deploys, "transition", settling):
            self.assertIs(self.tick(), Outcome.MIGRATING)
        self.assertEqual(taken, [("effect", False), ("settle", False)])
        self.assertEqual(self.pause.generation, GENERATION)
        self.assertTrue(self.pause.take("gen-other"), "free once the section ends")

    def test_recovery_needs_the_lease_alone_and_never_consults_the_pause(self):
        def refuse(*_):
            raise AssertionError("the pause was consulted")
        self.pause.owns = self.pause.hold = self.pause.take = refuse
        self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'failed', '{}')",
                        (self.deploy, f"apply:{ENTRY}"))
        self.db.commit()
        self.assertIs(self.tick(), Outcome.RECOVERING)
        self.assertEqual(self.installation.applied, [])

    def test_the_guard_serves_only_the_thread_that_owns_it(self):
        with self.held() as guard:
            token, seen = guard.lease(), []
            deploy = deploys.get(self.db, id=self.deploy)
            handoff = self.handoff(deploy, True)
            other = threading.Thread(target=lambda: seen.extend(
                (guard.lease(), guard.guarded(token, None, lambda: seen.append("ran")),
                 guard.handoff(deploy, True), guard.fenced(handoff), guard.retain(handoff))))
            other.start()
            other.join()
            self.assertEqual(seen, [None, False, None, None, None])
            self.assertEqual(guard.lease(), token, "still this owner's")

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
