"""Prepare and refresh fleet Git workspaces with per-user access."""

from contextlib import contextmanager
import os
from pathlib import Path
import shlex
import subprocess
import tempfile


# A restore's time limit on each command an officer's checkout runs (restore_workspace): a hook that waits or a Git
# that never answers ends as a problem of that piece. timeout(1), never with --foreground, stops the command's whole
# process group, its hooks included, and kills it if it outlives the signal. While it is set, those commands' stderr,
# which an officer's checkout controls, is discarded too. None outside a restore, which runs as it always has.
RESTORE_STEP_SECONDS = 300  # The toolchains' (runtime.install_toolchains).
# The workspace steps' own: each is local, and the slowest measured (a worktree add of a 280 MB checkout) took
# 1.2 s, so a hanging officer costs about two minutes, well inside an updater's half hour even for several.
RESTORE_WORKSPACE_SECONDS = 120
TIMED_OUT = (124, 137)  # timeout(1)'s status after its signal, and after its kill.
_step_limit = None


@contextmanager
def step_limit(seconds):
    global _step_limit
    previous, _step_limit = _step_limit, seconds
    try:
        yield
    finally:
        _step_limit = previous


def limited(args):
    args = [str(arg) for arg in args]
    return ["/usr/bin/timeout", "--kill-after=10s", f"{_step_limit}s", *args] if _step_limit else args


def as_user(user, *args, output=False, env=None, shared=False):
    result = subprocess.run(
        ["/usr/sbin/runuser", "-u", user, "--", *limited(args)], umask=0o022 if shared else 0o077,
        env={"PATH": "/usr/bin:/bin", "GIT_TERMINAL_PROMPT": "0", **(env or {})},
        check=True, text=True, stdout=subprocess.PIPE if output else subprocess.DEVNULL,
        **({"stderr": subprocess.DEVNULL} if _step_limit else {}),
    )
    return result.stdout.strip() if output else None


def git(user, *args, output=False, env=None, shared=False):
    return as_user(user, "/usr/bin/git", *args, output=output, env=env, shared=shared)


class Absent(Exception):
    """A restore's clone that only a repository's URL could make (clone's local_only)."""


def clone(user, source, dest, *options, env=None, local_only=False):
    """Clone source into dest unless something is there. With local_only, a restore's: source must be a mirror
    directory on disk, never a URL, or Absent is raised, whatever was checked before."""
    # Do not dereference a destination chosen by an existing checkout's owner.
    if dest.exists() or dest.is_symlink():
        return
    if local_only and not (Path(source).is_absolute() and Path(source).is_dir()):
        raise Absent()
    as_user(user, "/usr/bin/python3", Path(__file__), "clone", source, dest, *options, env=env)


def trusted_upload_pack(source):
    # The cache has a different UID. Trust only this cache path in upload-pack.
    return f"git -c {shlex.quote(f'safe.directory={source}')} upload-pack"


def clone_as_user(source, dest, *options):
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        checkout = Path(temp) / "clone"
        if "--shared" in options:
            options = (*options, f"--upload-pack={trusted_upload_pack(source)}")
        subprocess.run(
            ["/usr/bin/git", "clone", "--quiet", *options, "--", source, str(checkout)], check=True,
        )
        checkout.rename(dest)


def check_origin(user, repo, source):
    if git(user, "-C", repo, "remote", "get-url", "origin", output=True) != str(source):
        raise ValueError(f"Repository {repo.name} already has a different URL. Use a new repository ID.")


def private_credentials(helper, source, member=None, timeout=None):
    if member is None:
        command = f"!{shlex.quote(str(helper))} credential-read"
        token = {}
    else:
        # The reference checkout belongs to a service UID. Mint its read-only
        # token as the rear admiral and hand it to Git without a file or argv.
        limit = ["/usr/bin/timeout", "--kill-after=2s", f"{timeout}s"] if timeout else []
        value = as_user(member, *limit, helper, "bootstrap-token", source, output=True)
        token = {"SUBSPACE_GIT_TOKEN": value}
        command = """!f() { printf 'username=x-access-token\npassword=%s\n' "$SUBSPACE_GIT_TOKEN"; }; f"""
    return {
        **token, "GIT_CONFIG_COUNT": "4",
        "GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": "",
        "GIT_CONFIG_KEY_1": "credential.https://github.com.helper", "GIT_CONFIG_VALUE_1": command,
        "GIT_CONFIG_KEY_2": "http.followRedirects", "GIT_CONFIG_VALUE_2": "false",
        "GIT_CONFIG_KEY_3": "credential.useHttpPath", "GIT_CONFIG_VALUE_3": "true",
    }


def refresh_mirror(user, mirror, source):
    clone(user, source, mirror, "--bare")
    check_origin(user, mirror, source)
    head = git(user, "-C", mirror, "ls-remote", "--symref", "origin", "HEAD", output=True)
    # Existing alternates may still need objects from deleted or rebased refs.
    git(user, "-C", mirror, "-c", "gc.auto=0", "-c", "maintenance.auto=false",
        "fetch", "--quiet", "--prune", "origin", "+refs/heads/*:refs/heads/*", shared=True)
    for line in head.splitlines():
        ref, sep, name = line.partition("\t")
        if sep and name == "HEAD" and ref.startswith("ref: refs/heads/"):
            git(user, "-C", mirror, "symbolic-ref", "HEAD", ref.removeprefix("ref: "), shared=True)
            break


def refresh_reference(user, dest, source, mirror, helper, member):
    env = private_credentials(helper, source, member) if mirror is None else None
    remote = mirror or source
    options = ("--shared",) if mirror else ()
    clone(user, remote, dest, *options, env=env)
    check_origin(user, dest, remote)
    upload = (f"--upload-pack={trusted_upload_pack(mirror)}",) if mirror else ()
    git(user, "-C", dest, "fetch", "--quiet", *upload, "origin", "HEAD", env=env, shared=True)
    latest = git(user, "-C", dest, "rev-parse", "FETCH_HEAD", output=True)
    current = git(user, "-C", dest, "rev-parse", "HEAD", output=True)
    if current != latest:
        git(user, "-C", dest, "reset", "--quiet", "--hard", latest, shared=True)
    trust_reference(member, dest)


def trust_reference(member, dest):
    # Git's trust setting is scoped to this checkout in the reader's home.
    safe = subprocess.run(
        ["runuser", "-u", member, "--", *limited(["/usr/bin/git", "config", "--global", "--get-all",
                                                    "safe.directory"])],
        capture_output=True, text=True, check=False,
    )
    if _step_limit and safe.returncode in TIMED_OUT:  # A restore's read that ran out of time: no second wait.
        raise subprocess.CalledProcessError(safe.returncode, "git config --get-all")
    if str(dest) not in safe.stdout.splitlines():
        git(member, "config", "--global", "--add", "safe.directory", dest)


def crew_worktree(home, worker, repo_id):
    """A crew member's permanent worktree of one repository, under its captain's home."""
    return home / "worktrees" / worker["id"] / repo_id


class Unreachable(Exception):
    """A restore's step that would read a repository's URL."""


def prepare_member(person, home, repo_id, source, mirror, cache_user, helper):
    user, start_point = member_checkout(person, home, repo_id, source, mirror, cache_user, helper)
    for worker in person.get("crew", ()):
        prepare_crew(user, home / "workspace" / repo_id, crew_worktree(home, worker, repo_id), worker["branch"],
                     start_point)


def member_checkout(person, home, repo_id, source, mirror, cache_user, helper, *, offline=False):
    """Prepare an officer's checkout and return (its user, the start point of a new crew branch). Offline, a
    restore's: a start point that needs a fetch raises Unreachable instead."""
    user = f"ss-{person['id']}"
    dest = home / "workspace" / repo_id
    start = mirror or source
    options = ("--shared",) if mirror else ()
    auth = private_credentials(helper, source) if mirror is None else None
    clone(user, start, dest, *options, env=auth, **({"local_only": True} if offline else {}))
    if git(user, "-C", dest, "remote", "get-url", "origin", output=True) == str(start):
        git(user, "-C", dest, "remote", "set-url", "origin", source)
    check_origin(user, dest, source)
    hook = helper.parent / "git-hooks/pre-push"
    # Crew worktrees share this checkout's hooks, configuration and credentials.
    as_user(user, "/usr/bin/python3", Path(__file__), "hook", dest / ".git", hook, "on" if "githubApp" in person else "off")
    remote_head = []

    def start_point():
        # Resolved at most once per repository, and only when a new crew branch needs it.
        if not remote_head:
            if mirror:
                remote_head.append(git(cache_user, "-C", mirror, "rev-parse", "HEAD", output=True))
            elif offline:
                raise Unreachable()
            else:
                git(user, "-C", dest, "fetch", "--quiet", "origin", "HEAD", env=auth)
                remote_head.append(git(user, "-C", dest, "rev-parse", "FETCH_HEAD", output=True))
        return remote_head[0]

    return user, start_point


def registered_worktrees(user, checkout):
    """Map each registered worktree path to its porcelain attribute lines, such as prunable or locked."""
    entries = {}
    for block in git(user, "-C", checkout, "worktree", "list", "--porcelain", output=True).split("\n\n"):
        lines = block.splitlines()
        if lines and lines[0].startswith("worktree "):
            entries[lines[0].removeprefix("worktree ")] = lines[1:]
    return entries


def prepare_crew(user, checkout, dest, branch, start_point):
    """Add a crew member's worktree of the captain's checkout once; never reset or move existing work."""
    registered = registered_worktrees(user, checkout)
    present = dest.exists() or dest.is_symlink()
    if str(dest) in registered and not present:
        # Its directory was deleted: forget only this registration (Git refuses a locked one), keep the
        # branch and its commits, and add the worktree again below.
        git(user, "-C", checkout, "worktree", "remove", dest)
        registered.pop(str(dest))
    if str(dest) not in registered:
        if present:
            raise ValueError(f"{dest} exists but is not a worktree of {checkout}. Move it aside.")
        as_user(user, "/usr/bin/mkdir", "-p", "--", dest.parent)
        existing = git(user, "-C", checkout, "branch", "--list", branch, output=True)
        target = [dest, branch] if existing else ["-b", branch, dest, start_point()]
        git(user, "-C", checkout, "worktree", "add", "--quiet", *target)
    # Stargate requires each worker to share its project checkout's Git common directory.
    common = git(user, "-C", dest, "rev-parse", "--path-format=absolute", "--git-common-dir", output=True)
    if common != str(checkout / ".git"):
        raise ValueError(f"Crew worktree {dest} belongs to another repository.")


def manage_hook(git_dir, source, enabled):
    target = git_dir / "hooks/pre-push"
    # Normal prek migration chains the original guard at this location.
    if not target.is_symlink() and target.is_file():
        with target.open("rb") as hook:
            if b"File generated by prek:" in hook.read(256):
                target = target.with_name("pre-push.legacy")
    if enabled:
        target.parent.mkdir(exist_ok=True)
        try:
            target.symlink_to(source)
        except FileExistsError:
            pass
    elif target.is_symlink() and target.readlink() == source:
        target.unlink()


def present(path):
    return path.exists() or path.is_symlink()


def prepare_workspaces(repos, people, homes, cache, cache_user, references, helper, refresh_only=False,
                       offline=None):
    """Refresh each repository's mirror and reference and prepare its checkouts. With offline, a list, a restore's:
    nothing reads a repository's URL (restore_workspace) and each part left missing is appended to it as (repository
    ID, part, the officer or crew ID or None)."""
    rear = f"ss-{people[0]['id']}"
    out_of_time = set()  # A restore's officers one of whose steps timed out, for every repository after it.
    for repo_id, repo in repos.items():
        source = repo["url"]
        mirror = None if repo["private"] else cache / f"{repo_id}.git"
        if offline is not None:
            with step_limit(RESTORE_WORKSPACE_SECONDS):
                restore_workspace(repo_id, source, mirror, people, homes, cache_user, references, helper,
                                  refresh_only, offline, out_of_time)
            continue
        if mirror:
            refresh_mirror(cache_user, mirror, source)
        refresh_reference(cache_user, references / repo_id, source, mirror, helper, rear)
        if not refresh_only:
            for person in people[1:]:
                prepare_member(person, homes[person["id"]], repo_id, source, mirror, cache_user, helper)


# What a checkout's owner can cause in a restore's local steps: a changed origin, a checkout or worktree that is not
# one, a failed Git command. Anything else is a fault of the installer's and still raises.
PROBLEMS = (ValueError, OSError, subprocess.CalledProcessError)


def ran_out_of_time(error):
    """Whether a step stopped at its time limit: timeout(1)'s status after its signal (124) or after its kill (137)."""
    return isinstance(error, subprocess.CalledProcessError) and error.returncode in TIMED_OUT


def restore_workspace(repo_id, source, mirror, people, homes, cache_user, references, helper, refresh_only, missing,
                      out_of_time=None):
    """One repository in a restore: its mirror is used as it is on disk, never refreshed; a missing reference or
    checkout is cloned from that mirror alone, and an existing one is left at its commit; a private repository, which
    has no mirror, is used as it is on disk. The local steps still run: trust, hooks and crew worktrees, whose new
    branches start at the mirror's HEAD. Whatever would need the URL is appended to missing instead.

    Officers and crew own their checkouts, and a fault in one must not stop the restore, which may be all that can
    bring the fleet back. So the reference, each officer's checkout and each crew worktree is a piece of its own: one
    that fails (PROBLEMS) is left as it is on disk and appended as a problem, and the next goes on. A piece stopped
    part-way keeps the steps it took, as in a normal run that fails there; a crew worktree whose officer's checkout
    failed is not tried.

    So that time limits do not add up, an officer one of whose steps ran out of time (out_of_time, kept across the
    run's repositories) has the rest of its pieces skipped, its crew's included, each reported as "out of time"."""
    out_of_time = set() if out_of_time is None else out_of_time
    rear = people[0]["id"]
    remote = mirror or source  # The reference's origin, as refresh_reference makes it.
    if mirror is not None and not present(mirror):
        missing.append((repo_id, "mirror", None))
        mirror = None
    reference = references / repo_id
    if rear in out_of_time:
        missing.append((repo_id, "out of time", rear))
    else:
        try:
            if not present(reference) and mirror is not None:
                clone(cache_user, mirror, reference, "--shared", local_only=True)
            if present(reference):
                check_origin(cache_user, reference, remote)
                trust_reference(f"ss-{rear}", reference)
            else:
                missing.append((repo_id, "reference", rear))
        except Absent:
            missing.append((repo_id, "reference", rear))
        except PROBLEMS as error:
            missing.append((repo_id, "reference problem", rear))
            if ran_out_of_time(error):
                out_of_time.add(rear)
    if refresh_only:
        return
    for person in people[1:]:
        home = homes[person["id"]]
        crew = person.get("crew", ())
        if person["id"] in out_of_time:
            missing.extend((repo_id, "out of time", who) for who in (person["id"], *(w["id"] for w in crew)))
            continue
        if mirror is None and not present(home / "workspace" / repo_id):
            missing.append((repo_id, "checkout", person["id"]))
            continue
        try:
            user, start_point = member_checkout(person, home, repo_id, source, mirror, cache_user, helper,
                                                offline=True)
        except Absent:  # Gone since the check above, and no mirror to clone it from.
            missing.append((repo_id, "checkout", person["id"]))
            continue
        except PROBLEMS as error:
            missing.append((repo_id, "checkout problem", person["id"]))
            missing.extend((repo_id, "crew blocked", worker["id"]) for worker in crew)
            if ran_out_of_time(error):
                out_of_time.add(person["id"])
            continue
        for worker in crew:
            if person["id"] in out_of_time:
                missing.append((repo_id, "out of time", worker["id"]))
                continue
            try:
                prepare_crew(user, home / "workspace" / repo_id, crew_worktree(home, worker, repo_id),
                             worker["branch"], start_point)
            except Unreachable:
                missing.append((repo_id, "crew", worker["id"]))
            except PROBLEMS as error:
                missing.append((repo_id, "crew problem", worker["id"]))
                if ran_out_of_time(error):
                    out_of_time.add(person["id"])


def prune_worktrees(repos, people, homes, days):
    """Forget records of crew worktrees that no longer exist; existing directories are never removed."""
    for person in people:
        if person["role"] == "rear_admiral":
            continue
        for repo_id in repos:
            path = homes[person["id"]] / "workspace" / repo_id
            if path.is_dir():
                git(f"ss-{person['id']}", "-C", path, "worktree", "prune", f"--expire={days}.days.ago")


if __name__ == "__main__":
    import sys

    _, action, source, dest, *options = sys.argv
    if action == "clone":
        # A private mirror lives below an agent-only home or reference directory.
        os.umask(0o022)
        clone_as_user(source, Path(dest), *options)
    elif action == "hook":
        manage_hook(Path(source), Path(dest), options == ["on"])
