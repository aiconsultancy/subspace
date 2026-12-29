#!/usr/bin/python3
"""Admit local operator requests over a Unix socket, without depending on chat or the network.

As a command, engineer_requests.py request TEXT and request-status NUMBER are the operator's client: it reads no
configuration, as an operator cannot read engineer.json, only reach the socket. The long-running service
(engineer.py run) listens on SOCKET in a daemon thread. systemd makes its runtime directory when the service
starts and removes it when it stops, so no earlier socket is ever there to replace, and the listener's state can be
read from the filesystem alone (intake_state).

The listener answers one caller at a time, on purpose. It checks the caller's Linux user before reading anything, its
UID and the account name that UID has now against the grant, read from its file for every connection,
so a revocation applies as soon as an install writes it. Peer credentials carry only a UID, so accounts that share one
cannot be told apart: an install refuses a requester whose name is not its UID's passwd name. Only root and the
listed requesters can hold the listener, each for at most one read deadline and the journal's bounded busy wait. A
caller that times out retries with the same request ID, which is idempotent. Concurrent handlers and an overload
policy would be more machinery than a local operator intake needs."""

import argparse
from collections import namedtuple
from contextlib import closing, contextmanager, nullcontext, suppress
from dataclasses import asdict, fields
from enum import Enum
import json
import os
import re
from pathlib import Path
import socket
import sqlite3
import struct
import sys
import threading
import time
import uuid

import engineer_grant
from fleet_validate import LINUX_USER
import engineer_update_entry as updates
import people
from engineer_journal import BUSY_MS, Journal, JournalDataError, RequestReused, contention
from engineer_model import (ENGINEER_RUNTIME, REQUEST_TEXT_LIMIT, JobState, Receipt, Request,
                            valid_request_number, valid_text)

SOCKET = Path("/run") / ENGINEER_RUNTIME / "request.sock"
# bytes: one local request or reply frame, which any valid receipt fits (engineer_model's ANSWER_BYTES and CAUSE_BYTES,
# even with every byte escaped).
MAX_FRAME = 16 * 1024
ORIGIN = "local"
# The caller who may answer an update decision: root, the installation's administrator. Other granted requesters may
# ask for repairs and updates, not choose how the installation changes. Any automation running as root may answer too.
ADMINISTRATOR = 0
TIMEOUT = 2
# How long a client waits for each reply, the hello included. The server reads a body within TIMEOUT, and admission
# waits up to BUSY_MS for each journal lock it takes, the write lock and then the commit, so that a request made
# during a busy repair pass waits for it rather than being refused. The listener answers one caller at a time, so a
# caller queued behind another can still time out: its result is then unconfirmed, and it retries with the same
# request ID.
ANSWER_TIMEOUT = TIMEOUT + 2 * BUSY_MS / 1000 + 1
PEERCRED = struct.Struct("iII")  # Linux struct ucred: pid_t, uid_t, gid_t.
LONGEST_BACKOFF = 60


class Reply(str, Enum):
    """A reply's tag: all a bodyless reply carries. The client shows its own text for each refusal."""
    READY = "ready"
    ADMITTED = "admitted"
    RECEIPT = "receipt"
    RETRY = "retry"
    UNAVAILABLE = "unavailable"
    NOT_AUTHORISED = "not-authorised"
    INVALID = "invalid"
    REUSED = "reused"
    NOT_FOUND = "not-found"
    ANSWERED = "answered"
    REASKED = "reask-recorded"
    DEPLOY = "deploy-admitted"
    DEPLOY_STATUS = "deploy-records"
    WAITING = "supersede-requested"
    REFUSED = "control-refused"
    CHECK = "check-admitted"
    REPAIR = "repair-admitted"
    DEFER = "deferred"
    RESUME = "resumed"
    UPDATE_QUEUED = "update-queued"
    UPDATE_UNCONFIRMED = "update-unconfirmed"


REFUSALS = {Reply.WAITING: "Supersession requested. Check deployment status before submitting again.",
            Reply.REFUSED: "Deployment control refused. Check the plan, target and active deployment.",
            Reply.NOT_AUTHORISED: "Not authorised", Reply.INVALID: "Invalid request or oversized body",
            Reply.UNAVAILABLE: "Engineer request unavailable.",
            Reply.REUSED: "That request ID was already used for other text. Send it without --request-id.",
            Reply.NOT_FOUND: "Request not found"}


def describe():
    """The grant in effect, a dict or None, why it cannot be read if it cannot (grantError: every request is then
    refused), and the listener as observed."""
    path = engineer_grant.PATH
    status = {"grant": None, "listener": intake_state(SOCKET), "publicationGuard": engineer_grant.guarded(path),
              "lockHealth": engineer_grant.lock_health(path)}
    try:
        grant = engineer_grant.effective(path)
    except (ValueError, engineer_grant.GrantUnreadable):
        return {**status, "grantError": f"{path} unreadable or malformed; every request is refused"}
    return {**status, "grant": None if grant is None else {str(uid): name for uid, name in grant.items()}}


def bare(body):
    if body:
        raise ValueError("Invalid Engineer reply")


def admitted(body):
    if body.keys() != {"id"} or not valid_request_number(body["id"]):
        raise ValueError("Invalid Engineer reply")
    return body["id"]


def receipt_body(receipt):
    return {**asdict(receipt), "state": receipt.state.value}


def decode_receipt(body):
    if body.keys() != {field.name for field in fields(Receipt)}:
        raise ValueError("Invalid Engineer request receipt")
    return Receipt(**{**body, "state": JobState(body["state"])})


def decode_request(peer, frame):
    return Request(peer.channel, canonical_request_id(frame.get("requestID")), frame.get("text"))


def decode_status(peer, frame):
    """(who, number): every caller, root included, sees only their own requests."""
    if not valid_request_number(frame.get("id")):
        raise ValueError("Invalid request number")
    return peer.channel, frame["id"]


def submit_request(journal, request):
    try:
        return Reply.ADMITTED, {"id": journal.enqueue_request(request)}
    except RequestReused:
        return Reply.REUSED, {}


def request_status(journal, query):
    receipt = journal.request_result(*query)
    return (Reply.NOT_FOUND, {}) if receipt is None else (Reply.RECEIPT, receipt_body(receipt))


def decode_update(_peer, frame):
    if frame.keys() != {"op"}:
        raise ValueError("An update check takes no arguments")
    return None


def queue_update(_journal, _query):
    receipt = {updates.Submission.QUEUED: Reply.UPDATE_QUEUED, updates.Submission.UNAVAILABLE: Reply.UNAVAILABLE,
               updates.Submission.UNCONFIRMED: Reply.UPDATE_UNCONFIRMED}
    return receipt[updates.request_update()], {}


def answered(body):
    if body.keys() != {"answer"} or not isinstance(body["answer"], str):
        raise ValueError("Invalid Engineer reply")
    return body["answer"]


def attribution(peer, frame):
    """Only root may act. Attribute a sudo invocation to the user of the root-run client."""
    sudo = frame.get("sudoUser")
    if sudo is not None and (not isinstance(sudo, str) or not LINUX_USER.fullmatch(sudo)):
        raise ValueError("Invalid sudo user")
    channel = f"{peer.channel}:sudo={sudo}" if sudo else peer.channel
    return channel, peer.uid == ADMINISTRATOR


def decode_decision(peer, frame):
    import engineer_decisions
    plan, key = frame.get("plan"), frame.get("key")
    if not valid_request_number(plan) or not isinstance(key, str) or not engineer_decisions.KEY.fullmatch(key):
        raise ValueError("Invalid decision")
    return (*attribution(peer, frame), plan, key)


PlanChoice = namedtuple("PlanChoice", "plan key")


def decode_answer(peer, frame):
    import engineer_decisions

    if {"deploy", "attempt", "targetDigest"} & frame.keys():
        from engineer_deploy_choices import Choice
        if not frame.keys() <= {"op", "deploy", "attempt", "targetDigest", "key", "option", "sudoUser"}:
            raise ValueError("Mixed decision selectors")
        choice = Choice(frame["deploy"], frame["attempt"], frame["targetDigest"], frame["key"])
        channel, admin = attribution(peer, frame)
    else:
        channel, admin, plan, key = decode_decision(peer, frame)
        choice = PlanChoice(plan, key)
    option = frame.get("option")
    if not isinstance(option, str) or not engineer_decisions.OPTION_ID.fullmatch(option):
        raise ValueError("Invalid option")
    return channel, admin, choice, option


def decode_reask(peer, frame):
    attempt = frame.get("attempt")
    if not isinstance(attempt, str) or not re.fullmatch("[0-9a-f]{32}", attempt):
        raise ValueError("Invalid proposal attempt")
    return (*decode_decision(peer, frame), attempt)


def request_reask(journal, query):
    from engineer_plans import PlanStore

    channel, admitted, plan, key, attempt = query
    if not admitted:
        return Reply.NOT_AUTHORISED, {}
    if not PlanStore(journal.db).request_reask(plan, key, attempt, channel):
        return Reply.NOT_FOUND, {}
    return Reply.REASKED, {}


def answer_decision(journal, query):
    """Record the answer, and the channel that gave it, if the caller is the administrator and the plan asked the
    question and offered the option. A decision keeps its first answer, which the reply carries, so an answer that came
    first through the Decisions API is shown, not replaced."""
    import engineer_decisions
    from engineer_plans import PlanStore

    channel, admitted, choice, option = query
    if not admitted:
        return Reply.NOT_AUTHORISED, {}
    if not isinstance(choice, PlanChoice):
        from engineer_deploy_choices import NotOffered, answer_local
        try:
            answer = answer_local(journal.db, choice, option, channel)
        except NotOffered:
            return Reply.INVALID, {}
        except ValueError:
            return Reply.UNAVAILABLE, {}
        return (Reply.ANSWERED, {"answer": answer}) if answer is not None else (Reply.NOT_FOUND, {})
    plan, key = choice
    plans = PlanStore(journal.db)
    step = next((step for step in plans.steps(plan) if step.name == engineer_decisions.decide_step(key)), None)
    if plans.decision(plan, key) is None or step is None:
        return Reply.NOT_FOUND, {}
    if option not in engineer_decisions.recorded_options(step):
        return Reply.INVALID, {}
    # The decide step may be waiting on a slow schedule: it becomes due now, to take the answer.
    plans.answer(plan, key, option, by=channel, wake=engineer_decisions.decide_step(key))
    recorded = plans.decision(plan, key)
    if recorded.answer is None:  # Existing but no longer answerable; preserve the protocol's existing refusal.
        return Reply.NOT_FOUND, {}
    return Reply.ANSWERED, {"answer": recorded.answer}


# Each operation decodes (peer, frame) into a query and handles (journal, query) to produce a reply. An operation
# can also return any COMMON reply. Anything else leaves the result unconfirmed.
HELLO = {Reply.READY: bare, Reply.NOT_AUTHORISED: bare}
COMMON = {Reply.RETRY: bare, Reply.INVALID: bare, Reply.UNAVAILABLE: bare}
Peer = namedtuple("Peer", "uid channel")
Operation = namedtuple("Operation", "name writes decode handle replies")
OPERATIONS = {op.name: op for op in (
    Operation("request", True, decode_request, submit_request, {Reply.ADMITTED: admitted, Reply.REUSED: bare}),
    Operation("status", False, decode_status, request_status, {Reply.RECEIPT: decode_receipt, Reply.NOT_FOUND: bare}),
    Operation("update-check", False, decode_update, queue_update, {Reply.UPDATE_QUEUED: bare, Reply.UPDATE_UNCONFIRMED: bare}),
)}
# A local answer to an update decision. Not in OPERATIONS until update preparation is enabled (SUB-174 PR 13), with
# answer_verb. Its single short IMMEDIATE transaction is the plan store's own, so it takes no request write slot.
ANSWER = Operation("answer", False, decode_answer, answer_decision,
                   {Reply.ANSWERED: answered, Reply.NOT_FOUND: bare, Reply.NOT_AUTHORISED: bare})


REASK = Operation("reask", False, decode_reask, request_reask,
                  {Reply.REASKED: bare, Reply.NOT_FOUND: bare, Reply.NOT_AUTHORISED: bare})


def deploy_operations():
    import engineer_deploy_requests as controls

    def operation(name, decoder, action, success, parse_body, *, admin):
        def decode(peer, frame):
            channel = peer.channel
            if admin and "sudoUser" in frame:
                sudo = frame.pop("sudoUser")
                if not isinstance(sudo, str) or not LINUX_USER.fullmatch(sudo):
                    raise ValueError("Invalid sudo user")
                channel += f":sudo={sudo}"
            return peer.uid == ADMINISTRATOR or not admin, channel, decoder(peer, frame)

        def handle_control(journal, query):
            allowed, channel, args = query
            if not allowed:
                return Reply.NOT_AUTHORISED, {}
            try:
                body = action(journal.db, **args)
                result = (Reply.WAITING, {"id": body["waiting"]}) if "waiting" in body else (success, body)
            except controls.UnknownRun:
                return Reply.NOT_FOUND, {}
            except controls.deploys.DeployRefused:
                return Reply.REFUSED, {}
            except (OSError, ValueError, LookupError):
                return Reply.UNAVAILABLE, {}
            if admin:
                print(f"Engineer {name} by {channel} {result[0].value} "
                      f"key={result[1].get('key', args.get('key', 'fleet'))}", file=sys.stderr, flush=True)
            return result

        allowed = {success: parse_body, Reply.NOT_FOUND: bare, Reply.NOT_AUTHORISED: bare, Reply.REFUSED: bare}
        if name == "deploy":
            allowed[Reply.WAITING] = admitted
        return Operation(name, False, decode, handle_control, allowed)

    def read_runs(db, **args):
        return controls.lookup(db, MAX_FRAME, **args)

    def repair(journal, request):
        kind, body = submit_request(journal, request)
        return (Reply.REPAIR if kind == Reply.ADMITTED else kind), body

    return {op.name: op for op in (
        operation("deploy", controls.deploy, controls.submit, Reply.DEPLOY, controls.deployed, admin=True),
        operation("deploy-status", controls.selector, read_runs, Reply.DEPLOY_STATUS, controls.records, admin=False),
        operation("check-now", controls.no_args, controls.check, Reply.CHECK, controls.checked, admin=False),
        Operation("repair", True, controls.repair, repair, {Reply.REPAIR: admitted, Reply.REUSED: bare}),
        operation("defer", controls.defer, controls.hold, Reply.DEFER, bare, admin=True),
        operation("resume", controls.resume, controls.release, Reply.RESUME, bare, admin=True),
    )}


if updates.UPDATE_ENABLED:
    OPERATIONS.update(deploy_operations())
    OPERATIONS.update(answer=ANSWER, reask=REASK)


def replies(operation):
    return {**operation.replies, **COMMON}


def authorised_name(path, uid):
    """Read both the effective grant and the peer's current passwd identity, never cached across body reads."""
    try:
        name = (engineer_grant.effective(path) or {}).get(uid)
        return name if name is not None and people.Accounts().matches(uid, name) else None
    except (ValueError, OSError):
        return None


def peer_uid(conn):
    return PEERCRED.unpack(conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))[1]


def encode_frame(value):
    return json.dumps(value, ensure_ascii=False).encode("utf-8")


def send(conn, value):
    conn.sendall(encode_frame(value) + b"\n")


def receive(conn, timeout=TIMEOUT):
    deadline = time.monotonic() + timeout
    data = b""
    while len(data) <= MAX_FRAME:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("Request deadline exceeded")
        conn.settimeout(left)
        part = conn.recv(MAX_FRAME + 1 - len(data))
        if not part:
            break
        data += part
        if b"\n" in data:
            # The first newline ends the frame, wherever recv() split the stream; anything after it is ignored.
            frame = data.split(b"\n", 1)[0]
            if len(frame) <= MAX_FRAME:
                value = json.loads(frame)
                if isinstance(value, dict):
                    return value
            break
    raise ValueError("Invalid or oversized request frame")


def caller(uid, name):
    """A local request's caller: this intake and the Linux user who asked, by UID and name, so a UID recycled under
    another name sees none of the earlier requests."""
    return f"{ORIGIN}:{uid}:{name}"


def canonical_request_id(key):
    if not isinstance(key, str):
        raise ValueError("A request ID must be text")
    return str(uuid.UUID(key))


def failure(error):
    """A log-safe name for error: its class, and SQLite's result code if it has one, never its message, which can
    quote stored request text."""
    code = getattr(error, "sqlite_errorcode", None)
    return type(error).__name__ + ("" if code is None else f" (SQLite result code {code})")


def reply(conn, allowed, kind, body=None):
    """Send a reply of kind, which must be one allowed here. Every reply fits a frame: the journal stores and reads
    back only bounded receipt fields."""
    if kind not in allowed:
        raise ValueError(f"Illegal Engineer reply in this phase: {kind}")
    conn.settimeout(TIMEOUT)
    send(conn, {"reply": kind, **(body or {})})


def log(op, reason):
    """Say why op was not answered, without anything the caller sent or the journal holds (failure)."""
    print(f"Engineer local request not answered: {op} {reason}", file=sys.stderr, flush=True)


def handle(conn, journal, grant_path, credentials=None):
    """Answer one caller. True only after an operation reply is delivered, which resets the listener's backoff; a busy
    journal asks the caller to retry. Other SQLite errors also restart the listener; malformed stored data makes just
    that request unavailable."""
    conn.settimeout(TIMEOUT)
    try:
        uid = (credentials or peer_uid)(conn)
        # Authorise before the client sends its body: the peer's UID, and the name it has now, as the grant in
        # effect now names it. No claimed identity is consulted.
        name = authorised_name(grant_path, uid)
        if name is None:
            reply(conn, HELLO, Reply.NOT_AUTHORISED)
            return False
        reply(conn, HELLO, Reply.READY)
        peer = Peer(uid, caller(uid, name))
        try:
            frame = receive(conn)
            operation = OPERATIONS[frame.get("op")]
            query = operation.decode(peer, frame)
        except (KeyError, TypeError, ValueError, RecursionError):
            reply(conn, COMMON, Reply.INVALID)
            return False
        # A revocation while the body arrived must not wait for, or hold, SQLite's writer.
        if authorised_name(grant_path, uid) != name:
            reply(conn, COMMON, Reply.RETRY)
            return False
        try:
            # Do not hold up an install while waiting for SQLite. Publication never acquires the SQLite writer;
            # the reverse wait is bounded by SHARED_WAIT, then our empty SQLite transaction is rolled back.
            slot = journal.request_write_slot() if operation.writes else nullcontext()
            with slot, engineer_grant.admission_lock(grant_path):
                if authorised_name(grant_path, uid) != name:
                    reply(conn, COMMON, Reply.RETRY)
                    return False
                # Update admission stays under the grant lock: even the bounded, non-blocking request to systemd
                # must not start after the installer's revocation of this peer has committed.
                kind, body = operation.handle(journal, query)
                reply(conn, replies(operation), kind, body)
                return True
        except engineer_grant.LockBusy:
            reply(conn, COMMON, Reply.RETRY)
        except engineer_grant.LockUnavailable as error:
            log(operation.name, str(error))
            reply(conn, COMMON, Reply.UNAVAILABLE)
        except sqlite3.Error as error:
            log(operation.name, f"failed: {failure(error)}")
            with suppress(OSError):
                reply(conn, COMMON, Reply.RETRY)
            if not contention(error):
                raise
        except JournalDataError as error:
            log(operation.name, f"failed: {type(error).__name__}")
            reply(conn, COMMON, Reply.UNAVAILABLE)
        return False
    except (OSError, struct.error):
        return False  # An unconfirmed result, which the client retries with the same request ID.


@contextmanager
def listener(path):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        try:
            # Anyone may connect: the requesters share no group, and handle() checks SO_PEERCRED before it reads
            # a body, so only the grant's requesters are heard.
            path.chmod(0o666)
            server.listen(16)
            yield server
        finally:
            with suppress(FileNotFoundError):
                path.unlink()


def intake_state(path=SOCKET):
    """The listener's state, from the filesystem alone: stopped without its runtime directory, which systemd removes
    with the service, listening while its socket is there, and otherwise retrying."""
    return "stopped" if not path.parent.is_dir() else "listening" if path.is_socket() else "retrying"


def serve(database, grant_path, path=SOCKET, sleep=time.sleep):
    """Listen on path for the life of the service, answering one caller at a time with the grant in grant_path. Any
    failure, a failed accept() included (out of descriptors, say), closes and removes the socket, so status shows
    retrying, is logged by the step that failed and its failure(), never its message, and is retried with a backoff
    that resets only on a final reply from the journal."""
    failures = 0
    while True:
        step = "opening the journal"
        try:
            with closing(sqlite3.connect(database)) as db:
                journal = Journal(db)
                step = "listening"
                with listener(path) as server:
                    while True:
                        step = "accepting a caller"
                        conn, _ = server.accept()
                        step = "answering a caller"
                        with conn:
                            if handle(conn, journal, grant_path):
                                failures = 0
        except Exception as error:  # noqa: BLE001 - intake must outlive any failure, and say so.
            failures += 1
            print(f"Engineer local request listener unavailable after {step} failed: {failure(error)}",
                  file=sys.stderr, flush=True)
            sleep(min(LONGEST_BACKOFF, 2 ** min(failures, 6)))


def start(database):
    """Run serve() in a daemon thread, which ends with the service. Without a grant file it refuses every caller."""
    thread = threading.Thread(target=serve, args=(database, engineer_grant.PATH), daemon=True)
    thread.start()
    return thread


def parse(allowed, frame):
    """(kind, parsed body) of a reply frame, if its kind is allowed and its body parses."""
    kind = frame.get("reply")
    if not isinstance(kind, str) or kind not in allowed:
        raise ValueError("Unexpected Engineer reply")
    return Reply(kind), allowed[kind]({key: value for key, value in frame.items() if key != "reply"})


def exchange(request, path=SOCKET):
    """(kind, parsed body) of the Engineer's reply to request: a refusal of the caller in the handshake, or one of
    the replies request's operation may end with."""
    allowed = replies(OPERATIONS[request["op"]])
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(TIMEOUT)
        conn.connect(str(path))
        hello = parse(HELLO, receive(conn, ANSWER_TIMEOUT))
        if hello[0] is not Reply.READY:
            return hello
        conn.settimeout(TIMEOUT)
        send(conn, request)
        return parse(allowed, receive(conn, ANSWER_TIMEOUT))


# argparse's converters for the request verbs.
def request_text(value):
    if not valid_text(value, REQUEST_TEXT_LIMIT):
        raise argparse.ArgumentTypeError(f"Request must be non-empty UTF-8 text of at most {REQUEST_TEXT_LIMIT} bytes.")
    return value


def request_id(value):
    try:
        return canonical_request_id(value)
    except ValueError:
        raise argparse.ArgumentTypeError("Expected a valid request UUID.") from None


def request_number(value):
    if not (value.isascii() and value.isdecimal() and len(value) <= 19 and valid_request_number(int(value))):
        raise argparse.ArgumentTypeError("Expected a positive Engineer request number.")
    return int(value)


def parser():
    top = argparse.ArgumentParser(description="Ask the Chief Engineer to do something, or show one of your requests.")
    verbs = top.add_subparsers(dest="verb", required=True)
    request = verbs.add_parser("request", help="ask the Engineer to do something; put -- before text starting -")
    request.add_argument("text", type=request_text)
    request.add_argument("--request-id", type=request_id, help="the UUID printed when admission was not confirmed")
    request.set_defaults(handler=submit)
    status = verbs.add_parser("request-status", help="show one of your requests")
    status.add_argument("number", type=request_number)
    status.set_defaults(handler=lookup)
    update = verbs.add_parser("update-check", help="ask the Engineer to prepare an update")
    update.set_defaults(handler=update_check)
    if updates.UPDATE_ENABLED:
        import engineer_deploy_requests
        engineer_deploy_requests.verbs(verbs, deploy_control, request_number, request_id)
        answer_verb(verbs)
        retry = verbs.add_parser("reask", help="permit one more proposal after checking the earlier send")
        retry.add_argument("plan", type=request_number)
        retry.add_argument("key")
        retry.add_argument("attempt", help="the reask value in the waiting step result")
        retry.set_defaults(handler=send_reask)
    return top


def exchange_or_retry(request):
    try:
        return exchange(request)
    except (OSError, ValueError, TypeError, RecursionError, KeyboardInterrupt):
        return Reply.RETRY, None


def deploy_control(args):
    request = {k: v for k, v in vars(args).items() if k not in ("handler", "verb") and v is not None}
    request["op"] = args.verb
    if args.verb in ("deploy", "defer", "resume") and os.environ.get("SUDO_USER"):
        request["sudoUser"] = os.environ["SUDO_USER"]
    kind, body = exchange_or_retry(request)
    if kind is Reply.WAITING:
        sys.exit(f"Supersession requested. Check deploy-status --id {body} before submitting again.")
    if kind in REFUSALS:
        sys.exit(REFUSALS[kind])
    if kind is not Reply.RETRY:
        if kind is Reply.REPAIR:
            body = {"id": body}
        try:
            print(json.dumps({"reply": kind.value, **(body or {})}), flush=True)
            return
        except (OSError, KeyboardInterrupt):
            pass
    hint = " Retry with --request-id " + request["requestID"] if "requestID" in request else ""
    sys.exit("Engineer control unconfirmed." + hint)


def update_check(_args):
    kind, _ = exchange_or_retry({"op": "update-check"})
    if kind is Reply.UPDATE_QUEUED:
        print("Engineer update check queued.")
        return
    if kind is Reply.UNAVAILABLE:
        sys.exit("Engineer update preparation is not available in this installation.")
    sys.exit(REFUSALS.get(kind, "Engineer update check was not confirmed. "
                               "Inspect systemctl list-jobs and the update unit before retrying."))


def answer_verb(verbs):
    """The answer verb, for when the Decisions API cannot take the answer."""
    answer = verbs.add_parser("answer", help="answer an update or deployment recovery decision locally")
    answer.add_argument("plan", nargs="?", type=request_number)
    answer.add_argument("--deploy", type=request_number)
    answer.add_argument("--attempt", type=request_number)
    answer.add_argument("--target-digest")
    answer.add_argument("key", help="the decision key, after engineer- in its tag")
    answer.add_argument("option", help="the option ID to choose")
    answer.set_defaults(handler=send_answer)


def main(argv=None):
    args = parser().parse_args(argv)
    args.handler(args)


def submit(args):
    """Send args.text and print its request number. Whenever admission is not confirmed, as after a timeout, Ctrl-C,
    a retryable or an unexpected reply, it names the request ID, args.request_id or a new UUID, a retry must reuse."""
    key = args.request_id or str(uuid.uuid4())
    kind, number = exchange_or_retry({"op": "request", "requestID": key, "text": args.text})
    if kind is Reply.ADMITTED:
        try:
            print(number, flush=True)
            return
        except (OSError, KeyboardInterrupt):
            kind = Reply.RETRY
    sys.exit(REFUSALS.get(kind, f"Admission not confirmed. Retry the same text with --request-id {key}."))


def lookup(args):
    """Print the state and result of the caller's request args.number."""
    kind, receipt = exchange_or_retry({"op": "status", "id": args.number})
    if kind is Reply.RECEIPT and receipt.id == args.number:
        print(json.dumps(receipt_body(receipt)))
        return
    sys.exit(REFUSALS.get(kind, "Engineer request status unavailable; try again."))


def send_reask(args):
    sudo = os.environ.get("SUDO_USER")
    kind, _ = exchange_or_retry({"op": "reask", "plan": args.plan, "key": args.key, "attempt": args.attempt,
                                **({"sudoUser": sudo} if sudo else {})})
    if kind is Reply.REASKED:
        print("Recorded. The planner will check for an existing proposal before sending.")
        return
    if kind is Reply.NOT_FOUND:
        sys.exit("This attempt is no longer eligible. Inspect the waiting step.")
    sys.exit(REFUSALS.get(kind, "Re-ask not confirmed. Inspect the waiting step before retrying."))


def send_answer(args):
    """Submit a plan or attempt-bound answer and show which answer stands."""
    sudo = os.environ.get("SUDO_USER")
    selector = {"deploy": getattr(args, "deploy", None), "attempt": getattr(args, "attempt", None),
                "targetDigest": getattr(args, "target_digest", None)}
    if args.plan is not None and all(v is None for v in selector.values()):
        selector = {"plan": args.plan}
    elif args.plan is not None or any(v is None for v in selector.values()):
        sys.exit("Supply a plan or all of --deploy, --attempt and --target-digest.")
    kind, answer = exchange_or_retry({"op": "answer", **selector, "key": args.key, "option": args.option,
                                      **({"sudoUser": sudo} if sudo else {})})
    if kind is Reply.ANSWERED:
        if answer != args.option:
            sys.exit(f"Already answered: {answer}")
        print(answer)
        return
    messages = {Reply.NOT_FOUND: "That plan has no such decision." if args.plan else "No matching current deployment decision.",
                Reply.INVALID: "That decision has no such option."}
    sys.exit(messages.get(kind) or REFUSALS.get(kind, "Answer not confirmed; try again."))


if __name__ == "__main__":
    main()
