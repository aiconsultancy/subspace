"""WorkOS device authorisation and named NETT API sessions."""

from __future__ import annotations

import base64
from dataclasses import dataclass
import fcntl
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import stat
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import UUID

from durable_file import open_regular, write_durable
from fleet_validate import Invalid, require


WORKOS = "https://api.workos.com/user_management"
ACCEPT = {"Accept": "application/json"}
DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
USER_CODE = re.compile(r"[A-Z0-9-]{4,16}")
ISSUE_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,80}")
CLIENT_ID = re.compile(r"client_[A-Za-z0-9]{8,80}")
ERROR_CODES = {"invalid_grant", "authorization_pending", "slow_down", "access_denied", "expired_token"}
MAX_RESPONSE = 2 * 1024 * 1024


class SessionError(Exception):
    """Fixed diagnostic safe for an operator or tool result."""


class SignInRequired(SessionError):
    """A fresh device approval is needed."""


class ServiceUnavailable(SessionError):
    """Transport failed before a usable response was received."""


class RemoteError(SessionError):
    """A bounded provider error; the provider response is never included."""

    def __init__(self, status, code=""):
        self.status, self.code = status, code
        super().__init__(f"The service returned HTTP {status}.")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def origin(value, label):
    require(isinstance(value, str) and len(value) <= 256, f"{label} needs an HTTPS origin.")
    try:
        parts = urlsplit(value)
        valid = (
            parts.scheme == "https" and parts.hostname and parts.username is None and parts.password is None
            and not parts.path and not parts.query and not parts.fragment
            and value == f"https://{parts.netloc}" and parts.port != 0
            and not any(char.isspace() or ord(char) < 32 or char in "\\\x7f" for char in value)
        )
    except ValueError:
        valid = False
    require(valid, f"{label} needs an HTTPS origin without a path or credentials.")
    return value


def uuid(value, label):
    try:
        require(isinstance(value, str) and str(UUID(value)) == value, f"{label} needs a canonical UUID.")
    except ValueError:
        raise Invalid(f"{label} needs a canonical UUID.") from None
    return value


@dataclass(frozen=True)
class Profile:
    api_origin: str
    organisation: str
    client_id: str
    verification_origin: str
    proof_issue: str
    agent_id: str
    issuer: str = ""

    def __post_init__(self):
        origin(self.api_origin, "NETT API")
        origin(self.verification_origin, "WorkOS verification")
        uuid(self.organisation, "NETT organisation")
        uuid(self.agent_id, "NETT agent")
        require(isinstance(self.client_id, str) and CLIENT_ID.fullmatch(self.client_id),
                "NETT access needs the WorkOS public client ID.")
        if self.issuer:
            require(isinstance(self.issuer, str) and len(self.issuer) <= 512,
                    "WorkOS token issuer needs an HTTPS URL.")
            try:
                parts = urlsplit(self.issuer)
            except ValueError:
                raise Invalid("WorkOS token issuer needs an HTTPS URL.") from None
            expected = origin(f"{parts.scheme}://{parts.netloc}", "WorkOS token issuer") + parts.path
            require(self.issuer == expected and re.fullmatch(r"[a-zA-Z0-9._~/-]*", parts.path),
                    "WorkOS token issuer needs an HTTPS URL without a query or fragment.")
        require(isinstance(self.proof_issue, str) and ISSUE_KEY.fullmatch(self.proof_issue),
                "NETT access needs an issue key to verify reads.")

    @property
    def token_issuer(self):
        return self.issuer or f"{WORKOS}/{self.client_id}"

    @property
    def scope(self):
        return [self.api_origin, self.organisation, self.client_id, self.agent_id, self.token_issuer]

    def org_path(self, path):
        return f"/orgs/{self.organisation}/{path}"


def request(url, headers, method="GET", body=None, *, form=False):
    data = None
    if body is not None:
        data = (urlencode(body) if form else json.dumps(body)).encode()
        media = "application/x-www-form-urlencoded" if form else "application/json"
        headers = {**headers, "Content-Type": media}
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with opener.open(Request(url, data=data, headers=headers, method=method), timeout=8) as reply:
            if reply.status == 204:
                return {}
            raw = reply.read(MAX_RESPONSE + 1)
            if len(raw) > MAX_RESPONSE:
                raise SessionError("The service returned an oversized response.")
            value = json.loads(raw)
    except HTTPError as error:
        with error:
            try:
                payload = json.loads(error.read(4096))
                code = payload.get("error") if isinstance(payload, dict) else None
            except (OSError, ValueError, HTTPException):
                code = None
        raise RemoteError(error.code, code if isinstance(code, str) and code in ERROR_CODES else "") from None
    except (OSError, HTTPException):
        raise ServiceUnavailable("The service could not be contacted or the response was incomplete.") from None
    except ValueError:
        raise SessionError("The service returned invalid JSON.") from None
    if not isinstance(value, dict):
        raise SessionError("The service returned an unexpected response.")
    return value


@dataclass(frozen=True)
class Identity:
    sid: str
    subject: str
    organisation: str | None
    expiry: int


def identity(token, profile):
    # Claims here are continuity metadata. NETT authenticates the token and confirms the actor before use.
    try:
        segment = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4)))
        issuer = claims.get("iss")
        client = claims.get("client_id")
        sid, subject, org, expiry = (claims.get(field) for field in ("sid", "sub", "org_id", "exp"))
        if (issuer == profile.token_issuer and client == profile.client_id
                and all(isinstance(item, str) and item for item in (sid, subject))
                and (org is None or isinstance(org, str)) and type(expiry) is int):
            return Identity(sid, subject, org, expiry)
    except (ValueError, KeyError, TypeError, IndexError, AttributeError):
        pass
    raise SessionError("WorkOS returned an unexpected session identity.")


def headers(profile, session):
    return {**ACCEPT, "x-org-id": profile.organisation, "Authorization": "Bearer " + session["access_token"]}


def api(profile, session, path, method="GET", body=None):
    return request(f"{profile.api_origin}/api/v1{path}", headers(profile, session), method, body)


def bound_actor(profile, context):
    actor = context.get("actor")
    if context.get("currentOrgId") == profile.organisation and isinstance(actor, dict):
        agent = actor.get("agent")
        if actor.get("type") == "agent" and isinstance(agent, dict) and agent.get("id") == profile.agent_id:
            return agent
    raise SessionError("NETT did not verify this officer's named identity.")


def checked_issue(profile, session):
    issue = api(profile, session, profile.org_path("issues/" + quote(profile.proof_issue, safe="")))
    if issue.get("identifier") != profile.proof_issue:
        raise SessionError("NETT did not verify the configured issue read.")


@dataclass(frozen=True, repr=False)
class DeviceGrant:
    # Only the user code and validated link may leave the officer process.
    device_code: str
    user_code: str
    url: str
    interval: int
    expires: int


def begin(profile):
    response = request(WORKOS + "/authorize/device", ACCEPT, "POST", {"client_id": profile.client_id}, form=True)
    code, device, interval, lifetime = (
        response.get(key) for key in ("user_code", "device_code", "interval", "expires_in")
    )
    if (not isinstance(code, str) or not USER_CODE.fullmatch(code) or not isinstance(device, str)
            or not 1 <= len(device) <= 4096 or type(lifetime) is not int or not 30 <= lifetime <= 900
            or type(interval) is not int or not 1 <= interval <= 60):
        raise SessionError("WorkOS returned an unexpected device authorisation.")
    page = profile.verification_origin + "/device"
    complete = response.get("verification_uri_complete")
    if isinstance(complete, str) and complete.startswith(page + "?"):
        try:
            if parse_qsl(complete[len(page) + 1:], strict_parsing=True) in (
                [("user_code", code)], [("code", code)]
            ):
                page = complete
        except ValueError:
            pass
    return DeviceGrant(device, code, page, max(interval, 5), int(time.time()) + lifetime)


def exchange(profile, device_code):
    return request(WORKOS + "/authenticate", ACCEPT, "POST", {
        "client_id": profile.client_id, "grant_type": DEVICE_GRANT, "device_code": device_code,
    }, form=True)


class Store:
    def __init__(self, profile, directory):
        self.profile, self.directory = profile, directory
        self.path = directory / "session.json"

    def lock(self):
        return open_regular(self.directory / "session.lock", "a")

    def read(self):
        try:
            with open_regular(self.path, "r") as source:
                info = os.fstat(source.fileno())
                if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536:
                    raise SessionError("The officer's session file is not private.")
                session = json.load(source)
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            raise SessionError("The officer's saved session could not be read.") from None
        if not isinstance(session, dict):
            raise SessionError("The officer's saved session has an unexpected format.")
        if (
            session.get("org_id"), session.get("client_id"), session.get("agent_id"), session.get("api_origin"),
            session.get("issuer"),
        ) != (self.profile.organisation, self.profile.client_id, self.profile.agent_id, self.profile.api_origin,
              self.profile.token_issuer):
            return None
        return self.candidate(session)

    def candidate(self, tokens):
        access, refresh = tokens.get("access_token"), tokens.get("refresh_token")
        if not all(isinstance(value, str) and 1 <= len(value) <= 16384 and value.isascii()
                   and all(32 < ord(char) < 127 for char in value) for value in (access, refresh)):
            raise SessionError("WorkOS did not return a renewable session.")
        return {
            "access_token": access, "refresh_token": refresh, "org_id": self.profile.organisation,
            "client_id": self.profile.client_id, "agent_id": self.profile.agent_id,
            "api_origin": self.profile.api_origin, "issuer": self.profile.token_issuer,
        }

    def current(self):
        with self.lock() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            session = self.read()
            if session is None:
                raise SignInRequired("This officer needs a WorkOS sign-in.")
            old = identity(session["access_token"], self.profile)
            if old.expiry > time.time() + 60:
                return session
            grant = {"client_id": self.profile.client_id, "grant_type": "refresh_token",
                     "refresh_token": session["refresh_token"]}
            if old.organisation:
                grant["organization_id"] = old.organisation
            try:
                renewed = request(WORKOS + "/authenticate", ACCEPT, "POST", grant, form=True)
            except RemoteError as error:
                if error.code == "invalid_grant":
                    raise SignInRequired("WorkOS requires a fresh approval for this officer.") from None
                if (error.status in (408, 429) or error.status >= 500) and old.expiry > time.time() + 5:
                    return session
                raise
            except SessionError:
                # The token still works during a temporary provider failure; the next read can retry renewal.
                if old.expiry > time.time() + 5:
                    return session
                raise
            session = self.candidate(renewed)
            new = identity(session["access_token"], self.profile)
            if (new.sid, new.subject, new.organisation) != (old.sid, old.subject, old.organisation):
                raise SessionError("WorkOS returned a different session identity.")
            self.save(session)
            return session

    def current_sid(self):
        with self.lock() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            session = self.read()
            return identity(session["access_token"], self.profile).sid if session else None

    def bind(self, tokens, previous_sid):
        candidate = self.candidate(tokens)
        new = identity(candidate["access_token"], self.profile)
        with self.lock() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            current = self.read()
            old = identity(current["access_token"], self.profile) if current else None
            if (old.sid if old else None) not in (previous_sid, new.sid):
                raise SessionError("The saved officer session changed during approval.")
            if previous_sid == new.sid or (old and (old.subject, old.organisation) != (new.subject, new.organisation)):
                raise SessionError("Use the officer's original account for a fresh WorkOS approval.")
            if old and old.sid == new.sid:
                bound_actor(self.profile, api(self.profile, current, "/auth/context"))
                checked_issue(self.profile, current)
                return
            context = api(self.profile, candidate, "/auth/context")
            actor = context.get("actor")
            if context.get("currentOrgId") == self.profile.organisation and isinstance(actor, dict) and actor.get("type") == "human":
                path = self.profile.org_path(f"agents/{self.profile.agent_id}/sessions")
                api(self.profile, candidate, path, "POST", {})
                context = api(self.profile, candidate, "/auth/context")
            bound_actor(self.profile, context)
            checked_issue(self.profile, candidate)
            self.save(candidate)

    def save(self, session):
        write_durable(self.path, json.dumps(session), 0o600)
