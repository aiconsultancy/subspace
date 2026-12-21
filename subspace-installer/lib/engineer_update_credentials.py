"""Per-run publication and Decisions identities for the update unit only."""

from functools import partial
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
from uuid import uuid4

from engineer_decisions import DecisionsUnavailable
from engineer_forge import CredentialUnavailable, Forge, ForgeError, NoAnswer, PublicationScopeError
from engineer_model import DECISIONS_CERTIFICATE, DECISIONS_CREDENTIAL
from engineer_trust import read_trusted, trusted_uids
from github_app import GitHubAppError, GitHubAppUnavailable, app_material, encode, installation_token
from github_policy import is_pins_repository

PUBLICATION_PERMISSIONS = {"contents": "write", "pull_requests": "write", "checks": "read",
                           "statuses": "read", "metadata": "read"}


def app_credentials(owner):
    return (f"engineer-forge-{owner}-app.json", f"engineer-forge-{owner}-app.pem")


class PublicationCredentials:
    """Mint at most once per configured installation, and refuse every other repository."""

    def __init__(self, mode, repositories, directory=None, *, mint=installation_token, inspect=app_material, opener=None):
        if (mode not in {"app", "token"} or not isinstance(repositories, list) or not 1 <= len(repositories) <= 3
                or not all(is_pins_repository(repo) for repo in repositories)):
            raise ForgeError("Invalid Engineer publication scope")
        self.repositories = frozenset(repo.lower() for repo in repositories)
        if mode == "token" and len({repo.split("/")[0] for repo in self.repositories}) != 1:
            raise ForgeError("A static publication token can cover only one repository owner")
        self.mode = mode
        self.directory = directory if directory is not None else os.environ.get("CREDENTIALS_DIRECTORY")
        self.opener = opener
        self.mint, self.inspect, self.tokens = mint, inspect, {}

    def owner(self, repository):
        if not is_pins_repository(repository) or repository.lower() not in self.repositories:
            raise PublicationScopeError("Repository is outside the Engineer publication scope")
        return repository.split("/")[0].lower()

    def credentials_path(self):
        if not self.directory:
            raise CredentialUnavailable("The update unit has no publication credentials")
        return Path(self.directory)

    def forge(self, repository):
        owner = self.owner(repository)
        if self.mode == "token":
            return Forge(repository, self._static_token, opener=self.opener)
        return Forge(repository, partial(self._token_for, owner), opener=self.opener)

    def _static_token(self):
        return Forge.systemd_token(str(self.credentials_path()))

    def preflight(self, repository):
        """Deploy checks App material before preparing; fork preparation does not need it."""
        owner = self.owner(repository)
        if self.mode == "token":
            self._static_token()  # Apply the same format validation as authenticated use.
            return
        try:
            self.inspect(self.credentials_path(), app_credentials(owner))
        except GitHubAppError as error:
            raise CredentialUnavailable(str(error)) from None

    def _token_for(self, owner):
        if owner not in self.tokens:
            names = sorted(repo.split("/")[1] for repo in self.repositories if repo.split("/")[0] == owner)
            try:
                self.tokens[owner] = self.mint(self.credentials_path(), dict(PUBLICATION_PERMISSIONS), names,
                                               filenames=app_credentials(owner), repository_owner=owner)
            except GitHubAppUnavailable as error:
                raise NoAnswer(str(error), retry_after=error.retry_after) from None
            except GitHubAppError as error:
                raise CredentialUnavailable(str(error)) from None
            except (OSError, subprocess.SubprocessError):
                raise CredentialUnavailable("Could not read the scoped GitHub App configuration or key") from None
        return self.tokens[owner]


class DecisionsSigner:
    """Use the enrolled Ed25519 key through OpenSSL; each HTTP request needs a new one-use JTI."""

    def __init__(self, audience, directory=None, *, clock=time.time):
        self.audience, self.clock = audience, clock
        self.directory = directory if directory is not None else os.environ.get("CREDENTIALS_DIRECTORY")
        self.fingerprint = None

    @staticmethod
    def openssl(*args, **options):
        try:
            return subprocess.run(("/usr/bin/openssl", *args), check=True, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, timeout=10, **options).stdout
        except (OSError, subprocess.SubprocessError):
            raise DecisionsUnavailable("Cannot use the enrolled update Decisions key") from None

    def __call__(self):
        if not self.directory:
            raise DecisionsUnavailable("The update unit has no Decisions credentials")
        key, cert = (Path(self.directory) / name for name in (DECISIONS_CREDENTIAL, DECISIONS_CERTIFICATE))
        for path in (key, cert):
            value, why = read_trusted(path, trusted_uids(), max_bytes=65536)
            if why or not value:
                raise DecisionsUnavailable("Cannot read the enrolled update Decisions credential")
        if self.fingerprint is None:
            certificate = self.openssl("x509", "-in", str(cert), "-outform", "DER")
            self.fingerprint = hashlib.sha256(certificate).hexdigest()
        issued = int(self.clock())
        header = {"alg": "EdDSA", "typ": "subspace-agent+jwt", "kid": self.fingerprint}
        claims = {"iss": "subspace-agent", "sub": self.fingerprint, "aud": self.audience,
                  "iat": issued, "exp": issued + 180, "jti": uuid4().hex}
        message = b".".join(encode(json.dumps(part, separators=(",", ":")).encode()) for part in (header, claims))
        # OpenSSL's Ed25519 one-shot input must be seekable. No content is written to a filesystem.
        with os.fdopen(os.memfd_create("engineer-decisions-claims", os.MFD_CLOEXEC), "w+b") as input_file:
            input_file.write(message)
            input_file.flush()
            input_file.seek(0)
            fd = input_file.fileno()
            signature = self.openssl("pkeyutl", "-sign", "-rawin", "-inkey", str(key), "-passin", "pass:",
                                     "-in", f"/proc/self/fd/{fd}", pass_fds=(fd,))
        if len(signature) != 64:
            raise DecisionsUnavailable("The update Decisions identity must use an enrolled Ed25519 key")
        return (message + b"." + encode(signature)).decode("ascii")
