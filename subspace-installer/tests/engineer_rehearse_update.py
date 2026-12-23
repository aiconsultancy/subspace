#!/usr/bin/python3 -IS
"""Rehearse the SUB-174 update planner end to end on a disposable VM (SUB-174 option B). Never touches a fleet.

Run as root, as the script itself, from a trusted, root-owned clean source archive, on a VM marked disposable
(/etc/subspace-disposable):

  engineer_rehearse_update.py --yes --fixtures DIR --bun PATH --bun-cache DIR --scratch TMPFS \\
      --subspace-repo file:///MIRROR --stargate-repo file:///MIRROR --installed SUBSPACE STARGATE \\
      --candidate SUBSPACE STARGATE --synthetic-release-tag TAG [--stargate-release TAG] [--deployment URL COMMIT] \\
      [--ca FILE] [--answer prepare]

It drives the real planner (engineer_updates.check) with the real update steps (engineer_update_runner.Production):
release resolution, compare, effective settings, decide and the pair test in bubblewrap, as an upgrade from the
installed baseline. Releases resolve over the exact local mirrors (file:// or a private HTTPS host): the newest stable
Subspace tag and the Stargate release its runtime.py pins, and the rehearsal fails unless they are the named candidate.
Three seams are stand-ins, and the evidence says so (rehearsal.standIns): the release catalogue counts every mirrored
tag as published, as the GitHub Releases API would say; the baseline is the named installed commits rather than a
survey of an installed fleet; and,
with --deployment, deploy-repo selects an already-merged deployment commit whose pins.json pins exactly the
candidate, rather than opening and following a forge pull request. Its pins are checked; its reachability from the
deployment repository's default branch is not proven, and its evidence says so. integrate is skipped: a fork base is refused.
A question is answered locally (--answer). The journal is a fresh state directory of its own, never a fleet's.
Shareable evidence goes to /root/engineer-acceptance/ as a closed projection: commit SHAs, digests, counts, check
names and states, with no URL, path, raw planner result or exception text (a failure is shared as its check's name
and its exception's class). Any other field is refused. The full records and failure texts go to the root-only
private diagnostics. A rehearsal READY is not a production READY.

--scratch is a dedicated, size-capped tmpfs (bounded_scratch verifies it). The faithful choice is the Engineer's own
update scratch, engineer_model.UPDATE_SCRATCH (/var/lib/subspace-fleet/engineer/pairs), which check_installation uses,
but this rehearsal does not require it. The handoff rehearsal does, as its checks are shared only there.

The candidate is rarely a tagged release, so name a synthetic release tag for it (--synthetic-release-tag, matching
the stable pattern subspace-desktop-vX.Y.Z and newer than every other such tag in the mirror). Create that tag only in
a throwaway copy of the Subspace mirror (cp -a MIRROR COPY; git -C COPY tag -a TAG -m "rehearsal only, not a
release" CANDIDATE) and point --subspace-repo at the copy. The tag will usually collide with the next real release:
a mirror that keeps it refuses the real tag on fetch and resolves the candidate as that release ever after. If a copy
was not possible, delete the tag straight after the run (git -C MIRROR tag -d TAG). Never push it anywhere. The
rehearsal fails unless resolution picks exactly that tag for the candidate.
"""

import sys

sys.dont_write_bytecode = True  # root never writes bytecode into the archive it proves

from contextlib import contextmanager  # noqa: E402
import os  # noqa: E402
import stat  # noqa: E402

GUARD = "engineer_prepare_update.py"  # Its archive checks import only os, stat and sys.


def untrusted_path(here, siblings, owner=0, root=os.sep):
    """Why a directory from / down to here, or a sibling about to be imported from it, could be changed by anyone
    but root, or None. Only os and stat: it runs before root imports anything from the archive. A sticky,
    world-writable directory (/tmp) is refused too. Only tests move root, the top directory checked."""
    paths, path = [root], root
    for part in os.path.relpath(here, root).split(os.sep) if here != root else ():
        if part in ("", ".", ".."):
            return f"{here} is not below {root}"
        path = os.path.join(path, part)
        paths.append(path)
    for path in (*paths, *(os.path.join(here, name) for name in siblings)):
        try:
            info = os.lstat(path)
        except OSError:
            return f"{path} cannot be inspected"
        if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)) \
                or info.st_uid != owner or info.st_mode & 0o022:
            return f"{path} is not a root-owned file or directory that only root can write"
    return None


def unclean_archive(here):
    """Why the archive's subspace-installer lib and tests (here is tests) could make root run code it did not
    prove, or None: any __pycache__ directory or .pyc file (bytecode the loader would prefer to the proved source),
    or any module or package named like a standard library module (it would shadow it on sys.path). Only os and
    sys."""
    installer = os.path.dirname(here)
    for top in ("lib", "tests"):
        folder = os.path.join(installer, top)
        for entry in sorted(os.listdir(folder)):
            stem = entry[:-3] if entry.endswith(".py") else entry
            if stem in sys.stdlib_module_names and (entry.endswith(".py") or os.path.isdir(os.path.join(folder, entry))):
                return f"{os.path.join(folder, entry)} shadows the standard library module {stem}"
        for parent, directories, files in os.walk(folder):
            for name in (*directories, *files):
                if name == "__pycache__" or name.endswith((".pyc", ".pyo")):
                    return f"{os.path.join(parent, name)} is bytecode, not proved source"
    return None


def load_proved(name, path):
    """The module at exactly path, the file the guard proved, registered as name: no sys.path lookup."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def guard(invoked, siblings=(GUARD,)):
    """The archive this script was started from, once proved, using engineer_prepare_update's own checks. Before
    that sibling is loaded, every directory from / to it and each sibling root loads (siblings) must be root's
    alone, and lib and tests must hold no bytecode and no module shadowing the standard library. The sibling is
    then loaded from exactly the proved file."""
    here = os.path.dirname(os.path.abspath(invoked))
    refused = untrusted_path(here, siblings) or unclean_archive(here)
    if refused:
        sys.exit(f"{os.path.basename(invoked)}: run only from a trusted, root-owned clean source archive: {refused}")
    return load_proved("engineer_prepare_update", os.path.join(here, GUARD)).guard(invoked)


STAND_INS = ("release-catalogue", "baseline")
SKIPPED = ("integrate",)
RUNS = 12  # check() runs before the rehearsal gives up on a plan that neither finishes nor waits on a person.
SCOPE = "subspace+stargate"


SYNTHETIC = "synthetic: made in a throwaway mirror copy for this rehearsal only; never push it"


def synthetic_tag(args):
    """The rehearsal's synthetic release tag for the candidate, as the evidence records it."""
    return {"name": args.synthetic_release_tag, "commit": args.candidate[0], "note": SYNTHETIC}


# The shareable evidence is a closed projection: every field it may hold is named here with a fixed type, and any
# other field, or a value of another type, is refused (fail closed) rather than dropped. Commit SHAs, digests, counts,
# check names and the harness's own label constants only: no URL, path, raw planner result or exception text. The
# full internal records go to the root-only private diagnostics.
SHA, DIGEST = "sha", "digest"
NAME, COUNT, INTEGER, SECONDS, FLAG, VERSION = "name", "count", "integer", "seconds", "flag", "version"


class Unshareable(Exception):
    """A value outside the shareable evidence's closed projection."""


def optional(spec):
    return ("optional", spec)


def label_spec(words):
    """The rehearsal label, its stand-ins and skipped steps limited to the harness's own words."""
    return {"standIns": [frozenset(words["standIns"])], "skipped": [frozenset(words["skipped"])],
            "syntheticReleaseTag": {"name": NAME, "commit": SHA, "note": frozenset({SYNTHETIC})}}


def closed(value, spec, where):
    """value, proved to fit spec exactly, or raise Unshareable naming the first field that does not."""
    import re

    patterns = {SHA: r"[0-9a-f]{40}", DIGEST: r"[0-9a-f]{64}", NAME: r"[A-Za-z0-9][A-Za-z0-9._:+-]{0,79}",
                VERSION: r"[A-Za-z0-9][A-Za-z0-9 ._()+/-]{0,79}"}
    if isinstance(spec, tuple):
        return value is None or closed(value, spec[1], where)
    if isinstance(spec, dict):
        if not isinstance(value, dict):
            raise Unshareable(f"{where} must be an object")
        for key in value:
            if key not in spec:
                raise Unshareable(f"{where}.{key} is not a shareable field")
            closed(value[key], spec[key], f"{where}.{key}")
        return True
    if isinstance(spec, list):
        if not isinstance(value, list):
            raise Unshareable(f"{where} must be a list")
        for index, item in enumerate(value):
            closed(item, spec[0], f"{where}[{index}]")
        return True
    if isinstance(spec, frozenset):
        ok = isinstance(value, str) and value in spec
    elif spec in patterns:
        ok = isinstance(value, str) and re.fullmatch(patterns[spec], value) is not None and "//" not in value
    elif spec == FLAG:
        ok = isinstance(value, bool)
    elif spec in (COUNT, INTEGER, SECONDS):
        ok = isinstance(value, (int, float) if spec == SECONDS else int) and not isinstance(value, bool) \
            and (spec == INTEGER or value >= 0)
    else:
        raise Unshareable(f"{where} has no shareable type")
    if not ok:
        raise Unshareable(f"{where} is not a shareable {spec if isinstance(spec, str) else 'label word'}")
    return True


def share(evidence, name, value, spec, internal):
    """Write value as shareable evidence once it fits spec; the internal record goes only to private diagnostics."""
    import json

    evidence.private_text(name, json.dumps(internal, indent=1, default=str))
    closed(value, spec, name)
    evidence.write(name, value)


@contextmanager
def check(evidence, name):
    """Run a check of the rehearsal: a failure is shared as the check's name and the exception's class only; its
    full text goes to the private diagnostics."""
    import traceback

    from engineer_evidence import Failure

    try:
        yield
    except Exception as error:
        evidence.private_text(f"failure-{name}.txt", "".join(traceback.format_exception(error)))
        raise Failure(f"{name}: {type(error).__name__}") from None


VERSIONS = {"python": VERSION, "git": VERSION, "bwrap": VERSION, "os": VERSION}
COMMITS = {"subspace": SHA, "stargate": SHA}
STEPS = [{"name": NAME, "state": NAME, "attempts": COUNT}]
RESOLUTIONS = [{"subspace": optional(SHA), "stargate": optional(SHA), "subspaceTag": optional(NAME), "matches": FLAG}]


def shared_steps(summary):
    return [{"name": step.get("name"), "state": step.get("state"), "attempts": step.get("attempts")}
            for step in summary.get("steps") or []]


def shared_resolutions(found):
    def commit(target, name):
        return ((target or {}).get(name) or {}).get("commit")

    return [{"subspace": commit(entry["target"], "subspace"), "stargate": commit(entry["target"], "stargate"),
             "subspaceTag": ((entry["target"] or {}).get("subspace") or {}).get("tag") or None,
             "matches": entry["matches"]} for entry in found]


def update_specs(words):
    label = label_spec(words)
    inputs = {"rehearsal": label, "installed": COMMITS, "candidate": COMMITS, "stargateRelease": optional(NAME),
              "syntheticReleaseTag": label["syntheticReleaseTag"], "deployment": optional({"commit": SHA}),
              "answer": NAME, "bunDigest": DIGEST, "settingsDigest": DIGEST, "installedIsFixture": FLAG}
    selected = optional({"components": {"subspace": {"commit": SHA}, "stargate": {"commit": SHA}},
                         "deployment": {"commit": SHA}})
    plan = {"rehearsal": label, "plan": optional(COUNT), "state": optional(NAME), "selectedDigest": optional(DIGEST),
            "selected": selected, "steps": STEPS, "pairReceipts": [{"name": NAME, "exitCode": optional(INTEGER)}],
            "decisions": COUNT, "resolutions": RESOLUTIONS, "runs": COUNT}
    line = {"rehearsal": label, "plan": optional(COUNT), "state": optional(NAME), "selectedDigest": optional(DIGEST)}
    return inputs, plan, line


def shared_inputs(args, inputs):
    from engineer_plans import digest

    return {"rehearsal": rehearsal_label(args), "installed": dict(zip(("subspace", "stargate"), args.installed)),
            "candidate": dict(zip(("subspace", "stargate"), args.candidate)),
            "stargateRelease": args.stargate_release or None,
            "syntheticReleaseTag": synthetic_tag(args),
            "deployment": {"commit": args.deployment[1]} if args.deployment else None, "answer": args.answer,
            "bunDigest": inputs.bun_digest, "settingsDigest": digest(inputs.wire()),
            "installedIsFixture": inputs.installed is None}


def shared_plan(summary, found, results):
    selected = summary.get("selected")
    if selected is not None:
        selected = {"components": {name: {"commit": (entry or {}).get("commit")}
                                   for name, entry in (selected.get("components") or {}).items()},
                    **({"deployment": {"commit": selected["deployment"].get("commit")}}
                       if selected.get("deployment") else {})}
    return {"rehearsal": summary["rehearsal"], "plan": summary.get("plan"), "state": summary.get("state"),
            "selectedDigest": summary.get("selectedDigest"), "selected": selected, "steps": shared_steps(summary),
            "pairReceipts": [{"name": receipt.get("name"), "exitCode": receipt.get("exitCode")}
                             for receipt in summary.get("pairReceipts") or []],
            "decisions": len(summary.get("decisions") or []), "resolutions": shared_resolutions(found),
            "runs": len(results)}


def rehearsal_label(args):
    return {"standIns": [*STAND_INS, *(["deploy-repo"] if args.deployment else [])], "skipped": list(SKIPPED),
            "syntheticReleaseTag": synthetic_tag(args)}


def base_for(args, inputs, digest):
    """The installed baseline as a fixed planner base: the named commits, no forks, the fixture settings' digest."""
    base = {"components": {
        "subspace": {"repository": args.subspace_repo, "commit": args.installed[0], "release": ""},
        "stargate": {"repository": args.stargate_repo, "commit": args.installed[1], "release": args.stargate_release},
    }, "forks": {}, "settingsDigest": digest(inputs.wire())}
    if args.deployment:
        base["deployment"] = {"repository": args.deployment[0], "commit": args.deployment[1]}
    return base


def require_engineer_scratch(scratch, name):
    """Refuse any scratch but the Engineer's own UPDATE_SCRATCH, before the rehearsal changes anything (the handoff
    rehearsal's checks)."""
    from engineer_model import UPDATE_SCRATCH

    if os.path.abspath(scratch) != str(UPDATE_SCRATCH):
        sys.exit(f"{name}: --scratch must be the Engineer's update scratch, {UPDATE_SCRATCH}: check exports are "
                 "shared with its check group only there")


TOKEN = r"(?i)(gh[pousr]_|github_pat_|glpat-|x-access-token|oauth2|bearer|token|secret|password)"


def refuse_credentials(args, name):
    """Refuse, before any shareable evidence is written, an input that could carry a credential into it: a URL with
    userinfo, a query or a fragment, or token-like text in any input inputs.json records. The value is never shown."""
    import re
    from urllib.parse import urlsplit

    from stargate_pin import STARGATE_TAG

    deployment = getattr(args, "deployment", None) or ("", "")
    urls = {"--subspace-repo": args.subspace_repo, "--stargate-repo": args.stargate_repo,
            **({"--deployment": deployment[0]} if deployment[0] else {})}
    for option, value in urls.items():
        try:
            parts = urlsplit(value)
            userinfo = "@" in parts.netloc or parts.username is not None or parts.password is not None
        except ValueError:
            userinfo = True
        if userinfo or parts.query or parts.fragment or "?" in value or "#" in value or re.search(TOKEN, value):
            sys.exit(f"{name}: {option} must name a repository without credentials (no userinfo, query, fragment or "
                     "token); the value is not shown")
    words = {"--deployment COMMIT": deployment[1], "--stargate-release": args.stargate_release}
    if deployment[1] and not (len(deployment[1]) == 40 and set(deployment[1]) <= set("0123456789abcdef")):
        sys.exit(f"{name}: --deployment COMMIT must be a full commit SHA; the value is not shown")
    if args.stargate_release and not STARGATE_TAG.fullmatch(args.stargate_release):
        sys.exit(f"{name}: --stargate-release must be a Stargate release tag, vX.Y.Z; the value is not shown")
    if any(re.search(TOKEN, value) for value in words.values() if value):
        sys.exit(f"{name}: an input looks like it carries a token; the value is not shown")


STATE_ROOT, STATE_OWNER = os.sep, 0  # Only tests move these.


def require_state_chain(state, name):
    """Before anything is created: every directory from / to --state, or to its deepest existing ancestor, must be a
    real directory of root's that only root can write (the archive guard's chain check). --state must be absolute,
    with no . or .. component, so the path checked is the path the kernel walks: no normalisation hides a link."""
    raw = os.fspath(state)
    if not os.path.isabs(raw) or any(part in (".", "..") for part in raw.split(os.sep)):
        sys.exit(f"{name}: --state {raw} must be an absolute path with no . or .. component")
    existing = raw
    while not os.path.lexists(existing):
        existing = os.path.dirname(existing)
    refused = untrusted_path(existing, (), STATE_OWNER, STATE_ROOT)
    if refused:
        sys.exit(f"{name}: --state {state} could be replaced by another account: {refused}")


def anchored_mkdtemp(parent, prefix):
    """A fresh directory beneath parent, made with parent held open (O_DIRECTORY|O_NOFOLLOW) and its chain checked
    again, then proved to be the entry beneath that very directory, so a swap after the check cannot redirect root."""
    from pathlib import Path
    import tempfile

    from engineer_evidence import Failure

    parent = Path(os.path.abspath(parent))
    fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        refused = untrusted_path(str(parent), (), STATE_OWNER, STATE_ROOT)
        if refused:
            raise Failure(f"--state {parent} could be replaced by another account: {refused}")
        held = os.fstat(fd)
        created = Path(tempfile.mkdtemp(prefix=prefix, dir=parent))
        inner = os.stat(created.name, dir_fd=fd, follow_symlinks=False)
        outer, now = os.lstat(created), os.stat(parent, follow_symlinks=False)
        if {(inner.st_dev, inner.st_ino), (outer.st_dev, outer.st_ino)} != {(inner.st_dev, inner.st_ino)} \
                or (now.st_dev, now.st_ino) != (held.st_dev, held.st_ino):
            raise Failure(f"--state {parent} was swapped while the rehearsal made its directory")
        return created
    finally:
        os.close(fd)


class ResolvedElsewhere(Exception):
    """Release resolution over the mirrors chose another commit or tag than the named candidate."""


def mirror_resolve(cache, args, catalogue, found):
    """resolve: the real release resolution (release_candidates, release_target) over the mirrors, with the
    candidate's Subspace stream as the installed stable pattern and Stargate as its recommendation. Every resolution
    is appended to found; one that is not the named candidate at its synthetic tag raises ResolvedElsewhere."""
    from engineer_inventory import COMPONENTS
    from engineer_releases import RecommendedStargate, Stream, release_candidates
    from engineer_updates import release_target
    from stargate_pin import release_pattern

    def resolve(_base):
        stream = Stream(args.subspace_repo, release_pattern(COMPONENTS["subspace"].stable_tag))
        newest = next(release_candidates(cache, stream, catalogue=catalogue), None)
        target = newest and release_target(cache, newest, RecommendedStargate(args.stargate_repo), catalogue=catalogue)
        picked = {name: (target or {}).get(name, {}).get("commit") for name in ("subspace", "stargate")}
        tag = (target or {}).get("subspace", {}).get("tag")
        found.append({"target": target, "matches": picked == dict(zip(("subspace", "stargate"), args.candidate))
                      and tag == args.synthetic_release_tag})
        if not found[-1]["matches"]:
            raise ResolvedElsewhere("release resolution picked another candidate")
        return target

    return resolve


UNPROVEN = "stand-in, not rehearsed: pins checked; reachability from the default branch not proven"


def deployment_stand_in(cache, args):
    """deploy-repo's stand-in: select the named, already-merged deployment commit, once it is proved to exist in its
    repository and to pin exactly the candidate's two commits (pins.json). Never opens a pull request."""
    from engineer_deploy_repo import PINS, DeployRepoError, read_pins
    from engineer_updates import Outcome, done

    repository, commit = args.deployment
    wanted = dict(zip(("subspace", "stargate"), args.candidate))

    def step(_plan, _selected, _context):
        with cache.work_store(repository, pins=[(repository, commit)]) as store:
            exists = store.objects("cat-file", "-e", f"{commit}^{{commit}}")
            shown = store.objects("show", f"{commit}:{PINS}") if exists.ok else None
        if shown is None or not shown.ok:
            return Outcome.blocked({"action": "name a deployment commit that exists in the deployment repository",
                                    "standIn": "stand-in, not rehearsed"}, operator=True)
        try:
            pins = {name: pinned.pin.commit for name, pinned in read_pins(shown.stdout).items()}
        except DeployRepoError:
            pins = None
        if pins != wanted:
            return Outcome.blocked({"action": "the deployment commit must pin exactly the candidate", "pins": pins,
                                    "standIn": "stand-in, not rehearsed"}, operator=True)
        chosen = {"deployment": {"repository": repository, "commit": commit}}
        return done({"standIn": UNPROVEN, "pins": pins}, selected=chosen)

    return step


def read_inputs(fixtures, bun, bun_cache):
    """The fixture inputs prepare-inputs would publish, read the same way (root-owned), but never written anywhere."""
    from engineer_update_runner import ROOT, UpdateInputs, read_object
    from stargate_source import file_digest

    options = fixtures / "options.json"
    data = read_object(options, ROOT) if os.path.lexists(options) else {}
    if os.path.lexists(fixtures / "installed.json"):
        data = {**data, "installed": read_object(fixtures / "installed.json", ROOT)}
    return UpdateInputs.from_json({**data, "fleet": read_object(fixtures / "fleet.json", ROOT),
                                   "fixtureSecrets": read_object(fixtures / "fixture-secrets.json", ROOT),
                                   "bun": str(bun), "bunCache": str(bun_cache), "bunDigest": file_digest(bun)})


def refuse_used_state(state):
    """Refuse a state directory that already holds an update_plans journal."""
    import sqlite3

    journal = state / "engineer.sqlite3"
    if not journal.exists():
        return
    with sqlite3.connect(journal.as_uri() + "?mode=ro", uri=True) as db:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='update_plans'").fetchone():
            from engineer_evidence import Failure

            raise Failure("the state directory already holds an update journal; give a fresh one")


def answer_open(db, plan_id, option):
    """Answer each open decision locally, as root would on the VM, and wake its decide step. True if any was."""
    from engineer_decisions import decide_step
    from engineer_plans import PlanStore

    store, answered = PlanStore(db), False
    for decision in store.plan_decisions(plan_id):
        if decision.answer is None:
            answered |= store.answer(plan_id, decision.key, option, by="local:0:root:rehearsal",
                                     wake=decide_step(decision.key))
    return answered


def drive(db, steps, *, base, state, option, clock, runs=RUNS):
    """Run the planner until its plan is ready or final, or waits on something no local answer gives: the last
    check() result and every result on the way."""
    from engineer_updates import Baseline, check

    results = []
    for _ in range(runs):
        result = check(db, steps, scope=SCOPE, baseline=Baseline.fixed(base), state_dir=state, clock=clock)
        results.append(result)
        if result.get("state") == "deciding" and option and answer_open(db, result["plan"], option):
            continue
        if result.get("busy") or result.get("state") in ("preparing", "queued"):
            continue
        break
    return results


def plan_evidence(db, plan_id, label):
    """What the rehearsal shares: the plan as show() gives it, its selection's digest and the pair receipts."""
    from engineer_plans import digest
    from engineer_updates import show

    plan = show(db, plan_id) if plan_id is not None else None
    if plan is None:
        return {"rehearsal": label, "plan": None}
    pair = next((step for step in plan["steps"] if step["name"] == "pair-test"), None)
    return {"rehearsal": label, "plan": plan["id"], "state": plan["state"], "selected": plan["selected"],
            "selectedDigest": digest(plan["selected"]) if plan["selected"] is not None else None,
            "base": plan["base"], "target": plan["target"],
            "steps": [{key: step[key] for key in ("name", "state", "attempts", "result")} for step in plan["steps"]],
            "pairReceipts": ((pair or {}).get("result") or {}).get("receipts"), "decisions": plan["decisions"]}


def versions(run):
    """The tool versions the rehearsal ran with: each command's first line, or its exit status."""
    found = {"python": sys.version.split()[0]}
    for name, argv in (("git", ("git", "--version")), ("bwrap", ("bwrap", "--version")),
                       ("os", ("sh", "-c", '. /etc/os-release && echo "$PRETTY_NAME"'))):
        result = run(*argv, timeout=10, capture=True)
        found[name] = (result.stdout or "").strip().splitlines()[0] if result.returncode == 0 and result.stdout \
            else f"exit {result.returncode}"
    return found


def inputs_record(args, inputs):
    from engineer_plans import digest

    return {"subspaceRepository": args.subspace_repo, "stargateRepository": args.stargate_repo,
            "installed": dict(zip(("subspace", "stargate"), args.installed)),
            "candidate": dict(zip(("subspace", "stargate"), args.candidate)),
            "stargateRelease": args.stargate_release, "syntheticReleaseTag": synthetic_tag(args),
            "deployment": dict(zip(("repository", "commit"), args.deployment)) if args.deployment else None,
            "answer": args.answer, "bunDigest": inputs.bun_digest, "settingsDigest": digest(inputs.wire()),
            "installedIsFixture": inputs.installed is None}


def production_steps(args, inputs, cache, scratch, state, found):
    """The real update steps, with resolve over the mirrors and, if used, the deploy-repo stand-in."""
    from dataclasses import replace

    from engineer_inventory_fixture import GitTagCatalogue
    from engineer_update_runner import Production

    production = Production(cache, None, inputs, scratch, state, SCOPE, catalogue=None)
    steps = replace(production.steps(), resolve=mirror_resolve(cache, args, GitTagCatalogue(cache), found))
    return replace(steps, deploy_repo=deployment_stand_in(cache, args) if args.deployment else None)


def rehearse(args, *, run, clock, make_steps, wall=None, mkdtemp=None):
    """Prove the VM disposable, then rehearse under the acceptance lock, recording into an Evidence. The exit code."""
    from contextlib import closing
    import json
    from pathlib import Path
    import sqlite3
    import tempfile
    import time

    from engineer_acceptance_update import require_disposable
    from engineer_evidence import Evidence, Failure, interrupt_on_termination
    from engineer_plans import digest

    if not args.yes:
        sys.exit("engineer-rehearse-update: the rehearsal changes the VM: pass --yes")
    words = {"standIns": (*STAND_INS, "deploy-repo"), "skipped": SKIPPED}
    inputs_spec, plan_spec, line_spec = update_specs(words)
    refuse_credentials(args, "engineer-rehearse-update")
    require_state_chain(args.state, "engineer-rehearse-update")
    mkdtemp = mkdtemp or (lambda parent: anchored_mkdtemp(parent, "rehearsal-"))
    label = rehearsal_label(args)
    try:
        require_disposable(args.marker)
        from engineer_acceptance import acceptance_lock

        with interrupt_on_termination(), acceptance_lock(args.lock), \
                Evidence(args.out, "rehearse-update", run, clock) as evidence:
            with check(evidence, "inputs"):
                inputs = read_inputs(args.fixtures, args.bun, args.bun_cache)
                share(evidence, "inputs.json", shared_inputs(args, inputs), inputs_spec,
                      {"rehearsal": label, **inputs_record(args, inputs)})
                tools = versions(evidence.run)
                share(evidence, "versions.json", tools, VERSIONS, tools)
            with check(evidence, "state"):
                args.state.mkdir(mode=0o700, parents=True, exist_ok=True)
                state = mkdtemp(args.state)
                refuse_used_state(state)
            found = []
            with check(evidence, "plan"):
                base = base_for(args, inputs, digest)
                with make_steps(args, inputs, state, found) as steps, \
                        closing(sqlite3.connect(state / "engineer.sqlite3")) as db:
                    results = drive(db, steps, base=base, state=state, option=args.answer,
                                    clock=wall or time.time)
                    last = results[-1] if results else {}
                    summary = plan_evidence(db, last.get("plan"), label)
                share(evidence, "plan.json", shared_plan(summary, found, results), plan_spec,
                      {**summary, "resolutions": found, "runs": results})
            with check(evidence, "resolution"):
                if found and not found[-1]["matches"]:
                    raise Failure("release resolution over the mirrors did not pick the named candidate at "
                                  f"{args.synthetic_release_tag}")
            with check(evidence, "ready"):
                if summary.get("state") != "ready":
                    raise Failure(f"the plan ended {summary.get('state') or 'without a plan'}, not ready")
                line = {key: summary[key] for key in ("rehearsal", "plan", "state", "selectedDigest")}
                closed(line, line_spec, "summary")
            print(json.dumps(line, sort_keys=True))
        return int(bool(evidence.failures))
    except Failure as error:
        print(f"engineer-rehearse-update: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("engineer-rehearse-update: interrupted", file=sys.stderr)
        return 1


@contextmanager
def real_steps(args, inputs, state, found):
    """The source cache, scratch and runner a guest provides, around production_steps. As in check_installation, the
    cache is a temporary one under the scratch, where effective settings require its mirror."""
    import time

    from engineer_scratch import bounded_scratch
    from engineer_source_cache import source_cache
    from engineer_update_runner import transfer_runner

    scratch = bounded_scratch(args.scratch, state)
    credentials = (("http.sslCAInfo", str(args.ca)),) if args.ca else ()
    runner = transfer_runner(time.monotonic() + 6 * 3600)
    with scratch.tempdir("engineer-update-") as work:
        cache, why = source_cache(work / "sources", runner, schemes=("https", "file"), credentials=credentials,
                                  temporary=True)
        if cache is None:
            raise ValueError(why)
        yield production_steps(args, inputs, cache, scratch, state, found)


def parser_commit(value):
    if len(value) != 40 or any(char not in "0123456789abcdef" for char in value):
        sys.exit("engineer-rehearse-update: --deployment needs a full commit SHA")
    return value


def parser(*, handoff=False, description=__doc__):
    """The options; the handoff rehearsal (engineer_rehearse_handoff.py) takes no fixtures, Bun, deployment or
    answer."""
    import argparse
    from pathlib import Path

    def commit(value):
        if len(value) != 40 or any(char not in "0123456789abcdef" for char in value):
            raise argparse.ArgumentTypeError("a full commit SHA")
        return value

    parse = argparse.ArgumentParser(prog="engineer_rehearse_handoff.py" if handoff else "engineer_rehearse_update.py",
                                    description=description, formatter_class=argparse.RawDescriptionHelpFormatter)
    parse.add_argument("--yes", action="store_true")
    for option in () if handoff else ("--fixtures", "--bun", "--bun-cache", "--scratch"):
        parse.add_argument(option, required=True, type=Path)
    if handoff:
        from engineer_model import UPDATE_SCRATCH

        parse.add_argument("--scratch", type=Path, default=UPDATE_SCRATCH, help="only the Engineer's update scratch")
    parse.add_argument("--subspace-repo", required=True)
    parse.add_argument("--stargate-repo", required=True)
    parse.add_argument("--installed", nargs=2, required=True, type=commit, metavar=("SUBSPACE", "STARGATE"))
    parse.add_argument("--candidate", nargs=2, required=True, type=commit, metavar=("SUBSPACE", "STARGATE"))

    def synthetic(value):
        from engineer_inventory import COMPONENTS
        from stargate_pin import release_pattern

        if not release_pattern(COMPONENTS["subspace"].stable_tag).fullmatch(value):
            raise argparse.ArgumentTypeError("a stable Subspace release tag, subspace-desktop-vX.Y.Z")
        return value

    parse.add_argument("--synthetic-release-tag", required=True, type=synthetic, metavar="TAG",
                       help="the candidate's tag in a throwaway mirror copy; never pushed")
    parse.add_argument("--stargate-release", default="", help="the installed Stargate's release tag")
    if not handoff:
        parse.add_argument("--deployment", nargs=2, metavar=("URL", "COMMIT"))
        parse.add_argument("--ca", type=Path, help="CA bundle for a private HTTPS Git host")
        parse.add_argument("--answer", choices=("prepare", "keep"), default="prepare")
    parse.add_argument("--state", type=Path,
                       default=Path("/var/lib/subspace-rehearsal-handoff" if handoff else "/var/lib/subspace-rehearsal"))
    parse.add_argument("--out", type=Path, default=Path("/root/engineer-acceptance"))
    parse.add_argument("--marker", type=Path, default=Path("/etc/subspace-disposable"))
    parse.add_argument("--lock", type=Path, default=Path("/run/subspace-engineer-acceptance.lock"))
    return parse


def main(argv=None):
    repo = guard(sys.argv[0] if __name__ == "__main__" else __file__)
    import time

    sys.path[:0] = [os.path.join(repo, "subspace-installer/lib"), os.path.join(repo, "subspace-installer/tests")]
    from engineer_acceptance import command

    args = parser().parse_args(argv)
    if args.deployment:
        args.deployment = (args.deployment[0], parser_commit(args.deployment[1]))
    return rehearse(args, run=command, clock=time.monotonic, make_steps=real_steps)


if __name__ == "__main__":
    sys.exit(main())
