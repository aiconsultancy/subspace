"""The sources a component's pin can come from, each read by an explicit decoder that follows the rules of the program
that writes it, for the source inventory (engineer_inventory.py).

Each decoder takes a read source file's JSON object and returns the Declaration it makes, or None when it names nothing;
declarations() (engineer_inventory.py) handles the file itself through from_file(): an absent file declares nothing and
an unreadable one makes one UNAVAILABLE Declaration. A refused fleet document makes one REFUSED Declaration per
component it feeds. The irc and stargate sections, whatever value they hold, go to the
installer's own irc_config() and stargate_config() (fleet_sections.py), with the fleet context fleet_context() derives;
the setup answers' Stargate source goes to guided setup's own select_stargate_source() (fleet_sections.py), and their
IRC mode follows fleet_setup.py's question; pins.json is the deployment repository's own format; engineer.json is
checked by engineer_config. A producer's default remote (the OSS remote fleet_sections names) is used only where that
producer would use it, never the report's own ossOrigin override. A section its producer would refuse is refused, with
the producer's message. Setup answers that leave a question out declare nothing here, though setup then takes its
default (the latest Stargate, local IRC): the fleet.json it writes records that choice. Nothing here imports runtime.py,
so the inventory works when it is broken. Standard library and the shared validators only. GITHUB is a test seam for
local pins.json remotes.
"""

from collections import namedtuple
from enum import Enum
import re

from fleet_sections import answers_stargate_prior, irc_config, fleet_context, select_stargate_source, stargate_config
from fleet_validate import COMMIT_SHA, Invalid
from github_policy import is_pins_repository
from git_source import display_url

# Where pins.json's GitHub owner/repository names resolve. Only offline tests point it at local fixtures, as they do
# fleet_sections' default remotes (STARGATE_REPO, SUBSPACE_REPO, IRC being built from Subspace) and HTTPS_GIT_URL.
GITHUB = "https://github.com/"
BUILTIN, UNKNOWN_PIN = "the selected commit is unknown here", "its pin is unknown here"
LATEST = "the latest release applies, unknown here"
LOCAL_IRC = "local IRC is chosen; setup picks its ref, unknown here"
AMBIGUOUS_IRC = "no repository is recorded; this could be a payload-built commit or a direct Subspace checkout"
RELEASE = re.compile(r"[A-Za-z0-9._/-]{0,128}")  # Display-only tag, or empty when no release is named.


class Presence(str, Enum):
    """Whether an input file could be used: every state an Input, or the installed payload record, can be in."""
    ABSENT = "absent"
    READ = "read"
    UNAVAILABLE = "unavailable"
    REFUSED = "refused"


# One source file as read: its Presence, its decoded value, or why it is unavailable or refused.
Input = namedtuple("Input", "state value why", defaults=(None, None))
NOTHING = Input(Presence.ABSENT)


class State(str, Enum):
    """What a source declares. A named repository can deploy even with an unknown ref. A refusal still declares
    a component, unlike an unreadable input. Only usable states can help establish a match."""
    # Value, deploys, declares, usable, description.
    PIN = ("pin", True, True, True, "{source} pins {pin}")
    UNPINNED = ("unpinned", True, True, True, "{source} for {name}: {why}")
    REFUSED = ("refused", False, True, False, "{source} pin for {name} refused: {why}")
    UNAVAILABLE = ("unavailable", False, False, False, "{why}")
    UNRESOLVED = ("unresolved", True, True, False, "{source} {missing}: {why}")
    NOT_DEPLOYED = ("not deployed", False, True, True, "{source} says {name} is not deployed here")

    def __new__(cls, value, deploys, declares, usable, template):
        state = str.__new__(cls, value)
        state._value_ = value
        state.deploys, state.declares, state.usable, state.template = deploys, declares, usable, template
        return state


class Declaration(namedtuple("Declaration", "source kind state repo commit release why derived_from",
                             defaults=(None, None, None, None, None))):
    """One source's declaration about a component: the state, the pin, or why it is not a pin."""
    __slots__ = ()

    def describe(self, name):
        """What this declaration pins or selects, or why it cannot be used."""
        repo = display_url(self.repo)
        if self.derived_from:
            pin = f"{self.commit} from the {self.derived_from} payload"
        elif repo:
            pin = f"{repo} at {self.commit}"
        else:
            pin = f"{self.commit}, naming no remote" + (f": {self.why}" if self.why else "")
        missing = f"names {repo} but no {name} ref" if repo else f"names no {name} ref"
        return self.state.template.format(source=self.source, name=name, missing=missing, pin=pin, why=self.why)


def refused(source, kind, why):
    return Declaration(source, kind, State.REFUSED, why=why)


def declaration(source, kind, repo, ref, release=None, why=None, field="ref"):
    """A pin when ref is a full commit SHA, else refused without repeating the value."""
    if not isinstance(ref, str) or not COMMIT_SHA.fullmatch(ref):
        return refused(source, kind, f"{field} must be a full commit SHA: 40 lowercase hexadecimal characters")
    return Declaration(source, kind, State.PIN, repo, ref, release, why)


def from_file(file, source, kind, decode):
    """Decode a readable input's declaration, pass through a file's refusal or unreadability, or omit an absent one."""
    if file.state is Presence.UNAVAILABLE:
        return Declaration(source, kind, State.UNAVAILABLE, why=file.why)
    if file.state is Presence.REFUSED:
        return refused(source, kind, file.why)
    return decode(file.value) if file.state is Presence.READ else None


PINS_SOURCE = "deployment repository pins.json"


def pins(name, entries):
    """The deployment repository's pins.json entry for name: a GitHub owner/repository (never a url), a commit and a
    release tag, kept as written for display only: nothing compares or fetches it. It must name its own remote."""
    source, kind = PINS_SOURCE, "deployment"
    if name not in entries:
        return None
    entry = entries[name]
    if not isinstance(entry, dict):
        return refused(source, kind, f"{name} is not a JSON object")
    release, repository = entry.get("release"), entry.get("repository")
    if "url" in entry:
        return refused(source, kind, "url is not read: name the GitHub owner/repository in repository")
    if repository is not None and not is_pins_repository(repository):
        return refused(source, kind, "repository must name a GitHub owner/repository")
    if release is not None and (not isinstance(release, str) or RELEASE.fullmatch(release) is None):
        return refused(source, kind, "release must be a tag name")
    repo = None if repository is None else f"{GITHUB}{repository}.git"
    commit = entry.get("commit")
    if commit is None:
        return Declaration(source, kind, State.UNRESOLVED, repo, why=UNKNOWN_PIN)
    return declaration(source, kind, repo, commit, release, field="commit")


def engineer(entry, builtin_remote):
    """The configured pin, refused locally rather than stopping the inventory. A repo alone is unresolved;
    a ref alone uses the built-in remote (not the ossOrigin override), if the component has one."""
    source, kind = "engineer.json", "engineer"
    if entry.why is not None:
        return refused(source, kind, entry.why)
    repo, ref = entry.spec.get("repo"), entry.spec.get("ref")
    if ref is None:
        return Declaration(source, kind, State.UNRESOLVED, repo, why=UNKNOWN_PIN) if repo else None
    if entry.spec.get("derivedFrom") == "subspace":
        return Declaration(source, kind, State.PIN, commit=ref, derived_from="subspace")
    return Declaration(source, kind, State.PIN, repo or builtin_remote, ref)


FleetDocument = namedtuple("FleetDocument", "sections context")


def decode_fleet(sections):
    """Decode the document and its shared context, raising Invalid if the installer would refuse it."""
    return FleetDocument(sections, fleet_context(sections))


def stargate_fleet(source, kind, fleet):
    """A fleet.json's stargate section, as the installer's stargate_config() reads it: a missing section is {}, and
    a missing ref and resolvedRef leave the chosen commit unknown. Keep an explicit repository as
    independent evidence even when its revision cannot be determined."""
    sections, _ = fleet
    try:
        section = sections.get("stargate", {})
        stargate = stargate_config(section, "Stargate source")
    except Invalid as error:
        return refused(source, kind, str(error))
    # A direct upgrade only rewrites the installed snapshot. The setup copy describes an automatic choice,
    # even when it still records the resolution of an earlier guided run.
    if kind == "setup" and "resolvedRef" in section and "ref" not in section:
        return Declaration(source, kind, State.UNPINNED, stargate["repo"], why=LATEST)
    if stargate["ref"] is None:
        if "repo" in section:
            return Declaration(source, kind, State.UNRESOLVED, stargate["repo"], why=BUILTIN)
        return Declaration(source, kind, State.UNAVAILABLE, why=f"{source} names no stargate ref: {BUILTIN}")
    return declaration(source, kind, stargate["repo"], stargate["ref"])


def irc_fleet(source, kind, fleet):
    """A fleet.json's irc section, checked by the installer's own irc_config() with the fleet's slug, officer names
    and API enrolment: remote IRC is not deployed here, and local IRC pins its compose ref. A missing repo does not
    distinguish guided setup's payload-built checkout from a direct installer checkout."""
    sections, context = fleet
    try:
        irc = sections["irc"]
        checked = irc_config(irc, context, check_files=False)
    except Invalid as error:
        return refused(source, kind, str(error))
    if checked["mode"] == "remote":
        return Declaration(source, kind, State.NOT_DEPLOYED)
    if checked["compose"].get("payloadDerived"):
        return Declaration(source, kind, State.PIN, commit=checked["compose"]["ref"], derived_from="subspace")
    # irc_config() fills in the default remote; one left out is recorded as none.
    repo = checked["compose"]["repo"] if "repo" in irc.get("compose", {}) else None
    return declaration(source, kind, repo, checked["compose"]["ref"], why=None if repo else AMBIGUOUS_IRC)


def stargate_answer(answers):
    """The setup answers' Stargate source, as guided setup reads it with no installed fleet.json to prefer and no
    override: select_stargate_source() on the object under stargate, or else on the older stargateRef alone. A ref
    left out, null or latest selects the latest release, which only the public repository has."""
    key, prior = answers_stargate_prior(answers)
    if key is None:
        return None
    source = f"setup answers {key}"
    try:
        selected = select_stargate_source(None, None, prior)
    except Invalid as error:
        return refused(source, "answers", str(error))
    if selected["ref"] is None:
        return Declaration(source, "answers", State.UNPINNED, selected["repo"], why=LATEST)
    return declaration(source, "answers", selected["repo"], selected["ref"])


IRC_ANSWER_SOURCE = "setup answers irc"


def irc_mode(answers):
    """The setup answers' IRC choice: local IRC is unpinned, as setup picks its ref; remote runs no local IRC."""
    if "irc" not in answers:
        return None
    mode = answers["irc"]
    if mode == "remote":
        return Declaration(IRC_ANSWER_SOURCE, "answers", State.NOT_DEPLOYED)
    if mode == "local":
        # No repository, as irc_fleet records a compose section without one: guided setup builds local IRC from the
        # payload it ships, which can be a private clone.
        return Declaration(IRC_ANSWER_SOURCE, "answers", State.UNPINNED, why=LOCAL_IRC)
    return refused(IRC_ANSWER_SOURCE, "answers", "irc must be local or remote")


# A setup answers decoder, and the source an unusable answers file is named as for it.
Answer = namedtuple("Answer", "source decode")
STARGATE_ANSWER = Answer("setup answers stargate", stargate_answer)
IRC_ANSWER = Answer(IRC_ANSWER_SOURCE, irc_mode)
