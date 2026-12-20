#!/usr/bin/env python3
"""Exercise local admission without using any deployed service or real operator."""

from contextlib import closing, redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import os
import socket
import sqlite3
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_journal  # noqa: E402
import engineer_jobs as jobs  # noqa: E402
import engineer_requests as requests  # noqa: E402
from engineer_launcher import ModelResult, attempt_path, write_receipt  # noqa: E402
from engineer_model import PROXY_CHECK, ModelStatus  # noqa: E402


REQUEST_ID = "00000000-0000-4000-8000-000000000001"
OPERATOR = 45678
OUTSIDER = 45679


def submission(**overrides):
    return {"op": "request", "requestID": REQUEST_ID, "text": "Why is example-captain offline?", **overrides}


class Fixture(unittest.TestCase):
    """A prepared journal and a socket path in a temporary directory."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.database = self.path / "engineer.sqlite3"
        self.socket = self.path / "request.sock"
        with closing(engineer_journal.connect(self.database)) as db:
            engineer_journal.prepare(db)

    def handle(self, body, uid=OPERATOR, raw=None):
        conn = Mock()
        conn.getsockopt.return_value = requests.PEERCRED.pack(1234, uid, 789)
        conn.recv.return_value = raw if raw is not None else json.dumps(body).encode() + b"\n"
        with closing(engineer_journal.connect(self.database)) as db:
            requests.handle(conn, engineer_journal.Journal(db), {0, OPERATOR})
        sent = [json.loads(call.args[0]) for call in conn.sendall.call_args_list]
        conn.getsockopt.assert_called_once_with(socket.SOL_SOCKET, socket.SO_PEERCRED, requests.PEERCRED.size)
        return conn, sent

    def rows(self, sql):
        with closing(sqlite3.connect(self.database)) as db:
            return db.execute(sql).fetchall()

    def start_server(self):
        stop = requests.Stop()
        server = threading.Thread(target=requests.serve, args=(self.database, {os.geteuid()}, self.socket, stop),
                                  daemon=True)
        server.start()
        self.addCleanup(server.join, 4)
        self.addCleanup(stop.set)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and server.is_alive():
            try:
                if requests.exchange({"op": "status", "id": 1}, path=self.socket):
                    return stop, server
            except OSError:
                time.sleep(.01)
        self.fail("Fixture socket did not start")

    def intake(self):
        return engineer_journal.Journal.summary_at(self.database)["localIntake"]



class RequestsTest(Fixture):
    def test_operator_admitted_and_claimed_identity_ignored(self):
        conn, sent = self.handle(submission(uid=0, identity="example-admin", target="example.service"))
        self.assertEqual(sent, [{"ready": True}, {"id": 1}])
        self.assertEqual([call[0] for call in conn.method_calls if call[0] in {"getsockopt", "recv"}],
                         ["getsockopt", "recv"])
        self.assertEqual(self.rows("SELECT kind, caller, key, target, request, state FROM model_jobs"),
                         [("request", f"local:{OPERATOR}", REQUEST_ID, None, submission()["text"], "queued")])

    def test_unauthorised_peer_is_refused_before_body_read(self):
        conn, sent = self.handle(submission(uid=0), OUTSIDER)
        conn.recv.assert_not_called()
        self.assertEqual(sent, [{"error": "Not authorised"}])
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])

    def test_one_validation_rule_refuses_bad_text_ids_and_numbers(self):
        conn, sent = self.handle(None, raw=b"x" * (requests.MAX_FRAME + 1))
        conn.recv.assert_called_once_with(requests.MAX_FRAME + 1)
        self.assertEqual(sent[-1], {"error": "Invalid request or oversized body"})
        limit = engineer_journal.REQUEST_TEXT_LIMIT
        for body in (submission(text="å" * (limit // 2 + 1)), submission(text="   "), submission(text="nul\0"),
                     submission(text=5), submission(requestID="not-a-uuid"), submission(requestID=7),
                     {"op": "status", "id": True}, {"op": "status", "id": "1"}, {"op": "status", "id": 0},
                     {"op": "status", "id": 2**63},
                     {"op": "delete"}):
            with self.subTest(body=body):
                _, sent = self.handle(body)
                self.assertEqual(sent[-1], {"error": "Invalid request or oversized body"})
        # A lone surrogate is not UTF-8 text, whether it arrives escaped in JSON or from an undecodable argv.
        escaped = json.dumps(submission(text="lone \ud800 surrogate")).encode() + b"\n"
        self.assertIn(b"\\ud800", escaped)
        _, sent = self.handle(None, raw=escaped)
        self.assertEqual(sent[-1], {"error": "Invalid request or oversized body"})
        self.assertFalse(engineer_journal.valid_request("bad \udcff byte"))
        self.assertTrue(engineer_journal.valid_request("å" * (limit // 2)))
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])
        # Every spelling uuid reads is one request ID.
        self.assertEqual(engineer_journal.canonical_request_id("{" + REQUEST_ID.upper() + "}"), REQUEST_ID)
        self.assertTrue(engineer_journal.valid_request_number(2**63 - 1))
        for number in (2**63, 0, True, "1", 1.0):
            self.assertFalse(engineer_journal.valid_request_number(number))

    def test_duplicate_returns_same_id_and_reused_id_with_other_text_is_refused(self):
        _, first = self.handle(submission())
        _, retry = self.handle(submission(identity="ignored", requestID=REQUEST_ID.upper()))
        self.assertEqual(first, retry)
        _, different = self.handle(submission(text="A different request"))
        self.assertEqual(different[-1], {"error": "That request ID was already used for other text. Send it without "
                                                  "--request-id."})
        self.assertEqual(self.rows("SELECT request FROM model_jobs"), [(submission()["text"],)])
        _, root = self.handle(submission(), uid=0)
        self.assertNotEqual(first[-1]["id"], root[-1]["id"])

    def test_disconnect_after_commit_is_safe_to_retry(self):
        conn = Mock()
        conn.recv.return_value = json.dumps(submission()).encode() + b"\n"
        conn.sendall.side_effect = [None, BrokenPipeError]
        with closing(engineer_journal.connect(self.database)) as db:
            requests.handle(conn, engineer_journal.Journal(db), {OPERATOR}, credentials=lambda _: OPERATOR)
        _, sent = self.handle(submission())
        self.assertEqual(sent[-1], {"id": 1})
        self.assertEqual(self.rows("SELECT id, state FROM model_jobs"), [(1, "queued")])

    def test_status_is_scoped_to_its_own_caller_root_included(self):
        _, mine = self.handle(submission())
        _, roots = self.handle(submission(), uid=0)
        for uid, own, other in ((OPERATOR, mine, roots), (0, roots, mine)):
            with self.subTest(uid=uid):
                _, denied = self.handle({"op": "status", "id": other[-1]["id"], "uid": 0}, uid=uid)
                self.assertEqual(denied[-1], {"error": "Request not found"})
                _, report = self.handle({"op": "status", "id": own[-1]["id"]}, uid=uid)
                self.assertEqual((report[-1]["state"], report[-1]["answer"], report[-1]["cause"]), ("queued", None, None))
                self.assertNotIn(submission()["text"], json.dumps(report))

    def test_real_socket_restart_keeps_queue_and_records_the_listener(self):
        stop, thread = self.start_server()
        self.assertEqual(stat.S_IMODE(self.socket.stat().st_mode), 0o666)
        self.assertEqual(self.intake()["state"], "listening")
        first = requests.exchange(submission(), path=self.socket)
        stop.set()
        thread.join(4)
        self.assertFalse(thread.is_alive())
        self.assertFalse(self.socket.exists(), "the listener removes its socket when it stops")
        self.start_server()
        self.assertEqual(requests.exchange(submission(), path=self.socket), first)
        status = requests.exchange({"op": "status", "id": first["id"]}, path=self.socket)
        self.assertEqual((status["state"], status["attempts"]), ("queued", 0))
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(1,)])

    def test_accept_errors_back_off_and_the_listener_keeps_serving(self):
        server, conn = Mock(), MagicMock()
        stop = threading.Event()
        calls = []

        def accept():
            calls.append("accept")
            if len(calls) <= 3:
                raise OSError(24, "Too many open files")
            stop.set()
            return conn, None

        server.accept.side_effect = accept
        sleeps = []
        with closing(engineer_journal.connect(self.database)) as db, \
                patch.object(requests, "handle") as handle:
            requests.accept_forever(server, engineer_journal.Journal(db), {OPERATOR}, stop, sleeps.append)
        self.assertEqual(sleeps, [0.2, 0.4, 0.8])
        handle.assert_called_once()

    def test_a_listener_that_cannot_start_retries_with_backoff_and_says_so(self):
        stop = requests.Stop()
        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            self.assertEqual(self.intake()["state"], "retrying")
            if len(sleeps) == 3:
                stop.set()

        missing = self.path / "absent" / "request.sock"
        with redirect_stderr(StringIO()) as errors:
            requests.serve(self.database, {OPERATOR}, missing, stop, sleep)
        self.assertEqual(sleeps, [2, 4, 8])
        self.assertIn("listener unavailable: [Errno 2] No such file or directory", errors.getvalue())

    def test_any_failure_is_recorded_as_retrying_and_the_listener_comes_back(self):
        stop = requests.Stop()
        calls = []

        def accept_forever(*_args):
            calls.append(len(calls))
            self.assertEqual(self.intake()["state"], "listening")
            if len(calls) == 1:
                raise RuntimeError("fixture listener fault")
            stop.set()

        def sleep(_seconds):
            self.assertEqual(self.intake()["state"], "retrying")

        with patch.object(requests, "accept_forever", accept_forever), redirect_stderr(StringIO()) as errors:
            requests.serve(self.database, {OPERATOR}, self.socket, stop, sleep)
        self.assertEqual(calls, [0, 1])
        self.assertIn("listener unavailable: fixture listener fault", errors.getvalue())

    def test_status_shows_listening_only_while_the_socket_exists(self):
        stop, thread = self.start_server()
        recorded = self.intake()
        self.assertEqual(requests.intake_state(recorded, self.socket)["state"], "listening")
        # A listener that died without recording it, as after a crash, no longer counts as listening.
        stop.set()
        thread.join(4)
        self.assertEqual(self.intake()["state"], "listening")
        self.assertEqual(requests.intake_state(self.intake(), self.socket)["state"], "stopped")
        self.assertIsNone(requests.intake_state(None, self.socket))

    def test_start_always_starts_the_listener(self):
        with patch.object(requests.threading, "Thread") as thread:
            requests.start(self.database, frozenset())
        thread.assert_called_once_with(target=requests.serve, args=(self.database, frozenset()), daemon=True)
        thread.return_value.start.assert_called_once()

    def test_worker_answer_is_available_to_the_requester_without_an_irc_report(self):
        self.start_server()
        accepted = requests.exchange(submission(), path=self.socket)
        fleet = SimpleNamespace(installer_lock=lambda: engineer.LockState.FREE, reapply_busy=lambda: False,
                                recent_error_ids=lambda _target: [],
                                scan=lambda: engineer.ScanResult({}, {PROXY_CHECK: True}, True, {}), root=Mock(),
                                run=lambda *a, **k: subprocess.CompletedProcess(a, 0, "ActiveState=inactive\n"))
        config = SimpleNamespace(state_dir=self.path, pins={}, irc=SimpleNamespace(channel="#example-engineering"))

        def answer(_settings, _state_dir, context, job_id, _root):
            self.assertEqual(job_id, accepted["id"])
            self.assertEqual(context["operatorRequest"], submission()["text"])
            attempt_path(self.path, job_id).mkdir(parents=True)
            write_receipt(attempt_path(self.path, job_id),
                          ModelResult(ModelStatus.VERIFIED, "The fixture gateway is responding."))
            return ModelResult(ModelStatus.STOPPED)  # ignored: the next pass settles from the receipt

        with closing(engineer_journal.connect(self.database)) as db:
            worker = jobs.ModelWorker(engineer_journal.Journal(db), fleet, config, self.path / "engineer.json",
                                      invoke=answer)
            worker.step()
            worker.step()
        receipt = requests.exchange({"op": "status", "id": accepted["id"]}, path=self.socket)
        self.assertEqual((receipt["state"], receipt["answer"], receipt["cause"]),
                         ("done", "The fixture gateway is responding.", "model verified"))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [(engineer.Outcome.ANSWERED.value,)])
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(0,)])


class CommandLineTest(Fixture):
    """engineer.py's request verbs, against the fixture socket, reading no configuration."""

    def run_cli(self, *argv):
        exchange = requests.exchange
        with patch.object(requests, "exchange", side_effect=lambda body: exchange(body, path=self.socket)), \
                redirect_stdout(StringIO()) as out, redirect_stderr(StringIO()) as err:
            try:
                engineer.main(list(argv))
                code = 0
            except SystemExit as exit_:
                code = exit_.code
        return code, out.getvalue().strip(), err.getvalue()

    def test_request_verbs_parse_with_subcommands_and_converters(self):
        self.start_server()
        self.assertEqual(self.run_cli("request", "Check example-captain", "--request-id", REQUEST_ID), (0, "1", ""))
        # Text that starts with - goes after --.
        code, number, _ = self.run_cli("request", "--", "-v is the captain's verbose flag; check it")
        self.assertEqual((code, number), (0, "2"))
        self.assertEqual(self.rows("SELECT request FROM model_jobs WHERE id=2"),
                         [("-v is the captain's verbose flag; check it",)])
        code, shown, _ = self.run_cli("request-status", "1")
        self.assertEqual((code, json.loads(shown)["state"]), (0, "queued"))
        for argv, message in ((("request", " "), f"at most {engineer_journal.REQUEST_TEXT_LIMIT} bytes"),
                              (("request", "x" * 2001), "at most 2000 bytes"),
                              (("request", "bad \udcff byte"), "UTF-8"),
                              (("request", "text", "--request-id", "nope"), "invalid UUID value"),
                              (("request-status", "0"), "positive Engineer request number"),
                              (("request-status", "+1"), "positive Engineer request number"),
                              (("request-status", str(2**63)), "positive Engineer request number"),
                              (("request-status", "1", "--request-id", REQUEST_ID), "unrecognized arguments"),
                              (("status", "extra"), "unrecognized arguments")):
            with self.subTest(argv=argv):
                code, _, errors = self.run_cli(*argv)
                self.assertEqual(code, 2)
                self.assertIn(message, errors)
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(2,)])

    def test_an_unconfirmed_admission_names_the_id_to_retry_with(self):
        with patch.object(requests, "exchange", side_effect=ConnectionRefusedError), \
                self.assertRaises(SystemExit) as exit_:
            engineer.main(["request", "Check example-captain", "--request-id", REQUEST_ID])
        self.assertEqual(str(exit_.exception), f"Admission not confirmed. Retry the same text with --request-id "
                                               f"{REQUEST_ID}.")


if __name__ == "__main__":
    unittest.main()
