#!/usr/bin/env python3
"""Decide what iOS postsubmit does to its red-main issues.

There are two issues: the suite (core, XCFramework, Unit and UI tests) and the
nightly screenshot captures. Each opens on its own failure and closes only on
its own success, so a push run, which skips the captures, never closes a
captures issue. A run that a newer run on another commit has overtaken, while
main has also moved on, changes nothing: the newer run reports instead.

Prints `suite`, `captures` (open, close or none) and their bodies as GitHub
step outputs. Reads `gh api`; writes nothing to GitHub.
"""

import json
import os
import secrets
import subprocess
import sys
from typing import Any, Callable

WORKFLOW = "ios-postsubmit.yml"
SUITE_JOBS = (("Mobile core", "CORE"), ("XCFramework", "XCFRAMEWORK"),
              ("Unit tests and device build", "APP"), ("UI tests", "UI"))
CAPTURE_JOBS = (("Screenshot captures", "NIGHTLY"),)


def state(env: dict, jobs) -> tuple[str, list[str]]:
    """open on any failure or cancellation, close when every job succeeded, else none."""
    failed = [f"{name} ({env[key]})" for name, key in jobs if env[key] not in ("success", "skipped")]
    if failed:
        return "open", failed
    return ("close" if all(env[key] == "success" for _, key in jobs) else "none"), []


def superseded(env: dict, gh: Callable[[str], Any]) -> bool:
    repo, head, run_id = env["GITHUB_REPOSITORY"], env["HEAD_SHA"], int(env["GITHUB_RUN_ID"])
    if gh(f"repos/{repo}/git/ref/heads/main")["object"]["sha"] == head:
        return False
    runs = gh(f"repos/{repo}/actions/workflows/{WORKFLOW}/runs?branch=main&per_page=20")["workflow_runs"]
    return any(run["id"] > run_id and run["head_sha"] != head for run in runs)


def is_person(commit: dict) -> bool:
    author = commit.get("author") or {}
    login = author.get("login") or ""
    return bool(login) and author.get("type") != "Bot" and not login.endswith("[bot]")


def merged_commits(env: dict, gh: Callable[[str], Any]) -> tuple[str, list[dict]]:
    """The last green commit and the first-parent commits after it, newest first."""
    repo, head = env["GITHUB_REPOSITORY"], env["HEAD_SHA"]
    green_runs = gh(f"repos/{repo}/actions/workflows/{WORKFLOW}/runs?branch=main&status=success&per_page=1")
    green = next((run["head_sha"] for run in green_runs["workflow_runs"]), "")
    if not green:
        return "", [gh(f"repos/{repo}/commits/{head}")]
    commits = {commit["sha"]: commit for commit in gh(f"repos/{repo}/compare/{green}...{head}")["commits"]}
    # First parents are what landed on main, merge commits and squashes alike.
    chain, sha = [], head
    while sha in commits and sha != green:
        chain.append(commits[sha])
        parents = commits[sha]["parents"]
        sha = parents[0]["sha"] if parents else ""
    return green, chain


def body(env: dict, title: str, failed: list[str], green: str, chain: list[dict]) -> str:
    server, repo, head = env["GITHUB_SERVER_URL"], env["GITHUB_REPOSITORY"], env["HEAD_SHA"]
    lines = [f"{title} failed on [`{head[:9]}`]({server}/{repo}/commit/{head}) ({env['EVENT']}): "
             f"[run]({env['RUN_URL']}).", "", "Failed jobs:", "", *[f"- {job}" for job in failed], ""]
    if green:
        lines += [f"Merges since the last green run (`{green[:9]}`):", ""]
    else:
        lines += ["No earlier green run was found to compare with. The latest merge:", ""]
    for commit in reversed(chain):
        subject = commit["commit"]["message"].split("\n", 1)[0]
        login = (commit.get("author") or {}).get("login")
        who = f" (@{login})" if login and is_person(commit) else ""
        lines.append(f"- [`{commit['sha'][:9]}`]({server}/{repo}/commit/{commit['sha']}) {subject}{who}")
    cop = next((commit["author"]["login"] for commit in chain if is_person(commit)), "")
    lines += ["", f"Build cop: @{cop}, who made the most recent merge, until someone else takes this issue."
              if cop else "Build cop: whoever made the most recent merge, until someone else takes this issue.",
              "Fix forward with a small pull request, or revert if a fix is not quick. "
              "The next green run closes this issue."]
    return "\n".join(lines)


def summarise(env: dict, gh: Callable[[str], Any]) -> dict[str, str]:
    result = {"suite": "none", "suite_body": "", "captures": "none", "captures_body": ""}
    if superseded(env, gh):
        return result
    history = None
    for kind, title, jobs in (("suite", "iOS postsubmit", SUITE_JOBS),
                              ("captures", "iOS nightly captures", CAPTURE_JOBS)):
        result[kind], failed = state(env, jobs)
        if result[kind] == "open":
            history = history or merged_commits(env, gh)
            result[f"{kind}_body"] = body(env, title, failed, *history)
    return result


def gh_api(endpoint: str) -> Any:
    return json.loads(subprocess.check_output(["gh", "api", endpoint], text=True))


def main() -> int:
    result = summarise(dict(os.environ), gh_api)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for name, value in result.items():
            delimiter = f"EOF_{secrets.token_hex(8)}"
            output.write(f"{name}<<{delimiter}\n{value}\n{delimiter}\n")
    for kind in ("suite", "captures"):
        print(f"{kind}: {result[kind]}")
        if result[f"{kind}_body"]:
            print(result[f"{kind}_body"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
