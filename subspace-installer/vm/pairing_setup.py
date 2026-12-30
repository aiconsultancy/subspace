"""A fleet set up for workstation pairing, which setup provisions as root (fleet_setup's ApiMode.registration
"root"): which fleets, the API's settings, the owner, the specification auth:provision-fleet takes and what its
output and auth:owner's may hold. Nothing here runs a command or writes a file: fleet_setup does both."""

import json
import re

# The owner's address a paired fleet may not have: the organisation's first administrator, for good.
PLACEHOLDER_EMAIL = "developer@example.com"
# api.env's sign-in settings for a paired fleet, where the operator's own do not say otherwise.
SIGN_IN = {"AUTH_PROVIDERS": "pairing", "ENABLE_DEV_AUTH": "false", "NODE_ENV": "production"}
# What provisioning fixes for good: another organisation would make a second fleet, and the API keeps the owner it has.
FIXED = (("organisation", "--organisation"), ("adminEmail", "--admin-email"), ("adminName", "--admin-name"))
INVITE = re.compile(r"spair1\.[A-Za-z0-9_-]{64}")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
DOC = "docs/private-access.md, 'An existing private network'"
REFUSED = ("The local API did not provision the fleet (its reason is above), so setup stopped before the installer "
           "ran. If it names the initiative, check the ID given with --initiative, or pass --initiative '' to have "
           "setup find or create one; the fleet keeps its recorded one. Private access stays off until a run "
           "succeeds: until then, reach the fleet over SSH.")
UNREADABLE = "The local API did not return a fleet provisioning result."


class Refused(Exception):
    """An output that is not what the command promises: never shown, as it may hold the grant or the invite."""


def chosen(answers, network, settings, external):
    """Whether a new fleet is set up for pairing: with an API and a private network, on the API's own PostgreSQL
    (setup adds no organisation or person to an existing database), when api.env does not choose a sign-in."""
    return bool(answers["api"] and network and not external and "AUTH_PROVIDERS" not in settings)


def owner(answers):
    """The organisation's owner: --admin-name, by default the part of --admin-email before the @."""
    email = answers["adminEmail"]
    return {"name": answers.get("adminName") or email.partition("@")[0], "email": email}


def owner_refusal(answers, saved):
    """Why a paired fleet's run cannot have its organisation and owner, or None: the placeholder address, a name the
    API refuses, or, once a run has provisioned the fleet (saved's provisioned), any change to them."""
    name = answers["adminName"]
    if answers["adminEmail"] == PLACEHOLDER_EMAIL:
        return ("A fleet set up for workstation pairing makes its owner the organisation's administrator for good: "
                "pass --admin-email with the owner's own address.")
    if not (isinstance(name, str) and 0 < len(name) <= 120 and name == name.strip() and name.isprintable()):
        return "--admin-name must be one line of at most 120 characters."
    changed = [flag for key, flag in FIXED if saved.get("provisioned") and answers[key] != saved.get(key)]
    if changed:
        return (f"This fleet is provisioned in organisation {saved['organisation']} with owner {saved['adminName']} "
                f"<{saved['adminEmail']}>, which setup cannot change: another organisation would make a second fleet, "
                f"and the API keeps the owner it has. Leave out {', '.join(changed)}, or pass the recorded values.")
    return None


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


def provisioned(output, grant_pattern):
    """The grant (matching grant_pattern) and initiative auth:provision-fleet's one JSON line returns."""
    try:
        result = json.loads(output.splitlines()[-1])
        grant, initiative = result["grant"]["token"], result["initiativeId"]
    except (IndexError, ValueError, KeyError, TypeError, AttributeError):
        raise Refused(UNREADABLE) from None
    if not (isinstance(grant, str) and re.fullmatch(grant_pattern, grant) and isinstance(initiative, str)
            and UUID.fullmatch(initiative)):
        raise Refused(UNREADABLE)
    return grant, initiative


def invite(output):
    """The invite, auth:owner's last line: never the rest of its output."""
    code = output.splitlines()[-1].strip() if output else ""
    if not INVITE.fullmatch(code):
        raise Refused("The local API did not return an owner invite.")
    return code


def no_invite(printed, command):
    """The closing line of a run that printed no invite, for an owner who already had one (printed) or not."""
    if printed:
        return ("the owner's first invite was printed on an earlier run. For a new one, which revokes any earlier, "
                f"run on this VM: {command}")
    return ("setup printed no owner invite: it prints one only to a terminal. For the owner's first invite, save one "
            f"straight to Subspace Desktop's device-invite as {DOC} says, or run on this VM, in a terminal: {command}")


def removed(saved, answers, ident):
    """The officers a rerun's roster no longer has, whose agent records the provisioning leaves active."""
    def officers(source):
        names = [source["rearAdmiral"], *source.get("captains", [])] if source.get("rearAdmiral") else []
        return {ident(name, "Officer"): name for name in names}
    now = officers(answers)
    return [name for key, name in officers(saved).items() if key not in now]
