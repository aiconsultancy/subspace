"""What the source inventory sees running, kept apart from what is configured (engineer_inventory.py).

Live evidence: what a unit's live main process runs, and the revision label of a running or paused container's image. A
Stargate gateway unit is one the installer renders, by its name (fleet_sections.GATEWAY_UNIT), whatever its definition
now says: a definition that is not the installer's gateway unit command is a diagnostic, and its process is still
classified. What one runs is read from its main process, in any state but inactive or failed (a deactivating unit's
process still runs): the identity of the executable behind it (/proc/<pid>/exe, never argv[0] or the path it renders,
which a replaced file shows as deleted) and its exact argument vector, from one sample around a check that the unit's
main process and invocation did not change. Only the installer's exact gateway launch counts (gateway_argv's arguments:
the checkout's STARGATE_MAIN, start --config <file>), and only of the installer's revision-addressed source directory
(source_checkout), classified from the argument vector alone. Its revision is bound to the launch: the unit's
ExecStartPre records, as root, its invocation, checkout path, HEAD, whether the tracked files matched it, and the
identity of the installer's Bun (fleet_sections.measure_launch and launch_record), certifying only what root alone
(engineer_trust.INSTALLER_OWNERS, not trustedOwners) can change. A record applies when the invocation, checkout and Bun
match the running unit and it started at the revision the path names; then it says what ran: that commit, clean, or with
local changes, which is drift. The record proves that alone, so the checkout's HEAD, readability, trust and local
changes now, even after it moved, are diagnostics. See fleet_sections.measure_launch for the record's limits. A target
is absent only when that is confirmed (an inactive or failed unit, a stopped or confirmed removed container); one in
transition with nothing live to sample, in a state systemd does not define, or that cannot be read, is unavailable. IRC
is a oneshot; its containers' image revisions are its only live evidence, read through the local Docker daemon. A
gateway's next launch is diagnostic only; its running process may be sampled via the Engineer's existing sudo grant.
Deployed evidence is the installed Subspace payload's source.json. Every input is absent, read or
unavailable, and only the last is a reason nothing can match. APP is a test seam for the installed launcher path;
systemctl, Docker and process reads use the injected runner and process functions.
"""

from collections import namedtuple
import json
import os
from pathlib import Path
import re
import sys

from engineer_config import CONTAINER_NAME, json_object
from engineer_declare import Presence
from engineer_model import APP, ETC, SUDO, SYSTEMCTL
import engineer_trust
from engineer_trust import read_trusted, untrusted_path
import fleet_sections
from fleet_sections import (INVOCATION, STARGATE_MAIN, Identity, identity, next_launch_path, parse_gateway_argv,
                            parse_gateway_unit_argv, parse_source_checkout)
from fleet_validate import COMMIT_SHA, Invalid, plain_absolute
from git_source import display_url, remote_key
from installer_io import SETUP_INPUTS

# The ActiveStates systemd defines; any other answer is not understood. In the stopped ones nothing runs; in any
# other, a live main process is sampled.
UNIT_STATES = frozenset({"active", "reloading", "inactive", "failed", "activating", "deactivating", "maintenance",
                         "refreshing"})
STOPPED_STATES = ("inactive", "failed")
PATH_TEXT = re.compile(r"/[^\s;'\"{}]+")
REVISION_LABEL = "org.opencontainers.image.revision"
# The declarations and installer unit lists only root can read on a stock install. The Engineer's existing sudo
# grant reads exactly these, by the same rules (read_input).
PRIVILEGED_INPUTS = (ETC / "fleet.json", SETUP_INPUTS / "fleet.json", SETUP_INPUTS / "answers.json",
                     fleet_sections.UNITS, fleet_sections.RETIRED_UNITS)
DOCKER = "/usr/bin/docker"
# The local daemon the installed IRC service's docker compose uses: never the caller's DOCKER_HOST or context.
DOCKER_HOST = "unix:///var/run/docker.sock"
DOCKER_ENV = {"PATH": "/usr/bin:/bin", "HOME": os.devnull, "LC_ALL": "C"}
# The container states Docker reports; any other answer is not understood. An image ID is its full digest. A running or
# paused container runs its image; a created, exited or dead one runs nothing; one restarting or being removed is in
# transition, so what it runs is unavailable.
DOCKER_STATES = frozenset({"created", "restarting", "running", "removing", "paused", "exited", "dead"})
LIVE_CONTAINER_STATES = ("running", "paused")
STOPPED_CONTAINER_STATES = ("created", "exited", "dead")
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}")
IMAGE_REFERENCE = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,1023}")
IMAGE_MANIFEST_TYPES = ("application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json")
IMAGE_INDEX_TYPES = ("application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json")
# What Docker says of a container by its configured name: its status and running image identity, or MISSING once
# an exact-name listing confirms it absent. Platform is None without a manifest, or empty for an unusable platform.
ContainerState = namedtuple("ContainerState", "status image reference platform", defaults=(None, None))
MISSING = "missing"
# One observation of what runs or was deployed: commit and local_changes are None when unknown.
Observation = namedtuple("Observation", "by commit local_changes repo", defaults=(None,))


class Observed(namedtuple("Observed", "observations images unavailable launches", defaults=((), (), (), ()))):
    """What observing found: its Observations, the running containers' image IDs, why inputs that could show what
    runs are unavailable, and each gateway's next launch as (unit, checkout, the revision it runs now or None)."""

    @classmethod
    def merge(cls, *parts):
        """One Observed holding everything each of parts holds, in order."""
        return cls(*(tuple(item for part in parts for item in getattr(part, field)) for field in cls._fields))


# A unit's main Process (None if it is stopped or cannot be read, () if it has no main process) and its launch record,
# sampled together (sample_gateway), or why the sample does not hold.
Sample = namedtuple("Sample", "process launch launch_why error", defaults=(None, None, "not sampled", None))
# One of the installer's gateway units: its state (one of UNIT_STATES, else None), why systemctl could not describe it,
# its current InvocationID, whether its definition is the installer's gateway unit command, and its Sample.
# `paths` and `settings` describe only its next launch, never the running process.
Unit = namedtuple("Unit", "name state error invocation installed sample paths settings",
                  defaults=(None, True, Sample(), (), None))
# The readable gateway Units and any failures that leave the roster incomplete.
Roster = namedtuple("Roster", "units unavailable", defaults=((), ()))
# A process: the path its executable renders, its exact argument vector, and the executable's fleet_sections.Identity.
Process = namedtuple("Process", "executable argv identity")
# The installed payload's source record, with its Presence.
Deployed = namedtuple("Deployed", "path state repo commit local_changes why")


def systemctl_show(runner, unit, *properties):
    """({property: value} of systemctl show for unit, None) or (None, why it failed)."""
    shown = runner([SYSTEMCTL, "show", "--no-pager", *(f"--property={name}" for name in properties), "--", unit], None)
    if not shown.ok:
        return None, f"exit {shown.returncode}"
    return dict(line.partition("=")[::2] for line in shown.stdout.splitlines()), None


def read_unit(unit, runner, process):
    """A gateway unit's ActiveState, whether its definition is the installer's, its InvocationID and, unless it is
    stopped, its main Process and launch record sampled together."""
    shown, why = systemctl_show(runner, unit, "ActiveState", "ExecStart", "WorkingDirectory", "MainPID", "InvocationID")
    if shown is None:
        return Unit(name=unit, state=None, error=why)
    state = shown.get("ActiveState", "").strip()
    state = state if state in UNIT_STATES else None
    start = shown.get("ExecStart", "")
    settings = next((path for argv in re.findall(r"argv\[\]=(.*?) ;", start)
                     if (path := parse_gateway_unit_argv(APP, argv.split()))), None)
    invocation = shown.get("InvocationID", "").strip()
    sample = Sample()
    if state is not None and state not in STOPPED_STATES:
        sample = sample_gateway(unit, shown.get("MainPID", "").strip(), invocation, runner, process)
    return Unit(name=unit, state=state, error=None, invocation=invocation if INVOCATION.fullmatch(invocation) else None,
                installed=settings is not None, sample=sample, settings=settings,
                paths=tuple(PATH_TEXT.findall(f"{start} {shown.get('WorkingDirectory', '')}")))


def process_command(pid):
    """The Process pid, from one sample: its executable's path and identity read before and after its arguments must
    agree. None if they cannot be read, or changed meanwhile."""
    base = Path(f"/proc/{pid}")
    try:
        executable, before = os.readlink(base / "exe"), identity(os.stat(base / "exe"))
        data = (base / "cmdline").read_bytes()
        again, after = os.readlink(base / "exe"), identity(os.stat(base / "exe"))
    except OSError:
        return None
    if (executable, before) != (again, after) or not data.endswith(b"\0"):
        return None
    return Process(executable, [os.fsdecode(word) for word in data[:-1].split(b"\0")], before)


def process_reader(runner):
    """Try the ordinary process read first, then the same sample via the Engineer's existing sudo grant."""
    def read(pid):
        return process_command(pid) or privileged_process(runner, pid)
    return read


def privileged_process(runner, pid):
    shown = runner([*SUDO, "/usr/bin/python3", "-B", str(APP / "lib/engineer_observe.py"), "process", str(pid)],
                   timeout=30)
    if not shown.ok:
        return None
    try:
        value = json_object(shown.stdout)
        executable, argv, seen = value["executable"], value["argv"], value["identity"]
    except (Invalid, KeyError):
        return None
    if (isinstance(executable, str) and isinstance(argv, list) and all(isinstance(word, str) for word in argv)
            and isinstance(seen, list) and len(seen) == len(Identity._fields)
            and all(type(value) is int and value >= 0 for value in seen)):
        return Process(executable, argv, Identity(*seen))
    return None


def read_input(runner, path, trusted):
    """(text, why) of a survey input, as read_trusted gives them: read as this account, then, for one of
    PRIVILEGED_INPUTS this account cannot read, the same read as root via the Engineer's existing sudo grant."""
    text, why = read_trusted(path, trusted)
    if why is None or Path(path) not in PRIVILEGED_INPUTS:
        return text, why
    shown = runner([*SUDO, "/usr/bin/python3", "-B", str(APP / "lib/engineer_observe.py"), "read", str(path),
                    ",".join(str(uid) for uid in sorted(trusted))], timeout=30)
    try:
        value = json_object(shown.stdout) if shown.ok else {}
    except Invalid:
        value = {}
    read = value.get("text"), value.get("why")
    return read if set(value) == {"text", "why"} and all(item is None or isinstance(item, str) for item in read) else (
        text, why)


def sample_gateway(unit, pid, invocation, runner, process, *, settled=False):
    """Read the process and launch record in one window bracketed by the same PID and invocation; settled, with no
    job pending at the recheck either (runtime.installed_stargate)."""
    if pid == "0":
        return Sample(process=())
    if not pid.isdecimal():
        return Sample()
    seen = process(pid)
    launch, why = read_launch(unit)
    again, _ = systemctl_show(runner, unit, "MainPID", "InvocationID", *(("Job",) if settled else ()))
    same = again is not None and (again.get("MainPID", "").strip(), again.get("InvocationID", "").strip()) == (
        pid, invocation) and not (settled and again.get("Job", "missing").strip())
    if not same:
        return Sample(error=f"unit {unit} changed or could not be rechecked while sampling its process and launch record")
    return Sample(process=seen, launch=launch, launch_why=why)


def read_launch(unit):
    """(the Launch its ExecStartPre recorded for unit, None) or (None, why there is none)."""
    path = fleet_sections.launch_record(unit)
    text, why = read_trusted(path, engineer_trust.INSTALLER_OWNERS)
    if text is None:
        return None, why or "it has no launch record"
    try:
        return fleet_sections.decode_launch(text), None
    except Invalid:
        return None, f"its launch record {path} is not one"


def launch_operand(process):
    """The entrypoint of the installer's exact gateway launch, its operands after the executable gateway_operands'
    with plain absolute paths, else None. Neither argv[0] nor the path the executable renders is relied on: the launch
    record proves the executable by its identity (checkout_observation)."""
    if not isinstance(process, Process) or not process.argv:
        return None
    entrypoint, verb, config = parse_gateway_argv(process.argv[1:]) or (None,) * 3
    return entrypoint if verb == ("start",) and plain_absolute(entrypoint) and plain_absolute(config) else None


def running_checkout(name, unit, process):
    """The installer's SourceCheckout of name that unit's gateway Process runs STARGATE_MAIN from, classified from its
    argument vector alone (nothing on disk now decides it), or why it is not one."""
    entrypoint = launch_operand(process)
    if entrypoint is None:
        return None, f"unit {unit}'s running process cannot be read or is not a launch the installer makes"
    found = parse_source_checkout(APP, entrypoint)
    if not found or found.name != name or entrypoint != f"{found.directory}/{STARGATE_MAIN}":
        return None, f"unit {unit} runs {entrypoint}, not {STARGATE_MAIN} in a checkout of {name}"
    return found, None


class Docker:
    """Docker inspection and absence checks against the local daemon (DOCKER_HOST), with an environment of its own."""

    def __init__(self, runner):
        self.runner = runner

    def command(self, *args):
        """A read-only docker command (inspect, container ls) via the Engineer's existing sudo grant: the Engineer
        has no access to the daemon's socket of its own."""
        return self.runner([*SUDO, DOCKER, "--host", DOCKER_HOST, *args], DOCKER_ENV)

    def inspect(self, kind, name):
        return self.command("inspect", f"--type={kind}", "--format", "{{json .}}", "--", name)

    @staticmethod
    def inspected_object(inspected):
        try:
            return json_object(inspected.stdout) if inspected.ok else None
        except Invalid:
            return None

    def listed(self):
        """Every container name an all-containers listing gives, or None if it failed or was not understood."""
        listing = self.command("container", "ls", "--all", "--format", "{{.Names}}")
        names = [name for line in listing.stdout.splitlines() for name in line.split(",")]
        return names if listing.ok and all(CONTAINER_NAME.fullmatch(name) for name in names) else None

    @staticmethod
    def platform_name(descriptor):
        platform = descriptor.get("platform")
        if not isinstance(platform, dict):
            return ""
        parts = [platform.get("os"), platform.get("architecture")]
        if platform.get("variant") not in (None, ""):
            parts.append(platform["variant"])
        return "/".join(parts) if all(isinstance(part, str) and re.fullmatch(r"[a-z0-9][a-z0-9._-]*", part)
                                      for part in parts) else ""

    def container(self, name):
        """The ContainerState of the container whose canonical name is name, or None if that cannot be said. An
        inspection counts only when its .Name is name's (inspect also matches an ID or its prefix); absence (MISSING)
        only when inspection failed and the listing succeeded without the name, whatever the error text said."""
        inspected = self.inspect("container", name)
        if not inspected.ok:
            names = self.listed()
            return ContainerState(MISSING, None) if names is not None and name not in names else None
        found = self.inspected_object(inspected) or {}
        state, image = found.get("State"), found.get("Image")
        manifest = found.get("ImageManifestDescriptor")
        reference = platform = None
        # A containerd container can retain a stale .Image after the platform manifest was selected.
        if manifest is not None:
            if not isinstance(manifest, dict) or manifest.get("mediaType") not in IMAGE_MANIFEST_TYPES:
                return None
            image, platform = manifest.get("digest"), self.platform_name(manifest)
            config = found.get("Config")
            ref = config.get("Image") if isinstance(config, dict) else None
            reference = ref if isinstance(ref, str) and IMAGE_REFERENCE.fullmatch(ref) else None
        status = state.get("Status") if isinstance(state, dict) else None
        known = (found.get("Name") == f"/{name}" and isinstance(status, str) and status in DOCKER_STATES
                 and isinstance(image, str) and IMAGE_ID.fullmatch(image))
        return ContainerState(status, image, reference, platform) if known else None

    def revision(self, image, reference=None, platform=None):
        """The label in the exact running config. A tag is only a way to ask Docker for the container's platform;
        it is not evidence that the container runs the tag's current image."""
        if platform is None:
            inspected = self.inspect("image", image)
        else:
            if not platform or not reference:
                return None
            inspected = self.command("image", "inspect", f"--platform={platform}", "--format", "{{json .}}", "--", reference)
        found = self.inspected_object(inspected) or {}
        descriptor = found.get("Descriptor")
        descriptor = descriptor if isinstance(descriptor, dict) else {}
        media = descriptor.get("mediaType")
        if media in IMAGE_INDEX_TYPES:
            return None  # The index's default Config does not prove which platform ran.
        if platform is None:
            if "Descriptor" in found:
                single = media in IMAGE_MANIFEST_TYPES and descriptor.get("digest") == image
            else:
                # Only classic Moby fills in GraphDriver.Data; it cannot override a contradictory descriptor.
                driver = found.get("GraphDriver")
                layers = driver.get("Data") if isinstance(driver, dict) else None
                single = isinstance(layers, dict) and bool(layers)
            # A manifest list without its index descriptor still does not identify a running platform.
            if not single or found.get("Manifests") or found.get("Id") != image:
                return None
        elif media not in IMAGE_MANIFEST_TYPES or descriptor.get("digest") != image or found.get("Id", image) != image:
            return None
        config = found.get("Config")
        labels = config.get("Labels") if isinstance(config, dict) else None
        label = labels.get(REVISION_LABEL) if isinstance(labels, dict) else None
        return label if isinstance(label, str) and COMMIT_SHA.fullmatch(label) else None


def observe_containers(name, containers, runner, evidence):
    """The Observed of running or paused containers, which have no checkout changes: their image IDs, and why an
    inspection or a transition left a container unknown. A container's revision comes from the config of its exact
    running image or platform manifest, never the container's own labels, which its creator sets."""
    observations, images, unavailable, docker = [], [], [], Docker(runner)
    for container in containers:
        found = docker.container(container)
        if found is None:
            evidence.append(f"docker inspect {container} failed or returned unexpected output")
            unavailable.append(f"container {container} could not be inspected")
            continue
        state, image, reference, platform = found
        if state == MISSING:
            evidence.append(f"container {container} ({name}) is absent")
            continue
        if state in STOPPED_CONTAINER_STATES:
            evidence.append(f"container {container} ({name}) is {state}")
            continue
        if state not in LIVE_CONTAINER_STATES:
            unavailable.append(f"container {container} ({name}) is {state}, so what it runs is not settled")
            continue
        revision = docker.revision(image, reference, platform)
        unknown = " with no verified platform revision" if platform is not None else " with no verified revision label"
        evidence.append(f"container {container} runs image {image}" + (f" labelled revision {revision}" if revision else unknown))
        observations.append(Observation(f"container {container}", revision, False))
        images.append(image)
    return Observed(observations, images, unavailable)


def containers(name, spec, roster, runner, repositories, evidence):
    """A component's default live evidence: the image revisions of the running containers its spec names."""
    return observe_containers(name, spec.get("containers") or [], runner, evidence)


def observe_gateway(name, spec, roster, runner, repositories, evidence):
    """Stargate's live evidence: the checkout each of the installer's gateway units (the Roster's) runs, and any
    containers its spec names. A stopped unit runs nothing; one in transition without a main process, or that
    cannot be described or read, is unavailable. An incomplete roster adds uncertainty without discarding the
    gateways the readable lists named."""
    others = containers(name, spec, roster, runner, repositories, evidence)
    observations, unavailable, launches = [], list(roster.unavailable), []
    for unit in roster.units:
        if unit.error:
            unavailable.append(f"systemctl show {unit.name} failed")
            continue
        process = unit.sample.process
        if unit.sample.error:
            unavailable.append(unit.sample.error)
            continue
        if not unit.installed:
            evidence.append(f"gateway unit {unit.name}'s definition is not the installer's gateway unit command")
        declared = next_checkouts(name, unit, evidence)
        # The next launch comes from the validated record alone, whatever the live process turns out to be.
        launches.extend([unit.name, directory, None] for directory in declared)
        if unit.state in STOPPED_STATES:
            evidence.append(f"gateway unit {unit.name} is {unit.state}")
            evidence.extend(f"unit {unit.name} names {directory} but is {unit.state}" for directory in declared)
            continue
        if process == () or not unit.state:
            unavailable.append(f"gateway unit {unit.name} is {unit.state or 'in an unknown state'} without a main "
                               "process to sample")
            continue
        running, why = running_checkout(name, unit.name, process)
        if running is None:
            unavailable.append(why)
            continue
        observations.append(checkout_observation(running, unit, repositories, evidence))
        for launch in launches[len(launches) - len(declared):]:
            launch[2] = observations[-1].commit
    return Observed.merge(Observed(observations, (), unavailable, [tuple(launch) for launch in launches]), others)


def next_checkouts(name, unit, evidence):
    """The checkout the unit's validated next-launch record names, a diagnostic only. Other mentions of a checkout in
    its definition are references, never launch evidence."""
    evidence.extend(f"unit {unit.name} references {found.directory}" for path in sorted(set(unit.paths))
                    if (found := parse_source_checkout(APP, path)) and found.name == name)
    paths = set()
    if unit.settings:
        record = next_launch_path(unit.settings)
        text, why = read_trusted(record, engineer_trust.INSTALLER_OWNERS)
        if text is not None:
            try:
                entrypoint = json_object(text).get("entrypoint")
                if not plain_absolute(entrypoint):
                    raise Invalid("it names no absolute entrypoint")
                paths.add(entrypoint)
            except Invalid as error:
                why = str(error)
        if why or text is None:
            evidence.append(f"unit {unit.name}'s next launch is unknown: {record} cannot be read: "
                            f"{why or 'it does not exist'}")
    return sorted({found.directory for path in paths
                   if (found := parse_source_checkout(APP, path)) and found.name == name})


def launch_mismatch(launch, found, unit):
    """Why unit's Launch does not apply to the process now running the SourceCheckout found, or None if it does: the
    same invocation, checkout and executable, started at the revision found's path names."""
    checks = (
        (launch.invocation != unit.invocation, "its launch record is from another start"),
        (launch.path != found.directory, "its launch record names another checkout"),
        (launch.executable != unit.sample.process.identity,
         "its process does not run the Bun its launch record measured"),
        (launch.head != found.sha, f"it started at {launch.head}, not the {found.sha[:12]} its path names"),
    )
    return next((reason for failed, reason in checks if failed), None)


def checkout_now(by, found, repositories):
    """The diagnostic of the SourceCheckout found as it is now: its HEAD and local changes, read once per inventory
    whichever units run it, and whether the installer alone still owns its path."""
    head = repositories.snapshot(found.directory).head
    dirt = {None: "local changes unknown", True: "with local changes", False: "clean"}[head.local_changes]
    owned = untrusted_path(Path(found.directory), engineer_trust.INSTALLER_OWNERS)
    return (f"{by} runs {found.directory}, now at {head.commit or 'an unknown revision'} ({dirt})"
            + (f": {head.why}" if head.why else "") + (f"; the installer alone does not own it now: {owned}"
                                                       if owned else ""), head, owned)


def checkout_observation(found, unit, repositories, evidence):
    """The Observation of unit running the installer's SourceCheckout found, from its launch record in two questions.
    Does it apply to this process (launch_mismatch)? If not, the revision it loaded is unknown. What does it say?
    That revision, clean, or with local changes, which is drift (as the payload record's are). The checkout as it is
    now (checkout_now), even if it moved, is a diagnostic either way."""
    by = f"unit {unit.name}"
    launch = unit.sample.launch
    why = unit.sample.launch_why or launch_mismatch(launch, found, unit)
    at, head, owned = checkout_now(by, found, repositories)
    if why:
        evidence.append(f"{at}; {why}, so the revision it loaded is unknown")
        return Observation(by, None, None)
    if not launch.clean:
        evidence.append(f"{by} started this invocation at {found.sha} with local changes")
        evidence.append(f"{at} (a diagnostic: its launch record decides)")
        return Observation(by, found.sha, True)
    evidence.append(f"{by} started this invocation at {found.sha}, clean")
    if (head.commit, head.local_changes) != (found.sha, False) or owned:
        evidence.append(f"{at} (a diagnostic: its launch record decides)")
    return Observation(by, found.sha, False)


def deployed_source(directory, trusted):
    """The Deployed record directory/source.json gives: {repo, commit, localChanges}, as the host installer wrote it."""
    path = Path(directory) / "source.json"
    text, why = read_trusted(path, trusted)
    if text is None:
        return Deployed(str(path), Presence.UNAVAILABLE if why else Presence.ABSENT, None, None, None, why)
    try:
        record = json_object(text)
        repo, commit, local_changes = record["repo"], record["commit"], record["localChanges"]
    except (Invalid, KeyError):
        return Deployed(str(path), Presence.UNAVAILABLE, None, None, None, "it is not a source record")
    if not ((repo is None or isinstance(repo, str)) and (commit is None or isinstance(commit, str)
                                                          and COMMIT_SHA.fullmatch(commit))
            and (local_changes is None or isinstance(local_changes, bool))):
        return Deployed(str(path), Presence.UNAVAILABLE, None, None, None, "it is not a source record")
    return Deployed(str(path), Presence.READ, repo, commit, local_changes, None)


def observe_deployed(directory, trusted, evidence):
    """The payload's source record and its Observed fragment."""
    deployed = deployed_source(directory, trusted)
    if deployed.state is Presence.UNAVAILABLE:
        seen = Observed(unavailable=(f"installed payload record {deployed.path} cannot be read: {deployed.why}",))
    elif deployed.state is Presence.READ:
        evidence.append(f"installed payload record {deployed.path} names {deployed.commit or 'no commit'} from "
                        f"{display_url(deployed.repo) or 'an unknown remote'}")
        unknown = ("installed payload: repository identity unknown",) if remote_key(deployed.repo) is None else ()
        seen = Observed((Observation("installed payload", deployed.commit, deployed.local_changes, deployed.repo),),
                        unavailable=unknown)
    else:
        seen = Observed()
    return deployed, seen


def main(argv):
    """Emit one Process, or one read_input answer, and nothing else, for the Engineer's read-only sudo calls."""
    if argv[:1] == ["read"] and len(argv) == 3 and Path(argv[1]) in PRIVILEGED_INPUTS and re.fullmatch(
            r"[0-9]{1,10}(,[0-9]{1,10})*", argv[2]):
        owners = (engineer_trust.INSTALLER_OWNERS if Path(argv[1]) in (fleet_sections.UNITS, fleet_sections.RETIRED_UNITS)
                  else {int(uid) for uid in argv[2].split(",")})
        text, why = read_trusted(argv[1], owners)
        print(json.dumps({"text": text, "why": why}))
        return
    if len(argv) != 2 or argv[0] != "process" or not re.fullmatch(r"[1-9][0-9]{0,9}", argv[1]):
        sys.exit("usage: engineer_observe.py process <pid> | read <input> <trusted uids>")
    seen = process_command(argv[1])
    if seen is None:
        sys.exit(1)
    print(json.dumps(seen._asdict()))


if __name__ == "__main__":
    main(sys.argv[1:])
