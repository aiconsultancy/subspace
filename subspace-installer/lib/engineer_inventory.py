#!/usr/bin/env python3
"""The Chief Engineer's source inventory: where each component of this installation comes from and what runs.

For Subspace, Stargate and any separately released artefact some source names (local IRC), it reports separately:
  ossOrigin               the component's open source remote
  organisationRepository  the organisation's own remote when the pin names one, else None
  incorporatedUpstream    the last upstream commit the pinned commit contains: its merge base with the OSS
                          remote's default branch, fetched with a best-effort blob filter
  desiredPin              {repo, commit, release, source, kind}: pins.json in the deployment repository's
                          HEAD commit, engineer.json, the installed fleet.json, then the setup inputs, in that order
  checkout                {path, revision}: the configured checkout and its HEAD now, which alone proves nothing
                          about what runs
  deployedSource          Subspace only: {path, state, repo, commit, localChanges} of the installed payload's
                          source.json (absent, read or unavailable), what was deployed rather than what runs
  observations            {by, commit, localChanges} for each live gateway unit the installer's unit lists name
                          (/etc/subspace-fleet/units, and retired-units for one still stopping), of the checkout it
                          runs, and each running or paused container; a commit only from a work tree the installer
                          checked out at APP/src/<name>-<sha> whose launch record, from the unit's current
                          invocation and of the Bun its process runs, says HEAD was that SHA and clean at launch
                          (subject to fleet_sections.measure_launch's limits), or from the container's image
  runningRevision         {commit, imageIds, observedBy}: the one commit observed, if every observation agrees
  sourceModel             oss | private-deployment | private-fork | payload-derived | unknown
  status                  drift if what runs or was deployed has local changes or more than one revision is
                          observed running or deployed; else drift if pins or observations disagree with the
                          desired pin, or two declarations name known, different repositories; else unknown if any
                          input that could declare or show it is unavailable (as opposed to absent), nothing pins it
                          or nothing shows what runs or was deployed; else match
  evidence                what was read and found, in order
  findings                {drift, unknown}: the reasons for each status, as the evidence's drift: and unknown: lines
None means unknown: nothing here guesses a revision. It never imports runtime.py, so it works when the installer
is broken. Files and repositories are read through engineer_trust.py and engineer_git.py, engineer.json itself
with root and this account trusted, everything else with its trustedOwners too. Upstream verification uses HTTPS and
the optional systemd Git credential. The fetch cache is locked and private to this account.

engineer.json is read and checked by engineer_config.py, and what runs is observed by engineer_observe.py. A custom
component with no OSS origin is reported as unknown and is not fetched. A component name that is not a plain name
is never used as a report key; the evidence counts it without repeating it. Tests patch BOOTSTRAP_CHECKOUT, UNITS and
RETIRED_UNITS to point at fixture files instead of the installed fleet's paths.

  engineer_inventory.py [--config FILE] [--no-fetch]   print the inventory as JSON
"""

import argparse
from collections import namedtuple
from enum import Enum
import json
from pathlib import Path
import sys
from engineer_config import (COMPONENT_NAME, CONFIG_PATH, InventoryEntry, inventory_components, json_object,
                             read_inventory_config)
import fleet_sections
from fleet_sections import GATEWAY_UNIT, RETIRED_UNITS, UNITS, decode_unit_list
from engineer_declare import (IRC_ANSWER, NOTHING, PINS_SOURCE, STARGATE_ANSWER, Declaration, Input, Presence, State, engineer,
                              decode_fleet, from_file, irc_fleet, pins, stargate_fleet)
from engineer_git import Head, read_repository, read_subtree, run, subtree_id, unknown_snapshot
from engineer_model import BOOTSTRAP_CHECKOUT
from engineer_observe import (Observed, Roster, containers, observe_deployed, observe_gateway, process_reader,
                              read_input, read_unit)
from engineer_repository_lease import SourceError
from engineer_source_cache import credential_config, source_cache, survey_path
import engineer_trust
from engineer_trust import named_uids, trusted_uids
from fleet_validate import Invalid, plain_absolute
from git_source import display_url, redact_urls, remote_key


class Component(namedtuple("Component", "fleet answer optional deployed live remote stable_tag derived_parent recommended_by",
                           defaults=(None, None, False, None, containers, lambda: None, None, None, None))):
    """A component: fleet is its fleet.json decoder and answer its setup answers engineer_declare.Answer;
    deployed(host, evidence), its deployed evidence, (the Deployed record, its Observed), if any; and live(name, spec,
    roster, runner, repositories, evidence), its live evidence's Observed, roster being the gateway Roster.
    remote() supplies the built-in source, if any, using the current installer constants. stable_tag is the default
    release pattern; derived_parent supplies the payload for a derived component, and recommended_by supplies the
    installer recommendation for an OSS component that does not select independent releases."""


def payload_record(host, evidence):
    """The installed Subspace payload's source record, as deployed evidence."""
    return observe_deployed(BOOTSTRAP_CHECKOUT, host.trusted, evidence)


SUBSPACE_STABLE_TAG = "subspace-desktop-v*"
COMPONENTS = {
    "subspace": Component(deployed=payload_record, remote=lambda: fleet_sections.SUBSPACE_REPO,
                          stable_tag=SUBSPACE_STABLE_TAG),
    "stargate": Component(stargate_fleet, STARGATE_ANSWER, live=observe_gateway,
                          remote=lambda: fleet_sections.STARGATE_REPO, stable_tag="v*", recommended_by="subspace"),
    "irc": Component(irc_fleet, IRC_ANSWER, optional=True, remote=lambda: fleet_sections.SUBSPACE_REPO,
                     stable_tag=SUBSPACE_STABLE_TAG, derived_parent="subspace"),
}
CUSTOM = Component(optional=True)
Host = namedtuple("Host", "runner trusted cache notes process")
PINS = "pins.json"  # The deployment repository's file of pins, read from its HEAD commit.
# The JSON inputs a pin can come from, each an Input.
Sources = namedtuple("Sources", "pins fleet setup answers")


class Expectation(Enum):
    """What a component's declarations lead the inventory to expect of it."""
    PRESENT = "present"  # It is reported, whatever runs.
    ABSENT = "absent"  # Its top-ranked declaration says it is not deployed here.
    SILENT = "silent"  # Nothing requires it and no source declares it: no report.


# What a component's declarations decide, once (decide()): its Expectation; the desired pin, if the top-ranked
# declaration is one; declaration conflicts and unknowns; expected absent, the source that says so; and the reference,
# the highest-ranked declaration with a known repository identity, which every repository is compared with.
Decision = namedtuple("Decision", "expect desired conflicts unknown by reference",
                      defaults=((), (), None, None))
# Drift takes precedence for status, without discarding unknown observations or declarations.
Assessment = namedtuple("Assessment", "status drift unknown")
# The organisation's own remote, the source model, and why upstream cannot be checked, if it cannot.
Provenance = namedtuple("Provenance", "organisation model why")
# The report before network I/O, with explicit release-selection facts outside its wire format.
LocalReport = namedtuple("LocalReport", "report upstream derived provenance installed incorporated observed_installation payload_commit",
                         defaults=(None, None, None, None))
RunningRevision = namedtuple("RunningRevision", "commit repository")
InventorySnapshot = namedtuple("InventorySnapshot", "report components deployment_head", defaults=(None,))


def redact(value):
    """value with every URL in it as display_url shows it (no userinfo, query or fragment), through lists and
    objects: a last pass over local diagnostic text. Remote error output is never part of a report."""
    if isinstance(value, str):
        return redact_urls(value)
    if isinstance(value, (list, tuple)):
        return [redact(item) for item in value]
    if isinstance(value, dict):
        return {key: redact(item) for key, item in value.items()}
    return value


def deployment_inventory_path(config):
    """Read the fleet's own survey snapshot, or a named repository directly for local-only inventory."""
    if config.get("deploymentRepositoryUrl"):
        return survey_path(config["stateDir"])
    path = config.get("deploymentRepository")
    return Path(path) if path else None


def host_for(config, runner=run, fetch=True, *, schemes=("https",), process=None, credentials=()):
    """The Host a validated configuration describes."""
    owners = named_uids(config.get("trustedOwners") or ())
    trusted = trusted_uids() | {uid for uid in owners.values() if uid is not None}
    notes = [f"trustedOwners names {name}, which is not an account here" for name, uid in owners.items() if uid is None]
    cache = None
    if not fetch:
        notes.append("fetch disabled by --no-fetch; incorporated upstream unknown")
    else:
        cache, why = source_cache(Path(config["stateDir"]) / "sources", runner, schemes, credentials)
        notes += [why] if why else []
    return Host(runner, trusted, cache, notes, process if process is not None else process_reader(runner))


class Repositories:
    """One finished Snapshot per repository per inventory, keyed by its normalised path, read once, with the files
    blobs names for it ({path: names}), decided before the first read."""

    def __init__(self, host, blobs=None):
        self.host, self.snapshots = host, {}
        self.blobs = {Path(path): tuple(names) for path, names in (blobs or {}).items()}

    def snapshot(self, directory):
        path = Path(directory)
        wanted = self.blobs.get(path, ())
        if not plain_absolute(path):
            return unknown_snapshot(Head(None, None, f"refused: {path} is not a plain absolute path"), wanted,
                                    worktree=False)
        if path not in self.snapshots:
            self.snapshots[path] = read_repository(path, self.host.trusted, self.host.runner, wanted, certify=False)
        return self.snapshots[path]


def read_json(path, host, evidence, label, *, note_absent=False, decode=lambda value: value):
    """Read a trusted JSON object (read_input) and decode its document once for all consumers."""
    if not path:
        return NOTHING
    text, why = read_input(host.runner, path, host.trusted)
    if text is None:
        if why or note_absent:
            evidence.append(f"{label} {path} {f'refused: {why}' if why else 'is absent'}")
        return Input(Presence.UNAVAILABLE, why=f"{label} cannot be read") if why else NOTHING
    try:
        value = json_object(text)
    except Invalid as error:
        evidence.append(f"{label} {path} {error}")
        return Input(Presence.UNAVAILABLE, why=f"{label} cannot be read")
    try:
        return Input(Presence.READ, decode(value))
    except Invalid as error:
        evidence.append(f"{label} {path} refused: {error}")
        return Input(Presence.REFUSED, why=str(error))


def deployment_pins(path, repositories, evidence):
    """(the Input of pins.json in the commit the deployment repository's HEAD names, never its work tree; the
    repository's Head; the components it names, even when it cannot be used). It is unavailable unless the
    repository is known to be clean."""
    root = Path(path)
    seen = repositories.snapshot(root)
    head, (text, why) = seen.head, seen.blobs[PINS]
    if head.why:
        evidence.append(f"deployment repository {root}: {head.why}")
    if not head.commit:
        return Input(Presence.UNAVAILABLE, why="deployment repository HEAD is unknown"), head, ()
    if text is None:
        evidence.append(f"deployment repository {root}: {why or f'HEAD {head.commit[:12]} has no pins.json'}")
        return Input(Presence.UNAVAILABLE, why="deployment repository pins.json is unknown"), head, ()
    try:
        entries = json_object(text)
    except Invalid as error:
        evidence.append(f"deployment repository pins.json at {head.commit[:12]} {error}")
        return Input(Presence.UNAVAILABLE, why="deployment repository pins.json is unreadable"), head, ()
    if head.local_changes is None:
        return Input(Presence.UNAVAILABLE, why="deployment repository local changes are unknown"), head, tuple(entries)
    if head.local_changes:
        return Input(Presence.UNAVAILABLE, why="deployment repository has local modifications"), head, tuple(entries)
    return Input(Presence.READ, entries), head, tuple(entries)


# Why a roster sampled while the installer changed its unit lists cannot establish a match or a running consensus.
ROSTER_CHANGED = "the installer's unit lists changed while their gateways were sampled"


def roster_lists(runner):
    """The valid unit names and any evidence gaps from each installer list, including malformed lines."""
    lists, failures = [], []
    for path, required in ((UNITS, True), (RETIRED_UNITS, False)):
        text, why = read_input(runner, path, engineer_trust.INSTALLER_OWNERS)
        if text is None and (why or required):
            failures.append(f"installer unit list {path} {f'refused: {why}' if why else 'is absent'}")
            lists.append(None)
            continue
        valid, malformed = decode_unit_list(text)
        if malformed:
            failures.append(f"installer unit list {path} has {malformed} malformed line(s)")
        lists.append(valid)
    return tuple(lists), tuple(failures)


def gateway_roster(host, evidence):
    """The Roster of the installer's gateway units, each sampled (read_unit): a retired gateway still running during
    a transition counts, and a stopped one is only evidence. Keep the readable union and record each failed read,
    including a missing required list: an incomplete roster cannot prove consensus. The lists are read again once the
    units are sampled: if either changed meanwhile (an install added or retired a gateway, even one that only moved
    from one list to the other), the samples still show any drift they prove, but the roster is unavailable, so it
    establishes no match or running consensus. Only the sampling uses the lists' union."""
    lists, failures = roster_lists(host.runner)
    names = dict.fromkeys(unit for listed in lists if listed for unit in listed if GATEWAY_UNIT.fullmatch(unit))
    units = [read_unit(unit, host.runner, host.process) for unit in names]
    if roster_lists(host.runner) != (lists, failures):
        failures += (ROSTER_CHANGED,)
    evidence += [f"systemctl show {unit.name} failed: {unit.error}" for unit in units if unit.error]
    evidence.extend(failures)
    return Roster(tuple(units), failures)


def declarations(name, component, entry, sources, builtin_remote):
    """A Declaration for each source that names name, or could and cannot be read, in precedence order: the
    deployment repository's pins.json, engineer.json (whose ref alone pins builtin_remote, the component's built-in
    OSS remote), the installed fleet.json, the setup inputs' fleet.json and the setup answers, each by its own
    decoder."""
    found = [from_file(sources.pins, PINS_SOURCE, "deployment", lambda entries: pins(name, entries)),
             engineer(entry, builtin_remote)]
    if component.fleet:
        found += [from_file(file, source, kind, lambda fleet, source=source, kind=kind: component.fleet(source, kind,
                                                                                                         fleet))
                  for file, source, kind in ((sources.fleet, "installed fleet.json", "installed"),
                                             (sources.setup, "setup inputs fleet.json", "setup"))]
    if component.answer:
        found.append(from_file(sources.answers, component.answer.source, "answers", component.answer.decode))
    return tuple(d for d in found if d is not None)


def known_different(repo, other):
    """Whether two remotes are known to be different repositories: never while either identity is unknown."""
    key, other_key = remote_key(repo), remote_key(other)
    return key is not None and other_key is not None and key != other_key


def repository_mismatch(by, repo, reference, verb="names"):
    """The one line for a repository that is known to differ from the reference declaration's: both named."""
    return (f"{by} {verb} {display_url(repo)}, but {reference.source} "
            f"{'pins' if reference.state is State.PIN else 'names'} {display_url(reference.repo)}")


def deployment_conflicts(declared):
    """Each declaration that disagrees about deployment with the highest-ranked one that says either way."""
    reference = next((d for d in declared if d.state.deploys or d.state is State.NOT_DEPLOYED), None)
    if reference is None:
        return []
    conflicts = []
    for d in declared:
        if d.state is State.NOT_DEPLOYED and reference.state.deploys:
            verb = "pins it" if reference.state is State.PIN else "declares it deployed"
            conflicts.append(f"{d.source} says it is not deployed here, but {reference.source} {verb}")
        elif d.state.deploys and reference.state is State.NOT_DEPLOYED:
            verb = "pins it" if d.state is State.PIN else "declares it deployed"
            conflicts.append(f"{d.source} {verb}, but {reference.source} says it is not deployed here")
    return conflicts


def repository_findings(declared):
    """(conflicts, unknowns, reference): each deploying declaration's repository compared with the reference, the
    highest-ranked known identity, pinned or not; and each whose identity is unknown though it names a remote or pins
    a commit."""
    identities = [(d, remote_key(d.repo)) for d in declared if d.state.deploys]
    reference, reference_key = next(((d, key) for d, key in identities if key is not None), (None, None))
    conflicts = [repository_mismatch(d.source, d.repo, reference) for d, key in identities
                 if key is not None and key != reference_key]
    unknown = [f"{d.source}: repository identity unknown" for d, key in identities
               if key is None and not d.derived_from and (d.repo is not None or d.state is State.PIN)]
    return conflicts, unknown, reference


def commit_conflicts(declared):
    """Each lower pin whose commit differs from the highest-ranked pin's, even when no pin is desired."""
    reference = next((d for d in declared if d.state is State.PIN), None)
    return [f"{d.source} disagrees with {reference.source}" for d in declared
            if d.state is State.PIN and d.commit != reference.commit]


def declaration_failures(name, declared):
    """Why each source that could declare the component cannot be used: refused or unavailable."""
    return [d.describe(name) for d in declared if not d.state.usable]


def decide(name, declared, required):
    """The Decision the declarations make, in precedence order: the top-ranked one decides. Not deployed there, the
    component is expected absent; otherwise it is silent if nothing requires it and no source declares it. Only a
    pin at the top is desired. The diagnostics are deployment_conflicts, repository_findings and commit_conflicts,
    each against its own reference, and the declarations that cannot be used (declaration_failures), which are
    unknowns: none hides a known conflict."""
    top = declared[0] if declared else None
    absent = top is not None and top.state is State.NOT_DEPLOYED
    desired = top if top and top.state is State.PIN else None
    present = required or any(d.state.declares for d in declared)
    repository, identity_unknown, reference = repository_findings(declared)
    conflicts = deployment_conflicts(declared) + repository + commit_conflicts(declared)
    unknown = identity_unknown + declaration_failures(name, declared)
    if not absent and desired is None:
        unknown.append("nothing selects a desired pin")
    expectation = Expectation.ABSENT if absent else Expectation.PRESENT if present else Expectation.SILENT
    return Decision(expectation, desired, tuple(conflicts), tuple(unknown), by=top.source if absent else None,
                    reference=reference)


def omitted(decision, assessed):
    """Whether a component has no report: never one expected present; a silent one always; one expected absent only
    on a conclusive absence, its one Assessment a match, with no conflict, no unusable declaration and nothing that
    could be running unseen or seen running."""
    if decision.expect is Expectation.ABSENT:
        return assessed.status == "match"
    return decision.expect is Expectation.SILENT


def assess(decision, observed):
    """Compare the observations with each other, with the decision's expectation and with its desired pin; the
    declarations' own conflicts and unknowns come from decide()."""
    desired = decision.desired
    unknown, observations = list(observed.unavailable), observed.observations
    # Drift whatever the pin: changes to what runs or was deployed, or more than one revision running or deployed.
    drift = [f"{seen.by} has local modifications to tracked files" for seen in observations if seen.local_changes]
    known_commits = {seen.commit for seen in observations if seen.commit}
    if len(known_commits) > 1:
        drift.append(f"observed {len(known_commits)} different revisions running or deployed")
    # One line for an observation whose revision and local changes are both unknown, as one cause leaves them.
    unknown += [f"{seen.by}: " + ("revision and local changes unknown" if seen.local_changes is None else
                                  "revision unknown") for seen in observations if seen.commit is None]
    unknown += [f"{seen.by}: local changes unknown" for seen in observations
                if seen.local_changes is None and seen.commit is not None]
    unknown += decision.unknown
    drift += decision.conflicts
    if decision.expect is Expectation.ABSENT:
        drift += [f"{seen.by} is running, but {decision.by} says it is not deployed here" for seen in observations]
    for seen in observations:
        if desired is not None and seen.commit and seen.commit != desired.commit:
            drift.append(f"{seen.by} revision is {seen.commit[:12]}, desired {desired.commit[:12]}")
        # The reference is the desired pin whenever its identity is known, and the same one decide() used otherwise.
        if decision.reference is not None and known_different(seen.repo, decision.reference.repo):
            drift.append(repository_mismatch(seen.by, seen.repo, decision.reference, "came from"))
    if not observations and decision.expect is Expectation.PRESENT:
        unknown.append("nothing was observed running or deployed")
    status = "drift" if drift else "unknown" if unknown else "match"
    return Assessment(status, drift, unknown)


def consensus(live):
    """The one commit live evidence shows running, from each relevant target's one outcome: every target observed
    (none unavailable), each with a known commit and no local changes, and all the same. Otherwise None: a target with
    local changes runs more than its commit. Each target's own commit stays in observations, and drift between them
    is assess()'s."""
    commits = {seen.commit for seen in live.observations}
    clean = all(seen.local_changes is False for seen in live.observations)
    return next(iter(commits)) if len(commits) == 1 and None not in commits and clean and not live.unavailable else None


def journal_base(history, records):
    """Use a proven integration on both freshly fetched histories; return (base, evidence source)."""
    if history.base is None:
        return None, "git"
    for record in records:
        if record.proven(history.objects, history.base, history.pin, history.upstream):
            return record.upstream, "journal"
    return history.base, "git"


def incorporated(name, pin, oss, host, evidence, *, inspect_pin=None, plans=None):
    """The upstream base, with evidence of a verified fetch or why it is unknown. Without a fetch cache it is
    unknown, as the host's one note says."""
    if host.cache is None:
        return None
    try:
        options = {"inspect_pin": inspect_pin} if inspect_pin is not None else {}
        with host.cache.history(pin.repo, pin.commit, oss, **options) as history:
            base, source = journal_base(history, plans.incorporation_records(name, pin.repo) if plans else ())
    except SourceError as error:
        evidence.append(f"{name}: {error}; incorporated upstream unknown")
        return None
    evidence.append(f"{name}: confirmed {pin.commit[:12]} at {display_url(pin.repo)}")
    if base is None:
        evidence.append(f"{name}: {pin.commit[:12]} shares no history with {display_url(oss)}")
    elif source == "journal":
        evidence.append(f"{name}: a verified integration records upstream {base[:12]}")
    elif base == pin.commit:
        evidence.append(f"{name}: {pin.commit[:12]} is on the OSS default branch")
    else:
        evidence.append(f"{name}: {pin.commit[:12]} shares upstream history through {base[:12]}")
    return base


def provenance(desired, oss):
    """The organisation remote, source model, and why upstream cannot be checked, if applicable."""
    if desired is None:
        return Provenance(None, "unknown", "the desired pin is unknown; incorporated upstream unknown, not fetched")
    if not oss:
        return Provenance(None, "unknown", "no OSS origin is declared; incorporated upstream unknown, not fetched")
    if remote_key(desired.repo) is None:
        return Provenance(None, "unknown", "the desired pin's repository identity is unknown; incorporated upstream "
                                           "unknown")
    if remote_key(oss) is None:
        return Provenance(None, "unknown", "the OSS origin's identity is unknown; incorporated upstream unknown")
    if known_different(desired.repo, oss):
        return Provenance(desired.repo, "private-fork", None)
    return Provenance(None, "private-deployment" if desired.kind == "deployment" else "oss", None)


def derived_pin(desired, declared):
    return desired is not None and any(d.derived_from and d.commit == desired.commit for d in declared)


def running_revision(observed):
    """Clean deployed or running evidence, independent of any declaration of what should run."""
    commit = consensus(observed)
    if commit is None:
        return None
    repositories = {remote_key(seen.repo) for seen in observed.observations if seen.repo is not None}
    if None in repositories or len(repositories) > 1:
        return None
    # A gateway's trusted launch record can prove its commit without naming an origin.
    return RunningRevision(commit, next(iter(repositories), None))


def proved_revision(desired, status, deployed, live):
    """The raw declaration only when a matching, clean deployed or live revision proves it."""
    if status != "match" or desired is None or remote_key(desired.repo) is None:
        return None
    if deployed is not None:
        if (deployed.local_changes is not False or remote_key(deployed.repo) != remote_key(desired.repo)
                or deployed.commit != desired.commit):
            return None
    elif consensus(live) != desired.commit:
        return None
    return desired


def component_report(name, component, spec, oss, declared, decision, roster, host, repositories):
    """One component's local report and optional fetch input; never fetch or read a silent component's evidence."""
    if decision.expect is Expectation.SILENT:
        return None
    evidence = [d.describe(name) for d in declared if d.state.usable]
    checkout = repositories.snapshot(spec["checkout"]).head if spec.get("checkout") else None
    if checkout is not None and (checkout.why or checkout.local_changes):
        evidence.append(f"checkout {spec['checkout']}: {checkout.why or 'has local modifications'}")
    deployed, payload = component.deployed(host, evidence) if component.deployed else (None, Observed())
    live = component.live(name, spec, roster, host.runner, repositories, evidence)
    desired = decision.desired
    derived = derived_pin(desired, declared)
    if derived and any(d.state is State.PIN and d.commit == desired.commit and d.repo is not None for d in declared):
        decision = decision._replace(unknown=(*decision.unknown, "a remote is also declared for the payload-derived IRC pin"))
    observed = Observed.merge(live, payload)
    assessed = assess(decision, observed)
    if omitted(decision, assessed):
        return None
    for unit, directory, running in live.launches:
        # The next checkout's revision now against the one the unit runs, never their directories.
        commit = repositories.snapshot(directory).head.commit
        if commit is None or commit != running:
            evidence.append(f"unit {unit}'s next launch runs {directory} at {commit or 'an unknown revision'}"
                            + (f", not the running {running[:12]}" if running else "")
                            + (f", not the desired {desired.commit[:12]}"
                               if desired is not None and commit != desired.commit else ""))
    evidence += [f"drift: {reason}" for reason in assessed.drift]
    evidence += [f"unknown: {reason}" for reason in assessed.unknown]
    source = None if derived else provenance(desired, oss)
    if source is not None and source.why:
        evidence.append(f"{name}: {source.why}")
    revision = None
    if live.observations:
        revision = {"commit": consensus(live), "imageIds": live.images,
                    "observedBy": [seen.by for seen in live.observations]}
    report = {"component": name, "ossOrigin": display_url(oss),
            "organisationRepository": display_url(source.organisation if source else None),
            "incorporatedUpstream": None,
            "desiredPin": {"repo": display_url(desired.repo),
                           **{key: getattr(desired, key) for key in ("commit", "release", "source", "kind")}}
            if desired else None,
            "checkout": {"path": spec["checkout"], "revision": checkout.commit} if checkout else None,
            "deployedSource": {"path": deployed.path, "state": deployed.state, "repo": display_url(deployed.repo),
                               "commit": deployed.commit, "localChanges": deployed.local_changes}
            if deployed else None,
            "observations": [{"by": seen.by, "commit": seen.commit, "localChanges": seen.local_changes}
                             for seen in live.observations],
            "runningRevision": revision, "sourceModel": source.model if source else "unknown",
            "status": assessed.status, "evidence": evidence,
            "findings": {"drift": list(assessed.drift), "unknown": list(assessed.unknown)}}
    upstream = (desired, oss) if source is not None and source.why is None else None
    running = running_revision(observed) if deployed is None or deployed.state is Presence.READ else None
    installed = proved_revision(desired, assessed.status, deployed, live)
    # Only the private snapshot can attest a payload without a process. Never label it as running.
    payload = (installed.commit if deployed is not None and installed and running and revision is None else None)
    return LocalReport(report, upstream, derived, source, installed, observed_installation=running, payload_commit=payload)


def irc_parent(subspace):
    """Only a matching, clean deployed Subspace pin is eligible to attest the payload's IRC source."""
    return subspace.installed.commit if subspace.installed and subspace.report["deployedSource"] else None


def attribute_irc(report, parent, commit, tree):
    """Apply the proof only when the derived ID, declaration and clean container consensus all agree."""
    revision = report["runningRevision"]
    if (report["status"] != "match" or not commit or not revision
            or fleet_sections.irc_payload_commit(tree) != report["desiredPin"]["commit"]
            or revision["commit"] != report["desiredPin"]["commit"]):
        why = "the declared and running IRC revision could not be verified against the Subspace payload"
        report["findings"]["unknown"].append(why)
        report["evidence"].append(f"unknown: {why}")
        if report["status"] == "match":
            report["status"] = "unknown"
        return
    report.update(sourceModel="payload-derived", organisationRepository=parent["organisationRepository"],
                  incorporatedUpstream=parent["incorporatedUpstream"])
    report["evidence"].append(f"irc: derived from subspace {commit}")


def component_names(specs, pin_names, evidence):
    """The components to report, in order. engineer_config refuses a component name in engineer.json that is not
    plain; one in pins.json is counted in evidence, never repeated."""
    valid, invalid = [], 0
    for key in pin_names:  # One pass: valid names kept in order, the others only counted.
        if isinstance(key, str) and COMPONENT_NAME.fullmatch(key):
            valid.append(key)
        else:
            invalid += 1
    if invalid:
        evidence.append(f"deployment repository pins.json names {invalid} component(s) whose name is not valid; "
                        "they are not read")
    return dict.fromkeys((*COMPONENTS, *specs, *valid))


def inventory(config, host, *, deployment_failure=None, plans=None):
    """Public, redacted inventory report; production adapters use inventory_snapshot instead."""
    return inventory_snapshot(config, host, deployment_failure=deployment_failure, plans=plans).report


def installed_snapshot(config, host, admitted):
    """Observe exactly the admitted origins and commits under the installation lock.

    No survey mirror, upstream history or desired refs from setup or fleet settings. The
    deployment collector separately checks installed origins against the local receipt.
    """
    entries = inventory_components(config["components"])
    repositories = Repositories(host)
    gateways = gateway_roster(host, [])
    observed = {}
    for name, (repo, commit) in admitted.items():
        spec = entries.get(name, InventoryEntry({})).spec
        component = COMPONENTS.get(name, CUSTOM)
        oss = spec.get("oss") if spec.get("oss") is not None else component.remote()
        pin = Declaration(source="admitted deployment", kind="deployment", state=State.PIN, repo=repo, commit=commit)
        decision = decide(name, (pin,), required=True)
        observed[name] = component_report(name, component, spec, oss, (pin,), decision, gateways, host, repositories)
    return InventorySnapshot({"components": {name: local.report for name, local in observed.items()}}, observed)


def inventory_snapshot(config, host, *, deployment_failure=None, plans=None):
    """The inventory of every component a validated configuration and the installed files name."""
    entries = inventory_components(config["components"])
    deployment_path = deployment_inventory_path(config)
    repositories = Repositories(host, {deployment_path: (PINS,)} if deployment_path else {})
    evidence = list(host.notes)
    pinned, named, deployment, deployment_head = NOTHING, (), None, None
    if deployment_failure:
        pinned = Input(Presence.UNAVAILABLE, why=deployment_failure)
    elif deployment_path:
        pinned, head, named = deployment_pins(deployment_path, repositories, evidence)
        deployment = {"path": str(Path(deployment_path)), "head": head.commit, "localChanges": head.local_changes}
        if pinned.state is Presence.READ and head.local_changes is False:
            deployment_head = head.commit
    setup = Path(config["setupInputs"]) if config.get("setupInputs") else None
    sources = Sources(pinned, read_json(config.get("fleetConfig"), host, evidence, "installed fleet.json",
                                      note_absent=True, decode=decode_fleet),
                      read_json(setup and setup / "fleet.json", host, evidence, "setup inputs fleet.json",
                                decode=decode_fleet),
                      read_json(setup and setup / "answers.json", host, evidence, "setup answers"))
    # Only the installer's gateway units, by name, show what runs; no other unit is read.
    gateways = gateway_roster(host, evidence)
    reports, fetches, locals_by_name = {}, {}, {}
    derived_irc = False
    for name in component_names(entries, named, evidence):
        component = COMPONENTS.get(name, CUSTOM)
        entry = entries.get(name, InventoryEntry({}))
        spec = entry.spec
        builtin_remote = component.remote()
        oss = builtin_remote if spec.get("oss") is None else spec["oss"]
        declared = declarations(name, component, entry, sources, builtin_remote)
        # An unreadable installed fleet may have deployed any component it can declare.
        required = not component.optional or name in entries or name in named or (
            component.fleet is not None and sources.fleet.state is Presence.UNAVAILABLE)
        decision = decide(name, declared, required)
        local = component_report(name, component, spec, oss, declared, decision, gateways, host, repositories)
        if local is not None:
            locals_by_name[name] = local
            reports[name] = local.report
            # Known drift needs no attribution: no proof work, and no unknown finding beside it.
            if name == "irc" and local.derived and local.report["status"] != "drift":
                derived_irc = True
            if local.upstream is not None:
                fetches[name] = local.upstream
    parent = reports["subspace"] if derived_irc else None
    commit = irc_parent(locals_by_name["subspace"]) if parent else None
    tree = None
    if commit:
        checkout = entries["subspace"].spec.get("checkout")
        for directory in dict.fromkeys(filter(None, (checkout, BOOTSTRAP_CHECKOUT))):
            tree = read_subtree(directory, host.trusted, host.runner, commit, "subspace-irc",
                                check=fleet_sections.canonical_irc_tree)
            if tree is not None:
                break

    def inspect_pin(run_git, pin):
        nonlocal tree
        tree = subtree_id(run_git, pin, "subspace-irc", check=fleet_sections.canonical_irc_tree)

    # Finish all local observations before the first potentially slow network operation.
    for name, (pin, oss) in fetches.items():
        report = reports[name]
        inspect = inspect_pin if name == "subspace" and commit == pin.commit and tree is None else None
        base = incorporated(name, pin, oss, host, report["evidence"], inspect_pin=inspect, plans=plans)
        report["incorporatedUpstream"] = base
        locals_by_name[name] = locals_by_name[name]._replace(incorporated=base)
    if derived_irc:
        attribute_irc(reports["irc"], parent, commit, tree)
    return InventorySnapshot(redact({"fleet": config.get("fleet"), "deploymentRepository": deployment,
                                    "evidence": evidence, "components": reports}), locals_by_name, deployment_head)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config", default=str(CONFIG_PATH))
    parser.add_argument("--no-fetch", action="store_true", help="no fetch: incorporatedUpstream stays unknown")
    args = parser.parse_args(argv)
    try:
        path = Path(args.config)
        if ".." in path.parts:
            raise Invalid("--config must not contain '..'")
        config = read_inventory_config(path if path.is_absolute() else Path.cwd() / path)
        report = inventory(config, host_for(config, fetch=not args.no_fetch, credentials=credential_config()))
    except Invalid as error:
        sys.exit(f"engineer-inventory: {error}")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
