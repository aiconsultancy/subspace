"""A pinned read-only MCP catalogue for enrolled OpenCode officers."""

import hashlib
from pathlib import Path
import stat

from fleet_validate import Invalid, boolean, require

MCP = "suco"
READS = ("find-subspace-issues", "find-subspace-projects", "find-subspace-decisions",
         "read-subspace-issue", "read-subspace-decision")
REVISIONS = ("82315930ca1e9b21f14243373b7de782b8a80708", "5adde8e3c4491778496026943249f771e1ea12e5")
RECEIPT = "\n".join(REVISIONS) + "\n"
DIGEST = "795b1614b0927b0e5a20c34d91e10656e819118c3fcc6e848a1439603b4b723b"
DIRECTORY = Path("/opt/subspace-suco") / "-".join((DIGEST, *REVISIONS))
BRIEFINGS = READS + ("prepare-issue-work", "prepare-fleet-briefing")
BRIEFING_REVISIONS = (REVISIONS[0], "d986570fb2f1ca1e1a5df93e11bdec15b5b449ff")
BRIEFING_DIGEST = "c26a8ca061a8b9376d549856ecbbb75449d6de595cc341b77f3c7644bfa29235"


def pins(mode):
    if mode == "briefings":
        directory = DIRECTORY.parent / "-".join((BRIEFING_DIGEST, *BRIEFING_REVISIONS))
        return directory, BRIEFING_DIGEST, "\n".join(BRIEFING_REVISIONS) + "\n"
    return DIRECTORY, DIGEST, RECEIPT


# Room for two 15-second requests and MCP overhead.
TIMEOUT_MS = 35_000


def validate(cfg, api, *, check_files):
    """Only enrolled fleets can opt in. Officer selection then depends on the harness."""
    requested = cfg.get("sucoReads", False)
    if requested != "briefings":
        boolean(requested)
    if requested:
        require(api and api.get("enrolment"), "sucoReads requires api.enrolment.")
        if check_files:
            verify(requested)
    return requested


def enabled(cfg, person):
    return cfg.get("sucoReads", False) and person["harness"]["type"] == "opencode"


def grants(mode):
    names = BRIEFINGS if mode == "briefings" else READS
    return [{"action": f"{MCP}_{name}", "resource": "*", "effect": "allow"} for name in names]


def verify(mode=True, *, owner=0):
    """Check at preflight and again on activation, which can run from a saved plan."""
    directory, digest, revisions = pins(mode)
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
    require(receipt.read_bytes() == revisions.encode() and hashlib.sha256(bundle.read_bytes()).hexdigest() == digest,
            "The staged Suco reads do not match the pinned revisions and digest.")


def server(source, request, mode):
    directory = pins(mode)[0]
    command = ["/usr/bin/env", "-i", "-C", str(directory), "PATH=/usr/bin:/bin", f"HOME={directory}",
               f"SUBSPACE_REQUEST={request}", str(source.bun), "--no-install", "--no-env-file",
               "--config=/dev/null", "--tsconfig-override=/dev/null", str(directory / "fleet.mjs")]
    return {"type": "local", "command": command, "timeout": 120_000 if mode == "briefings" else TIMEOUT_MS}
