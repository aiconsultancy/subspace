"""The Chief Engineer's cached IRC credentials. Local passwords are installer-owned for each account."""

from dataclasses import dataclass, field, replace
import hashlib
import secrets
from typing import NamedTuple

from fleet_validate import IRC_ACCOUNT, checked_name, host, mapping, port, require, secret_text, string

IRC_PASSWORD = ("fleet-engineer", "irc-password")
CACHE_ERROR = "Invalid Chief Engineer credential cache."
MISMATCH = "The saved Chief Engineer IRC credential does not match this endpoint and account. Re-run install.sh."
UNREADABLE = object()  # The non-root plan could not read the cache; supplied files can still be checked.


class Identity(NamedTuple):
    host: str
    port: int
    account: str


def irc_identity(cfg):
    irc = cfg["irc"]
    return Identity(irc["host"], irc["port"], cfg["engineer"]["account"])


def load_identity(value):
    require(isinstance(value, dict) and value.keys() == set(Identity._fields), CACHE_ERROR)
    return Identity(host(value["host"], "host", CACHE_ERROR), port(value["port"], "port", CACHE_ERROR),
                    checked_name(value["account"], IRC_ACCOUNT, "account", CACHE_ERROR))


def remote_password(value, message=None):
    return string(value, "engineer IRC password", 256, message=message)


def supplied_password(cfg, contents):
    if contents is not None:
        require(cfg["irc"]["mode"] == "remote",
                f"The installer manages the local Chief Engineer password. Remove {'/'.join(IRC_PASSWORD)}; "
                "to change the password, choose a new engineer.account.")
        return remote_password(secret_text(contents, "/".join(IRC_PASSWORD)))
    return None


def digest(password):
    return hashlib.sha256(password.encode()).hexdigest()


@dataclass(frozen=True)
class LastRemote:
    identity: Identity
    digest: str = field(repr=False)
    password: str | None = field(repr=False)


@dataclass
class EngineerCredentials:
    local_passwords: dict[str, str] = field(default_factory=dict, repr=False)
    last_remote: LastRemote | None = None

    @classmethod
    def load(cls, value):
        value = mapping(value, "Chief Engineer credential cache", CACHE_ERROR)
        require(value.keys() <= {"localPasswords", "lastRemote"}, CACHE_ERROR)
        local = mapping(value.get("localPasswords", {}), "local passwords", CACHE_ERROR)
        for account, password in local.items():
            checked_name(account, IRC_ACCOUNT, "account", CACHE_ERROR)
            checked_name(password, r"[a-zA-Z0-9_-]{43}", "local password", CACHE_ERROR)
        record = cls(local.copy())
        if "lastRemote" in value:
            last = value["lastRemote"]
            require(isinstance(last, dict) and last.keys() == {"identity", "digest", "password"}, CACHE_ERROR)
            password = last["password"]
            checksum = checked_name(last["digest"], r"[0-9a-f]{64}", "digest", CACHE_ERROR)
            if password is not None:
                require(digest(remote_password(password, CACHE_ERROR)) == checksum, CACHE_ERROR)
            record.last_remote = LastRemote(load_identity(last["identity"]), checksum, password)
        return record

    def dump(self):
        value = {"localPasswords": self.local_passwords.copy()} if self.local_passwords else {}
        if last := self.last_remote:
            value["lastRemote"] = {"identity": last.identity._asdict(), "digest": last.digest, "password": last.password}
        return value

    def choose_local(self, account):
        if account not in self.local_passwords:
            self.local_passwords[account] = secrets.token_urlsafe(32)

    def choose_remote(self, identity, supplied):
        candidate = supplied
        last = self.last_remote
        if candidate is None and last and last.identity == identity:
            candidate = last.password
        require(candidate is not None, f"Supply {'/'.join(IRC_PASSWORD)} for this IRC endpoint and account.")
        require(candidate not in self.local_passwords.values(),
                f"The Chief Engineer's password was used on local IRC. Supply {'/'.join(IRC_PASSWORD)} "
                "with the remote server's credential.")
        password_hash = digest(candidate)
        require(last is None or last.identity == identity or last.digest != password_hash,
                "The supplied Chief Engineer IRC password matches the credential saved for the previous endpoint; "
                f"supply this server's password in {'/'.join(IRC_PASSWORD)}.")
        self.last_remote = LastRemote(identity, password_hash, candidate)

    def password(self, cfg):
        if cfg["irc"]["mode"] == "local":
            password = self.local_passwords.get(cfg["engineer"]["account"])
        else:
            last = self.last_remote
            password = last.password if last and last.identity == irc_identity(cfg) else None
        require(password is not None, MISMATCH)
        return password

    def check_reservations(self, cfg):
        if cfg["irc"]["mode"] != "local":
            return
        claimed = {person["account"] for person in cfg["members"]} | set(cfg["irc"]["allowedAccounts"])
        claimed.add(cfg["irc"]["compose"]["operator"])
        if cfg["medical"]:
            claimed.add(cfg["medical"]["account"])
        conflicts = sorted(self.local_passwords.keys() & {account.lower() for account in claimed})
        require(not conflicts, "Local IRC accounts reserved for the Chief Engineer cannot be assigned to other roles: "
                f"{', '.join(conflicts)}.")


def resolve(cached, cfg, contents, prune):
    supplied = supplied_password(cfg, contents)
    if cached is UNREADABLE:
        return {}
    record = EngineerCredentials.load(cached)
    record.check_reservations(cfg)
    if prune and record.last_remote:
        record.last_remote = replace(record.last_remote, password=None)
    if cfg["engineer"]:
        if cfg["irc"]["mode"] == "local":
            record.choose_local(cfg["engineer"]["account"])
        else:
            record.choose_remote(irc_identity(cfg), supplied)
    return record.dump()
