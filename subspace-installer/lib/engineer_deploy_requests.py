"""Local deployment controls. Admission uses the socket's existing grant and never runs a job inline."""

import json
import re
import uuid

import engineer_deploy_status as status
import engineer_deploys as deploys
from engineer_model import Request, valid_request_number, valid_text
from engineer_plans import checked_name, digest


class UnknownRun(LookupError):
    """The requested deployment does not exist."""


def require(condition):
    if not condition:
        raise ValueError("Invalid deployment control")


def fingerprint(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value)


def arguments(frame, *fields):
    require(frame.keys() <= {"op", *fields})
    args = {k: v for k, v in frame.items() if k != "op"}
    if "key" in args:
        require(fingerprint(args["key"]))
    if "rollout" in args:
        checked_name(args["rollout"])
    return args


def request_id(args):
    key = args.pop("requestID")
    require(isinstance(key, str))
    return str(uuid.UUID(key))


def deploy(_peer, frame):
    args = arguments(frame, "requestID", "plan", "targetDigest", "components", "rollout", "retry", "now")
    require(valid_request_number(args["plan"]) and fingerprint(args["targetDigest"]))
    for flag in ("now", "retry"):
        require(type(args.get(flag, False)) is bool)
    if "components" in args:
        names = args["components"]
        require(isinstance(names, list) and names and all(isinstance(n, str) for n in names))
    args["target_digest"] = args.pop("targetDigest")
    args["request_id"] = request_id(args)
    return args


def selector(_peer, frame):
    args = arguments(frame, "rollout", "after", "key", "id")
    if "after" in args:
        require(args.keys() == {"rollout", "after"} and valid_request_number(args["after"]))
    else:
        require(len(args) == 1)
    if "id" in args:
        require(valid_request_number(args["id"]))
    return args


def no_args(_peer, frame):
    return arguments(frame)


def repair(peer, frame):
    args = arguments(frame, "target", "requestID")
    target = args.get("target")
    require("target" not in args or target is not None)
    return Request(peer.channel, request_id(args), "Check health and repair faults.", target)


def defer(_peer, frame):
    args = arguments(frame, "key", "reason", "until", "requestID")
    args["request_id"] = request_id(args)
    require(valid_text(args["reason"], deploys.REASON_LIMIT))
    if "until" in args:
        require(valid_request_number(args["until"]))
    return args


def resume(_peer, frame):
    args = arguments(frame, "key", "requestID")
    args["request_id"] = request_id(args)
    return args


def record(db, row):
    """Keep installer inputs, free text, recovery data and evidence off the socket."""
    target = digest(row["target"])
    key = None
    if row["state"] in ("failed", "restored") and "deploy_decisions" in status.tables(db):
        pending = db.execute("SELECT key FROM deploy_decisions WHERE deploy=? AND attempt=? AND target_digest=? "
                             "AND disposition='open'", (row["id"], row["attempts"], target)).fetchone()
        key = pending[0] if pending else None
    choice = key if isinstance(key, str) and re.fullmatch("[a-f0-9]{24}", key) else None
    return status.run(row, choice=choice, plan=row["plan"], scope=row["scope"], attempt=row["attempts"],
                      targetDigest=target, due=row["due"], updated=row["updated"],
                      pending=row["control"].get("request"))


def lookup(db, limit, **args):
    if "rollout" not in args:
        row = deploys.get(db, **args)
        if not row:
            raise UnknownRun
        rows = [row]
    else:
        rows = deploys.runs_for_rollout(db, **args, limit=33)
    runs = []
    for row in rows:
        item = record(db, row)
        # Reserve space for the reply tag and the continuation cursor.
        if len(json.dumps([*runs, item]).encode()) + 96 > limit or len(runs) == 32:
            if not runs:
                raise ValueError("Deployment record exceeds the frame limit")
            return {"runs": runs, "after": runs[-1]["id"]}
        runs.append(item)
    return {"runs": runs}


def change_hold(operation, db, args):
    try:
        result = deploys.local_control(db, operation=operation, **args)
    except LookupError as error:
        if type(error) is LookupError:
            raise UnknownRun from error
        raise
    if not result["ok"]:
        raise deploys.DeployRefused("Too late to hold this run")
    return {}


def hold(db, **args):
    return change_hold("defer", db, args)


def release(db, **args):
    return change_hold("resume", db, args)


def submit(db, request_id, plan, target_digest, components=None, rollout=None, retry=False, now=False):
    return deploys.local_control(db, request_id, "deploy", plan=plan, target_digest=target_digest,
                                 components=components, rollout=rollout, retry=retry, now=now)


def check(db):
    run, result = status.check_now(db)
    return {"id": run, "check": result}


def deployed(body):
    require(body.keys() == {"id", "key", "reused"} and valid_request_number(body["id"])
            and fingerprint(body["key"]) and type(body["reused"]) is bool)
    return body


def checked(body):
    require(body.keys() == {"id", "check"} and all(valid_request_number(v) for v in body.values()))
    return body


def records(body):
    require(body.keys() in ({"runs"}, {"runs", "after"}) and isinstance(body["runs"], list))
    if "after" in body:
        require(valid_request_number(body["after"]))
    for row in body["runs"]:
        require(isinstance(row, dict) and valid_request_number(row.get("id")) and fingerprint(row.get("key"))
                and fingerprint(row.get("targetDigest")) and isinstance(row.get("state"), str))
    return body


def verbs(parsers, handler, number, request_id):
    def verb(name):
        parser = parsers.add_parser(name, allow_abbrev=False)
        parser.set_defaults(handler=handler)
        return parser

    deploy = verb("deploy")
    deploy.add_argument("plan", type=number)
    deploy.add_argument("targetDigest")
    deploy.add_argument("--components", nargs="+")
    deploy.add_argument("--rollout")
    deploy.add_argument("--retry", action="store_true")
    deploy.add_argument("--now", action="store_true")
    lookup_parser = verb("deploy-status")
    lookup_parser.add_argument("--after", type=number, help="continue a rollout after this deployment ID")
    selector = lookup_parser.add_mutually_exclusive_group(required=True)
    selector.add_argument("--id", type=number)
    selector.add_argument("--key")
    selector.add_argument("--rollout")
    verb("check-now")
    repair = verb("repair")
    repair.add_argument("--target")
    defer = verb("defer")
    defer.add_argument("--key")
    defer.add_argument("--reason", required=True)
    defer.add_argument("--until", type=number, help="Unix time in seconds")
    resume_parser = verb("resume")
    resume_parser.add_argument("--key")
    for parser in (deploy, repair, defer, resume_parser):
        parser.add_argument("--request-id", dest="requestID", type=request_id, default=str(uuid.uuid4()))
