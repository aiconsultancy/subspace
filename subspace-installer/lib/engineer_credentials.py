"""The Chief Engineer's cached IRC credentials. Local passwords are installer-owned for each account."""

from dataclasses import dataclass, field, replace
import hashlib
import secrets
from typing import NamedTuple

from fleet_validate import IRC_ACCOUNT, checked_name, host, mapping, port, remote_irc_password, require, secret_text

IRC_PASSWORD = ("fleet-engineer", "irc-password")
CACHE_ERROR = "Invalid Chief Engineer credential cache."
CREDENTIAL_MISMATCH = "The saved Chief Engineer IRC credential does not match this endpoint and account. Re-run install.sh."
# A generated local password: this many random bytes, as unpadded URL-safe base64.
LOCAL_PASSWORD_BYTES = 32
LOCAL_PASSWORD = rf"[a-zA-Z0-9_-]{{{(4 * LOCAL_PASSWORD_BYTES + 2) // 3}}}"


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
    return remote_irc_password(value, "engineer IRC password", message)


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
            checked_name(password, LOCAL_PASSWORD, "local password", CACHE_ERROR)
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
            self.local_passwords[account] = secrets.token_urlsafe(LOCAL_PASSWORD_BYTES)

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
        require(password is not None, CREDENTIAL_MISMATCH)
        return password

    def check_reservations(self, claimed, cfg):
        """On local IRC, refuse a role claiming (claimed: runtime.claimed_irc_accounts) a name the Engineer holds."""
        if cfg["irc"]["mode"] != "local":
            return
        conflicts = sorted(self.local_passwords.keys() & claimed)
        require(not conflicts, "Local IRC accounts reserved for the Chief Engineer cannot be assigned to other roles: "
                f"{', '.join(conflicts)}.")


def resolve(cached, cfg, contents, prune, claimed, held):
    """The credential cache's engineer entry, from cached (the decoded cache's own value, which must be an object),
    the supplied password file's contents (supplied_password checks it first) and the roles' claimed accounts. On
    local IRC, a first claim of an account another local account may hold (held(): the installed fleet's roles and
    every name a render provisioned, read only for a first claim) is refused: the server keeps that account's
    password."""
    supplied = supplied_password(cfg, contents)
    record = EngineerCredentials.load(cached)
    record.check_reservations(claimed, cfg)
    if prune and record.last_remote:
        record.last_remote = replace(record.last_remote, password=None)
    if cfg["engineer"]:
        if cfg["irc"]["mode"] == "local":
            account = cfg["engineer"]["account"]
            require(account in record.local_passwords or account.lower() not in held(),
                    f"Local IRC account {account} is already held by another account of this fleet. Choose an "
                    "unused engineer.account.")
            record.choose_local(account)
        else:
            record.choose_remote(irc_identity(cfg), supplied)
    return record.dump()
