"""One fixed read-only MCP catalogue for enrolled OpenCode officers."""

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
# Room for two 15-second requests and MCP overhead.
TIMEOUT_MS = 35_000


def validate(cfg, api, *, check_files):
    """Only enrolled fleets can opt in. Officer selection then depends on the harness."""
    requested = boolean(cfg.get("sucoReads", False))
    if requested:
        require(api and api.get("enrolment"), "sucoReads requires api.enrolment.")
        if check_files:
            verify()
    return requested


def enabled(cfg, person):
    return cfg.get("sucoReads", False) and person["harness"]["type"] == "opencode"


def grants():
    return [{"action": f"{MCP}_{name}", "resource": "*", "effect": "allow"} for name in READS]


def verify(*, owner=0):
    """Check at preflight and again on activation, which can run from a saved plan."""
    bundle = DIRECTORY / "fleet.mjs"
    receipt = DIRECTORY / "revisions"
    for path, kind, access in ((DIRECTORY.parent, stat.S_ISDIR, stat.S_IXOTH),
                               (DIRECTORY, stat.S_ISDIR, stat.S_IXOTH),
                               (bundle, stat.S_ISREG, stat.S_IROTH),
                               (receipt, stat.S_ISREG, stat.S_IROTH)):
        try:
            info = path.lstat()
        except OSError:
            raise Invalid(f"Stage the pinned Suco reads before enabling sucoReads. Cannot inspect {path}.") from None
        require(kind(info.st_mode) and info.st_uid == owner and info.st_mode & access
                and not info.st_mode & (stat.S_IWGRP | stat.S_IWOTH),
                f"{path} must be accessible to officers, writable only by root and not a link.")
    require(receipt.read_bytes() == RECEIPT.encode() and hashlib.sha256(bundle.read_bytes()).hexdigest() == DIGEST,
            "The staged Suco reads do not match the pinned revisions and digest.")


def server(source, request):
    command = ["/usr/bin/env", "-i", "-C", str(DIRECTORY), "PATH=/usr/bin:/bin", f"HOME={DIRECTORY}",
               f"SUBSPACE_REQUEST={request}", str(source.bun), "--no-install", "--no-env-file",
               "--config=/dev/null", "--tsconfig-override=/dev/null", str(DIRECTORY / "fleet.mjs")]
    return {"type": "local", "command": command, "timeout": TIMEOUT_MS}
