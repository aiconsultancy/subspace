"""The Chief Engineer's cached IRC credentials. Local passwords are installer-owned for each account."""

from dataclasses import dataclass, field
import hashlib
import secrets
from typing import NamedTuple

from fleet_validate import IRC_ACCOUNT, checked_name, host, mapping, port, require, secret_text

IRC_PASSWORD = ("fleet-engineer", "irc-password")
CACHE_ERROR = "Invalid Chief Engineer credential cache."


class Identity(NamedTuple):
    host: str
    port: int
    tls: bool
    account: str


def irc_identity(cfg):
    irc = cfg["irc"]
    return Identity(irc["host"].lower().rstrip("."), irc["port"], irc["tls"], cfg["engineer"]["account"])


def load_identity(value):
    require(isinstance(value, dict) and value.keys() == set(Identity._fields) and value["tls"] is True, CACHE_ERROR)
    return Identity(host(value["host"], "host", CACHE_ERROR), port(value["port"], "port", CACHE_ERROR), True,
                    checked_name(value["account"], IRC_ACCOUNT, "account", CACHE_ERROR))


def remote_password(value, message):
    require(isinstance(value, str) and 1 <= len(value) <= 256 and value.strip()
            and all(ord(char) >= 32 and ord(char) != 127 for char in value), message)
    return value


def supplied_password(cfg, contents):
    if contents is not None:
        require(cfg["irc"]["mode"] == "remote",
                f"The installer manages the local Chief Engineer password. Remove {'/'.join(IRC_PASSWORD)}; "
                "to change the password, choose a new engineer.account.")
        return remote_password(secret_text(contents, "/".join(IRC_PASSWORD)), "Invalid engineer IRC password.")
    return None


def digest(password):
    return hashlib.sha256(password.encode()).hexdigest()


@dataclass(frozen=True)
class RemoteSlot:
    identity: Identity
    password: str = field(repr=False)


@dataclass
class EngineerCredentials:
    local_passwords: dict[str, str] = field(default_factory=dict, repr=False)
    remote: RemoteSlot | None = None
    history: tuple[Identity, str] | None = field(default=None, repr=False)

    @classmethod
    def load(cls, value):
        value = mapping(value, "Chief Engineer credential cache", CACHE_ERROR)
        require(value.keys() <= {"localPasswords", "remote", "lastRemote"}, CACHE_ERROR)
        local = mapping(value.get("localPasswords", {}), "local passwords", CACHE_ERROR)
        for account, password in local.items():
            checked_name(account, IRC_ACCOUNT, "account", CACHE_ERROR)
            checked_name(password, r"[a-zA-Z0-9_-]{43}", "local password", CACHE_ERROR)
        record = cls(local.copy())
        if "lastRemote" in value:
            last = value["lastRemote"]
            require(isinstance(last, dict) and last.keys() == {"identity", "hash"}, CACHE_ERROR)
            record.history = (load_identity(last["identity"]), checked_name(last["hash"], r"[0-9a-f]{64}", "hash", CACHE_ERROR))
        if "remote" in value:
            remote = value["remote"]
            require(isinstance(remote, dict) and remote.keys() == {"identity", "irc-password"}, CACHE_ERROR)
            record.remote = RemoteSlot(load_identity(remote["identity"]), remote_password(remote["irc-password"], CACHE_ERROR))
            require(record.history == (record.remote.identity, digest(record.remote.password)), CACHE_ERROR)
        return record

    def dump(self):
        value = {"localPasswords": self.local_passwords.copy()} if self.local_passwords else {}
        if self.remote:
            value["remote"] = {"identity": self.remote.identity._asdict(), "irc-password": self.remote.password}
        if self.history:
            identity, password_hash = self.history
            value["lastRemote"] = {"identity": identity._asdict(), "hash": password_hash}
        return value

    def choose_local(self, account):
        if account not in self.local_passwords:
            self.local_passwords[account] = secrets.token_urlsafe(32)

    def choose_remote(self, identity, supplied):
        candidate = supplied
        if candidate is None and self.remote and self.remote.identity == identity:
            candidate = self.remote.password
        require(candidate is not None, f"Supply {'/'.join(IRC_PASSWORD)} for this IRC endpoint and account.")
        require(candidate not in self.local_passwords.values(),
                f"The Chief Engineer's password was used on local IRC. Supply {'/'.join(IRC_PASSWORD)} "
                "with the remote server's credential.")
        password_hash = digest(candidate)
        require(self.history is None or self.history == (identity, password_hash) or self.history[1] != password_hash,
                "The supplied Chief Engineer IRC password matches the credential saved for the previous endpoint; "
                f"supply this server's password in {'/'.join(IRC_PASSWORD)}.")
        self.remote, self.history = RemoteSlot(identity, candidate), (identity, password_hash)

    def password(self, cfg):
        if cfg["irc"]["mode"] == "local":
            password = self.local_passwords.get(cfg["engineer"]["account"])
        else:
            password = self.remote.password if self.remote and self.remote.identity == irc_identity(cfg) else None
        require(password is not None, "The saved Chief Engineer IRC credential does not match this endpoint and account. "
                "Re-run install.sh.")
        return password
