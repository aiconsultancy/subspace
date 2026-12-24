#!/usr/bin/env python3
"""Exercise the deploy executor's installation-lease guard (engineer_deploy_guard.py) with the apply driver
(engineer_deploy_apply.tick) on an isolated SQLite journal. The lease is the real engineer_reapplier.Lease, its
descriptors sent by the real broker (engineer_reapply_unit.send_lease) over fixture lock files; contenders are real
processes taking the same locks. The apply, identity, pause and recovery-store ports are fakes."""

from array import array
from contextlib import contextmanager, nullcontext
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
        self.generation, self.holding, self.entering, self.leaving = GENERATION, False, None, None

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
            if self.leaving:  # Once: the hold's own exit fails, after the generation is free again.
                leaving, self.leaving = self.leaving, None
                leaving()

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


class GuardFixture(unittest.TestCase):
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


class Guarded(GuardFixture):
    def test_provider_cannot_suppress_interrupt_or_mislabel_cleanup(self):
        with self.held() as guard:
            provider = MagicMock()
            provider.return_value.__exit__.return_value = True

            def interrupt():
                guard.section().retain(provider, ENTRY)
                raise Crash()

            with self.assertRaises(Crash):
                guard.guarded(guard.lease(), None, interrupt)
            provider.return_value.__exit__.side_effect = ValueError("private")
            with self.assertRaises(Crash):
                guard.guarded(guard.lease(), None, interrupt)
            self.assertEqual(guard.cleanups.pop(), guards.Cleanup("resource", "ValueError"))

            def blocked():
                guard.section().retain(provider, ENTRY)
                return Outcome.BLOCKED

            self.assertIs(guard.guarded(guard.lease(), None, blocked), Outcome.BLOCKED)
            self.assertEqual(guard.cleanups, [guards.Cleanup("resource", "ValueError")])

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

    def test_a_guard_whose_lease_is_released_between_its_steps_never_claims(self):
        def release(lease, made):  # Guard A is between steps: its lease is released, a new lease taken, with B.
            if not made:
                made.append(None)
                lease.__exit__()
                later = reapplier.Lease(self.spawn).__enter__()
                self.addCleanup(later.__exit__)
                made.append((later, self.guard_over(later)))

        def before_validation(lease, made):
            read = guards.identity
            return patch.object(guards, "identity", lambda descriptor: (release(lease, made), read(descriptor))[1])

        def before_claim(lease, made):
            return patch.object(lease, "claim", lambda acquisition: (
                release(lease, made), reapplier.Lease.claim(lease, acquisition))[1])
        for step in (before_validation, before_claim):
            with self.subTest(step=step.__name__):
                lease, made = reapplier.Lease(self.spawn), []
                with lease:
                    with step(lease, made):
                        stale = self.guard_over(lease)
                    later, fresh = made[1]
                    self.assertIsNone(stale.lease(), "A's lease is gone")
                    self.assertIsNotNone(fresh.lease(), "B holds the later lease's claim")
                    self.assertIsNone(self.guard_over(later).lease(), "which is not claimed twice")
                    self.assertIsNotNone(fresh.lease())
                    self.assertEqual((self.contend(0), self.contend(1)), (False, False), "the later lease holds")
                later.__exit__()

    def exiting(self, lease, ask, at="observe", crash=None, changed=True, interrupt=False):
        """A tick in which ask(lease) asks for the lease's exit at the effect or at the observation after it. That
        observation finds the components changed under it (not ours), so the section writes the move to recovering,
        or with changed False the effect's own receipt, so it settles. Contenders are sampled after the ask and at
        every journal transition; then once the section has ended. In self.inside, what the admitted section is
        still given after the ask: a nested section, a new guard's claim and its own token. interrupt stops the
        process (Crash) at the move to migrating."""
        asked, settled, transition, self.inside = [], [], deploys.transition, []
        observe, self.installation.crash = self.installation.observe, crash

        def asking(where):
            if where == at and not asked:
                ask(lease)
                asked.append((self.contend(0), self.contend(1), lease.current(lease.acquisition)))
                elsewhere = []
                probe = threading.Thread(target=lambda: elsewhere.append(lease.held(lease.acquisition)))
                probe.start()
                probe.join(10)
                self.inside.append((self.guard.guarded(self.guard.lease(), None, lambda: True),
                                    self.guard_over(lease).lease(), self.guard.lease() is not None, elsewhere))

        def observing(components, include_deployment):
            if not self.installation.applied:
                return observe(components, include_deployment)
            asking("observe")
            if not changed:
                return observe(components, include_deployment)
            return Installed({name: "c" * 40 for name in components}, None)  # Changed by someone else.
        self.installation.during = lambda: asking("effect")

        def settling(db, deploy_id, state, **fields):
            settled.append((state, self.contend(0), self.contend(1)))
            if interrupt and state is DeployState.MIGRATING:
                raise Crash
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

    def exit_elsewhere(self, lease, exits):
        """Start lease's exit in another thread and return it once the exit is asked for (it then waits on pins)."""
        exiting = threading.Thread(target=lambda: exits.append(lease.__exit__()))
        self.addCleanup(exiting.join, 10)
        with lease._lifecycle:
            exiting.start()
            self.assertTrue(lease._lifecycle.wait_for(lambda: lease._exited, timeout=10))  # A bound, not a timing.
        return exiting

    def test_a_lease_exit_from_another_thread_waits_for_the_section_to_settle(self):
        exits = []

        def other_thread(lease):
            exits.append(self.exit_elsewhere(lease, exits))
        with reapplier.Lease(self.spawn) as lease:
            outcome, asked, settled, released, refused = self.exiting(lease, other_thread)
            exits[0].join(10)
            self.assertEqual(outcome, Outcome.RECOVERING, "the observation's own write still lands")
            self.assertEqual(asked, [(False, False, False)], "asked: no new work, the locks still held")
            self.assertEqual(settled, [(DeployState.RECOVERING, False, False)], "held through the journal write")
            self.assertEqual(released, (True, True, [], None), "released as soon as the section ended")
            self.assertEqual((exits[1:], exits[0].is_alive(), refused), ([None], False, False))

    def test_an_exit_during_the_final_checks_admits_nothing(self):
        """The lease's exit asked for from inside the last check before work (a descriptor read): for recovery while
        its section is pinned, for apply while the pause is held. Nothing is admitted; the locks are freed on unwind."""
        def recovery_due():
            self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'failed', '{}')",
                            (self.deploy, f"apply:{ENTRY}"))
            self.db.commit()
        paths = {"recovery": (None, lambda lease: bool(lease._pins), recovery_due),
                 "apply": (GENERATION, lambda lease: self.pause.holding, lambda: None)}
        for (path, (generation, when, prepare)), how, by in ((path, how, by) for path in paths.items()
                                                             for how in ("guarded", "tick")
                                                             for by in ("this thread", "another thread")):
            with self.subTest(path=path, how=how, by=by):
                self.setUp()
                prepare()
                before, ran, revoked, exits, read = self.journal(), [], [], [], guards.identity

                def reading(descriptor):
                    lease = self.guard_lease
                    if not revoked and when(lease):
                        if by == "this thread":
                            lease.__exit__()  # Returns at once: the pin keeps the locks until the section unwinds.
                        else:
                            exits.append(self.exit_elsewhere(lease, exits))
                        revoked.append((self.contend(0), self.contend(1), lease.current(lease.acquisition)))
                    return read(descriptor)
                with reapplier.Lease(self.spawn) as lease, guards.held(
                        lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                        db=self.db) as guard, patch.object(guards, "identity", reading):
                    self.guard, self.guard_lease = guard, lease
                    token = guard.lease()
                    self.assertIsNotNone(token)
                    if how == "guarded":
                        result = guard.guarded(token, generation, lambda: ran.append(1) or True)
                    else:
                        result = tick(self.db, self.deploy, Ports(guard, self.installation, Identities()),
                                      clock=self.clock)
                    released = self.contend(0), self.contend(1), list(lease.descriptors), lease.acquisition
                if exits:
                    exits[0].join(10)
                    self.assertEqual((exits[1:], exits[0].is_alive()), ([None], False), "the exit then completed")
                self.assertEqual(revoked, [(False, False, False)], "asked inside the check, the locks still held")
                self.assertIn(result, (False, Outcome.DENIED))
                self.assertEqual((ran, self.journal(), self.installation.applied, self.step() if path == "apply"
                                  else None), ([], before, [], None), "no callback, journal write, effect or receipt")
                self.assertEqual(released, (True, True, [], None), "the locks freed once the section unwound")

    def test_an_exit_after_admission_still_settles_the_admitted_effect(self):
        """The effect has written its receipt when the exit is asked for, from this thread or another: the admitted
        section alone keeps its authority, so it observes, retains and settles that receipt in the journal under the
        still-held locks, and nothing else is given a section, claim or token."""
        for by in ("this thread", "another thread"):
            with self.subTest(by=by):
                self.setUp()
                exits = []

                def ask(lease):
                    if by == "this thread":
                        lease.__exit__()  # Returns at once: the release waits for the pin.
                    else:
                        exits.append(self.exit_elsewhere(lease, exits))
                with reapplier.Lease(self.spawn) as lease:
                    outcome, asked, settled, released, refused = self.exiting(lease, ask, changed=False)
                    for exiting in exits[:1]:
                        exiting.join(10)
                    self.assertIs(outcome, Outcome.MIGRATING)
                    self.assertEqual(asked, [(False, False, False)], "asked after the effect, the locks still held")
                    self.assertEqual(self.inside, [(False, None, True, [None])],
                                     "no nested section, new claim or other thread; the section keeps its own token")
                    self.assertEqual(settled, [(DeployState.MIGRATING, False, False)], "both contenders denied")
                    self.assertEqual(len(self.installation.applied), 1, "exactly one effect")
                    self.assertEqual(self.step(), ("done", self.installation.applied[0]), "its exact receipt")
                    self.assertEqual(self.state(), "migrating")
                    self.assertEqual((released, refused), ((True, True, [], None), False), "then released, for good")
                    self.assertEqual(exits[1:], [None] if exits else [])

    def test_an_interrupted_settlement_after_the_exit_is_settled_next_without_a_replayed_effect(self):
        with reapplier.Lease(self.spawn) as lease:
            outcome, asked, settled, released, _ = self.exiting(lease, lambda lease: lease.__exit__(), changed=False,
                                                                interrupt=True)
            self.assertIs(outcome, Crash, "stopped at the move to migrating")
            self.assertEqual(released[:3], (True, True, []), "the locks freed as the section unwound")
        applied = list(self.installation.applied)
        self.assertEqual((len(applied), self.step(), self.state()), (1, ("done", applied[0]), "applying"),
                         "the receipt is in the journal; the deploy is not yet migrating")
        self.installation.during = None
        self.assertIs(self.tick(), Outcome.MIGRATING, "the next owner settles it")
        self.assertEqual(self.installation.applied, applied, "never applied again")
        self.tick()
        self.assertEqual(self.installation.applied, applied, "nor by any later tick")

    def test_a_cleanup_failure_after_settlement_keeps_the_outcome_and_reports_it(self):
        def failing_pause():
            self.pause.leaving = lambda: 1 / 0

        def failing_release():
            transition = deploys.transition

            def closing(db, deploy_id, state, **fields):
                result = transition(db, deploy_id, state, **fields)
                if state is DeployState.MIGRATING:  # Committed: then the exit, and a close that will fail.
                    self.guard_lease.__exit__()
                    os.close(self.guard_lease.descriptors[0])
                return result
            return patch.object(deploys, "transition", closing)
        for steps in (("pause",), ("release",), ("pause", "release")):
            with self.subTest(steps=steps):
                self.setUp()
                if "pause" in steps:
                    failing_pause()
                with (failing_release() if "release" in steps else nullcontext()), \
                        reapplier.Lease(self.spawn) as lease:
                    self.guard_lease = lease
                    with guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                     db=self.db) as guard:
                        self.guard = guard
                        outcome = tick(self.db, self.deploy, Ports(guard, self.installation, Identities()),
                                       clock=self.clock)
                    self.assertIs(outcome, Outcome.MIGRATING, "the committed outcome is not masked")
                    self.assertEqual(guard.cleanups, [guards.Cleanup(step, error) for step, error in
                                                      (("pause", "ZeroDivisionError"), ("release", "OSError"))
                                                      if step in steps], "a sanitised diagnostic per failure")
                    self.assertEqual((self.step(), len(self.installation.applied)),
                                     (("done", self.installation.applied[0]), 1))
                self.assertEqual((self.contend(0), self.contend(1)), (True, True))

    def test_a_cleanup_failure_never_promotes_unfinished_work(self):
        with self.held() as guard:
            token = guard.lease()
            for work, context in ((lambda: False, None), (lambda: True, None), (lambda: 1 / 0, ZeroDivisionError)):
                with self.subTest(work=work):
                    self.pause.leaving = lambda: [][0]  # The hold's exit fails: raised, never an outcome.
                    with self.assertRaises(IndexError) as caught:
                        guard.guarded(token, GENERATION, work)
                    self.assertIs(type(caught.exception.__context__) if context else None, context,
                                  "work's own failure is kept, chained, not suppressed")
            self.assertEqual(guard.cleanups, [], "nothing established, so nothing reported as settled")
            self.assertEqual(guard.lease(), token, "and the guard itself is not ended by it")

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
                with reapplier.Lease(self.spawn) as after:
                    self.assertIs(after.lock, reapplier.LockState.FREE, "a new lease is granted once it has")

    def test_a_lease_is_single_use_and_one_failed_close_still_closes_the_rest(self):
        spawn = MagicMock(side_effect=self.spawn)
        lease = reapplier.Lease(spawn)
        with lease:
            grant = lease.acquisition
            self.assertIs(lease.lock, reapplier.LockState.FREE)
        for _ in range(2):
            with self.assertRaises(reapplier.LeaseBusy):
                lease.__enter__()  # After its block: one attempt per lease.
        self.assertEqual((spawn.call_count, lease.lock, lease.acquisition, list(lease.descriptors)),
                         (1, reapplier.LockState.FREE, None, []), "no second broker; its own answer kept")
        self.assertIsNotNone(grant)
        early = reapplier.Lease(spawn)
        early.__exit__()  # Closed before it was ever entered.
        with self.assertRaises(reapplier.LeaseBusy):
            early.__enter__()
        self.assertEqual((spawn.call_count, early.lock), (1, reapplier.LockState.UNKNOWN))
        failing = reapplier.Lease(MagicMock(side_effect=OSError(5, "Input/output error")))
        with failing, guards.held(failing, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                  db=self.db) as guard:
            self.assertEqual((failing.lock, failing.why, failing.acquisition, guard.lease()),
                             (reapplier.LockState.UNKNOWN, f"{reapplier.LEASE_UNAVAILABLE}: Input/output error",
                              None, None))
        closing = reapplier.Lease(self.spawn).__enter__()
        os.close(closing.descriptors[0])  # Closed behind the lease's back: its own close of it fails.
        with self.assertRaises(OSError):
            closing.__exit__()
        self.assertEqual((list(closing.descriptors), closing.acquisition, self.contend(1)), ([], None, True))

    def slots(self):
        """Two descriptor numbers the fixture owns, each holding a private placeholder file until a lease's
        description is moved onto it (onto), so a test can rely on the numbers without relying on the allocator."""
        placeholder = self.root / "slot.placeholder"
        placeholder.touch()
        found = os.stat(placeholder)
        self.placeholder, self.mark = placeholder, (found.st_dev, found.st_ino)
        slots = tuple(os.open(placeholder, os.O_RDONLY | os.O_CLOEXEC) for _ in range(2))
        self.addCleanup(lambda: [os.close(slot) for slot in slots if self.slot(slot) == "placeholder"])
        return slots

    def slot(self, descriptor):
        try:
            found = os.fstat(descriptor)
        except OSError:
            return "closed"
        return "placeholder" if (found.st_dev, found.st_ino) == self.mark else "other"

    def reserve(self, slots):
        """Hold each slot again with the placeholder once a lease has closed it, before any other descriptor can be
        given its number. A slot that is anyone else's is never touched."""
        for slot in slots:
            state = self.slot(slot)
            self.assertIn(state, ("closed", "placeholder"), "the slot is not the fixture's to reuse")
            if state == "closed":
                opened = os.open(self.placeholder, os.O_RDONLY | os.O_CLOEXEC)
                if opened != slot:
                    os.dup2(opened, slot, inheritable=False)  # Onto a closed number only.
                    os.close(opened)

    def onto(self, lease, slots):
        """Move a just-granted lease's two locked descriptions, as the broker sent them, onto the fixture's slots
        before any guard reads it: dup2 shares the open file description and so its lock, and the received
        number is then closed, so no other alias holds the lock."""
        with lease._lifecycle:
            received = tuple(lease.descriptors)
            self.assertEqual([self.slot(slot) for slot in slots], ["placeholder", "placeholder"])
            self.assertFalse(set(received) & set(slots))
            for index, (descriptor, slot) in enumerate(zip(received, slots)):
                os.dup2(descriptor, slot, inheritable=False)
                os.close(descriptor)
                lease.descriptors[index] = slot
        self.assertEqual((self.contend(0), self.contend(1)), (False, False), "the moved descriptions still lock")

    def guard_over(self, lease):
        return guards.InstallationGuard(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                                        db=self.db)

    def test_a_cancelled_enter_that_then_fails_never_touches_a_later_lease(self):
        old, later = reapplier.Lease(None), []

        def cancelled(args, **kwargs):
            self.spawn(args, **kwargs)  # The broker has sent the locked descriptors to the old lease.
            old.__exit__()  # Its exit arrives before they are published.
            holder = MagicMock()

            def reaping(timeout):  # By now the old attempt has closed what it received: a later lease takes the locks.
                later.append(reapplier.Lease(self.spawn).__enter__())
                raise RuntimeError("the old broker could not be reaped")
            holder.wait.side_effect = reaping
            return holder
        old.spawn = cancelled
        with self.assertRaises(RuntimeError):
            old.__enter__()  # Fails after the cancellation, and its cleanup runs.
        [new] = later
        self.addCleanup(new.__exit__)
        self.assertEqual((old.lock, old.why, old.acquisition, list(old.descriptors), old.released),
                         (reapplier.LockState.UNKNOWN, f"{reapplier.LEASE_UNAVAILABLE}: released while being acquired",
                          None, [], False), "the old attempt's own answer: never FREE, never reaped")
        self.assertIsNone(self.guard_over(old).lease())
        with self.assertRaises(reapplier.LeaseBusy):
            old.__enter__()
        self.assertEqual((new.lock, new.released, len(new.descriptors)), (reapplier.LockState.FREE, True, 2))
        self.assertTrue(new.current(new.acquisition), "the later lease's grant is untouched")
        self.assertEqual((self.contend(0), self.contend(1)), (False, False), "and holds the locks")
        guard = self.guard_over(new)
        self.assertIsNotNone(guard.lease())
        new.__exit__()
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
        with self.assertRaises(reapplier.LeaseBusy):
            lease.__enter__()
        with reapplier.Lease(self.spawn) as later:
            self.assertIs(later.lock, reapplier.LockState.FREE, "a new lease is granted afterwards")

    def test_an_acquire_overlapping_another_or_a_held_grant_is_refused_leaving_it_untouched(self):
        lease, overlapping = reapplier.Lease(self.spawn), []

        def overlapped(args, **kwargs):
            holder = self.spawn(args, **kwargs)
            with self.assertRaises(reapplier.LeaseBusy):
                lease.acquire()  # A second acquire of the same lease while it is being acquired.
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
            lease.__exit__()  # Closed early, inside its block.
            with self.assertRaises(reapplier.LeaseBusy):
                lease.__enter__()
            self.assertEqual((lease.acquisition, guard.lease(), self.contend(0), self.contend(1)),
                             (None, None, True, True))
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
        slots, grants = self.slots(), []
        for _ in range(2):  # Two leases in turn, each leaving its guard unclosed, as if leaked.
            with reapplier.Lease(self.spawn) as lease:
                self.onto(lease, slots)
                grants.append((lease.acquisition, self.guard_over(lease)))
                self.assertIsNotNone(grants[-1][1].lease(), "live on its own lease")
            self.assertEqual((self.contend(0), self.contend(1)), (True, True), "no alias kept a lock")
            self.reserve(slots)
        with reapplier.Lease(self.spawn) as lease:
            self.onto(lease, slots)
            guard = self.guard_over(lease)
            self.assertEqual(tuple(lease.descriptors), slots, "the same descriptor numbers")
            self.assertEqual([guards.identity(slot) for slot in slots],
                             [(found.st_dev, found.st_ino) for found in map(os.stat, self.locks)], "and files")
            self.assertEqual(len({id(acquisition) for acquisition in (lease.acquisition, *dict(grants))}), 3,
                             "three distinct grants")
            self.assertEqual([earlier.lease() for _, earlier in grants], [None, None],
                             "an earlier lease's guard never serves a later one")
            self.assertIsNotNone(guard.lease())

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


class Closing(GuardFixture):
    """close() belongs to the guard's owner, and inside admitted work waits for the work to settle."""

    def elsewhere(self, call):
        """call() on another thread, waited for: what it raised, if anything."""
        raised = []

        def run():
            try:
                call()
            except Exception as error:  # noqa: BLE001 - recorded for the assertion
                raised.append(error)
        other = threading.Thread(target=run)
        other.start()
        other.join(10)
        return raised

    def test_a_close_from_another_thread_just_before_admission_is_refused_and_changes_nothing(self):
        with self.held() as guard:
            token, ran, admitted, seen = guard.lease(), [], reapplier.Lease.admitted, []

            def at_admission(lease, acquisition):  # The gap after the last ready() check, before admission.
                seen.append(self.elsewhere(guard.close))
                return admitted(lease, acquisition)
            with patch.object(reapplier.Lease, "admitted", at_admission):
                self.assertTrue(guard.guarded(token, None, lambda: ran.append(guard.lease()) or True))
            self.assertEqual([type(error) for error in seen[0]], [RuntimeError])
            self.assertEqual(ran, [token], "the section ran as if close() had never been called")
            self.assertEqual(guard.lease(), token)

    def test_a_close_from_another_thread_during_work_is_refused_and_the_receipt_settles(self):
        seen = []
        self.installation.during = lambda: seen.append(self.elsewhere(self.guard.close))
        self.assertIs(self.tick(), Outcome.MIGRATING)
        self.assertEqual([type(error) for error in seen[0]], [RuntimeError])
        self.assertEqual((self.step(), self.state()), (("done", self.installation.applied[0]), "migrating"))

    def test_an_owner_close_before_admission_runs_nothing(self):
        before = self.journal()
        self.pause.entering = lambda: self.guard.close()  # Inside the pause hold, on the owner's thread.
        self.assertIs(self.tick(), Outcome.DENIED)
        self.assertEqual((self.journal(), self.installation.applied, self.step()), (before, [], None),
                         "no work, effect or receipt")

    def test_an_owner_close_inside_work_waits_for_the_section_to_settle_with_both_locks_held(self):
        seen, settled, transition = [], [], deploys.transition

        def close():
            self.guard.close()
            seen.append((self.guard.lease() is not None, self.contend(0), self.contend(1)))
        self.installation.during = close

        def settling(db, deploy_id, state, **fields):
            settled.append((state, self.guard.lease() is not None, self.contend(0), self.contend(1)))
            return transition(db, deploy_id, state, **fields)
        with patch.object(deploys, "transition", settling), self.held() as guard:
            token = guard.lease()
            outcome = tick(self.db, self.deploy, Ports(guard, self.installation, Identities()), clock=self.clock)
            after = guard.lease(), guard.guarded(token, None, lambda: True), self.contend(0), self.contend(1)
        self.assertIs(outcome, Outcome.MIGRATING)
        self.assertEqual(seen, [(True, False, False)], "still served, both locks held")
        self.assertEqual(settled, [(DeployState.MIGRATING, True, False, False)], "through settlement")
        self.assertEqual((self.step(), len(self.installation.applied)), (("done", self.installation.applied[0]), 1))
        self.assertEqual(after, (None, False, False, False), "ended once settled: no second section")
        self.assertEqual((self.contend(0), self.contend(1)), (True, True), "released with the lease")

    def closing_at_admission(self, when, refusal=None):
        """Lease.admitted patched to close the guard on the owner's thread, as a signal handler between bytecodes
        could, just before (or after) the real admission. With refusal "exit" the lease then exits, so admits
        nothing; with "refused" admission is simply refused, the lease still current."""
        admitted, seen = reapplier.Lease.admitted, []

        def at_admission(lease, acquisition):
            if when == "before" and not seen:
                seen.append(self.guard.close())
                if refusal == "exit":
                    lease.__exit__()  # Returns at once: the section's pin releases the locks as it unwinds.
                elif refusal == "refused":
                    return False
            answer = admitted(lease, acquisition)
            if when == "after" and not seen:
                seen.append(self.guard.close())
            return answer
        return patch.object(reapplier.Lease, "admitted", at_admission)

    def test_an_owner_close_just_before_or_after_admission_either_runs_nothing_or_settles(self):
        for when in ("before", "after"):
            with self.subTest(when=when, how="guarded"):
                self.setUp()
                with self.held() as guard:
                    token, ran = guard.lease(), []
                    with self.closing_at_admission(when):
                        result = guard.guarded(token, GENERATION, lambda: ran.append(guard.lease()) or True)
                    self.assertIn((result, ran), ((True, [token]), (False, [])), "never work on a closed guard")
                    self.assertIsNone(guard.lease(), "and ended afterwards")
            with self.subTest(when=when, how="tick"):
                self.setUp()
                with self.closing_at_admission(when), self.held() as guard:
                    outcome = tick(self.db, self.deploy, Ports(guard, self.installation, Identities()),
                                   clock=self.clock)
                    ended = guard.lease()
                self.assertIs(outcome, Outcome.MIGRATING)
                self.assertEqual((self.step(), len(self.installation.applied), ended),
                                 (("done", self.installation.applied[0]), 1, None), "settled, then ended")

    def test_a_close_deferred_at_admission_still_ends_the_guard_when_admission_is_refused(self):
        for refusal in ("exit", "refused"):
            with self.subTest(refusal=refusal):
                self.setUp()
                before = self.journal()
                with self.closing_at_admission("before", refusal), self.held() as guard:
                    token, ran = guard.lease(), []
                    self.assertFalse(guard.guarded(token, GENERATION, lambda: ran.append(1)))
                    self.assertEqual((ran, guard.lease(), guard._active), ([], None, None), "nothing ran; ended")
                self.assertEqual((self.journal(), self.installation.applied), (before, []))
                self.assertEqual((self.contend(0), self.contend(1)), (True, True))

    def test_close_is_idempotent_and_held_ends_the_guard_when_its_body_raises(self):
        with self.held() as guard:
            guard.close()
            guard.close()
            self.assertIsNone(guard.lease())
        for raised in (ValueError("body"), Crash()):
            with self.subTest(raised=type(raised).__name__):
                with self.assertRaises(type(raised)) as caught, self.held() as guard:
                    self.assertIsNotNone(guard.lease())
                    raise raised
                self.assertIs(caught.exception, raised, "the body's own exception")
                self.assertIsNone(guard.lease())


if __name__ == "__main__":
    unittest.main()
