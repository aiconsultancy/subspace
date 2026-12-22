"""Ask a person to decide an update question through Subspace Decisions, with no local agent (SUB-174 design §6).

    question = Question(reason, installation, current, proposed, options, recommended, deferral, paths)
    body = decision_body(question, project_id=…, assignee_id=…, agent=(name, model), decided_on="YYYY-MM-DD")
    client = DecisionsClient(base_url, credential)
    decision = ensure(client, question, body)     found by its tag first, under the planner claim
    answer = poll(client, decision["id"], question_record(question)["options"])         None while the question is open

The same question gets the same key, and its decision the tag engineer-<key>, which the client searches before it
creates: a create whose response was lost is found again, never repeated. The planner keeps the plan's side in
engineer_plans (ask, attach, answer) and records question_record(question) as the result of the decide:<key> step,
from which a local answer (engineer_requests) checks its option. The Engineer has no Subspace API identity yet
(design Q2): credential is a callable that returns a bearer token, and NO_CREDENTIAL, the default, reads nothing and
makes every call unavailable. Standard library only."""

from dataclasses import dataclass
import hashlib
from http.client import HTTPException
import ipaddress
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from engineer_update_policy import Reason

TAG_PREFIX = "engineer-"
KEY = re.compile(r"[0-9a-f]{24}")
TAG = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")  # Decisions tags are lowercase hyphen slugs of at most 40 characters.
OPTION_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
OPTION_LIMITS = (2, 10)
TITLE_LIMIT, LABEL_LIMIT, DESCRIPTION_LIMIT = 200, 160, 400
ANSWER_WINDOW_MINUTES = 60  # the longest chat answer window the API accepts
SEARCH_PAGES = 5
TIMEOUT = 10


class DecisionsUnavailable(Exception):
    """The Decisions API cannot be used now: no identity, no connection, or an answer it should not give. The plan
    keeps what it has prepared and tries again on a later run."""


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


def decision_body(question, *, project_id, assignee_id, agent, decided_on):
    """POST /api/v1/decisions's body for question, assigned to the installation's admin, answerable over chat."""
    name, model = agent
    title = f"Update for {question.installation}: choose how to proceed"
    if len(title) > TITLE_LIMIT:
        title = title[:TITLE_LIMIT - 1] + "…"
    tested = "\n".join(f"- {option.label}: {option.evidence}" for option in question.options)
    return {
        "projectId": project_id, "assigneeId": assignee_id, "title": title, "decidedOn": decided_on,
        "decision": f"{question.proposed}\n\nRecommended: {question.recommended}.",
        "context": f"Installation: {question.installation}\nCurrent behaviour: {question.current}\n\n"
                   f"Tested options:\n{tested}",
        "implications": f"If deferred: {question.deferral}",
        "choices": {"options": [{"id": option.id, "label": option.label, "description": option.evidence}
                                for option in question.options],
                    "recommendedOptionId": question.recommended},
        "tags": [question.tag], "status": "proposed", "madeByType": "agent", "madeByAgentName": name,
        "madeByAgentModel": model, "chatAnswerWindowMinutes": ANSWER_WINDOW_MINUTES,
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
    return url.rstrip("/")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class DecisionsClient:
    """The few Decisions API calls the Engineer makes, each signed with the credential's bearer token."""

    def __init__(self, base_url, credential=NO_CREDENTIAL, timeout=TIMEOUT):
        self.open = build_opener(NoRedirect()).open
        self.base, self.credential, self.timeout = checked_base(base_url), credential, timeout

    def call(self, method, path, body=None):
        request = Request(self.base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                          headers={"Accept": "application/json", "Content-Type": "application/json",
                                   "Authorization": f"Bearer {self.credential()}"})
        try:
            with self.open(request, timeout=self.timeout) as response:
                raw = response.read(4 * 1024 * 1024 + 1)
                if len(raw) > 4 * 1024 * 1024:
                    raise DecisionsUnavailable("Decisions API response too large")
                result = json.loads(raw)
                if not isinstance(result, dict):
                    raise DecisionsUnavailable("Expected a Decisions API object")
                return result
        except HTTPError as error:
            error.close()
            # Only the status: a problem body can quote what was sent.
            raise DecisionsUnavailable(f"Decisions API answered {error.code}") from None
        except (HTTPException, URLError, OSError, ValueError) as error:
            raise DecisionsUnavailable(f"Decisions API unreachable ({type(error).__name__})") from None

    def find(self, project_id, decision_tag):
        """The project's decision tagged decision_tag, or None."""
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
                    return item
            cursor = page.get("nextCursor")
            if not cursor:
                return None
        raise DecisionsUnavailable("Too many decisions to search")

    def create(self, body):
        return self.call("POST", "/api/v1/decisions", body)

    def get(self, decision_id):
        return self.call("GET", f"/api/v1/decisions/{quote(decision_id, safe='')}")


def ensure(client, question, body):
    """The question's decision: found by its tag, or created once. A create whose response is lost raises; the next
    run finds it."""
    if body.get("tags") != [question.tag]:
        raise ValueError("The body must carry only the question's tag")
    return client.find(body["projectId"], question.tag) or client.create(body)


@dataclass(frozen=True)
class Answer:
    option: str | None  # None when the decision was rejected rather than answered
    version: int


def poll(client, decision_id, options):
    """The decision's Answer once it is accepted with one of options or rejected; None while it is open."""
    decision = client.get(decision_id)
    status, selected, version = decision.get("status"), decision.get("selectedOptionId"), decision.get("version")
    if status == "accepted" and selected in options:
        return Answer(selected, version)
    if status == "rejected":
        return Answer(None, version)
    if status in ("proposed", None) or (status == "accepted" and selected is None):
        return None
    raise DecisionsUnavailable("The decision has an answer the Engineer did not offer")
