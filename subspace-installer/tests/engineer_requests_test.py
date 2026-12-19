#!/usr/bin/env python3
"""Exercise local admission without using any deployed service or real operator."""

from contextlib import closing, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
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
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_journal  # noqa: E402
import engineer_jobs as jobs  # noqa: E402
import engineer_requests as requests  # noqa: E402
from engineer_launcher import ModelResult  # noqa: E402
from engineer_model import ModelStatus  # noqa: E402


REQUEST_ID = "00000000-0000-4000-8000-000000000001"
OPERATOR = 45678
OUTSIDER = 45679


def submission(**overrides):
    return {"op": "request", "requestID": REQUEST_ID, "text": "Why is example-captain offline?", **overrides}


class RequestsTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.database = self.path / "engineer.sqlite3"
        self.socket = self.path / "request.sock"
        with closing(sqlite3.connect(self.database)) as db:
            engineer_journal.prepare(db)

    def handle(self, body, uid=OPERATOR, raw=None):
        conn = Mock()
        conn.getsockopt.return_value = requests.PEERCRED.pack(1234, uid, 789)
        conn.recv.return_value = raw if raw is not None else json.dumps(body).encode() + b"\n"
        with closing(sqlite3.connect(self.database)) as db:
            requests.handle(conn, engineer_journal.Journal(db, create=False), {0, OPERATOR})
        sent = [json.loads(call.args[0]) for call in conn.sendall.call_args_list]
        conn.getsockopt.assert_called_once_with(socket.SOL_SOCKET, socket.SO_PEERCRED, requests.PEERCRED.size)
        return conn, sent

    def rows(self, sql):
        with closing(sqlite3.connect(self.database)) as db:
            return db.execute(sql).fetchall()

    def test_operator_admitted_and_claimed_identity_ignored(self):
        conn, sent = self.handle(submission(uid=0, identity="example-admin", target="example.service"))
        self.assertEqual(sent, [{"ready": True}, {"id": 1}])
        self.assertEqual([call[0] for call in conn.method_calls if call[0] in {"getsockopt", "recv"}],
                         ["getsockopt", "recv"])
        self.assertEqual(self.rows("SELECT identity, target, request, state FROM model_jobs"),
                         [(f"request:local:{OPERATOR}:{REQUEST_ID}", None, submission()["text"], "queued")])

    def test_unauthorised_peer_is_refused_before_body_read(self):
        conn, sent = self.handle(submission(uid=0), OUTSIDER)
        conn.recv.assert_not_called()
        self.assertEqual(sent, [{"error": "Not authorised"}])
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])

    def test_oversized_frame_and_text_are_refused(self):
        conn, sent = self.handle(None, raw=b"x" * (requests.MAX_FRAME + 1))
        conn.recv.assert_called_once_with(requests.MAX_FRAME + 1)
        self.assertIn("error", sent[-1])
        _, sent = self.handle(submission(text="å" * (requests.MAX_TEXT // 2 + 1)))
        self.assertIn("error", sent[-1])
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])

    def test_duplicate_returns_same_id_and_reused_id_with_other_text_is_refused(self):
        _, first = self.handle(submission())
        _, retry = self.handle(submission(identity="ignored"))
        self.assertEqual(first, retry)
        _, different = self.handle(submission(text="A different request"))
        self.assertIn("reused request ID", different[-1]["error"])
        self.assertEqual(self.rows("SELECT request FROM model_jobs"), [(submission()["text"],)])
        _, root = self.handle(submission(), uid=0)
        self.assertNotEqual(first[-1]["id"], root[-1]["id"])

    def test_disconnect_after_commit_is_safe_to_retry(self):
        conn = Mock()
        conn.recv.return_value = json.dumps(submission()).encode() + b"\n"
        conn.sendall.side_effect = [None, BrokenPipeError]
        with closing(sqlite3.connect(self.database)) as db:
            requests.handle(conn, engineer_journal.Journal(db, create=False), {OPERATOR}, credentials=lambda _: OPERATOR)
        _, sent = self.handle(submission())
        self.assertEqual(sent[-1], {"id": 1})
        self.assertEqual(self.rows("SELECT id, state FROM model_jobs"), [(1, "queued")])

    def test_status_is_scoped_to_peer_and_does_not_repeat_request_text(self):
        _, first = self.handle(submission(), uid=0)
        body = {"op": "status", "id": first[-1]["id"], "uid": 0}
        _, denied = self.handle(body)
        self.assertEqual(denied[-1], {"error": "Request not found"})
        _, report = self.handle(body, uid=0)
        self.assertEqual(report[-1]["state"], "queued")
        self.assertNotIn(submission()["text"], json.dumps(report))

    def test_replaces_a_stale_socket_but_not_an_active_socket_or_file(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stale:
            stale.bind(str(self.socket))
        with requests.listener(self.socket):
            self.assertEqual(stat.S_IMODE(self.socket.stat().st_mode), 0o666)
            with self.assertRaises(OSError), requests.listener(self.socket):
                self.fail("Replaced a listening socket")
        self.assertFalse(self.socket.exists())
        self.socket.write_text("preserve this file")
        with self.assertRaises(OSError), requests.listener(self.socket):
            self.fail("Replaced a regular file")
        self.assertEqual(self.socket.read_text(), "preserve this file")

    def start_server(self):
        stop = threading.Event()
        server = threading.Thread(target=requests.serve,
                                  args=(self.database, {os.geteuid()}, stop, self.socket), daemon=True)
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

    def test_real_socket_restart_keeps_queue_without_any_other_service(self):
        stop, thread = self.start_server()
        first = requests.exchange(submission(), path=self.socket)
        stop.set()
        thread.join(4)
        self.assertFalse(thread.is_alive())
        self.assertFalse(self.socket.exists())
        self.start_server()
        self.assertEqual(requests.exchange(submission(), path=self.socket), first)
        status = requests.exchange({"op": "status", "id": first["id"]}, path=self.socket)
        self.assertEqual((status["state"], status["attempts"]), ("queued", 0))
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(1,)])

    def test_worker_answer_is_available_to_the_requester_without_an_irc_report(self):
        self.start_server()
        accepted = requests.exchange(submission(), path=self.socket)
        fleet = SimpleNamespace(installer_lock=lambda: engineer.LockState.FREE, reapply_busy=lambda: False,
                                scan=lambda: engineer.ScanResult({}, {}, True, {}), root=Mock(),
                                run=lambda *a, **k: subprocess.CompletedProcess(a, 0, "inactive\n"))
        config = SimpleNamespace(state_dir=self.path, model_settings=self.path / "engineer.json", components={},
                                 irc=SimpleNamespace(channel="#example-engineering"))

        def answer(_settings, _state_dir, context, job_id, _root):
            self.assertEqual(job_id, accepted["id"])
            self.assertEqual(context["operatorRequest"], submission()["text"])
            return ModelResult(ModelStatus.VERIFIED, "The fixture gateway is responding.")

        with closing(sqlite3.connect(self.database)) as db, (self.path / "model-claims.lock").open("a") as lock:
            jobs.ModelWorker(engineer_journal.Journal(db), fleet, config, lock, invoke=answer).step()
        receipt = requests.exchange({"op": "status", "id": accepted["id"]}, path=self.socket)
        self.assertEqual((receipt["state"], receipt["result"]), ("done", "The fixture gateway is responding."))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [(engineer.Outcome.ANSWERED.value,)])
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(0,)])

    def test_malformed_operator_list_keeps_intake_disabled(self):
        with patch.object(requests, "serve") as serve, patch.object(sys, "stderr", StringIO()):
            with requests.background(self.database, [0, True]):
                serve.assert_not_called()

    def test_cli_client_does_not_open_operator_inaccessible_fleet_config(self):
        self.start_server()
        exchange = requests.exchange
        argv = ["engineer.py", "--config", str(self.path / "absent.json"), "request", "Check example-captain",
                "--request-id", REQUEST_ID]
        with patch.object(requests, "exchange", side_effect=lambda body: exchange(body, path=self.socket)), \
             patch.object(sys, "argv", argv), redirect_stdout(StringIO()) as text:
            engineer.main()
        self.assertEqual(text.getvalue().strip(), "1")


if __name__ == "__main__":
    unittest.main()
