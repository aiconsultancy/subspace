#!/usr/bin/env python3
"""How the deployment guard closes (engineer_deploy_guard.InstallationGuard.close and held), over the guard tests'
real lease fixture: owner only, a permanent flag, deferred while a section runs, with the closed check just after
the lease's admission as the boundary."""

from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_guard_test import (  # noqa: E402
    GENERATION, Crash, GuardFixture, Identities, Outcome, Ports, deploys, guards, reapplier, tick)
from engineer_deploy_model import DeployState  # noqa: E402

GUARD, LEASE = guards.__file__, reapplier.__file__
SOURCE = Path(GUARD).read_text().splitlines()
# The first line after the boundary (the closed check just after admission): a close from here on is during work.
AFTER_BOUNDARY = next(number for number, line in enumerate(SOURCE, 1)
                      if "self._active = section = _Section(" in line)
ADMISSION = next(number for number, line in enumerate(SOURCE, 1) if "self._lease.admitted(acquisition)" in line)


class Closing(GuardFixture):
    def elsewhere(self, call):
        """call() on another thread, waited for: what it returned or raised."""
        seen = []

        def run():
            try:
                seen.append(("returned", call()))
            except BaseException as error:  # noqa: BLE001 - recorded for the assertion
                seen.append(("raised", error))
        other = threading.Thread(target=run)
        other.start()
        other.join(10)
        self.assertFalse(other.is_alive())
        return seen[0]

    def free(self):
        """Whether both locks can be taken now: flock on a fresh open file description conflicts even in-process."""
        for path in self.locks:
            with open(path, "a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return False
        return True

    @contextmanager
    def guarded_lease(self):
        """A real lease and its guard: the lease exits after held(), so the guard's own end can be checked."""
        with reapplier.Lease(self.spawn) as lease:
            with guards.held(lease, self.locks, pause=self.pause, store=self.store, handoff=self.handoff,
                             db=self.db) as guard:
                self.guard = guard
                yield lease, guard

    # Owner only.

    def test_another_thread_cannot_close_it_before_admission_or_during_work(self):
        with self.held() as guard:
            token, ran, admitted, seen = guard.lease(), [], reapplier.Lease.admitted, []

            def at_admission(lease, acquisition):
                seen.append(self.elsewhere(guard.close))
                return admitted(lease, acquisition)
            with patch.object(reapplier.Lease, "admitted", at_admission):
                self.assertTrue(guard.guarded(token, None, lambda: ran.append(guard.lease()) or True))
            self.assertEqual(([kind for kind, _ in seen], type(seen[0][1]), ran, guard.lease()),
                             (["raised"], RuntimeError, [token], token), "refused, as if never called")
        refused = []
        self.installation.during = lambda: refused.append(self.elsewhere(self.guard.close))
        self.assertIs(self.tick(), Outcome.MIGRATING)
        self.assertEqual((refused[0][0], type(refused[0][1])), ("raised", RuntimeError))
        self.assertEqual(self.step(), ("done", self.installation.applied[0]))

    def test_a_thread_that_reuses_the_owners_thread_id_is_not_the_owner(self):
        class OwnersIdent:
            """The guard module's own threading: all real but get_ident, which gives every thread the owner's ID.
            Only the guard sees it, so the real thread below starts and registers as usual."""
            def __init__(self, ident):
                self.ident = ident

            def get_ident(self):
                return self.ident

            def __getattr__(self, name):
                return getattr(threading, name)
        with self.held() as guard:
            with patch.object(guards, "threading", OwnersIdent(threading.get_ident())):
                seen = self.elsewhere(lambda: (guard.lease(), self.raises(guard.close)))
            self.assertEqual(seen, ("returned", (None, RuntimeError)))
            self.assertIsNotNone(guard.lease())

    def raises(self, call):
        try:
            call()
        except Exception as error:  # noqa: BLE001 - its type is the answer
            return type(error)
        return None

    # The boundary.

    def closing_at_admission(self, when, refusal=None):
        """Lease.admitted patched to close the guard on the owner's thread, as a signal handler could, just before
        or just after the real admission; with refusal "exit" the lease exits first, with "refused" admission is
        simply refused."""
        admitted, seen = reapplier.Lease.admitted, []

        def at_admission(lease, acquisition):
            if when == "before" and not seen:
                seen.append(self.guard.close())
                if refusal == "exit":
                    lease.__exit__()
                elif refusal == "refused":
                    return False
            answer = admitted(lease, acquisition)
            if when == "after" and not seen:
                seen.append(self.guard.close())
            return answer
        return patch.object(reapplier.Lease, "admitted", at_admission)

    def test_a_close_just_before_or_after_admission_runs_nothing(self):
        for when in ("before", "after"):
            with self.subTest(when=when, how="guarded"):
                self.setUp()
                with self.held() as guard:
                    token, ran = guard.lease(), []
                    with self.closing_at_admission(when):
                        self.assertFalse(guard.guarded(token, GENERATION, lambda: ran.append(1)))
                    self.assertEqual((ran, guard.lease()), ([], None))
            with self.subTest(when=when, how="tick"):
                self.setUp()
                before = self.journal()
                with self.closing_at_admission(when), self.held() as guard:
                    outcome = tick(self.db, self.deploy, Ports(guard, self.installation, Identities()),
                                   clock=self.clock)
                self.assertIs(outcome, Outcome.DENIED)
                self.assertEqual((self.journal(), self.installation.applied, self.step()), (before, [], None),
                                 "no work, effect or receipt")

    def test_a_close_with_a_refused_admission_ends_the_guard(self):
        for refusal in ("exit", "refused"):
            with self.subTest(refusal=refusal):
                self.setUp()
                with self.closing_at_admission("before", refusal), self.guarded_lease() as (lease, guard):
                    token, ran = guard.lease(), []
                    self.assertFalse(guard.guarded(token, GENERATION, lambda: ran.append(1)))
                    self.assertEqual((ran, guard.lease()), ([], None))
                self.assertTrue(self.free())

    def test_the_section_is_reachable_only_once_admitted(self):
        with self.held() as guard:
            token, admitted, seen = guard.lease(), reapplier.Lease.admitted, []

            def at_admission(lease, acquisition):
                seen.append(self.raises(guard.section))
                return admitted(lease, acquisition)
            with patch.object(reapplier.Lease, "admitted", at_admission):
                self.assertIs(guard.guarded(token, None, lambda: guard.section().lease), token)
            self.assertEqual(seen, [RuntimeError], "not before admission")

    def sweep(self, generation):
        """close() on the owner's thread at the k-th line run in the guard and lease code on guarded()'s path, for
        every k: (points, runs where work ran)."""
        k, started = 0, 0
        while True:
            k += 1
            count, fired, after, ran = 0, [], [], []
            with self.guarded_lease() as (lease, guard):
                token = guard.lease()

                def local(frame, event, arg):
                    nonlocal count
                    if event == "line":
                        count += 1
                        if frame.f_code.co_filename == GUARD and frame.f_lineno == AFTER_BOUNDARY and not after:
                            after.append(count)
                        if count == k:
                            guard.close()  # Tracing is suspended while this runs, as for a signal handler.
                            fired.append(count)
                    return local

                def tracer(frame, event, arg):
                    return local if frame.f_code.co_filename in (GUARD, LEASE) else None

                def work():
                    ran.append(guard.lease())
                    return Outcome.MIGRATING
                sys.settrace(tracer)
                try:
                    result = guard.guarded(token, generation, work)
                finally:
                    sys.settrace(None)
                if not fired:
                    self.assertEqual((result, ran), (Outcome.MIGRATING, [token]), "unclosed, it runs")
                    guard.close()
                ended = guard.lease()
            if not fired:
                return k - 1, started
            with self.subTest(generation=generation, point=k):
                before_boundary = not after or fired[0] < after[0]
                if ran:
                    started += 1
                    self.assertFalse(before_boundary, "never runs after a close before the boundary")
                    self.assertEqual((ran, result), ([token], Outcome.MIGRATING), "a valid token; it settles")
                else:
                    self.assertTrue(before_boundary, "a close after the boundary lets the work run")
                    self.assertIs(result, False)
                self.assertIsNone(ended, "ended")
                self.assertTrue(self.free(), "the locks are free")

    def test_a_close_at_every_point_on_the_path_runs_nothing_before_the_boundary_and_settles_after_it(self):
        for generation in (None, GENERATION):
            points, started = self.sweep(generation)
            self.assertGreater(points, 50)
            self.assertGreater(started, 0)

    def test_both_paths_check_readiness_again_immediately_before_admission(self):
        """The lock path replaced, or a transaction opened, just as the admission line is reached: only the
        readiness check on that line can see it, on the recovery path as on apply."""
        def replace_lock():
            moved = self.locks[1].with_name("moved.lock")
            self.locks[1].rename(moved)
            self.locks[1].touch()  # The path now names a file nobody holds.

        def open_transaction():
            self.db.execute("INSERT INTO status (key, value) VALUES ('x', '1')")
        for generation in (None, GENERATION):
            for change in (replace_lock, open_transaction):
                with self.subTest(generation=generation, change=change.__name__):
                    self.setUp()
                    with self.guarded_lease() as (lease, guard):
                        token, ran, changed = guard.lease(), [], []

                        def local(frame, event, arg):
                            if (event == "line" and frame.f_code.co_filename == GUARD
                                    and frame.f_lineno == ADMISSION and not changed):
                                changed.append(change())
                            return local
                        sys.settrace(lambda frame, event, arg: local if frame.f_code.co_filename == GUARD else None)
                        try:
                            result = guard.guarded(token, generation, lambda: ran.append(1))
                        finally:
                            sys.settrace(None)
                        self.db.rollback()
                        self.assertEqual((len(changed), result, ran), (1, False, []), "refused at admission")

    # During work and cleanup.

    def test_a_close_inside_work_waits_for_the_section_to_settle_with_both_locks_held(self):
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
            after = guard.lease(), guard.guarded(token, None, lambda: True)
        self.assertIs(outcome, Outcome.MIGRATING)
        self.assertEqual(seen, [(True, False, False)], "still served, both locks held")
        self.assertEqual(settled, [(DeployState.MIGRATING, True, False, False)], "through settlement")
        self.assertEqual((self.step(), len(self.installation.applied)), (("done", self.installation.applied[0]), 1))
        self.assertEqual(after, (None, False), "ended once settled: no second section")
        self.assertTrue(self.free())

    def test_a_close_during_each_cleanup_step_waits_for_the_steps_after_it(self):
        pinned = reapplier.Lease.pinned

        @contextmanager
        def pin_closing(lease, acquisition):
            with pinned(lease, acquisition) as answer:
                yield answer
            seen.append(("pin", self.guard.close(), self.guard.lease() is not None))

        @contextmanager
        def resource(key):
            yield key
            seen.append(("resource", self.guard.close(), self.guard.lease() is not None))

        def pause_closing():
            seen.append(("pause", self.guard.close(), self.guard.lease() is not None))
        for step in ("resource", "pause", "pin"):
            with self.subTest(step=step):
                self.setUp()
                seen = []
                self.pause.leaving = pause_closing if step == "pause" else None
                with patch.object(reapplier.Lease, "pinned", pin_closing if step == "pin" else pinned), \
                        self.guarded_lease() as (lease, guard):
                    token = guard.lease()
                    work = (lambda: guard.section().retain(resource, "point") and Outcome.MIGRATING) \
                        if step == "resource" else (lambda: Outcome.MIGRATING)
                    self.assertIs(guard.guarded(token, GENERATION, work), Outcome.MIGRATING)
                    self.assertEqual((seen, guard.lease(), guard.guarded(token, None, lambda: True)),
                                     ([(step, None, True)], None, False), "kept until released, then ended")
                self.assertTrue(self.free())

    def test_a_handler_calling_guarded_after_a_close_runs_nothing(self):
        with self.guarded_lease() as (lease, guard):
            token, later, ended = guard.lease(), [], []

            class Releasing:  # The section lock, with a handler that runs the moment it is released.
                def __init__(self, lock):
                    self.lock = lock

                def __getattr__(self, name):
                    return getattr(self.lock, name)

                def release(self):
                    ended.append(guard._token is None)  # Ended before the lock opens, not just refused.
                    self.lock.release()
                    later.append(guard.guarded(token, None, lambda: later.append("ran")))
            guard._section = Releasing(guard._section)

            def work():
                guard.close()
                later.append(guard.guarded(token, None, lambda: later.append("nested")))  # Inside: refused too.
                return Outcome.MIGRATING
            self.assertIs(guard.guarded(token, None, work), Outcome.MIGRATING)
            self.assertEqual((later, ended), ([False, False], [True]), "neither runs")
            self.assertFalse(guard.guarded(token, None, lambda: later.append("after")))
        self.assertTrue(self.free())

    def test_work_or_cleanup_that_raises_with_a_close_waiting(self):
        def closing(answer):
            def work():
                self.guard.close()
                if isinstance(answer, BaseException):
                    raise answer
                return answer
            return work
        for name, answer, leaving, expected in (
                ("work raises", ValueError("work"), None, ValueError),
                ("work crashes", Crash(), None, Crash),
                ("cleanup raises after an outcome", Outcome.MIGRATING, lambda: 1 / 0, Outcome.MIGRATING),
                ("cleanup raises before one", True, lambda: 1 / 0, ZeroDivisionError)):
            with self.subTest(case=name):
                self.setUp()
                self.pause.leaving = leaving
                with self.guarded_lease() as (lease, guard):
                    token = guard.lease()
                    if isinstance(expected, type):
                        with self.assertRaises(expected):
                            guard.guarded(token, GENERATION, closing(answer))
                    else:
                        self.assertIs(guard.guarded(token, GENERATION, closing(answer)), expected)
                        self.assertEqual([step for step, _ in guard.cleanups], ["pause"])
                    self.assertIsNone(guard.lease(), "ended")
                self.assertTrue(self.free())

    # Ending it.

    def test_close_is_idempotent_and_held_ends_the_guard_and_keeps_the_bodys_exception(self):
        with self.guarded_lease() as (lease, guard):
            guard.close()
            guard.close()
            self.assertIsNone(guard.lease())
        for raised in (ValueError("body"), Crash()):
            with self.subTest(raised=type(raised).__name__):
                with reapplier.Lease(self.spawn) as lease:
                    with self.assertRaises(type(raised)) as caught:
                        with guards.held(lease, self.locks, pause=self.pause, store=self.store,
                                         handoff=self.handoff, db=self.db) as guard:
                            raise raised
                    self.assertIs(caught.exception, raised)
                    self.assertIsNone(guard.lease(), "ended by held() itself, before the lease exits")

    def test_held_left_on_another_thread_keeps_the_bodys_exception_and_ends_the_guard(self):
        for raised in (None, ValueError("body")):
            with self.subTest(raised=raised):
                with reapplier.Lease(self.spawn) as lease:
                    context = guards.held(lease, self.locks, pause=self.pause, store=self.store,
                                          handoff=self.handoff, db=self.db)
                    guard = context.__enter__()
                    token = guard.lease()
                    exited = self.elsewhere(lambda: context.__exit__(type(raised), raised, None)
                                            if raised else context.__exit__(None, None, None))
                    self.assertEqual(exited, ("returned", False), "no error of its own over the body's")
                    self.assertEqual((guard.lease(), guard.guarded(token, None, lambda: True)), (None, False))


if __name__ == "__main__":
    unittest.main()
