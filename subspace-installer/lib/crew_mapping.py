"""Read the project selectors and checkout status reported by Stargate."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, HTTPException
import json
import re
import sys


COMMAND = "subspace-crew-mapping"
SHIP_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]*")


def enabled(cfg, person):
    return person["role"] == "rear_admiral" and bool(cfg.get("stargate", {}).get("api"))


def read(port, path):
    connection = HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        connection.request("GET", f"/api/v1/{path}")
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"Fleet API returned HTTP {response.status}")
        return json.load(response)
    finally:
        connection.close()


def read_ship(port, ship_id):
    if not isinstance(ship_id, str) or not SHIP_ID.fullmatch(ship_id):
        raise ValueError("Invalid ship ID")
    try:
        ship = read(port, f"ships/{ship_id}")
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
        return {"ship": ship_id, "available": True, "crew": crew}
    except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
        return {"ship": ship_id, "available": False, "error": str(error)}


def main():
    parser = argparse.ArgumentParser(prog=COMMAND, description=__doc__)
    parser.add_argument("port", type=int, help=argparse.SUPPRESS)
    parser.add_argument("ship", nargs="?", help="Ship ID. Omit for all captain ships.")
    args = parser.parse_args()
    try:
        if args.ship:
            ships = [read_ship(args.port, args.ship)]
        else:
            ids = [ship["id"] for ship in read(args.port, "fleet")["ships"]]
            with ThreadPoolExecutor(max_workers=4) as readers:
                ships = list(readers.map(lambda ship_id: read_ship(args.port, ship_id), ids))
    except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
        print(f"{COMMAND}: {error}", file=sys.stderr)
        return 1
    print(json.dumps({"ships": ships}, indent=2))
    return 0 if all(ship["available"] for ship in ships) else 1


if __name__ == "__main__":
    sys.exit(main())
