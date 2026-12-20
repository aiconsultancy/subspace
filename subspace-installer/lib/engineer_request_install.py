"""Installer's local request eligibility checks, shared by prepare and final publication."""

from dataclasses import dataclass
from pathlib import Path

import engineer_admission as admission
import engineer_grant as grant
from fleet_validate import LINUX_USER, Invalid, checked_name, linux_users, require
import people

REQUEST_INPUT = "engineer-admission.json"


@dataclass(frozen=True)
class AdmissionInput:
    users: tuple[str, ...] | None
    host_inputs: people.HostInputs

    def to_json(self):
        hosts = self.host_inputs
        return {"users": None if self.users is None else list(self.users), "proxies": list(hosts.proxies),
                "overlays": list(hosts.overlays), "gateway": hosts.gateway}

    @classmethod
    def from_json(cls, data):
        require(isinstance(data, dict) and data.keys() == {"users", "proxies", "overlays", "gateway"},
                "Invalid staged Engineer admission inputs.")
        users, gateway = data["users"], data["gateway"]
        if gateway is not None:
            checked_name(gateway, LINUX_USER, "loopbackGateway.user")
        require(isinstance(data["overlays"], list), "Invalid staged site overlay accounts.")
        hosts = people.HostInputs((), tuple(linux_users(data["proxies"], "model proxy accounts")),
                                  tuple(checked_name(name, LINUX_USER, "site overlay account") for name in data["overlays"]),
                                  gateway)
        return cls(None if users is None else tuple(linux_users(users, "engineer.requestUsers")), hosts)


def admission_input(engineer, hosts):
    return AdmissionInput(tuple(engineer["requestUsers"]) if engineer else None, hosts)


def root_name(accounts):
    try:
        name = accounts.by_uid(0).pw_name
        require(accounts.by_name(name).pw_uid == 0, "Root's passwd name must name UID 0 for the Engineer request grant.")
        return name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None


def fresh(users, accounts):
    """Resolve an operator's policy afresh, refusing aliases and missing accounts."""
    if users is None:
        return {}
    granted = {0: root_name(accounts)}
    for user in sorted(users - {granted[0]}):
        try:
            uid = accounts.by_name(user).pw_uid
            require(accounts.by_uid(uid).pw_name == user,
                    f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        except KeyError:
            raise Invalid("Every engineer.requestUsers entry must name an existing Linux account.") from None
        granted[uid] = user
    return granted


def retained(users, *, path, accounts):
    """A reapply can keep a still-current pair, never transfer it to a new UID or name."""
    result = {}
    for uid, name in admission.narrow(users, path=path).items():
        try:
            if accounts.by_uid(uid).pw_name == name and accounts.by_name(name).pw_uid == uid:
                result[uid] = name
        except KeyError:
            continue
    return result


def configured_requests(users, *, reapply, path, accounts):
    names = None if users is None else frozenset(users)
    return retained(names, path=path, accounts=accounts) if reapply else fresh(names, accounts)


def check_eligible(requests, hosts):
    people.check_service_uids(requests.keys(), hosts.registered | hosts.proxies, "Engineer request users")
    for user, uid in hosts.overlays.items():
        require(uid not in requests, f"A site's overlayUser {user} shares a UID with an Engineer request user.")
    if hosts.gateway is not None:
        require(hosts.gateway.pw_uid not in requests,
                "The loopbackGateway account cannot be an Engineer request user.")
    try:
        grant.encode(requests)
    except ValueError:
        raise Invalid("The local Engineer request grant cannot be written: it must fit "
                      f"{grant.LIMIT} bytes and name valid UIDs and accounts.") from None


def reapply_args(tail):
    return (tail[:-1], True) if tail[-1:] == ["--reapply"] else (tail, False)


def check_retained(current, hosts, accounts):
    """Every admission still in force must have the same UID/name and remain separate from services."""
    for uid, name in current.items():
        try:
            same = accounts.by_uid(uid).pw_name == name and accounts.by_name(name).pw_uid == uid
        except (KeyError, OSError):
            same = False
        require(same, "Cannot verify a retained Engineer request identity.")
    check_eligible(current, hosts)


def guard_if_retained_conflict(path, hosts, accounts):
    if not admission.non_root_grant(path):
        return
    with grant.admission_lock(path, exclusive=True):
        current = admission.non_root_grant(path)
        try:
            check_retained(current, hosts, accounts)
        except (OSError, Invalid):
            admission.close_admission(path)
            raise


def grant_requests(tail, *, state, path):
    tail, reapply = reapply_args(tail)
    require(len(tail) == 1 and not tail[0].startswith("--"), "publish takes STAGE [--reapply].")
    document = Path(tail[0]) / REQUEST_INPUT
    if not path.exists() and not grant.guarded(path):
        inputs = AdmissionInput.from_json(admission.read_private_json(document))
        if inputs.users is None or reapply:
            return  # A fresh disabled install or retain-only reapply needs no lock or host lookups.
    with grant.admission_lock(path, exclusive=True):
        accounts = people.Accounts()
        current = admission.non_root_grant(path)
        hosts = None
        try:
            inputs = AdmissionInput.from_json(admission.read_private_json(document))
            if current and inputs.users is not None:
                hosts = people.resolve(inputs.host_inputs, state=state, strict=True, accounts=accounts)
                check_retained(current, hosts, accounts)
        except (OSError, Invalid):
            if current:
                admission.close_admission(path)
            raise
        requests = configured_requests(inputs.users, reapply=reapply, path=path, accounts=accounts)
        if requests:
            check_eligible(requests, hosts or people.resolve(inputs.host_inputs, state=state, strict=True, accounts=accounts))
        admission.commit_request_grant(requests, path=path)
