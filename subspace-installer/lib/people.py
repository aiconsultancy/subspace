"""Resolve the fleet's people and keep their UIDs separate from service accounts."""

from dataclasses import dataclass, field
from functools import cache
import os
import pwd
from pwd import struct_passwd
import re
import stat

from fleet_validate import Invalid, require

REGISTRY_OWNER = 0


class IdentityError(Invalid):
    """The installer could not verify a service identity."""


class Accounts:
    """One phase's passwd lookups, shared by requests and service exclusions."""

    def __init__(self):
        self.by_name = cache(pwd.getpwnam)
        self.by_uid = cache(pwd.getpwuid)

    def owns(self, uid, name):
        try:
            return self.matches(uid, name)
        except OSError:
            return False

    def matches(self, uid, name):
        """An absent or different passwd pair is a mismatch; a read failure is not evidence of one."""
        try:
            return self.by_uid(uid).pw_name == name and self.binds(name, uid)
        except KeyError:
            return False

    def binds(self, name, uid):
        """A service name can be a passwd alias; it must still resolve to the checked UID."""
        try:
            return self.by_name(name).pw_uid == uid
        except KeyError:
            return False


def slack_model_proxy_users(cfg):
    settings = [person.get("slack", {}).get("participants", {}) for person in cfg["members"]]
    return sorted({entry["modelProxyUser"] for entry in settings if "modelProxyUser" in entry})


def proxy_bindings(users, accounts):
    """Resolve dedicated proxy accounts. The host checks exclude UID overlap with people."""
    uids = {}
    for user in users:
        require(not user.startswith("ss-"),
                "A Slack participant's modelProxyUser must be its dedicated service account.")
        try:
            uid = accounts.by_name(user).pw_uid
        except KeyError:
            raise Invalid(f"Create the Slack participant service account {user} before the installer upgrade.") from None
        require(uid != 0 and accounts.owns(uid, user),
                "A Slack participant's modelProxyUser needs its own unprivileged UID.")
        uids[user] = uid
    return uids


@dataclass(frozen=True)
class HostInputs:
    proxies: tuple[str, ...]
    overlays: tuple[str, ...]
    gateway: str | None
    services: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class ServiceIdentities:
    """The named identities excluded from admission, independent of firewall role assignments."""

    registered: dict[str, int]
    fleet: dict[str, int]
    proxies: dict[str, int]
    overlays: dict[str, int]
    gateway: dict[str, int]

    def passwd_bound(self):
        """Current bindings, not registry reservations, which also cover accounts that no longer exist."""
        return (pair for group in (self.fleet, self.proxies, self.overlays, self.gateway) for pair in group.items())

    def service_uids(self, *, gateway=True):
        return {*self.registered.values(), *self.fleet.values(), *self.proxies.values(), *self.overlays.values(),
                *(self.gateway.values() if gateway else ())}


@dataclass(frozen=True)
class HostPeople:
    identities: ServiceIdentities
    gateway_passwd: struct_passwd | None


def inputs(cfg, services=None):
    gateway = cfg.get("loopbackGateway")
    return HostInputs(tuple(slack_model_proxy_users(cfg)), tuple(overlay_users(cfg["sites"])),
                      gateway["user"] if gateway else None, dict(services or {}))


def resolve(host_inputs, *, state, strict, accounts):
    """Resolve service identities, independently of dashboard access."""
    try:
        proxies = proxy_bindings(host_inputs.proxies, accounts)
        overlays = overlay_uids(host_inputs.overlays, accounts)
        gateway = gateway_account(host_inputs.gateway, accounts) if host_inputs.gateway else None
        identities = ServiceIdentities(registrations(state, strict=strict), host_inputs.services, proxies, overlays,
                                       {host_inputs.gateway: gateway.pw_uid} if gateway is not None else {})
        require(all(accounts.binds(name, uid) for name, uid in identities.passwd_bound()),
                "A service's passwd binding changed during provisioning.")
    except Invalid as error:
        raise IdentityError(str(error)) from error
    except OSError as error:
        raise IdentityError("Cannot read the fleet's service accounts.") from error
    return HostPeople(identities, gateway)


def operator_uids(users) -> set[int]:
    accounts = Accounts()
    return {linux_uid(user, "operatorUsers", accounts) for user in users}


def overlay_users(sites):
    return sorted({site["overlayUser"] for site in sites if site.get("overlayUser")})


def overlay_uids(users, accounts):
    result = {}
    for user in users:
        try:
            result[user] = accounts.by_name(user).pw_uid
        except KeyError:
            raise Invalid(f"overlayUser {user} is not a Linux account on this VM.") from None
    return result


def gateway_account(user, accounts):
    try:
        return accounts.by_name(user)
    except KeyError:
        raise Invalid("The loopbackGateway account does not exist.") from None


def check_separation(hosts, operators):
    """Keep fleet and network roles separate, independent of host I/O."""
    identities = hosts.identities
    registered = set(identities.registered.values()) | set(identities.fleet.values())
    proxies = set(identities.proxies.values())
    require(not operators & (registered | proxies),
            "Fleet service and model proxy UIDs cannot be operators.")
    require(not proxies & registered, "Fleet service UIDs cannot be model proxy accounts.")
    if hosts.gateway_passwd is not None:
        require(hosts.gateway_passwd.pw_uid not in {0, *operators, *identities.service_uids(gateway=False)},
                "loopbackGateway needs an existing non-login account separate from operators and fleet services.")


def registered_uid(path):
    """Read one root-protected regular record, refusing special files without blocking."""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == REGISTRY_OWNER and not info.st_mode & 0o022,
                "The fleet's identity record is not a protected regular file.")
        data = stream.read(16)
    require(re.fullmatch(rb"[0-9]{1,10}\n?", data) and int(data) < 2**32 - 1, "Invalid fleet identity UID.")
    return int(data)


def registrations(state, *, strict):
    """The protected identity registry. Leave an unreadable registry to a real run when planning."""
    try:
        entries = list((state / "identity").iterdir())
    except FileNotFoundError:
        require(not (strict and (state / "slug").exists()), "The fleet's identity registry is missing.")
        return {}
    except OSError:
        require(not strict, "The fleet's identity registry is unreadable.")
        return {}
    try:
        return {path.name: registered_uid(path) for path in entries}
    except (OSError, ValueError):
        require(not strict, "The fleet's identity registry is unreadable.")
    return {}


def linux_uid(user, label, accounts):
    try:
        return accounts.by_name(user).pw_uid
    except KeyError:
        raise Invalid(f"Every {label} entry must name an existing Linux account.") from None
