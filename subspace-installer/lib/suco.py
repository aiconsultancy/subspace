"""A pinned read-only MCP catalogue for enrolled OpenCode officers."""

from dataclasses import dataclass
import hashlib
from pathlib import Path
import stat

from fleet_validate import Invalid, require

MCP = "suco"
READS = ("find-subspace-issues", "find-subspace-projects", "find-subspace-decisions",
         "read-subspace-issue", "read-subspace-decision")


@dataclass(frozen=True)
class Catalogue:
    reads: tuple[str, ...]
    revisions: tuple[str, str]
    digest: str
    timeout_ms: int
    adapter: str | None = None

    @property
    def directory(self):
        return Path("/opt/subspace-suco") / "-".join((self.digest, *self.revisions))

    @property
    def receipt(self):
        return "\n".join(self.revisions) + "\n"


SUCO_REVISION = "82315930ca1e9b21f14243373b7de782b8a80708"
BASIC = Catalogue(
    reads=READS,
    revisions=(SUCO_REVISION, "5adde8e3c4491778496026943249f771e1ea12e5"),
    digest="795b1614b0927b0e5a20c34d91e10656e819118c3fcc6e848a1439603b4b723b",
    timeout_ms=35_000,  # Two 15-second requests and MCP overhead.
    adapter="d986570fb2f1ca1e1a5df93e11bdec15b5b449ff",
)
BRIEFINGS = Catalogue(
    reads=READS + ("prepare-issue-work", "prepare-fleet-briefing"),
    revisions=(SUCO_REVISION, "d986570fb2f1ca1e1a5df93e11bdec15b5b449ff"),
    digest="c26a8ca061a8b9376d549856ecbbb75449d6de595cc341b77f3c7644bfa29235",
    adapter="0c75f8a6c1c9e8df7032ae32bbcadbc5d97a433a",
    timeout_ms=120_000,  # Bound the combined discussion, relation and decision reads.
)
WORKFLOWS = Catalogue(
    reads=BRIEFINGS.reads + ("prepare-feature-work", "check-project-health", "prepare-standup", "plan-initiative"),
    revisions=(SUCO_REVISION, "58749c6f9a0e09c3446173d10c13b8c654ba8dff"),
    digest="db38c8ac72cbdade60afc201485f7f4a49623b65ad94e1f3ea79b5c0cef94e9b",
    timeout_ms=180_000,  # Bound nested health and feature reads.
)
BUILDS = {"basic": BASIC, "briefings": BRIEFINGS, "workflows": WORKFLOWS}


def catalogue(mode):
    if mode is True:
        return BASIC
    if mode == "workflows":
        return WORKFLOWS
    require(mode == "briefings", 'Expected true, false, "briefings" or "workflows" for sucoReads.')
    return BRIEFINGS


def validate(cfg, api, *, check_files):
    """Only enrolled fleets can opt in. Officer selection then depends on the harness."""
    requested = cfg.get("sucoReads", False)
    if requested is not False:
        selected = catalogue(requested)
        require(api and api.get("enrolment"), "sucoReads requires api.enrolment.")
        if check_files:
            verify(selected)
    return requested


def enabled(cfg, person):
    return cfg.get("sucoReads", False) and person["harness"]["type"] == "opencode"


def grants(selected):
    return [{"action": f"{MCP}_{name}", "resource": "*", "effect": "allow"} for name in selected.reads]


def verify(selected, *, owner=0):
    """Check at preflight and again on activation, which can run from a saved plan."""
    directory = selected.directory
    bundle = directory / "fleet.mjs"
    receipt = directory / "revisions"
    for path, kind, access in ((directory.parent, stat.S_ISDIR, stat.S_IXOTH),
                               (directory, stat.S_ISDIR, stat.S_IXOTH),
                               (bundle, stat.S_ISREG, stat.S_IROTH),
                               (receipt, stat.S_ISREG, stat.S_IROTH)):
        try:
            info = path.lstat()
        except OSError:
            raise Invalid(f"Stage the pinned Suco reads before enabling sucoReads. Cannot inspect {path}.") from None
        require(kind(info.st_mode) and info.st_uid == owner and info.st_mode & access
                and not info.st_mode & (stat.S_IWGRP | stat.S_IWOTH),
                f"{path} must be accessible to officers, writable only by root and not a link.")
    require(receipt.read_bytes() == selected.receipt.encode() and hashlib.sha256(bundle.read_bytes()).hexdigest() == selected.digest,
            "The staged Suco reads do not match the pinned revisions and digest.")


def server(source, request, selected):
    directory = selected.directory
    command = ["/usr/bin/env", "-i", "-C", str(directory), "PATH=/usr/bin:/bin", f"HOME={directory}",
               f"SUBSPACE_REQUEST={request}", str(source.bun), "--no-install", "--no-env-file",
               "--config=/dev/null", "--tsconfig-override=/dev/null", str(directory / "fleet.mjs")]
    return {"type": "local", "command": command, "timeout": selected.timeout_ms}
