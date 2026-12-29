"""Fixed staging commands, run only inside the pair-test namespace."""

import argparse
from pathlib import Path
import sys

if __name__ == "__main__":
    # Python's isolated mode deliberately omits the trusted script directory.
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from payload import manifest_text, read_payload
import stargate_source


APP = Path("/opt/subspace-fleet")
BOOTSTRAP = Path("/opt/subspace/bootstrap")
PAIR_MARKER = Path("/run/engineer-pair")
HELPER_LIB = Path("/engineer-lib")
HELPER_PROGRAM = HELPER_LIB / "engineer_pair_stage.py"
SUBSPACE_MIRROR = Path("/inputs/subspace.git")
STARGATE_MIRROR = Path("/inputs/stargate.git")
STARGATE_INPUT = Path("/inputs/stargate")
BUN_INPUT = Path("/inputs/bun")
SUBSPACE_TREE = "subspace"
STARGATE_TREE = "stargate"
BUN_CACHE = "bun-cache"
PAYLOAD_MANIFEST = "payload.sha256"


def stage_pins(subspace, repo, ref, release):
    source = stage_subspace(subspace)
    mirror = STARGATE_MIRROR.as_uri()
    selected = stargate_source.fetch_selection(
        stargate_source.StargateSelection(repo, ref, release), APP / STARGATE_TREE,
        origin=mirror, tag_origin=mirror, hint="Supply a complete local mirror of the pinned Stargate source.")
    stargate_source.inspect_generation(selected.path)
    (APP / PAYLOAD_MANIFEST).write_text(manifest_text(read_payload(source / "subspace-installer", optional=True)))


def stage_subspace(commit):
    source = APP / SUBSPACE_TREE
    stargate_source.require_git()
    stargate_source.fetch_exact(source, SUBSPACE_MIRROR.as_uri(), commit)
    stargate_source.inspect_generation(source)
    return source


def install_deps():
    checkout = APP / STARGATE_TREE
    stargate_source.frozen_install(BUN_INPUT, checkout, APP / BUN_CACHE)
    stargate_source.check_bundle(BUN_INPUT, checkout, APP)
    stargate_source.inspect_generation(checkout)


def main(argv=None):
    if not PAIR_MARKER.is_dir():
        raise SystemExit("The pair staging helper needs its isolated namespace.")
    parser = argparse.ArgumentParser(allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    stage = commands.add_parser("stage-pins", allow_abbrev=False)
    for arg in ("subspace", "repo", "ref", "release"):
        stage.add_argument(arg)
    commands.add_parser("install-deps", allow_abbrev=False)
    commands.add_parser("stage-subspace", allow_abbrev=False).add_argument("commit")
    args = parser.parse_args(argv)
    if args.command == "stage-pins":
        stage_pins(args.subspace, args.repo, args.ref, args.release)
    elif args.command == "stage-subspace":
        stage_subspace(args.commit)
    else:
        install_deps()


if __name__ == "__main__":
    main()
