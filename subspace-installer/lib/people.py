"""Resolve the fleet's people and keep their UIDs separate from service accounts."""

from dataclasses import dataclass, field, replace
from functools import cache
import pwd
from pwd import struct_passwd

from fleet_validate import Invalid, require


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
            return self.by_uid(uid).pw_name == name and self.by_name(name).pw_uid == uid
        except KeyError:
            return False


def slack_model_proxy_users(cfg):
    settings = [person.get("slack", {}).get("participants", {}) for person in cfg["members"]]
    return sorted({entry["modelProxyUser"] for entry in settings if "modelProxyUser" in entry})


def slack_model_proxy_uids(users, accounts):
    return set(proxy_bindings(users, accounts).values())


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
    services: tuple[str, ...] = ()


@dataclass(frozen=True)
class HostPeople:
    proxies: set[int]
    overlays: dict[str, int]
    gateway: struct_passwd | None
    registered: set[int]
    bindings: dict[str, int] = field(default_factory=dict)

    @property
    def service_uids(self):
        gateway = () if self.gateway is None else (self.gateway.pw_uid,)
        return {*self.registered, *self.proxies, *self.overlays.values(), *gateway, *self.bindings.values()}


def inputs(cfg):
    gateway = cfg.get("loopbackGateway")
    return HostInputs(tuple(slack_model_proxy_users(cfg)), tuple(overlay_users(cfg["sites"])),
                      gateway["user"] if gateway else None)


def rendered_hosts(cfg, service_users):
    """The render-time inputs, including the active accounts whose bindings the firewall will use."""
    return replace(inputs(cfg), services=tuple(service_users))


def resolve(host_inputs, *, state, strict, accounts):
    """Resolve service identities, independently of dashboard access."""
    proxies = proxy_bindings(host_inputs.proxies, accounts)
    overlays = overlay_uids(host_inputs.overlays, accounts)
    gateway = gateway_account(host_inputs.gateway, accounts) if host_inputs.gateway else None
    bindings = proxies | overlays
    if gateway is not None:
        bindings[host_inputs.gateway] = gateway.pw_uid
    active = {user: linux_uid(user, "fleet service account", accounts) for user in host_inputs.services}
    return HostPeople(set(proxies.values()), overlays, gateway, fleet_service_uids(state, strict=strict) | set(active.values()),
                      bindings | active)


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
    require(not operators & (hosts.registered | hosts.proxies),
            "Fleet service and model proxy UIDs cannot be operators.")
    require(not hosts.proxies & hosts.registered, "Fleet service UIDs cannot be model proxy accounts.")
    if hosts.gateway is not None:
        require(hosts.gateway.pw_uid not in {0, *operators, *hosts.proxies, *hosts.registered,
                                            *hosts.overlays.values()},
                "loopbackGateway needs an existing non-login account separate from operators and fleet services.")


def check_host_separation(cfg, hosts, operators):
    """Check the disjoint roles and whether the resolved gateway can own its listener."""
    import web  # Admission narrowing on its own does not need the web payload.

    check_separation(hosts, operators)
    if gateway := cfg["loopbackGateway"]:
        web.check_gateway_host(gateway, hosts.gateway)


def check_network_hosts(cfg, hosts, operators):
    """The preflight also checks the configured listeners, which render does not rebind."""
    import web

    check_host_separation(cfg, hosts, operators)
    web.check_listeners(cfg["sites"])


def fleet_service_uids(state, *, strict):
    """The UIDs this fleet registered for its service accounts (STATE/identity). A real install (strict) refuses to
    go on without it, unless the fleet was never installed here; a plan, which may not read it, leaves the check to
    the real run."""
    try:
        return {int(path.read_text()) for path in (state / "identity").iterdir()}
    except FileNotFoundError:
        require(not (strict and (state / "slug").exists()), "The fleet's identity registry is missing.")
    except (OSError, ValueError):
        require(not strict, "The fleet's identity registry is unreadable.")
    return set()


def linux_uid(user, label, accounts):
    try:
        return accounts.by_name(user).pw_uid
    except KeyError:
        raise Invalid(f"Every {label} entry must name an existing Linux account.") from None
