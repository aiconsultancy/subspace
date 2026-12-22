#!/usr/bin/env python3
"""Exercise local admission without using any deployed service or real operator."""

from contextlib import ExitStack, closing, contextmanager, redirect_stderr, redirect_stdout, suppress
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
from unittest.mock import MagicMock, Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_admission  # noqa: E402
import engineer_grant  # noqa: E402
from engineer_grant import encode as encode_grant  # noqa: E402
from engineer_install_test import enabled  # noqa: E402
import engineer_journal  # noqa: E402
import engineer_jobs as jobs  # noqa: E402
from engineer_launcher import ModelResult, attempt_path, write_receipt  # noqa: E402
from engineer_model import (ANSWER_BYTES, PROXY_CHECK, REQUEST_TEXT_LIMIT, ModelStatus,  # noqa: E402
                            valid_request_number, valid_text)
from fleet_validate import UNIT_NAME_LIMIT  # noqa: E402
import engineer_requests as intake  # noqa: E402
from fixture import passwd  # noqa: E402
from irc_client import IrcSettings  # noqa: E402
import people  # noqa: E402


REQUEST_ID = "00000000-0000-4000-8000-000000000001"
OPERATOR = 45678
OUTSIDER = 45679
GRANT = {0: "root", OPERATOR: "example-operator"}
# The account this suite runs as, which the fixture socket grants: root keeps its real name.
SELF = {os.geteuid(): GRANT.get(os.geteuid(), "example-self")}


class Stop(BaseException):
    """Ends serve() in a test: the service itself never stops it, and it gets past serve's retry on Exception."""


class Server:
    """A real listener in a thread. stop() shuts its socket, which fails accept(), and the backoff that follows ends
    serve()."""

    def __init__(self, database, grant_path, path):
        self.stopping, self.server, real = threading.Event(), None, intake.listener

        @contextmanager
        def watched(listen_path):
            with real(listen_path) as self.server:
                yield self.server
        self.watch = patch.object(intake, "listener", watched)
        self.watch.start()
        self.thread = threading.Thread(target=self.serve, args=(database, grant_path, path), daemon=True)
        self.thread.start()

    def serve(self, database, grant_path, path):
        with suppress(Stop):
            intake.serve(database, grant_path, path, self.sleep)

    def sleep(self, seconds):
        if self.stopping.is_set():
            raise Stop
        time.sleep(seconds)

    def stop(self):
        if not self.stopping.is_set():
            self.stopping.set()
            with suppress(OSError, AttributeError):
                self.server.shutdown(socket.SHUT_RDWR)
            self.thread.join(4)
            self.watch.stop()


def stop_after(count, calls):
    """A sleep that records its delays and ends serve() after count of them."""
    def sleep(seconds):
        calls.append(seconds)
        if len(calls) == count:
            raise Stop
    return sleep


def submission(**overrides):
    return {"op": "request", "requestID": REQUEST_ID, "text": "Why is example-captain offline?", **overrides}


class Fixture(unittest.TestCase):
    """A prepared journal and a socket path in a temporary directory."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        irc = IrcSettings(host="irc.example.com", port=6697, tls=True, account="example-engineer",
                          password="fixture-password", channel="#example-fleet")
        self.status_config = engineer.EngineerConfig(self.path, str(self.path / "fleet.json"), 15, irc, (), ())
        self.database = self.status_config.database
        self.socket = self.path / "request.sock"
        with closing(sqlite3.connect(self.database)) as db:
            engineer_journal.prepare(db)
        quiet = patch("sys.stderr", StringIO())  # The listener's log, from any thread.
        quiet.start()
        self.addCleanup(quiet.stop)
        # The account names the kernel gives each UID now; None when it cannot say.
        self.names = {**GRANT, OUTSIDER: "example-outsider", **SELF}
        self.grant_file = self.granted("engineer-requests.json", GRANT)
        for patcher in (patch.object(engineer_grant, "OWNER", os.getuid()),
                        patch.object(engineer_grant, "PATH", self.grant_file),
                        patch.object(engineer_grant, "engineer_gid", return_value=os.getgid())):
            patcher.start()
            self.addCleanup(patcher.stop)
        names = patch.object(people.Accounts, "matches", lambda _, uid, name: self.names.get(uid) == name)
        names.start()
        self.addCleanup(names.stop)

    def granted(self, name, grant):
        """A grant file for grant, as an install writes it."""
        path = self.path / name
        lock = engineer_grant.lock_path(path)
        lock.touch()
        lock.chmod(0o640)
        path.write_text(encode_grant(grant))
        return path

    def handle(self, body, uid=OPERATOR, raw=None):
        conn = Mock()
        conn.getsockopt.return_value = intake.PEERCRED.pack(1234, uid, 789)
        conn.recv.return_value = raw if raw is not None else json.dumps(body).encode() + b"\n"
        with closing(sqlite3.connect(self.database)) as db:
            intake.handle(conn, engineer_journal.Journal(db), self.grant_file)
        sent = [json.loads(call.args[0]) for call in conn.sendall.call_args_list]
        conn.getsockopt.assert_called_once_with(socket.SOL_SOCKET, socket.SO_PEERCRED, intake.PEERCRED.size)
        return conn, sent

    def rows(self, sql):
        with closing(sqlite3.connect(self.database)) as db:
            return db.execute(sql).fetchall()

    def start_server(self, grant_path=None):
        server = Server(self.database, grant_path or self.granted("engineer-requests.json", SELF), self.socket)
        self.addCleanup(server.stop)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and server.thread.is_alive():
            try:
                intake.exchange({"op": "status", "id": 1}, path=self.socket)
                return server
            except OSError:
                time.sleep(.01)
        self.fail("Fixture socket did not start")

    def intake(self):
        return {"state": intake.intake_state(self.socket)}


class RequestsTest(Fixture):
    def test_update_check_uses_granted_synthetic_account_and_does_not_queue_a_model_job(self):
        with patch.object(intake.updates, "request_update", return_value=intake.updates.Submission.QUEUED) as request_update:
            self.assertEqual(self.handle({"op": "update-check"}, OUTSIDER)[1], [{"reply": "not-authorised"}])
            self.assertEqual(self.handle({"op": "update-check", "uid": 0})[1],
                             [{"reply": "ready"}, {"reply": "invalid"}])
            request_update.assert_not_called()
            self.assertEqual(self.handle({"op": "update-check"})[1], [{"reply": "ready"}, {"reply": "update-queued"}])
            request_update.assert_called_once_with()
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])

    def test_update_check_without_the_planner_is_unavailable(self):
        with patch.object(intake.updates, "request_update", return_value=intake.updates.Submission.UNAVAILABLE):
            self.assertEqual(self.handle({"op": "update-check"})[1], [{"reply": "ready"}, {"reply": "unavailable"}])

    def test_update_check_acknowledgement_loss_is_unconfirmed(self):
        with patch.object(intake.updates, "request_update", return_value=intake.updates.Submission.UNCONFIRMED):
            self.assertEqual(self.handle({"op": "update-check"})[1], [{"reply": "ready"}, {"reply": "update-unconfirmed"}])

    def test_operator_admitted_and_claimed_identity_ignored(self):
        conn, sent = self.handle(submission(uid=0, identity="example-admin", target="example.service"))
        self.assertEqual(sent, [{"reply": "ready"}, {"reply": "admitted", "id": 1}])
        self.assertEqual([call[0] for call in conn.method_calls if call[0] in {"getsockopt", "recv"}],
                         ["getsockopt", "recv"])
        self.assertEqual(self.rows("SELECT kind, caller, key, target, request, state FROM model_jobs"),
                         [("request", f"local:{OPERATOR}:example-operator", REQUEST_ID, None, submission()["text"],
                           "queued")])

    def test_unauthorised_peer_is_refused_before_body_read(self):
        conn, sent = self.handle(submission(uid=0), OUTSIDER)
        conn.recv.assert_not_called()
        self.assertEqual(sent, [{"reply": "not-authorised"}])
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])

    def test_a_recycled_uid_under_another_name_is_refused_and_sees_no_earlier_requests(self):
        _, first = self.handle(submission())
        self.names[OPERATOR] = "example-newcomer"  # The account was removed, and its UID given to another.
        conn, sent = self.handle({"op": "status", "id": first[-1]["id"]})
        conn.recv.assert_not_called()
        self.assertEqual(sent, [{"reply": "not-authorised"}])
        self.names[OPERATOR] = None  # Nor is anyone admitted when the name cannot be read.
        self.assertEqual(self.handle(submission())[1], [{"reply": "not-authorised"}])
        # Even once granted under its new name, the newcomer sees nothing the earlier account asked.
        self.names[OPERATOR] = "example-newcomer"
        conn = Mock()
        conn.recv.return_value = json.dumps({"op": "status", "id": first[-1]["id"]}).encode() + b"\n"
        with closing(sqlite3.connect(self.database)) as db:
            intake.handle(conn, engineer_journal.Journal(db), self.granted("new.json", {OPERATOR: "example-newcomer"}),
                          credentials=lambda _: OPERATOR)
        self.assertEqual(json.loads(conn.sendall.call_args.args[0]), {"reply": "not-found"})

    def test_invalid_stored_data_is_unavailable_without_restarting_the_listener(self):
        server = self.start_server()
        listener = server.server
        kind, number = intake.exchange(submission(), path=self.socket)
        self.assertIs(kind, intake.Reply.ADMITTED)
        cases = (("state='lost'", "JournalDataError"),
                 ("state='queued', answer=CAST(X'FF' AS TEXT)", "JournalDataError"),
                 (f"answer=printf('%0{ANSWER_BYTES + 1}d', 1)", "status failed: JournalDataError"),
                 # Refused in the query, never read: 10 MB of stored answer or state, and numbers that are not.
                 ("answer=hex(zeroblob(5000000))", "status failed: JournalDataError"),
                 ("answer=NULL, state=hex(zeroblob(5000000))", "status failed: JournalDataError"),
                 # Not digits, which INTEGER affinity would store as a number.
                 ("state='queued', attempts='one'", "status failed: JournalDataError"),
                 ("attempts=0, due=X'00'", "status failed: JournalDataError"))
        for update, message in cases:
            with self.subTest(fault=message), redirect_stderr(StringIO()) as errors:
                with closing(sqlite3.connect(self.database)) as db, db:
                    db.execute(f"UPDATE model_jobs SET {update}")
                self.assertEqual(intake.exchange({"op": "status", "id": number}, path=self.socket),
                                 (intake.Reply.UNAVAILABLE, None))
                self.assertIn(message, errors.getvalue())
        self.assertEqual(intake.exchange(submission(requestID=str(uuid.uuid4())), path=self.socket),
                         (intake.Reply.ADMITTED, number + 1))
        self.assertIs(server.server, listener)

    def test_the_server_sends_only_kinds_legal_in_their_phase_and_only_bytes_that_fit_a_frame(self):
        with self.assertRaisesRegex(ValueError, "Illegal Engineer reply"):
            intake.reply(Mock(), intake.HELLO, intake.Reply.RECEIPT)
        conn = Mock()
        intake.reply(conn, intake.COMMON, intake.Reply.UNAVAILABLE)
        conn.sendall.assert_called_once_with(b'{"reply": "unavailable"}\n')

    def test_bad_stored_replay_data_only_makes_that_request_unavailable(self):
        secret = "example-secret-request"
        server = self.start_server()
        listener = server.server
        self.assertIs(intake.exchange(submission(), path=self.socket)[0], intake.Reply.ADMITTED)
        for update, values in (("request=CAST(? AS TEXT)", (secret.encode() + b"\xff",)),
                               ("request=hex(zeroblob(5000000))", ()), ("request=' '", ()),
                               ("request=?, target=?", (secret, "x" * (UNIT_NAME_LIMIT - len(".service") + 1) + ".service")),
                               ("request=?, target='not a unit'", (secret,)), ("request=?, target=X'00'", (secret,))):
            with self.subTest(update=update):
                with closing(sqlite3.connect(self.database)) as db, db:
                    db.execute(f"UPDATE model_jobs SET {update} WHERE id=1", values)
                with redirect_stderr(StringIO()) as errors:
                    self.assertEqual(intake.exchange(submission(), path=self.socket), (intake.Reply.UNAVAILABLE, None))
                self.assertIn("request failed: JournalDataError", errors.getvalue())
                self.assertNotIn(secret, errors.getvalue())
                self.assertNotIn("listener unavailable", errors.getvalue())
        fresh = submission(requestID=str(uuid.uuid4()))
        self.assertEqual(intake.exchange(fresh, path=self.socket), (intake.Reply.ADMITTED, 2))
        self.assertIs(server.server, listener)

    def test_dashboard_only_operator_never_reaches_request_admission(self):
        conn = Mock()
        with passwd({"viewer": OPERATOR}):
            cfg = {**enabled(), "operators": ["viewer"]}
            self.assertEqual(people.operator_uids(cfg["operators"], people.Accounts()), {OPERATOR})
            requests = engineer_admission.fresh(engineer_admission.policy({"enabled": True}), people.Accounts())
            self.assertEqual(requests, {0: "root"})
            self.assertFalse(intake.handle(conn, Mock(), self.granted("installed.json", requests),
                                           credentials=lambda _: OPERATOR))
        conn.recv.assert_not_called()
        self.assertEqual(json.loads(conn.sendall.call_args.args[0]), {"reply": "not-authorised"})

    def test_publication_guard_also_blocks_a_connection_that_already_received_ready(self):
        path = self.granted("installed.json", {OPERATOR: "example-operator"})
        conn, journal = Mock(), MagicMock()

        def guarded_body(_size):
            engineer_grant.guard_path(path).touch()
            return json.dumps(submission()).encode() + b"\n"

        conn.recv.side_effect = guarded_body
        with patch.object(people.Accounts, "matches", return_value=True):
            self.assertFalse(intake.handle(conn, journal, path, credentials=lambda _: OPERATOR))
        self.assertEqual([json.loads(call.args[0]) for call in conn.sendall.call_args_list],
                         [{"reply": "ready"}, {"reply": "retry"}])
        journal.request_write_slot.assert_not_called()
        journal.enqueue_request.assert_not_called()

    def test_request_waiting_for_sqlite_is_refused_when_publication_raises_the_guard(self):
        conn = Mock()
        conn.recv.return_value = json.dumps(submission()).encode() + b"\n"
        waiting = threading.Event()

        def request():
            with closing(sqlite3.connect(self.database)) as db:
                journal = engineer_journal.Journal(db)
                db.set_trace_callback(lambda sql: waiting.set() if sql == "BEGIN IMMEDIATE" else None)
                intake.handle(conn, journal, self.grant_file, credentials=lambda _: OPERATOR)

        with closing(sqlite3.connect(self.database)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            thread = threading.Thread(target=request, daemon=True)
            thread.start()
            try:
                self.assertTrue(waiting.wait(2), "the request is waiting for SQLite's write lock")
                # The caller would still be authorised under the new grant, but not while it is provisional.
                with engineer_admission.exclusive_lock(self.grant_file):
                    engineer_admission.replace({**GRANT, 1705: "example-added"}, self.grant_file)
                self.assertTrue(intake.describe()["publicationGuard"])
            finally:
                writer.rollback()
                thread.join(3)
        self.assertFalse(thread.is_alive())
        self.assertEqual([json.loads(call.args[0]) for call in conn.sendall.call_args_list],
                         [{"reply": "ready"}, {"reply": "retry"}])
        self.assertEqual(self.rows("SELECT id FROM model_jobs"), [])

    def test_admission_lock_wait_is_bounded_and_releases_sqlites_writer(self):
        lock = engineer_grant.lock_path(self.grant_file)
        with lock.open("rb") as blocker:
            engineer_grant.fcntl.flock(blocker, engineer_grant.fcntl.LOCK_EX)
            began = time.monotonic()
            _, sent = self.handle(submission())
            elapsed = time.monotonic() - began
            self.assertEqual(sent, [{"reply": "ready"}, {"reply": "retry"}])
            self.assertGreaterEqual(elapsed, engineer_grant.SHARED_WAIT)
            self.assertLess(elapsed, 2)
            with closing(sqlite3.connect(self.database, timeout=0)) as writer:
                writer.execute("BEGIN IMMEDIATE")
                self.assertEqual(writer.execute("SELECT id FROM model_jobs").fetchall(), [])

    def test_revocation_timeout_guards_later_connections_before_the_grant_can_be_deleted(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        revoke = script[script.index("revoke_request_grant() {"):script.index("prepare_request_grant() {")]
        lock = engineer_grant.lock_path(self.grant_file)
        with lock.open("rb") as stalled:
            engineer_grant.fcntl.flock(stalled, engineer_grant.fcntl.LOCK_SH)
            # Keep the actual contention but shorten the wait in the Python drainer.
            shell = f'etc=$1 request_grant=$2 request_guard=$2{engineer_grant.GUARD_SUFFIX} here=$3 python=$4' + '''
python3() {
    "$python" -B -c 'import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import engineer_admission as admission
import engineer_grant as grant
grant.PATH, grant.OWNER = Path(sys.argv[2]), os.getuid()
grant.engineer_gid, grant.EXCLUSIVE_WAIT = os.getgid, .05
assert grant.guard_path(grant.PATH).is_file()
sys.exit(admission.main(["drain"]))' "$here/lib" "$request_grant"
}
''' + revoke
            result = subprocess.run(["bash", "-euc", shell + "\nrevoke_request_grant", "fixture", self.path, self.grant_file,
                                     Path(__file__).resolve().parents[1], sys.executable],
                                    capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, "a durable guard is a revocation; the drain only warns")
            self.assertIn("handler drain could not be confirmed", result.stderr)
            self.assertEqual(engineer_grant.read_file(self.grant_file), GRANT)
            conn, sent = self.handle(submission())
            self.assertEqual(sent, [{"reply": "not-authorised"}])
            conn.recv.assert_not_called()
        self.assertEqual(self.rows("SELECT id FROM model_jobs"), [])

    def test_a_guard_sync_failure_reports_unconfirmed_closure_before_any_drain(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        revoke = script[script.index("revoke_request_grant() {"):script.index("prepare_request_grant() {")]
        shell = (f'etc=$1 request_grant=$2 request_guard=$2{engineer_grant.GUARD_SUFFIX} here=$3\n'
                 'sync() { return 13; }\npython3() { exit 9; }\n' + revoke)
        result = subprocess.run(["bash", "-euc", shell + "\nrevoke_request_grant", "fixture", self.path, self.grant_file,
                                 Path(__file__).resolve().parents[1]], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("Could not durably raise the Engineer admission guard", result.stderr)
        self.assertEqual(engineer_grant.read_file(self.grant_file), GRANT)
        self.assertTrue(engineer_grant.guard_path(self.grant_file).exists())
        conn, sent = self.handle(submission())
        self.assertEqual(sent, [{"reply": "not-authorised"}])
        conn.recv.assert_not_called()
        self.assertEqual(self.rows("SELECT id FROM model_jobs"), [])

    def test_missing_or_drifted_lock_reports_unavailable_with_diagnostics(self):
        path = engineer_grant.lock_path(self.grant_file)
        for issue in ("missing", "world-readable", "wrong owner", "wrong group"):
            with self.subTest(issue=issue):
                self.granted(self.grant_file.name, GRANT)
                if issue == "missing":
                    path.unlink()
                elif issue == "world-readable":
                    path.chmod(0o644)
                with ExitStack() as stack, redirect_stderr(StringIO()) as errors:
                    if issue == "wrong owner":
                        # The grant loader uses OWNER too, so introduce owner drift only on the lock's descriptor.
                        real_fstat = os.fstat
                        info = path.stat()
                        def owner_check(fd):
                            seen = real_fstat(fd)
                            if os.path.samestat(seen, info):
                                return SimpleNamespace(st_mode=seen.st_mode, st_uid=seen.st_uid + 1)
                            return seen
                        stack.enter_context(patch.object(engineer_grant.os, "fstat", side_effect=owner_check))
                    elif issue == "wrong group":
                        stack.enter_context(patch.object(engineer_grant, "engineer_gid", return_value=os.getgid() + 1))
                    _, sent = self.handle(submission())
                    self.assertEqual(sent, [{"reply": "ready"}, {"reply": "unavailable"}])
                    self.assertIn("admission lock", errors.getvalue())
                    self.assertEqual(intake.describe()["lockHealth"], "missing" if issue == "missing" else "unavailable")
        self.assertEqual(self.rows("SELECT id FROM model_jobs"), [])
    def test_one_validation_rule_refuses_bad_text_ids_and_numbers(self):
        conn, sent = self.handle(None, raw=b"x" * (intake.MAX_FRAME + 1))
        conn.recv.assert_called_once_with(intake.MAX_FRAME + 1)
        self.assertEqual(sent[-1], {"reply": "invalid"})
        limit = REQUEST_TEXT_LIMIT
        for body in (submission(text="å" * (limit // 2 + 1)), submission(text="   "), submission(text="nul\0"),
                     submission(text=5), submission(requestID="not-a-uuid"), submission(requestID=7),
                     {"op": "status", "id": True}, {"op": "status", "id": "1"}, {"op": "status", "id": 0},
                     {"op": "status", "id": 2**63},
                     {"op": "delete"}):
            with self.subTest(body=body):
                _, sent = self.handle(body)
                self.assertEqual(sent[-1], {"reply": "invalid"})
        # A lone surrogate is not UTF-8 text, whether it arrives escaped in JSON or from an undecodable argv.
        escaped = json.dumps(submission(text="lone \ud800 surrogate")).encode() + b"\n"
        self.assertIn(b"\\ud800", escaped)
        _, sent = self.handle(None, raw=escaped)
        self.assertEqual(sent[-1], {"reply": "invalid"})
        self.assertFalse(valid_text("bad \udcff byte", limit))
        self.assertTrue(valid_text("å" * (limit // 2), limit))
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])
        # Every spelling uuid reads is one request ID.
        self.assertEqual(intake.canonical_request_id("{" + REQUEST_ID.upper() + "}"), REQUEST_ID)
        self.assertTrue(valid_request_number(2**63 - 1))
        for number in (2**63, 0, True, "1", 1.0):
            self.assertFalse(valid_request_number(number))

    def test_duplicate_returns_same_id_and_reused_id_with_other_text_is_refused(self):
        _, first = self.handle(submission())
        _, retry = self.handle(submission(identity="ignored", requestID=REQUEST_ID.upper()))
        self.assertEqual(first, retry)
        _, different = self.handle(submission(text="A different request"))
        self.assertEqual(different[-1], {"reply": "reused"}, "the client shows its own text")
        self.assertEqual(self.rows("SELECT request FROM model_jobs"), [(submission()["text"],)])
        _, root = self.handle(submission(), uid=0)
        self.assertNotEqual(first[-1]["id"], root[-1]["id"])

    def test_disconnect_after_commit_is_safe_to_retry(self):
        conn = Mock()
        conn.recv.return_value = json.dumps(submission()).encode() + b"\n"
        conn.sendall.side_effect = [None, BrokenPipeError]
        with closing(sqlite3.connect(self.database)) as db:
            intake.handle(conn, engineer_journal.Journal(db), self.grant_file, credentials=lambda _: OPERATOR)
        _, sent = self.handle(submission())
        self.assertEqual(sent[-1], {"reply": "admitted", "id": 1})
        self.assertEqual(self.rows("SELECT id, state FROM model_jobs"), [(1, "queued")])

    def test_status_is_scoped_to_its_own_caller_root_included(self):
        _, mine = self.handle(submission())
        _, roots = self.handle(submission(), uid=0)
        for uid, own, other in ((OPERATOR, mine, roots), (0, roots, mine)):
            with self.subTest(uid=uid):
                _, denied = self.handle({"op": "status", "id": other[-1]["id"], "uid": 0}, uid=uid)
                self.assertEqual(denied[-1], {"reply": "not-found"})
                _, report = self.handle({"op": "status", "id": own[-1]["id"]}, uid=uid)
                self.assertEqual(report[-1], {"reply": "receipt", "id": own[-1]["id"], "state": "queued",
                                              "attempts": 0, "due": 0, "answer": None, "cause": None})
                self.assertNotIn(submission()["text"], json.dumps(report))

    def test_real_socket_restart_keeps_queue_and_records_the_listener(self):
        server = self.start_server()
        self.assertEqual(stat.S_IMODE(self.socket.stat().st_mode), 0o666)
        self.assertEqual(self.intake(), {"state": "listening"})
        kind, first = intake.exchange(submission(), path=self.socket)
        self.assertEqual(kind, "admitted")
        server.stop()
        self.assertFalse(server.thread.is_alive())
        self.assertFalse(self.socket.exists(), "the listener removes its socket when it stops")
        self.start_server()
        self.assertEqual(intake.exchange(submission(), path=self.socket), ("admitted", first))
        _, status = intake.exchange({"op": "status", "id": first}, path=self.socket)
        self.assertEqual((status.state, status.attempts), ("queued", 0))
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(1,)])

    def test_the_backoff_resets_only_after_a_final_reply_and_a_broken_journal_restarts_the_listener(self):
        real, sleeps, replies = intake.listener, [], []

        def caller(error=None, *, body=None, uid=OPERATOR):
            conn = MagicMock()
            conn.getsockopt.return_value = intake.PEERCRED.pack(1234, uid, 789)
            conn.recv.side_effect = error or [json.dumps(submission() if body is None else body).encode() + b"\n"]
            conn.sendall.side_effect = lambda data: replies.append(json.loads(data))
            return conn, None

        busy, broken = sqlite3.OperationalError("database is locked"), sqlite3.DatabaseError("malformed")
        busy.sqlite_errorcode = engineer_journal.SQLITE_BUSY | 0x200  # SQLITE_BUSY_SNAPSHOT, an extended code
        failures = iter([busy, broken])
        enqueue = engineer_journal.Journal.enqueue_request

        def flaky(journal, request):
            if (error := next(failures, None)) is not None:
                raise error
            return enqueue(journal, request)

        # Each OSError fails accept(); between them a caller times out, meets a busy journal, a broken one, or is
        # answered.
        accepts = iter([OSError(24, "no descriptors"), caller(TimeoutError()), caller(body={}), OSError(24, "again"),
                        caller(), caller(uid=OUTSIDER), OSError(24, "again"), caller(), caller(),
                        OSError(24, "again"), Stop()])

        def accept():
            outcome = next(accepts)
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

        @contextmanager
        def watched(path):
            with real(path):
                yield SimpleNamespace(accept=accept)

        def sleep(seconds):
            self.assertEqual(self.intake(), {"state": "retrying"}, "the failed socket is closed and removed")
            sleeps.append(seconds)

        with patch.object(intake, "listener", watched), redirect_stderr(StringIO()) as errors, \
                patch.object(engineer_journal.Journal, "enqueue_request", flaky), self.assertRaises(Stop):
            intake.serve(self.database, self.grant_file, self.socket, sleep)
        self.assertEqual(sleeps, [2, 4, 8, 16, 2], "only the answered caller resets the backoff")
        retry = {"reply": "retry"}
        self.assertEqual([reply for reply in replies if reply["reply"] != "ready"],
                         [{"reply": "invalid"}, retry, {"reply": "not-authorised"}, retry,
                          {"reply": "admitted", "id": 1}])
        self.assertIn("listener unavailable after answering a caller failed: DatabaseError", errors.getvalue())
        self.assertNotIn(submission()["text"], errors.getvalue())

    def test_the_first_newline_ends_a_frame_however_recv_splits_it(self):
        data = json.dumps({"op": "status", "id": 1}).encode() + b"\n{ignored"
        for offsets in ((), (1,), (5, 17), (len(data) - 9,), (len(data) - 3, len(data) - 1)):
            with self.subTest(offsets=offsets):
                bounds = (0, *offsets, len(data))
                conn = Mock()
                conn.recv.side_effect = [data[start:end] for start, end in zip(bounds, bounds[1:])]
                self.assertEqual(intake.receive(conn), {"op": "status", "id": 1})

    def test_a_journal_failure_is_not_blamed_on_the_caller(self):
        busy = sqlite3.OperationalError("database is locked")
        busy.sqlite_errorcode = engineer_journal.SQLITE_LOCKED
        with redirect_stderr(StringIO()) as errors, \
                patch.object(engineer_journal.Journal, "enqueue_request", side_effect=busy):
            _, sent = self.handle(submission())
        self.assertEqual(sent[-1], {"reply": "retry"})
        self.assertIn("Engineer local request not answered: request failed: OperationalError (SQLite result code 6)",
                      errors.getvalue())
        self.assertNotIn(submission()["text"], errors.getvalue())

    def test_a_real_held_journal_lock_asks_for_a_retry_and_the_listener_stays_up(self):
        """Contention as SQLite reports it, on any supported Python: 3.10 gives only the message."""
        with patch.object(engineer_journal, "BUSY_MS", 50):
            self.start_server()
            with closing(sqlite3.connect(self.database, isolation_level=None)) as holder:
                holder.execute("BEGIN EXCLUSIVE")
                self.assertEqual(intake.exchange(submission(), path=self.socket), (intake.Reply.RETRY, None))
                holder.execute("ROLLBACK")
            self.assertEqual(intake.exchange(submission(), path=self.socket), (intake.Reply.ADMITTED, 1))
            self.assertEqual(self.intake(), {"state": "listening"}, "a retry never restarts the listener")
        locked = sqlite3.OperationalError("database is locked")
        self.assertTrue(engineer_journal.contention(locked))
        self.assertFalse(engineer_journal.contention(sqlite3.DatabaseError("database disk image is malformed")))

    def test_a_listener_that_cannot_start_retries_with_backoff_and_says_so(self):
        sleeps = []
        missing = self.path / "absent" / "request.sock"
        with redirect_stderr(StringIO()) as errors, self.assertRaises(Stop):
            intake.serve(self.database, self.grant_file, missing, stop_after(3, sleeps))
        self.assertEqual(sleeps, [2, 4, 8])
        self.assertIn("listener unavailable after listening failed: FileNotFoundError", errors.getvalue())

    def test_status_reads_the_listener_state_from_the_filesystem(self):
        server = self.start_server()
        self.assertEqual(self.intake(), {"state": "listening"})
        server.stop()
        # The runtime directory without its socket: between retries.
        self.assertEqual(self.intake(), {"state": "retrying"})
        # systemd removes the runtime directory when the service stops.
        self.assertEqual(intake.intake_state(self.path / "absent" / "request.sock"), "stopped")

    def test_status_still_shows_local_intake_when_the_summary_fails(self):
        self.database.write_bytes(b"not a journal")
        self.granted("engineer-requests.json", {0: "root"})
        with patch.object(engineer, "load_config", return_value=self.status_config), \
                patch.object(intake, "SOCKET", self.socket), \
                redirect_stdout(StringIO()) as output:
            engineer.status(SimpleNamespace(config=self.path / "engineer.json"))
        result = json.loads(output.getvalue())
        self.assertEqual(result["localIntake"], {"grant": {"0": "root"}, "listener": "retrying",
                                                "publicationGuard": False, "lockHealth": "ready"})
        self.assertIn("summary unavailable", result["summaryError"])

    def test_status_shows_local_intake_whatever_the_config_path_or_summary_raises(self):
        self.granted("engineer-requests.json", {0: "root"})
        looping = Mock()
        looping.resolve.side_effect = RuntimeError("Symlink loop")
        for args, summary in ((SimpleNamespace(config=looping), None),
                              (SimpleNamespace(config=self.path / "engineer.json"), RecursionError())):
            with self.subTest(summary=summary), patch.object(engineer, "load_config", return_value=self.status_config), \
                    patch.object(engineer.jobs, "summary", side_effect=summary), \
                    patch.object(intake, "SOCKET", self.socket), redirect_stdout(StringIO()) as output:
                engineer.status(args)
            result = json.loads(output.getvalue())
            self.assertEqual(result["localIntake"]["grant"], {"0": "root"})
            self.assertIn("RuntimeError" if summary is None else "RecursionError",
                          result.get("configError", result["summaryError"]))

    def test_status_preserves_local_intake_when_the_summary_cannot_be_serialised(self):
        self.granted("engineer-requests.json", {0: "root"})
        with patch.object(engineer, "load_config", return_value=self.status_config), \
                patch.object(engineer.jobs, "summary", return_value={"lastRun": object()}), \
                patch.object(intake, "SOCKET", self.socket), redirect_stdout(StringIO()) as output:
            engineer.status(SimpleNamespace(config=self.path / "engineer.json"))
        result = json.loads(output.getvalue())
        self.assertIn("TypeError", result["summaryError"])
        self.assertEqual(result["localIntake"]["grant"], {"0": "root"})

    def test_status_keeps_repair_data_when_a_plan_state_is_malformed(self):
        from engineer_plans import PlanStore

        self.handle(submission())
        with closing(sqlite3.connect(self.database)) as db:
            plans = PlanStore(db)
            malformed = plans.create("example", {"commit": "1" * 40}, {})
            plans.create("another", {"commit": "2" * 40}, {})
            with db:
                db.execute("UPDATE update_plans SET state='fixture malformed' WHERE id=?", (malformed.id,))
        with patch.object(engineer, "load_config", return_value=self.status_config), \
                redirect_stdout(StringIO()) as output:
            engineer.status(SimpleNamespace(config=self.path / "engineer.json"))
        result = json.loads(output.getvalue())
        self.assertEqual(result["modelJobs"], {"queued": 1})
        self.assertEqual(result["updateError"], "Engineer update status unavailable (ValueError)")
        self.assertEqual(set(result["update"]), {"enabled", "plannerInstalled"})
        self.assertNotIn("summaryError", result)

    def test_status_without_a_journal_does_not_report_empty_plan_counts(self):
        self.database.unlink()
        with patch.object(engineer, "load_config", return_value=self.status_config), \
                redirect_stdout(StringIO()) as output:
            engineer.status(SimpleNamespace(config=self.path / "engineer.json"))
        result = json.loads(output.getvalue())
        self.assertEqual(set(result["update"]), {"enabled", "plannerInstalled"})
        self.assertNotIn("updateError", result)
        self.assertFalse(self.database.exists())

    def test_planner_availability_failure_keeps_intake_and_repair_status(self):
        self.handle(submission())
        with patch.object(engineer, "load_config", return_value=self.status_config), \
                patch.object(intake.updates, "installed_planner", side_effect=OSError("unreadable manifest")), \
                redirect_stdout(StringIO()) as output:
            engineer.status(SimpleNamespace(config=self.path / "engineer.json"))
        result = json.loads(output.getvalue())
        self.assertIn("localIntake", result)
        self.assertEqual(result["modelJobs"], {"queued": 1})
        self.assertEqual(result["updateError"], "Engineer update status unavailable (OSError)")
        self.assertNotIn("plans", result["update"])

    def test_the_grant_file_is_read_for_every_connection_and_fails_closed(self):
        self.assertEqual(self.handle(submission())[1][0], {"reply": "ready"})
        self.grant_file.write_text(encode_grant({0: "root"}))  # An install revokes the operator: no restart.
        self.assertEqual(self.handle(submission())[1], [{"reply": "not-authorised"}])
        for broken in ('{"00": "root"}', '{"0": "root", "0": "root"}', "not json", "[" * 2000, None):
            with self.subTest(grant=broken):
                if broken is None:
                    self.grant_file.unlink()
                else:
                    self.grant_file.write_text(broken)
                self.assertEqual(self.handle(submission(), uid=0)[1], [{"reply": "not-authorised"}])
        with patch.object(intake.threading, "Thread") as thread:
            intake.start(self.database)
        thread.assert_called_once_with(target=intake.serve, args=(self.database, self.grant_file), daemon=True)

    def test_recursive_bad_and_missing_grants_do_not_hide_a_listening_socket(self):
        server = self.start_server()
        listener = server.server
        path = self.grant_file
        with patch.object(intake, "SOCKET", self.socket), \
                patch.object(engineer, "load_config", return_value=self.status_config):
            for bad in (b"[" * 2000, b"\xff", None):
                with self.subTest(bad=str(bad)[:8]):
                    if bad is None:
                        path.unlink()
                    else:
                        path.write_bytes(bad)
                    with redirect_stdout(StringIO()) as output:
                        engineer.status(SimpleNamespace(config=self.path / "engineer.json"))
                    seen = json.loads(output.getvalue())["localIntake"]
                    self.assertEqual(seen["listener"], "listening")
                    self.assertIsNone(seen["grant"])
                    if bad is None:
                        self.assertNotIn("grantError", seen)
                    else:
                        self.assertIn("unreadable or malformed", seen["grantError"])
                self.assertEqual(intake.exchange(submission(), path=self.socket), (intake.Reply.NOT_AUTHORISED, None))
            path.write_text(encode_grant(SELF))
            self.assertEqual(intake.exchange(submission(), path=self.socket), (intake.Reply.ADMITTED, 1))
            self.assertIs(server.server, listener)

    def test_fifo_writable_and_link_grants_are_refused_before_any_body(self):
        data = self.grant_file.read_bytes()
        target = self.granted("symlink-target.json", GRANT)
        for kind in ("fifo", "writable", "symlink", "directory"):
            with self.subTest(kind=kind):
                self.grant_file.unlink()
                if kind == "directory":  # Opened, then refused by its descriptor's metadata: never an exit.
                    self.grant_file.mkdir()
                    self.addCleanup(lambda: self.grant_file.is_dir() and self.grant_file.rmdir())
                elif kind == "fifo":
                    os.mkfifo(self.grant_file)
                elif kind == "writable":
                    self.grant_file.write_bytes(data)
                    self.grant_file.chmod(0o664)
                else:
                    self.grant_file.symlink_to(target)
                conn, sent = self.handle(submission())
                self.assertEqual(sent, [{"reply": "not-authorised"}])
                conn.recv.assert_not_called()
                self.assertIn("unreadable or malformed", intake.describe()["grantError"])
                if kind == "directory":
                    self.grant_file.rmdir()

    def test_worker_answer_is_available_to_the_requester_without_an_irc_report(self):
        self.start_server()
        _, accepted = intake.exchange(submission(), path=self.socket)
        from contextlib import nullcontext
        fleet = SimpleNamespace(lease=lambda: nullcontext(SimpleNamespace(lock=engineer.LockState.FREE)), installer_lock=lambda: engineer.LockState.FREE, reapply_busy=lambda: False,
                                recent_error_ids=lambda _target: [],
                                scan=lambda: engineer.ScanResult({}, {PROXY_CHECK: True}, True, {}, sampled_at=None), root=Mock(),
                                run=lambda *a, **k: subprocess.CompletedProcess(
                                    a, 4, f"Id={a[-1]}\nLoadState=not-found\nActiveState=inactive\nJob=\n"))
        config = SimpleNamespace(state_dir=self.path, pins={}, irc=SimpleNamespace(channel="#example-engineering"))

        def answer(_settings, _state_dir, context, job_id, _root):
            self.assertEqual(job_id, accepted)
            self.assertEqual(context["operatorRequest"], submission()["text"])
            attempt_path(self.path, job_id).mkdir(parents=True)
            write_receipt(attempt_path(self.path, job_id),
                          ModelResult(ModelStatus.VERIFIED, "The fixture gateway is responding."))
            return ModelResult(ModelStatus.STOPPED)  # ignored: the next pass settles from the receipt

        with closing(sqlite3.connect(self.database)) as db:
            worker = jobs.ModelWorker(engineer_journal.Journal(db), fleet, config, self.path / "engineer.json",
                                      invoke=answer)
            worker.step()
            worker.step()
        _, receipt = intake.exchange({"op": "status", "id": accepted}, path=self.socket)
        self.assertEqual((receipt.state, receipt.answer, receipt.cause),
                         ("done", "The fixture gateway is responding.", "model verified"))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [(engineer.Outcome.ANSWERED.value,)])
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(0,)])


class CommandLineTest(Fixture):
    """engineer_requests.py, the operator's client, against the fixture socket, reading no configuration."""

    def run_cli(self, *argv):
        exchange = intake.exchange
        with patch.object(intake, "exchange", lambda body: exchange(body, path=self.socket)), \
                redirect_stdout(StringIO()) as out, redirect_stderr(StringIO()) as err:
            try:
                intake.main(list(argv))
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
        # The README's retry form: options before --, then the text, twice with one ID for one request.
        retry = "00000000-0000-4000-8000-000000000002"
        for _ in range(2):
            self.assertEqual(self.run_cli("request", "--request-id", retry, "--", "-leading text")[:2], (0, "3"))
        code, shown, _ = self.run_cli("request-status", "1")
        self.assertEqual((code, json.loads(shown)["state"]), (0, "queued"))
        for argv, message in ((("request", " "), f"at most {REQUEST_TEXT_LIMIT} bytes"),
                              (("request", "x" * 2001), "at most 2000 bytes"),
                              (("request", "bad \udcff byte"), "UTF-8"),
                              (("request", "text", "--request-id", "nope"), "valid request UUID"),
                              (("request-status", "0"), "positive Engineer request number"),
                              (("request-status", "+1"), "positive Engineer request number"),
                              (("request-status", str(2**63)), "positive Engineer request number"),
                              (("request-status", "1", "--request-id", REQUEST_ID), "unrecognized arguments"),
                              (("status",), "invalid choice")):
            with self.subTest(argv=argv):
                code, _, errors = self.run_cli(*argv)
                self.assertEqual(code, 2)
                self.assertIn(message, errors)
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(3,)])

    def test_every_unconfirmed_exit_names_the_request_id_and_a_status_retry_names_none(self):
        self.start_server()
        unconfirmed = f"Admission not confirmed. Retry the same text with --request-id {REQUEST_ID}."
        busy = sqlite3.OperationalError("database is locked")
        busy.sqlite_errorcode = engineer_journal.SQLITE_BUSY
        with patch.object(engineer_journal.Journal, "enqueue_request", side_effect=busy):
            self.assertEqual(self.run_cli("request", "Check example-captain", "--request-id", REQUEST_ID)[:2],
                             (unconfirmed, ""))
        with patch.object(intake, "exchange", side_effect=KeyboardInterrupt), self.assertRaises(SystemExit) as exit_:
            intake.main(["request", "Check example-captain", "--request-id", REQUEST_ID])
        self.assertEqual(str(exit_.exception), unconfirmed)
        with patch.object(engineer_journal.Journal, "request_result", side_effect=busy):
            code, _, _ = self.run_cli("request-status", "1")
        self.assertEqual(code, "Engineer request status unavailable; try again.")

    def test_an_unconfirmed_admission_names_the_id_to_retry_with(self):
        with patch.object(intake, "exchange", side_effect=ConnectionRefusedError), \
                self.assertRaises(SystemExit) as exit_:
            intake.main(["request", "Check example-captain", "--request-id", REQUEST_ID])
        self.assertEqual(str(exit_.exception), f"Admission not confirmed. Retry the same text with --request-id "
                                               f"{REQUEST_ID}.")

    def test_interruption_during_receipt_flush_names_the_request_id(self):
        flushed = []

        class Output(StringIO):
            def flush(self):
                flushed.append(self.getvalue())
                raise KeyboardInterrupt

        with patch.object(intake, "exchange", return_value=(intake.Reply.ADMITTED, 7)), redirect_stdout(Output()), \
             self.assertRaisesRegex(SystemExit, f"--request-id {REQUEST_ID}"):
            intake.main(["request", "Check example-captain", "--request-id", REQUEST_ID])
        self.assertEqual(flushed, ["7\n"], "the number was printed and its flush interrupted")

    def test_malformed_and_out_of_phase_replies_never_confirm_admission_or_status(self):
        ready = {"reply": "ready"}
        cases = ((ready, {}), (ready, {"reply": "admitted"}), (ready, {"reply": "admitted", "id": True}),
                 (ready, {"reply": "admitted", "id": 1, "error": "mixed"}), (ready, {"id": 1}),
                 (ready, {"error": "Engineer is busy"}), (ready, {"reply": "ready"}),
                 # A refusal from another phase, such as the handshake's after ready and the body, is not final.
                 (ready, {"reply": "not-authorised"}), (ready, {"reply": "mystery", "error": "No"}),
                 ({}, {"reply": "admitted", "id": 1}), ({"ready": True}, {"reply": "admitted", "id": 1}),
                 ({"reply": "ready", "extra": 1}, {"reply": "admitted", "id": 1}),
                 ({"reply": "admitted", "id": 1}, {}), ({"reply": "retry"}, {}),
                 # A bodyless reply is its tag alone: the server's text never reaches the operator.
                 (ready, {"reply": "reused", "error": "Server text"}), (ready, {"reply": "retry", "retry": True}),
                 # Another request's receipt, or one in a state no job has.
                 (ready, {"reply": "receipt", "id": 2, "state": "queued", "attempts": 0, "due": 0, "answer": None,
                          "cause": None}),
                 (ready, {"reply": "receipt", "id": 1, "state": "lost", "attempts": 0, "due": 0, "answer": None,
                          "cause": None}))
        for hello, reply in cases:
            with self.subTest(hello=hello, reply=reply), patch.object(intake.socket, "socket") as socket_factory:
                conn = socket_factory.return_value.__enter__.return_value
                for verb, argv, message in (("request", ("Check example-captain", "--request-id", REQUEST_ID),
                                             f"--request-id {REQUEST_ID}"),
                                            ("request-status", ("1",), "status unavailable")):
                    conn.reset_mock()
                    conn.recv.side_effect = [json.dumps(frame).encode() + b"\n" for frame in (hello, reply)]
                    with redirect_stdout(StringIO()) as output, self.assertRaisesRegex(SystemExit, message):
                        intake.main([verb, *argv])
                    self.assertEqual(output.getvalue(), "")
                    self.assertEqual(conn.sendall.call_count, int(hello == ready))

    def test_only_a_refusal_legal_in_its_phase_is_final(self):
        for hello, reply, verb, argv, message in (
                ({"reply": "not-authorised"}, None, "request", ("Check example-captain",), "Not authorised"),
                ({"reply": "ready"}, {"reply": "reused"}, "request", ("Check example-captain",), "already used"),
                ({"reply": "ready"}, {"reply": "not-found"}, "request-status", ("1",), "Request not found")):
            with self.subTest(reply=reply or hello), patch.object(intake.socket, "socket") as socket_factory:
                conn = socket_factory.return_value.__enter__.return_value
                conn.recv.side_effect = [json.dumps(frame).encode() + b"\n" for frame in (hello, reply) if frame]
                with self.assertRaises(SystemExit) as exit_:
                    intake.main([verb, *argv])
                self.assertIn(message, str(exit_.exception))
                self.assertNotIn("not confirmed", str(exit_.exception))
        # Display text alone decides nothing: a known refusal's text under an unknown kind is unconfirmed.
        with patch.object(intake.socket, "socket") as socket_factory:
            conn = socket_factory.return_value.__enter__.return_value
            conn.recv.side_effect = [json.dumps(frame).encode() + b"\n" for frame in
                                     ({"reply": "ready"}, {"reply": "refused", "error": "Not authorised"})]
            with self.assertRaisesRegex(SystemExit, f"--request-id {REQUEST_ID}"):
                intake.main(["request", "Check example-captain", "--request-id", REQUEST_ID])


class AnswerUnreachableTest(unittest.TestCase):
    def test_answers_are_not_reachable_before_update_preparation_is_enabled(self):
        self.assertEqual(set(intake.OPERATIONS), {"request", "status", "update-check"})
        with redirect_stderr(StringIO()), self.assertRaises(SystemExit):
            intake.parser().parse_args(["answer", "1", "0" * 24, "certificate"])


class LocalAnswerTest(Fixture):
    """The local answer to an update decision: unregistered until update preparation is enabled."""

    def setUp(self):
        super().setUp()
        import engineer_decisions
        from engineer_plan_model import StepState
        from engineer_plans import PlanStore
        from engineer_decisions_test import question
        self.question = question()
        with closing(sqlite3.connect(self.database)) as db:
            plans = PlanStore(db)
            self.plan = plans.create("subspace+stargate", {"subspace": "v1.1.0"}, {"subspace": "v1.0.0"}).id
            plans.ask(self.plan, self.question.key)
            step, digest = engineer_decisions.decide_step(self.question.key), "0" * 64
            plans.evaluate(self.plan, {step: digest})
            claim = plans.start_step(self.plan, step, digest)
            self.assertTrue(plans.finish_step(self.plan, step, digest, StepState.WAITING,
                                              engineer_decisions.question_record(self.question), claim=claim.token, charged=False))
        registered = patch.dict(intake.OPERATIONS, answer=intake.ANSWER)
        registered.start()
        self.addCleanup(registered.stop)

    def answer(self, option, plan=None, key=None, uid=0):
        return self.handle({"op": "answer", "plan": plan or self.plan, "key": key or self.question.key,
                            "option": option}, uid=uid)[1][1]

    def test_records_an_offered_option_once_and_shows_the_first_answer(self):
        self.assertEqual(self.answer("unoffered"), {"reply": "invalid"})
        self.assertEqual(self.answer("certificate", plan=self.plan + 1), {"reply": "not-found"})
        self.assertEqual(self.answer("certificate", key="0" * 24), {"reply": "not-found"})
        self.assertEqual(self.answer("Not An Option"), {"reply": "invalid"})
        self.assertEqual(self.answer("certificate"), {"reply": "answered", "answer": "certificate"})
        self.assertEqual(self.answer("keep-release"), {"reply": "answered", "answer": "certificate"})
        self.assertEqual(self.rows("SELECT answer FROM plan_decisions"), [("certificate",)])

    def test_only_the_administrator_answers_and_the_answer_names_them(self):
        # Even a misleading audit label cannot give a granted requester the administrator's authority.
        with patch.object(intake, "caller", return_value="local:0:root"):
            self.assertEqual(self.answer("certificate", uid=OPERATOR), {"reply": "not-authorised"})
        self.assertEqual(self.rows("SELECT answer FROM plan_decisions"), [(None,)])
        self.assertEqual(self.rows("SELECT count(*) FROM plan_decision_answerers"), [(0,)])
        self.assertEqual(self.answer("certificate"), {"reply": "answered", "answer": "certificate"})
        self.assertEqual(self.rows("SELECT answered_by FROM plan_decision_answerers"), [("local:0:root",)])
        with closing(sqlite3.connect(self.database)) as db:
            from engineer_plans import PlanStore
            self.assertEqual(PlanStore(db).decision(self.plan, self.question.key).answered_by, "local:0:root")
        # A later answer neither replaces the first nor its answerer.
        self.assertEqual(self.answer("keep-release"), {"reply": "answered", "answer": "certificate"})
        self.assertEqual(self.rows("SELECT answered_by FROM plan_decision_answerers"), [("local:0:root",)])

    def test_an_ungranted_caller_cannot_answer(self):
        _, sent = self.handle({"op": "answer", "plan": self.plan, "key": self.question.key, "option": "certificate"},
                              uid=OUTSIDER)
        self.assertEqual(sent, [{"reply": "not-authorised"}])
        self.assertEqual(self.rows("SELECT answer FROM plan_decisions"), [(None,)])

    def test_a_local_answer_records_the_sudo_user_who_ran_it(self):
        sent = {"op": "answer", "plan": self.plan, "key": self.question.key, "option": "certificate"}
        self.assertEqual(self.handle({**sent, "sudoUser": "Bad User"}, uid=0)[1][1], {"reply": "invalid"})
        self.assertEqual(self.handle({**sent, "sudoUser": "example-admin"}, uid=0)[1][1],
                         {"reply": "answered", "answer": "certificate"})
        self.assertEqual(self.rows("SELECT answered_by FROM plan_decision_answerers"),
                         [("local:0:root:sudo=example-admin",)])

    def test_a_local_answer_wakes_the_decide_step(self):
        import engineer_decisions
        step = engineer_decisions.decide_step(self.question.key)
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("UPDATE plan_steps SET due=? WHERE plan=? AND step=?", (2 ** 40, self.plan, step))
        self.assertEqual(self.answer("certificate"), {"reply": "answered", "answer": "certificate"})
        self.assertEqual(self.rows(f"SELECT due FROM plan_steps WHERE step='{step}'"), [(0,)])

    def test_an_unanswered_final_plan_is_no_longer_answerable(self):
        from engineer_plans import PlanState, PlanStore

        with closing(sqlite3.connect(self.database)) as db:
            plans = PlanStore(db)
            self.assertTrue(plans.transition(plans.get(self.plan), PlanState.ABANDONED))
        self.assertEqual(self.answer("certificate"), {"reply": "not-found"})
        self.assertEqual(self.rows("SELECT answer FROM plan_decisions"), [(None,)])

    def test_the_client_says_which_answer_stands(self):
        # The listener reads the peer's UID from the socket: an operator, then root, as the kernel would report them.
        self.start_server(self.grant_file)
        exchange = intake.exchange
        self.enterContext(patch.object(intake, "exchange", lambda body: exchange(body, path=self.socket)))
        answer = SimpleNamespace(plan=self.plan, key=self.question.key, option="keep-release")
        with patch.object(intake, "peer_uid", lambda _conn: OPERATOR):
            with self.assertRaisesRegex(SystemExit, "Not authorised"):
                intake.send_answer(answer)
        with patch.object(intake, "peer_uid", lambda _conn: 0), \
                patch.dict(os.environ, {"SUDO_USER": "example-admin"}):
            with redirect_stdout(StringIO()) as output:
                intake.send_answer(answer)
            self.assertEqual(output.getvalue(), "keep-release\n")
            for option, message in (("certificate", "Already answered: keep-release"), ("unoffered", "no such option")):
                with self.subTest(option=option), self.assertRaisesRegex(SystemExit, message):
                    intake.send_answer(SimpleNamespace(plan=self.plan, key=self.question.key, option=option))
        self.assertEqual(self.rows("SELECT answered_by FROM plan_decision_answerers"),
                         [("local:0:root:sudo=example-admin",)])

if __name__ == "__main__":
    unittest.main()
