#!/usr/bin/python3
"""Operate an installed fleet and apply Subspace API registrations."""

import argparse
import json
import os
import stat
import subprocess
import sys
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

import fleet_records
import fleet_restart
import memory
import officer_code
from fleet_sections import UNITS, decode_unit_list
from fleet_validate import UUID, Invalid
from runtime import APP, ETC, gateway_record, memory_plan, officer_unit, pattern, read_json, require, validate


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args):
        return None


class ApiError(Invalid):
    def __init__(self, method, status, detail=""):
        self.status = status
        self.detail = detail
        super().__init__(f"Subspace API returned HTTP {status} for {method}." + (f" {detail}" if detail else ""))


class Api:
    def __init__(self, cfg):
        require(cfg["api"], "Configure the Subspace API before assigning initiatives.")
        self.base = cfg["api"]["url"] + "/v1"
        self.headers = {
            "Authorization": "Bearer " + cfg["token"], "Accept": "application/json", "Content-Type": "application/json",
        }
        self.opener = build_opener(NoRedirect())

    def request(self, method, path, body=None):
        payload = None if body is None else json.dumps(body).encode()
        request = Request(self.base + path, data=payload, headers=self.headers, method=method)
        try:
            with self.opener.open(request, timeout=20) as response:
                value = json.load(response)
        except HTTPError as error:
            try:
                detail = json.load(error).get("detail")
            except (ValueError, AttributeError, OSError):
                detail = None
            error.close()
            # The API's reason, such as which agent and fleet hold a name, on one line.
            raise ApiError(method, error.code, " ".join(detail.split())[:400] if isinstance(detail, str) else "") \
                from None
        except (URLError, OSError, ValueError):
            raise Invalid(f"Could not read the Subspace API response for {method}.") from None
        require(isinstance(value, (dict, list)), "Unexpected Subspace API response.")
        return value

    def assign(self, initiative, fleet_id):
        self.request("PUT", f"/initiatives/{initiative}/fleet", {"fleetId": fleet_id})
        print(f"Assigned initiative {initiative}." if fleet_id else f"Unassigned initiative {initiative}.")


def register(cfg):
    """Register the fleet, its standard channels, ships and officers (fleet_records), then its initiatives."""
    if not cfg["api"]:
        return
    if cfg["api"].get("enrolment"):
        # A hosted API: its administrators register the fleet, and the officers enrol through Stargate with the
        # fleet's enrolment token. The VM holds no administrator token to register anything with.
        print(f"Fleet {cfg['slug']} uses signed officer access at {cfg['api']['origin']}. Its officers enrol "
              "through Stargate. Fleet registration requires an administrator of that API.")
        return
    api = Api(cfg)
    fields = fleet_records.fleet_fields(cfg)
    try:
        fleet = fleet_records.register(api.request, fields, fleet_records.roster(cfg))
    except fleet_records.Refused as error:
        raise Invalid(str(error)) from None
    fleet_id = pattern(fleet.get("id"), UUID, "API fleet UUID")
    print(f"Fleet {cfg['slug']} registered as {fleet_id}, with its standard channels, ships and officers.")
    if fields["fleetApiUrl"]:
        print(f"Desktops reach its Stargate Fleet API at {fields['fleetApiUrl']}; the desktop app asks for its token once.")
    for initiative in cfg["api"]["initiatives"]:
        # An initiative of no fleet becomes this one's. One that belongs to another fleet stays there: a routine
        # run never moves work between fleets, which 'assign' (or subspace-setup --initiative) does when asked.
        item = api.request("GET", f"/initiatives/{initiative}")
        owner = item.get("fleetId")
        effective = item.get("effectiveFleetIds", [owner] if owner else [])
        if not effective:
            api.assign(initiative, fleet_id)
        elif fleet_id not in effective:
            print(f"Initiative {initiative} is assigned to {', '.join(effective)}. Manage its fleets in Subspace.")


def attach(member):
    member = pattern(member, r"[a-z][a-z0-9-]{0,19}", "rear-admiral or captain ID")
    units, _ = decode_unit_list(UNITS.read_bytes().decode("utf-8"))
    require(f"subspace-fleet-engine-{member}.service" in units,
            "No installed OpenCode engine for this member. Crew run on their captain's server: "
            "attach to the captain and open the crew member's session from its session list.")
    settings = ETC / f"engine-{member}.json"
    require(settings.is_file(), "Unknown fleet member.")
    os.execvp("runuser", ["runuser", "--pty", "-u", f"ss-{member}", "--",
                         str(APP / "lib/runtime.py"), "engine", str(settings), "attach"])


def api_token():
    """Print Stargate's Fleet API token, which only the primary gateway's user can read."""
    cfg = read_json(ETC / "stargate.json")
    require("api" in cfg, "Stargate's Fleet API is not enabled. Set stargate.api in the fleet config and upgrade.")
    primary = next((check for check in (gateway_record() or ()) if check.primary), None)
    require(primary, "No primary Stargate gateway is installed.")
    os.execvp("runuser", ["runuser", "-u", primary.user, "--", str(APP / "lib/runtime.py"), "gateway", primary.settings,
                          "api", "token"])


def show_memory(cfg):
    """Each engine's memory and task limits as systemd applies them now, its use, the VM's swap, every fleet process
    the kernel has killed for memory since boot, and limits set by hand (lib/memory.py)."""
    result = memory_plan(cfg)
    officers = {person["id"]: officer_unit(cfg, person) for person in cfg["members"]}
    for line in [*memory.live_lines(officers, result, memory.swap_state()), *memory.hand_made_lines(officers, result),
                 *(f"Memory warning: {text}" for text in result["warnings"])]:
        print(line)


def service_metadata(cfg, fleet_id):
    """The complete service snapshot for auth:provision-fleet. Human grants live on the API."""
    options = cfg["officerCode"]
    services = {"officerCode": options is not None, "providers": False, "openCodeRoster": []}
    if options:
        require(options["fleetId"] == fleet_id, "OfficerCode is configured for a different fleet UUID.")
        if options.get("openCodePairing"):
            routes = officer_code.roster(options, cfg["members"])
            services["openCodeRoster"] = [
                {"id": f"officer-code-{person['id']}", "name": person["name"],
                 "origin": routes[person["id"]]["url"], "crew": [worker["name"] for worker in person["crew"]],
                 **({"crewIds": [worker["id"] for worker in person["crew"]]}
                    if any("scheduling" in worker for worker in person["crew"]) else {})}
                for person in cfg["members"] if person["id"] in routes
            ]
    for site in cfg["sites"]:
        for key in ("fleetRead", "management"):
            if settings := site.get(key):
                require(settings["fleetId"] == fleet_id, f"Site {site['name']} is configured for a different fleet UUID.")
        if "fleetRead" in site:
            services[site["upstream"]] = site["fleetRead"]["origin"]
        if "management" in site:
            services["providers"] = True
    return services


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("register", help="sync the configured fleet, its channels, ships, officers and initiatives")
    service = sub.add_parser("service-metadata", help="print the trusted service snapshot for auth:provision-fleet")
    service.add_argument("fleet_id", help="the API's fleet UUID")
    assign = sub.add_parser("assign", help="assign an initiative to a fleet")
    assign.add_argument("initiative")
    assign.add_argument("fleet", help="fleet slug, UUID, or 'none'")
    tty = sub.add_parser("attach", help="open the rear admiral's or a captain's OpenCode tmux session (crew sessions are on the captain's server)")
    tty.add_argument("member")
    sub.add_parser("api-token", help="print the Stargate Fleet API token for an operator's client")
    sub.add_parser("memory", help="show each engine's live memory limits and use, the VM's swap, and fleet processes "
                   "killed for memory since boot")
    planned = {
        "restart": sub.add_parser("restart", help="restart fleet services while no agent is working"),
        "reboot": sub.add_parser("reboot", help="reboot the VM while no agent is working"),
        "resume": sub.add_parser("resume", help="check the fleet and let work in after an unfinished "
                                 "restart or reboot"),
    }
    planned["restart"].add_argument("units", nargs="*", metavar="UNIT",
                                    help="services to restart with the gateways (default: every running one)")
    for command in planned.values():
        command.add_argument("--wait", type=int, default=0, metavar="MINUTES",
                             help="keep trying for this long while the fleet is busy")
    args = parser.parse_args()
    require(os.geteuid() == 0, "Run fleetctl as root.")
    os.umask(0o077)
    if args.command == "attach":
        attach(args.member)
    if args.command == "api-token":
        api_token()
    if args.command in planned:
        print(fleet_restart.run(args.command, getattr(args, "units", ()), args.wait))
        return
    private = ETC / "secrets.json"
    require(stat.S_IMODE(private.stat().st_mode) == 0o600, "Installed secrets must have mode 0600.")
    cfg = validate(read_json(ETC / "fleet.json"), read_json(private, private=True))
    if args.command == "register":
        register(cfg)
    elif args.command == "service-metadata":
        fleet_id = pattern(args.fleet_id, UUID, "API fleet UUID")
        print(json.dumps(service_metadata(cfg, fleet_id)))
    elif args.command == "memory":
        show_memory(cfg)
    elif args.command == "assign":
        initiative = pattern(args.initiative, UUID, "initiative UUID")
        api = Api(cfg)
        fleet_id = None
        if args.fleet != "none":
            fleet = pattern(args.fleet, r"[a-zA-Z0-9][a-zA-Z0-9-]{0,63}", "fleet ID or slug")
            fleet_id = pattern(api.request("GET", f"/fleets/{fleet}").get("id"), UUID, "API fleet UUID")
        api.assign(initiative, fleet_id)


if __name__ == "__main__":
    try:
        main()
    except fleet_restart.Busy as error:
        print(f"subspace-fleet: {error}", file=sys.stderr)
        sys.exit(os.EX_TEMPFAIL)
    except Invalid as error:
        sys.exit(f"subspace-fleet: {error}")
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit("subspace-fleet: fleetctl could not read the installed configuration or execute the request.")
