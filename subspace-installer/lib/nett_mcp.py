"""Read-only NETT issue tools for an opted-in officer's OpenCode engine."""

import json
from pathlib import Path
import sys
from urllib.parse import quote, urlencode

from nett_session import ISSUE_KEY, Profile, SessionError, Store, api, bound_actor


NAME = "nett"
VERSIONS = ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25")
MAX_LINE = 65536
TOOLS = {
    "whoami": ("Verify the named NETT officer and organisation.", {}, []),
    "get_issue": ("Read a NETT issue by its identifier.", {"identifier": {"type": "string"}}, ["identifier"]),
    "list_issues": ("Read the first page of NETT issues.", {"limit": {"type": "integer", "minimum": 1, "maximum": 30}}, []),
}


def call(store, name, arguments):
    profile = store.profile
    if not isinstance(arguments, dict) or name not in TOOLS or arguments.keys() - TOOLS[name][1].keys():
        raise SessionError("Unknown NETT tool or arguments.")
    if name == "get_issue":
        identifier = arguments.get("identifier")
        if not isinstance(identifier, str) or not ISSUE_KEY.fullmatch(identifier):
            raise SessionError("Supply a NETT issue identifier.")
        path = "issues/" + quote(identifier, safe="")
    elif name == "list_issues":
        limit = arguments.get("limit", 20)
        if type(limit) is not int or not 1 <= limit <= 30:
            raise SessionError("Use an issue limit between 1 and 30.")
        path = "issues?" + urlencode({"limit": limit})
    session = store.current()
    actor = bound_actor(profile, api(profile, session, "/auth/context"))
    if name == "whoami":
        return {"agent": actor, "organisation": profile.organisation}
    return api(profile, session, profile.org_path(path))


def reply(store, request):
    method, params = request.get("method"), request.get("params", {})
    if not isinstance(params, dict):
        return {"error": {"code": -32602, "message": "Invalid parameters"}}
    if method == "initialize":
        version = params.get("protocolVersion")
        return {"result": {
            "protocolVersion": version if version in VERSIONS else VERSIONS[-1],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": NAME, "version": "1.0.0"},
        }}
    if method == "ping":
        return {"result": {}}
    if method == "tools/list":
        return {"result": {"tools": [
            {"name": name, "description": description,
             "inputSchema": {"type": "object", "properties": properties, "required": required,
                             "additionalProperties": False}}
            for name, (description, properties, required) in TOOLS.items()
        ]}}
    if method == "tools/call":
        name = params.get("name")
        if not isinstance(name, str) or name not in TOOLS:
            return {"error": {"code": -32602, "message": "Unknown NETT tool"}}
        try:
            result, failed = json.dumps(call(store, name, params.get("arguments", {}))), False
        except SessionError as error:
            result, failed = str(error), True
        return {"result": {"content": [{"type": "text", "text": result}], "isError": failed}}
    return {"error": {"code": -32601, "message": "Method not found"}}


def run(store, source, output):
    while line := source.readline(MAX_LINE + 1):
        if len(line) > MAX_LINE:
            return
        identifier = None
        try:
            request = json.loads(line)
        except (ValueError, RecursionError):
            response = {"error": {"code": -32700, "message": "Parse error"}}
        else:
            if (not isinstance(request, dict) or request.get("jsonrpc") != "2.0"
                    or not isinstance(request.get("method"), str)):
                response = {"error": {"code": -32600, "message": "Invalid request"}}
            elif "id" not in request:
                continue
            elif type(request["id"]) not in (str, int):
                response = {"error": {"code": -32600, "message": "Invalid request ID"}}
            else:
                identifier = request["id"]
                response = reply(store, request)
        print(json.dumps({"jsonrpc": "2.0", "id": identifier, **response}), file=output, flush=True)


if __name__ == "__main__":
    settings = json.loads(Path(sys.argv[1]).read_text())
    run(Store(Profile(**settings["profile"]), Path(settings["store"])), sys.stdin.buffer, sys.stdout)
