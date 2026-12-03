"""Read the project selectors and checkout status reported by Stargate."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, HTTPException
import json
from pathlib import Path
import re
import socket
import sys


COMMAND = "subspace-crew-mapping"
SOCKET_PATH = "/run/subspace-fleet-crew-mapping.sock"
SHIP_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]*")
READ_ERRORS = (OSError, HTTPException, ValueError, KeyError, TypeError)


def enabled(cfg, person):
    return (person["role"] == "rear_admiral" and person["harness"]["type"] == "opencode"
            and bool(cfg.get("stargate", {}).get("api")))


def read(port, token, path):
    connection = HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        connection.request("GET", f"/api/v1/{path}", headers={"Authorization": f"Bearer {token}"})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"Fleet API returned HTTP {response.status}")
        return json.load(response)
    finally:
        connection.close()


def read_ship(port, token, ship_id):
    try:
        if not isinstance(ship_id, str) or not SHIP_ID.fullmatch(ship_id):
            raise ValueError("Invalid ship ID")
        ship = read(port, token, f"ships/{ship_id}")
        if not ship["available"]:
            return {"ship": ship_id, "available": False}
        default_repo = ship.get("repository")
        crew = []
        for member in ship["crewMembers"]:
            projects = []
            for context in member["contexts"]:
                project = context["project"]
                repository = (context.get("git") or {}).get("repository")
                projects.append({
                    "project": project,
                    "repository": repository or (default_repo if project is None else None),
                    "provisioned": context["provisioned"],
                })
            crew.append({"id": member["id"], "name": member["name"], "projects": projects})
        partial = bool((ship.get("crew") or {}).get("partial") or ship.get("detailStale"))
        return {"ship": ship_id, "available": True, "partial": partial, "crew": crew}
    except READ_ERRORS as error:
        return {"ship": ship_id, "available": False, "error": str(error)}


def serve(port, token_path, configured_ships):
    """Run on a systemd-accepted connection, with the Fleet API port fixed by the installer."""
    try:
        request = sys.stdin.buffer.readline(256)
        if not request.endswith(b"\n"):
            raise ValueError("Invalid ship ID")
        requested = request[:-1].decode("ascii")
        if requested and not SHIP_ID.fullmatch(requested):
            raise ValueError("Invalid ship ID")
        token = Path(token_path).read_text().strip()
        if requested:
            ships = [read_ship(port, token, requested)]
        else:
            with ThreadPoolExecutor(max_workers=4) as readers:
                ships = list(readers.map(lambda ship_id: read_ship(port, token, ship_id), configured_ships))
        json.dump({"ships": ships}, sys.stdout)
    except READ_ERRORS as error:
        json.dump({"error": str(error)}, sys.stdout)


def main(socket_path, argv):
    parser = argparse.ArgumentParser(prog=COMMAND, description=__doc__)
    parser.add_argument("ship", nargs="?", help="Ship ID. Omit for all configured OpenCode captains.")
    args = parser.parse_args(argv)
    try:
        if args.ship is not None and not SHIP_ID.fullmatch(args.ship):
            raise ValueError("Invalid ship ID")
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(55)
            connection.connect(socket_path)
            connection.sendall(f"{args.ship or ''}\n".encode())
            with connection.makefile() as stream:
                result = json.load(stream)
        if "error" in result:
            raise ValueError(result["error"])
    except READ_ERRORS as error:
        print(f"{COMMAND}: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0 if all(ship["available"] and not ship["partial"] for ship in result["ships"]) else 1


if __name__ == "__main__":
    mode, endpoint, *arguments = sys.argv[1:]
    if mode == "serve":
        serve(int(endpoint), arguments[0], arguments[1:])
    else:
        sys.exit(main(endpoint, arguments))
