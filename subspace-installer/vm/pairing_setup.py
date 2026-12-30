"""A new fleet set up for workstation pairing (fleet_setup's ApiMode.pairing): which fleets, the API's settings, the
specification auth:provision-fleet takes and what its output and auth:owner's may hold. Nothing here runs a
command or writes a file: fleet_setup does both."""

import json
import re

# The owner's address a new paired fleet may not keep: the organisation's first administrator, for good.
PLACEHOLDER_EMAIL = "developer@example.com"
GRANT = re.compile(r"senr1\.[A-Za-z0-9_-]{64}")
INVITE = re.compile(r"spair1\.[A-Za-z0-9_-]{64}")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
DOC = "docs/private-access.md, 'An existing private network'"
REFUSED = ("The local API did not provision the fleet (its reason is above), so setup stopped before the installer "
           "ran. If it names the initiative, check the ID given with --initiative, or pass --initiative '' to have "
           "setup find or create one; the fleet keeps its recorded one.")
UNREADABLE = "The local API did not return a fleet provisioning result."


class Refused(Exception):
    """An output that is not what the command promises: never shown, as it may hold the grant or the invite."""


def chosen(fresh, answers, network, settings, external):
    """Whether a run sets the fleet up for pairing: its first, with a private network and the API's own PostgreSQL
    (setup adds no organisation or person to an existing database), when api.env does not choose a sign-in."""
    return bool(fresh and answers["api"] and network and not answers.get("localDemo") and not external
                and "AUTH_PROVIDERS" not in settings)


def defaults(network):
    """api.env's sign-in settings for a paired fleet, where the operator's own do not say otherwise."""
    return {"AUTH_PROVIDERS": "pairing", "ENABLE_DEV_AUTH": "false", "NODE_ENV": "production",
            **({"DEVICE_TOKEN_AUDIENCE": network.origin} if network else {})}


def owner(answers):
    """The organisation's owner: --admin-name, by default the part of --admin-email before the @."""
    email = answers["adminEmail"]
    return {"name": answers.get("adminName") or email.partition("@")[0], "email": email}


def specification(answers, fields, records, adopt):
    """auth:provision-fleet's input: the fleet, its standard channels, ships and officers as fleet_records has them
    (fields its fleet_fields), the owner and any recorded initiative, adopted only on a run that names it."""
    def officer(row):
        return {"name": row["name"], "ircNick": row["ircNick"], "model": row["defaultModel"]}

    spec = {
        "organisation": answers["organisation"],
        "owner": owner(answers),
        "fleet": {**fields, "starbaseChannel": records["starbaseChannel"], "commandChannel": records["commandChannel"]},
        "rearAdmiral": officer(records["rearAdmiral"]),
        "captains": [{**officer(row), "ship": row["ship"], "channel": row["channel"]} for row in records["captains"]],
    }
    if answers.get("initiativeId"):
        spec["initiative"] = {"id": answers["initiativeId"], **({"adopt": True} if adopt else {})}
    return spec


def provisioned(output):
    """The grant and initiative auth:provision-fleet's one JSON line returns."""
    try:
        result = json.loads(output.splitlines()[-1])
        grant, initiative = result["grant"]["token"], result["initiativeId"]
    except (IndexError, ValueError, KeyError, TypeError, AttributeError):
        raise Refused(UNREADABLE) from None
    if not (isinstance(grant, str) and GRANT.fullmatch(grant) and isinstance(initiative, str)
            and UUID.fullmatch(initiative)):
        raise Refused(UNREADABLE)
    return grant, initiative


def invite(output):
    """The invite, auth:owner's last line: never the rest of its output."""
    code = output.splitlines()[-1].strip() if output else ""
    if not INVITE.fullmatch(code):
        raise Refused("The local API did not return an owner invite.")
    return code


def removed(saved, answers, ident):
    """The officers a rerun's roster no longer has, whose agent records the provisioning leaves active."""
    def officers(source):
        names = [source["rearAdmiral"], *source.get("captains", [])] if source.get("rearAdmiral") else []
        return {ident(name, "Officer"): name for name in names}
    now = officers(answers)
    return [name for key, name in officers(saved).items() if key not in now]
