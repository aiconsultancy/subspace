#!/usr/bin/env python3
"""Create your own deployment repository for Subspace from the templates beside this script.

  python3 deployment-repo/scaffold.py --dir ../example-deployment --name "Example Org" --dry-run
  python3 deployment-repo/scaffold.py --dir ../example-deployment --name "Example Org" \\
      --api-url https://api.example.com

It pins the latest Subspace and Stargate releases (or --subspace and --stargate:
a release tag or a full commit SHA), writes the skeleton (README.md,
AGENTS.md, pins.json, fleet/, hosting/, desktop/, runbooks/, a .gitignore that
keeps secrets out, the agent kit and its CI check), copies the agent skills
and helpers at the Subspace pin, and runs git init. With a hosted API
(--api-url) it also writes agent-kit/agent.json and registers the API's MCP
server for Claude Code, Codex and OpenCode; the helpers read the API's sign-in
settings from its /config.json. It never commits, pushes or creates a remote
repository. It builds the repository beside --dir and moves it into place only
once it is complete, so a failure leaves nothing behind. See
docs/deployment-repository.md.
"""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "template"
UPSTREAM = HERE.parent  # this Subspace checkout, which may already have the pinned commit
HOSTED_ONLY = {".mcp.json", ".codex/config.toml", "opencode.json"}
PLACEHOLDER = re.compile(r"@@[A-Z_]+@@")
# What local agents need from a hosted API, by a marker in the pinned helpers' source.
HOSTED_FEATURES = (("agent-skills/bin/subspace_token.mjs", "workos", "WorkOS sign-in for local agents"),
                   ("agent-skills/bin/subspace_irc.mjs", "irc-credential", "IRC sign-in through the API"),
                   ("agent-skills/bin/subspace_token.mjs", "--config", "settings bound to the repository"))


def die(message):
    sys.exit(f"scaffold: {message}")


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def upstream_file(commit, path):
    """A file at the pinned Subspace commit, or None when this checkout cannot show it."""
    shown = subprocess.run(["git", "show", f"{commit}:{path}"], cwd=UPSTREAM, capture_output=True, text=True)
    return shown.stdout if shown.returncode == 0 else None


def missing_kit(commit, paths):
    """The agent kit's files that the pinned Subspace commit lacks, when this checkout has the commit."""
    if subprocess.run(["git", "cat-file", "-e", commit + "^{commit}"], cwd=UPSTREAM, capture_output=True).returncode:
        return []  # sync fetches it and says what it lacks
    return [path for path in paths if upstream_file(commit, path) is None]


def hosted_gaps(commit):
    """What a hosted API's agent kit needs that the pinned Subspace commit lacks, when this checkout has it."""
    gaps = []
    for path, marker, what in HOSTED_FEATURES:
        text = upstream_file(commit, path)
        if text is not None and marker not in text:
            gaps.append(what)
    return gaps


def template_files(hosted):
    for path in sorted(TEMPLATE.rglob("*")):
        relative = path.relative_to(TEMPLATE).as_posix()
        if path.is_file() and "__pycache__" not in relative and (hosted or relative not in HOSTED_ONLY):
            yield relative, path


def build(stage, rendered, commit, no_git):
    """Write the whole repository into stage; on a failure, say so and leave the target untouched."""
    for relative, (text, executable) in rendered.items():
        path = stage / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        if executable:
            path.chmod(0o755)
    have = subprocess.run(["git", "cat-file", "-e", commit + "^{commit}"], cwd=UPSTREAM,
                          capture_output=True).returncode == 0
    sync = [sys.executable, "-B", str(stage / "scripts" / "agent-kit.py"), "sync", *(["--source", str(UPSTREAM)] if have else [])]
    if subprocess.run(sync, cwd=stage).returncode:
        die("copying the agent kit from the Subspace pin failed, so nothing was created. Fix what the message above "
            "says, such as the network or the pin, and run the scaffold again.")
    if not no_git and subprocess.run(["git", "init", "-q", "-b", "main"], cwd=stage).returncode:
        die("git init failed, so nothing was created. Run the scaffold again, or with --no-git.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dir", required=True, type=Path, help="the new repository's folder (new or empty)")
    parser.add_argument("--name", required=True, help="whose deployment this is, for example your organisation")
    parser.add_argument("--api-url", default="", help="your hosted Subspace API's HTTPS origin")
    parser.add_argument("--workos-client-id", default="",
                        help="optional: pin WorkOS sign-in with this AuthKit client ID (by default the helpers use "
                             "the sign-in the API offers)")
    parser.add_argument("--subspace", metavar="REF", help="a Subspace release tag or commit (default: the latest release)")
    parser.add_argument("--stargate", metavar="REF", help="a Stargate release tag or commit (default: the latest release)")
    parser.add_argument("--no-git", action="store_true", help="do not run git init")
    parser.add_argument("--dry-run", action="store_true", help="print what would be created and change nothing")
    args = parser.parse_args()

    name, api_url, client = args.name.strip(), args.api_url.strip().rstrip("/"), args.workos_client_id.strip()
    if not name or len(name) > 60 or "\n" in name or PLACEHOLDER.search(name):
        die("--name must be one line of at most 60 characters.")
    if client and not api_url:
        die("--workos-client-id goes with --api-url.")
    if api_url and not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?", api_url):
        die("--api-url must be an HTTPS origin such as https://api.example.com.")
    if client and not re.fullmatch(r"client_[A-Za-z0-9]{1,121}", client):
        die("--workos-client-id must look like client_...")
    target = args.dir.expanduser().resolve()
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        die(f"{target} exists and is not an empty folder; choose a new one.")

    pins_module = load("update_pins", TEMPLATE / "scripts" / "update-pins.py")
    pins = json.loads((TEMPLATE / "pins.json").read_text())
    values = {"NAME": name, "API_URL": api_url}
    for project in ("subspace", "stargate"):
        resolved = pins_module.resolve(pins[project], getattr(args, project))
        values[f"{project.upper()}_RELEASE"] = resolved["release"]
        values[f"{project.upper()}_COMMIT"] = resolved["commit"]
        print(f"{project}: {pins[project]['repository']} {resolved['release'] or '(commit)'} {resolved['commit']}")

    kit = load("agent_kit", TEMPLATE / "scripts" / "agent-kit.py")
    missing = missing_kit(values["SUBSPACE_COMMIT"], sorted(set(kit.FILES.values())))
    if missing:
        die(f"that Subspace commit has no {', '.join(missing)}, which the agent kit copies. Pin a later commit on "
            "main with --subspace <commit> until a release has them.")
    gaps = hosted_gaps(values["SUBSPACE_COMMIT"]) if api_url else []
    if gaps:
        print(f"warning: that Subspace commit has no {' and no '.join(gaps)}, so local agents cannot use your hosted "
              "API with it. Pin a later commit on main with --subspace <commit> until a release has it.")
    rendered = {}
    for relative, path in template_files(bool(api_url)):
        text = path.read_text()
        for key, value in values.items():
            text = text.replace(f"@@{key}@@", value)
        left = PLACEHOLDER.search(text)
        if left:
            die(f"template {relative} has an unknown placeholder {left.group(0)}.")
        rendered[relative] = (text, path.stat().st_mode & 0o111)
    if api_url:
        # The address is enough: the helpers read the rest from the API. A client ID pins WorkOS, as before.
        settings = {"api_url": api_url, **({"identity_provider": "workos", "workos_client_id": client} if client else {})}
        rendered["agent-kit/agent.json"] = (json.dumps(settings, indent=2) + "\n", 0)
    if args.dry_run:
        print(f"would create {target}:")
        for relative in rendered:
            print(f"  {relative}")
        for relative in kit.FILES:
            print(f"  {relative}  (copied from Subspace {values['SUBSPACE_COMMIT'][:12]})")
        if not api_url:
            print("no hosted API: no MCP registration or agent.json; people use ./install.sh skills with the tunnel")
        print("would run git init" if not args.no_git else "would not run git init")
        return

    target.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=f".{target.name}.scaffold-", dir=target.parent))
    try:
        umask = os.umask(0o022)
        os.umask(umask)
        stage.chmod(0o777 & ~umask)  # as a folder made with mkdir would be, not mkdtemp's owner-only mode
        build(stage, rendered, values["SUBSPACE_COMMIT"], args.no_git)
        if target.exists():
            target.rmdir()  # empty, as checked above
        os.replace(stage, target)
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise
    print(f"""
Created {target}. Nothing is committed or pushed. Next:
  1. Review it, add your fleet's definition (fleet/), hosting code and runbooks, without secrets.
  2. Create a private repository for it and push, for example:
       gh repo create OWNER/NAME --private --source {target} --push   (after a first commit)
  3. Everyone who clones it runs: python3 scripts/agent-kit.py setup --name "Their Name\"""")


if __name__ == "__main__":
    main()
