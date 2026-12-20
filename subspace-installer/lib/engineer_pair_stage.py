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
MIRRORS = Path("/inputs")


def stage_pins(subspace, repo, ref, release):
    source = APP / "subspace"
    stargate_source.require_git()
    stargate_source.fetch_exact(source, (MIRRORS / "subspace.git").as_uri(), subspace)
    mirror = (MIRRORS / "stargate.git").as_uri()
    selected = stargate_source.fetch_selection(
        stargate_source.StargateSelection(repo, ref, release), APP / "stargate",
        origin=mirror, tag_origin=mirror, hint="Supply a complete local mirror of the pinned Stargate source.")
    stargate_source.inspect_generation(source)
    stargate_source.inspect_generation(selected.path)
    (APP / "payload.sha256").write_text(manifest_text(read_payload(source / "subspace-installer", optional=True)))


def install_deps():
    checkout = APP / "stargate"
    stargate_source.frozen_install(MIRRORS / "bun", checkout, APP / "bun-cache")
    stargate_source.inspect_generation(checkout)


def main(argv=None):
    if not Path("/run/engineer-pair").is_dir():
        raise SystemExit("The pair staging helper needs its isolated namespace.")
    parser = argparse.ArgumentParser(allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    stage = commands.add_parser("stage-pins", allow_abbrev=False)
    for arg in ("subspace", "repo", "ref", "release"):
        stage.add_argument(arg)
    commands.add_parser("install-deps", allow_abbrev=False)
    args = parser.parse_args(argv)
    if args.command == "stage-pins":
        stage_pins(args.subspace, args.repo, args.ref, args.release)
    else:
        install_deps()


if __name__ == "__main__":
    main()
