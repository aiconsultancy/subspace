"""Ask a person to decide an update question through Subspace Decisions, with no local agent (SUB-174 design §6).

    question = Question(reason, installation, current, proposed, options, recommended, deferral, paths)
    body = decision_body(question, project_id=…, assignee_id=…, agent=(name, model), decided_on="YYYY-MM-DD")
    client = DecisionsClient(base_url, credential)
    decision = ensure(client, question, body, may_create=…)   found by its tag first, under the planner claim
    found = attached(decision)                    its checked ID, identifier and version, the floor for poll
    result = poll(client, found.id, question_record(question)["options"], found.version)
                                                  Pending, Answer or Closed: one typed result

The same question gets the same key, and its decision the tag engineer-<key>, which the client searches before it
creates. The planner runs one question per key at a time, under updates.lock and its plan claim. A create that fails
in any way, a lost response or a timeout, is reconciled by the same search before anything is sent again; and since a
timed-out create can still be committing on the server, the planner records it and only looks it up thereafter. An empty lookup does not prove a failed write.

poll reads only a well-formed decision: the one asked for, at a version no older than the last one read (the lookup's
included), with a status from STATUSES and only an offered option selected. Anything else raises InvalidDecision, which
is not a DecisionsUnavailable: it is never an answer, and never an outage either. The client always connects directly
to the configured origin, whatever *_proxy variables say, and never follows a redirect.

The planner keeps the plan's side in engineer_plans (ask, attach, answer) and records question_record(question) as the
result of the decide:<key> step before any remote call, from which a local answer (engineer_requests) checks its
option. credential is a callable that returns a bearer token, and NO_CREDENTIAL, the default, reads nothing and makes
every call unavailable. Standard library only."""

from dataclasses import dataclass
import hashlib
from http.client import HTTPConnection, HTTPException, HTTPSConnection
import ipaddress
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPHandler, HTTPSHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener

from engineer_update_policy import Reason

TAG_PREFIX = "engineer-"
KEY = re.compile(r"[0-9a-f]{24}")
TAG = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")  # Decisions tags are lowercase hyphen slugs of at most 40 characters.
OPTION_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
OPTION_LIMITS = (2, 10)
TITLE_LIMIT, LABEL_LIMIT, DESCRIPTION_LIMIT = 200, 160, 400
SEARCH_PAGES = 5
# Every status the Decisions API gives a decision; proposed is the only open one.
STATUSES = frozenset({"proposed", "accepted", "rejected", "superseded", "withdrawn"})
TIMEOUT = 10
class DecisionsUnavailable(Exception):
    """The Decisions API cannot be used now: no identity, no connection, or an answer it should not give. The plan
    keeps what it has prepared and tries again on a later run."""


class InvalidDecision(Exception):
    """The API returned a decision the Engineer cannot read as its own question's: never taken as an answer, and not
    an outage. The planner keeps polling, on a slower schedule, until the decision reads as its own again or a person
    answers it locally."""


class DecisionMissing(DecisionsUnavailable):
    """The configured service has no visible record at this ID."""


class ProposalRefused(DecisionsUnavailable):
    """The API definitively refused a proposal without committing it."""

    def __init__(self, status, problem):
        super().__init__(f"Decisions API answered {status}")
        self.status, self.problem = status, problem


class CreateUncertain(DecisionsUnavailable):
    """A create may still be committing on the server: the search found nothing yet, and no other create is sent."""


def NO_CREDENTIAL():
    raise DecisionsUnavailable("The Engineer has no Subspace API identity for Decisions")


@dataclass(frozen=True)
class Option:
    id: str
    label: str
    evidence: str  # what the option's tests showed, from its plan step result

    def __post_init__(self):
        if not OPTION_ID.fullmatch(self.id) or not 0 < len(self.label) <= LABEL_LIMIT:
            raise ValueError("Invalid decision option")
        if not 0 < len(self.evidence) <= DESCRIPTION_LIMIT:
            raise ValueError("Option evidence must be one short description")


@dataclass(frozen=True)
class Question:
    """One question, as SUB-DOC-8 §4 asks it: the current behaviour, the proposed difference, the installation it
    affects, the tested options, a recommendation and what deferring means. The service keeps running meanwhile."""
    reason: Reason
    installation: str
    current: str
    proposed: str
    options: tuple
    recommended: str
    deferral: str
    paths: tuple  # the settings it affects, each a tuple of keys
    tested_pair: bool = False  # Production proved both options. Omit the false default when serialising old digests.

    def __post_init__(self):
        ids = [option.id for option in self.options]
        if not OPTION_LIMITS[0] <= len(ids) <= OPTION_LIMITS[1] or len(set(ids)) != len(ids):
            raise ValueError("A decision needs two to ten distinct options")
        if self.recommended not in ids:
            raise ValueError("The recommendation must be one of the options")
        if self.tested_pair and (self.reason is not Reason.BEHAVIOUR_CHOICE or set(ids) != {"prepare", "keep"}):
            raise ValueError("A tested pair needs the production prepare/keep choices")

    @property
    def key(self):
        """Reuse only the same installation, proposed change and choices, independent of display order."""
        identity = [self.installation, Reason(self.reason).value, self.current, self.proposed,
                    sorted(map(list, self.paths)), sorted((o.id, o.label) for o in self.options)]
        return hashlib.sha256(json.dumps(identity).encode()).hexdigest()[:24]

    @property
    def tag(self):
        return tag(self.key)


def tag(key):
    if not KEY.fullmatch(key) or not TAG.fullmatch(TAG_PREFIX + key):
        raise ValueError("Invalid decision key")
    return TAG_PREFIX + key


def decide_step(key):
    """The plan step that waits for the question's answer."""
    tag(key)  # A valid key only.
    return f"decide:{key}"


def question_record(question):
    """The decide step's result: what a later run and a local answer need, without the question's text."""
    return {"tag": question.tag, "options": [option.id for option in question.options],
            "recommended": question.recommended}


def recorded_options(step):
    """The option IDs a decide step's result offers, or () if it holds none."""
    options = (step.result or {}).get("options") if step else None
    return tuple(option for option in options if isinstance(option, str)) if isinstance(options, list) else ()


def decision_body(question, *, project_id, decided_on, agent, assignee_id=None):
    """Propose a Decision as the enrolled service agent (agent: its name and model), without captain-only chat
    settings. Without assignee_id, enrolment's assignee applies."""
    if len({option.label for option in question.options}) != len(question.options):
        raise InvalidDecision("A proposal needs distinct labels")
    title = f"Update for {question.installation}: choose how to proceed"
    if len(title) > TITLE_LIMIT:
        title = title[:TITLE_LIMIT - 1] + "…"
    tested = "\n".join(f"- {option.label}: {option.evidence}" for option in question.options)
    return {
        "projectId": project_id, "title": title, "decidedOn": decided_on,
        **({"assigneeId": assignee_id} if assignee_id is not None else {}),
        "decision": f"{question.proposed}\n\nRecommended: {question.recommended}.",
        "context": f"Installation: {question.installation}\nCurrent behaviour: {question.current}\n\n"
                   f"Tested options:\n{tested}",
        "implications": f"If deferred: {question.deferral}",
        "choices": {"options": [{"id": option.id, "label": option.label, "description": option.evidence}
                                for option in question.options],
                    "recommendedOptionId": question.recommended},
        "tags": [question.tag], "status": "proposed",
        "madeByType": "agent", "madeByAgentName": agent[0], "madeByAgentRank": "crew",
        "madeByAgentModel": agent[1],
    }


def checked_base(url):
    """The API origin: HTTPS, or HTTP to a loopback address only."""
    parts = urlsplit(url)
    loopback = False
    try:
        loopback = ipaddress.ip_address(parts.hostname or "").is_loopback
    except ValueError:
        pass
    if (not parts.hostname or parts.username is not None or parts.query or parts.fragment
            or parts.path not in ("", "/") or not (parts.scheme == "https" or parts.scheme == "http" and loopback)):
        raise ValueError("The Decisions API needs an HTTPS origin")
    host = parts.hostname.rstrip(".").encode("idna").decode("ascii").lower()
    if not host:
        raise ValueError("The Decisions API needs a host")
    if ":" in host:
        host = f"[{ipaddress.IPv6Address(host)}]"
    port = parts.port
    suffix = "" if port is None or port == (443 if parts.scheme == "https" else 80) else f":{port}"
    return f"{parts.scheme}://{host}{suffix}"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class ReservationFailed(Exception):
    """Carry a local callback error across urllib's network error conversion."""


class ReserveOnConnect:
    """A failed DNS lookup, connection or TLS handshake cannot have sent a proposal."""
    def connect(self):
        super().connect()
        if self.reserve:
            try:
                self.reserve()
            except (OSError, ValueError, HTTPException) as error:
                raise ReservationFailed() from error


class DirectHTTP(ReserveOnConnect, HTTPConnection):
    pass


class DirectHTTPS(ReserveOnConnect, HTTPSConnection):
    pass


class DirectHandler(HTTPHandler, HTTPSHandler):
    def do_open(self, _connection, request, **kwargs):
        def connection(host, **options):
            transport = DirectHTTPS if request.type == "https" else DirectHTTP
            client = transport(host, **options)
            client.reserve = request.reserve
            return client

        return super().do_open(connection, request, **kwargs)


class DecisionsClient:
    """The few Decisions API calls the Engineer makes, each signed with the credential's bearer token."""

    def __init__(self, base_url, credential=NO_CREDENTIAL, timeout=TIMEOUT):
        # ProxyHandler({}) replaces urllib's default, which reads *_proxy from the environment: the bearer token goes
        # to the configured origin, loopback included, and nowhere else.
        self.open = build_opener(ProxyHandler({}), NoRedirect()).open
        self.base, self.credential, self.timeout = checked_base(base_url), credential, timeout

    def call(self, method, path, body=None, *, before_send=None):
        request = Request(self.base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                          headers={"Accept": "application/json", "Content-Type": "application/json",
                                   "Authorization": f"Bearer {self.credential()}"})
        send = self.open
        if before_send is not None:
            request.reserve = before_send
            send = build_opener(ProxyHandler({}), NoRedirect(), DirectHandler()).open
        try:
            with send(request, timeout=self.timeout) as response:
                raw = response.read(4 * 1024 * 1024 + 1)
                if len(raw) > 4 * 1024 * 1024:
                    raise DecisionsUnavailable("Decisions API response too large")
                result = json.loads(raw)
                if not isinstance(result, dict):
                    raise DecisionsUnavailable("Expected a Decisions API object")
                return result
        except ReservationFailed as error:
            raise error.__cause__ from None
        except HTTPError as error:
            with error:
                if method == "GET" and error.code == 404:
                    raise DecisionMissing("Decisions API answered 404") from None
                if method == "POST" and error.code in (400, 401, 403, 404, 405, 409, 413, 415, 422):
                    kind = error.headers.get("Subspace-Problem-Type") if error.headers else None
                    raise ProposalRefused(error.code, kind) from None
            # Only the status: a problem body can quote what was sent.
            raise DecisionsUnavailable(f"Decisions API answered {error.code}") from None
        except (HTTPException, URLError, OSError, ValueError) as error:
            raise DecisionsUnavailable(f"Decisions API unreachable ({type(error).__name__})") from None

    def find(self, project_id, decision_tag):
        """The project's decision tagged decision_tag, or None."""
        return next(self.matches(project_id, decision_tag), None)

    def matches(self, project_id, decision_tag):
        """Yield matches across bounded pages. Tags are not unique."""
        cursor = None
        for _ in range(SEARCH_PAGES):
            query = {"project": project_id, "tag": decision_tag, **({"cursor": cursor} if cursor else {})}
            page = self.call("GET", "/api/v1/decisions?" + urlencode(query))
            items = page.get("items")
            if not isinstance(items, list):
                raise DecisionsUnavailable("Expected a decision list")
            for item in items:
                if not isinstance(item, dict) or not isinstance(item.get("tags"), list):
                    raise DecisionsUnavailable("Expected a tagged decision")
                if decision_tag in item["tags"]:
                    yield item
            cursor = page.get("nextCursor")
            if not cursor:
                return None
        raise DecisionsUnavailable("Too many decisions to search")

    def create(self, body, *, before_send=None):
        return self.call("POST", "/api/v1/decisions", body, before_send=before_send)

    def get(self, decision_id):
        return self.call("GET", f"/api/v1/decisions/{quote(decision_id, safe='')}")


def ensure(client, question, body, *, may_create=True, before_send=None):
    """The question's decision: found by its tag, or created once. The caller holds the question's key alone (the
    planner's claim under updates.lock). Without may_create, a decision not found raises CreateUncertain: an earlier
    create may still be committing. When a create fails in any way, after the API may have committed it, the same
    search reconciles it before anything is sent again: found, it is the decision; not found, the failure is raised. A
    create is never repeated in the same call."""
    if body.get("tags") != [question.tag]:
        raise ValueError("The body must carry only the question's tag")
    found = client.find(body["projectId"], question.tag)
    if found is not None:
        return found
    if not may_create:
        raise CreateUncertain("An earlier proposal may still be committing; it is looked up again")
    try:
        created = client.create(body, before_send=before_send)
        try:
            attached(created)
        except InvalidDecision as error:
            raise CreateUncertain("The proposal response has no usable identity or version") from error
        return created
    except ProposalRefused:
        raise
    except DecisionsUnavailable:
        found = client.find(body["projectId"], question.tag)
        if found is not None:
            return found
        raise


NAME = re.compile(r"[\x21-\x7e]{1,100}")  # printable ASCII without spaces, as plan names allow


@dataclass(frozen=True)
class Attached:
    id: str
    identifier: str | None
    version: int


def recover_candidate(client, project_id, question, history):
    """Prefer a verified attachment, then a fresh tag match. Keep the saved ID if search missed it."""
    floors = {row["decision"]: row["version"] for row in history if row["decision"]}
    if not floors:
        return None
    verified = next((row["decision"] for row in history if row["verified"]), None)
    if verified:
        return Attached(verified, None, floors[verified])
    match = client.find(project_id, question.tag)
    if match is None:
        identity = next(iter(floors))
        return Attached(identity, None, floors[identity])
    candidate = attached(match)
    return Attached(candidate.id, candidate.identifier, max(candidate.version, floors.get(candidate.id, 1)))


def attached(decision):
    """The found or created decision's ID, identifier and version, checked before any of them is stored: an ID or a
    version the Engineer can't use raises InvalidDecision, and an identifier it can't record is left out."""
    decision_id, identifier, version = decision.get("id"), decision.get("identifier"), decision.get("version")
    if not isinstance(decision_id, str) or not NAME.fullmatch(decision_id):
        raise InvalidDecision("The Decisions API returned a decision without a usable ID")
    if type(version) is not int or version < 1:
        raise InvalidDecision("The Decisions API returned a decision without a usable version")
    usable = isinstance(identifier, str) and bool(NAME.fullmatch(identifier))
    return Attached(decision_id, identifier if usable else None, version)


@dataclass(frozen=True)
class Pending:
    version: int  # the version read, which a later poll may not go back from


@dataclass(frozen=True)
class Answer:
    option: str  # one of the offered options
    version: int


@dataclass(frozen=True)
class Closed:
    status: str  # rejected, withdrawn or superseded: no remote answer
    version: int


def verify_answer_maker(decision, recorder):
    """The API attributes an option to its answering member. Only that member's acceptance counts."""
    person = decision.get("madeByUserId")
    if not recorder or not isinstance(person, str) or not person or person == recorder:
        raise InvalidDecision("Missing or conflicting recorder and answer maker")
    if any(decision.get(key) is not None for key in ("madeByAgentRank", "madeByAgentName", "madeByAgentModel")):
        raise InvalidDecision("The answer has conflicting maker fields")
    if decision.get("status") in ("withdrawn", "rejected", "superseded"):
        return  # poll reports Closed, never an answer.
    if decision.get("status") != "accepted" or not decision.get("selectedOptionId") or person != decision.get("acceptedByUserId"):
        raise InvalidDecision("The answer maker did not accept the selected option")


def verified_proposal(decision, expected, recorder):
    """Check the detailed response, not the summary returned by the tag search."""
    if recorder is not None and decision.get("recordedByUserId") != recorder:
        raise InvalidDecision("The proposal does not belong to the enrolled recorder")
    keys = ("projectId", "title", "decision", "context", "implications", "choices", "tags")
    if any(decision.get(key) != expected[key] for key in keys):
        raise InvalidDecision("The proposal or tested options no longer match the question")
    if decision.get("madeByType") == "human":
        verify_answer_maker(decision, recorder)
        return
    name = decision.get("madeByAgentName")
    if (not isinstance(name, str) or name.lower() != expected["madeByAgentName"].lower()
            or any(decision.get(key) != expected[key] for key in ("madeByType", "madeByAgentRank", "madeByAgentModel"))):
        raise InvalidDecision("The proposal maker no longer matches the Engineer")


def poll(client, decision_id, options, seen_version, *, observe=None):
    """The decision as one result: Pending while it is proposed, Answer once it is accepted with one of options,
    Closed once it is rejected, withdrawn or superseded. InvalidDecision for anything else: another decision's ID, a
    version that is not an integer or is older than seen_version, a status that is not one of STATUSES, a selected
    option that was not offered, or an accepted decision without one."""
    return read_detail(client.get(decision_id), decision_id, options, seen_version, observe)


def read_detail(decision, decision_id, options, seen_version, observe=None):
    status, selected, version = decision.get("status"), decision.get("selectedOptionId"), decision.get("version")
    if decision.get("id") != decision_id:
        raise InvalidDecision("The Decisions API returned another decision")
    if type(version) is not int or version < 1 or version < seen_version:
        raise InvalidDecision("The decision's version is not a later one")
    if observe is not None:
        observe(decision)
    if not isinstance(status, str) or status not in STATUSES:
        raise InvalidDecision("The decision has a status the Engineer does not know")
    if selected is not None and selected not in options:
        raise InvalidDecision("The decision has an answer the Engineer did not offer")
    if status == "proposed":
        return Pending(version)
    if status == "accepted":
        if selected is None:
            raise InvalidDecision("The decision was accepted without an offered answer")
        return Answer(selected, version)
    return Closed(status, version)
