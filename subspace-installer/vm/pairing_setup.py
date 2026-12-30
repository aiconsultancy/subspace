"""A fleet set up for workstation pairing, which setup provisions as root (fleet_setup's ApiMode.registration
"root"): which fleets, the API's settings, the owner, the specification auth:provision-fleet takes and what its
output and auth:owner's may hold. Nothing here runs a command or writes a file: fleet_setup does both."""

import json
import re

# The owner's address a paired fleet may not have: the organisation's first administrator, for good.
PLACEHOLDER_EMAIL = "developer@example.com"
# api.env's sign-in settings for a paired fleet, where the operator's own do not say otherwise.
SIGN_IN = {"AUTH_PROVIDERS": "pairing", "ENABLE_DEV_AUTH": "false", "NODE_ENV": "production"}
INVITE = re.compile(r"spair1\.[A-Za-z0-9_-]{64}")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
DOC = "docs/private-access.md, 'An existing private network'"
REFUSED = ("The local API did not provision the fleet (its reason is above), so setup stopped before the installer "
           "ran. Private access stays off until a run succeeds: until then, reach the fleet over SSH. If the reason "
           "names the initiative, check the ID given with --initiative, or pass --initiative '' to have setup find or "
           "create one; the fleet keeps its recorded one. If it says an officer is deactivated, run setup again "
           "without that officer, which brings private access back; then an administrator reactivates the officer's "
           "record, and after that the officer can return. If it says a name is taken, choose another name for that "
           "officer (--rear-admiral, --captains).")
UNREADABLE = "The local API did not return a fleet provisioning result."
EXTERNAL_DATABASE = ("it uses an existing PostgreSQL, to which setup adds no organisation or person: for private "
                     "access, configure production sign-in in api.env first (docs/private-access.md)")


class Refused(Exception):
    """An output that is not what the command promises: never shown, as it may hold the grant or the invite."""


def not_paired(answers, network, external, settings):
    """Why a new fleet is not set up for pairing, or None when it is: that needs an API and a private network, the
    API's own PostgreSQL (setup adds no organisation or person to an existing database), and an api.env that does
    not choose a sign-in. settings reads api.env's, only once the rest has passed."""
    if not answers["api"]:
        return "it has no Subspace API on this VM"
    if not network:
        return "it has no private network (--private-network)"
    if external:
        return EXTERNAL_DATABASE
    if "AUTH_PROVIDERS" in settings():
        return "its api.env chooses a sign-in (AUTH_PROVIDERS)"
    return None


def owner(answers):
    """The organisation's owner: --admin-name, by default the part of --admin-email before the @."""
    email = answers["adminEmail"]
    return {"name": answers.get("adminName") or email.partition("@")[0], "email": email}


def owner_refusal(answers, provisioned):
    """Why a paired fleet's run cannot have its organisation and owner, or None: the placeholder address, a name the
    API refuses, or, once a run has provisioned the fleet (provisioned, its record), any change to them: another
    organisation would make a second fleet, and the API keeps the owner it has."""
    now = owner(answers)
    if now["email"] == PLACEHOLDER_EMAIL:
        return ("A fleet set up for workstation pairing makes its owner the organisation's administrator for good: "
                "pass --admin-email with the owner's own address.")
    name = now["name"]
    if not (isinstance(name, str) and 0 < len(name) <= 120 and name == name.strip() and name.isprintable()):
        return "--admin-name must be one line of at most 120 characters."
    if not provisioned:
        return None
    organisation, was = provisioned["organisation"], provisioned["owner"]
    changed = [flag for flag, value, recorded in (("--organisation", answers["organisation"], organisation),
                                                   ("--admin-email", now["email"], was["email"]),
                                                   ("--admin-name", name, was["name"])) if value != recorded]
    return (f"This fleet is provisioned in organisation {organisation} with owner {was['name']} <{was['email']}>, "
            "which setup cannot change: another organisation would make a second fleet, and the API keeps the owner "
            f"it has. Leave out {', '.join(changed)}, or pass the recorded values." if changed else None)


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


def record(spec, previous):
    """What a provisioning registered, from the specification it was sent: the organisation, owner and officers, and
    whether the owner's first invite is settled (finish_setup), which a later one keeps from previous, the record
    before it."""
    return {"organisation": spec["organisation"], "owner": spec["owner"],
            "officers": [spec["rearAdmiral"]["name"], *(row["name"] for row in spec["captains"])],
            "inviteSettled": bool(previous and previous.get("inviteSettled"))}


def orders(admin, address):
    """A paired fleet's closing line on the IRC account its officers take orders from: --admin's, not the one the
    API gives the owner, at the private name (address, fleet_setup's paired_irc_address)."""
    return (f"officers take orders only from the IRC account {admin}, not the one the Subspace API gives the owner: "
            f"sign in as {admin} at {address['host']}, port {address['port']} with TLS, with the password "
            "'sudo subspace-setup secret irc-admin' prints.")


def removed(previous, spec):
    """The officers the last provisioning registered (previous, its record) that spec lacks: provisioning leaves their
    agent records active."""
    now = record(spec, None)["officers"]
    return [name for name in (previous or {}).get("officers", []) if name not in now]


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


def no_invite(reason, command):
    """The closing line of a run that printed no invite: its first was settled on an earlier run ("settled"), or this
    one is not interactive ("unattended") or got none from the API ("failed")."""
    if reason == "settled":
        return ("setup makes the owner's first invite only on its first successful run. For a new one, which revokes "
                f"any earlier, run on this VM: {command}")
    return (("setup printed no owner invite: it prints one only when run interactively, in a terminal. "
             if reason == "unattended" else "")
            + f"For the owner's first invite, save one straight to Subspace Desktop's device-invite as {DOC} says, or "
            f"run on this VM, in a terminal: {command}")
