"""Reconcile one recovery question through the installation's enrolled Decisions client.

A submission reservation survives loss of the HTTP reply. A later pass may find
the proposal, but never repeats the send. No network I/O holds the SQLite writer.
The supervisor supplies its existing service client and trusted administrator
check. Nothing here enables the service or performs the recovery.
"""

from dataclasses import dataclass
import time

import engineer_decisions as api
from engineer_deploy_choices import Choice, answer_locked
import engineer_deploys as deploys
from engineer_plans import checked_name, digest, loaded


@dataclass(frozen=True)
class Proposal:
    choice: Choice
    scope: str
    body: dict

    @property
    def tag(self):
        return self.body["tags"][0]

    @property
    def options(self):
        return [option["id"] for option in self.body["choices"]["options"]]


def proposal(service, choice, question):
    if not service.recorder or not service.project_id:
        raise api.DecisionsUnavailable("No enrolled recorder")
    checked_name(question.installation)
    require(choice.key == question.key)
    body = api.decision_body(question, project_id=service.project_id.lower(), decided_on=service.today(),
                             agent=service.agent, assignee_id=service.assignee_id)
    identity = digest(["deploy-choice", question.installation, *choice.identity()])
    body["tags"] = ["engineer-deploy-" + identity[:24]]
    body["context"] += f"\nRecovery for deployment {choice.deploy}, attempt {choice.attempt}, target {choice.target}."
    scope = digest([service.client.base, service.recorder, {k: v for k, v in body.items() if k != "decidedOn"}])
    return Proposal(choice, scope, body)


def require(condition):
    if not condition:
        raise api.InvalidDecision("Deployment choice or proposal identity changed")


def binding(db, item):
    choice = item.choice
    row = db.execute("SELECT c.options, c.disposition, c.decision_id, p.scope, p.candidate, p.version "
                     "FROM deploy_decisions c LEFT JOIN deploy_proposals p USING (deploy,attempt,target_digest) "
                     "WHERE c.deploy=? AND c.attempt=? AND c.target_digest=? AND c.key=?", choice.identity()).fetchone()
    require(row and loaded(row[0]) == item.options and row[3] in (None, item.scope))
    require(choice.matches(deploys.one(db, "d.id=?", choice.deploy)))
    return row


def reserve(db, item, clock):
    """The last check before the client sends. An earlier sender may still commit."""
    with deploys.writing(db, clock, housekeeping=False):
        _, disposition, attached, scope, _, _ = binding(db, item)
        if scope or attached or disposition != "open":
            raise api.CreateUncertain("The proposal cannot be sent again")
        db.execute("INSERT INTO deploy_proposals (deploy,attempt,target_digest,scope) VALUES (?,?,?,?)",
                   (*item.choice.identity()[:3], item.scope))


def observe(db, item, candidate, clock):
    """Persist the highest observed version even if the detail subsequently fails validation."""
    with deploys.writing(db, clock, housekeeping=False):
        _, _, attached, scope, prior, version = binding(db, item)
        require(attached in (None, candidate.id) and prior in (None, candidate.id))
        require(candidate.version >= (version or 0))
        identity = item.choice.identity()[:3]
        if scope is None:
            db.execute("INSERT INTO deploy_proposals (deploy,attempt,target_digest,scope) VALUES (?,?,?,?)",
                       (*identity, item.scope))
        db.execute("UPDATE deploy_proposals SET candidate=?, version=? "
                   "WHERE deploy=? AND attempt=? AND target_digest=?", (candidate.id, candidate.version, *identity))


def reconcile(db, service, choice, question, *, administrator, clock=time.time):
    """Return the standing answer, or None while pending. Unavailable or invalid evidence never supplies an answer."""
    item = proposal(service, choice, question)
    _, disposition, attached, scope, prior, version = binding(db, item)
    if prior is None:
        if disposition != "open" and not scope:
            return None
        found = api.ensure(service.client, item, item.body, may_create=not scope,
                           before_send=lambda: reserve(db, item, clock))
        candidate = api.attached(found)
        observe(db, item, candidate, clock)
        prior, version = candidate.id, candidate.version
    require(attached in (None, prior))
    detail = service.client.get(prior)
    candidate = api.attached(detail)
    require(candidate.id == prior and candidate.version >= version)
    observe(db, item, candidate, clock)
    api.verified_proposal(detail, item.body, service.recorder)
    result = api.poll(Detail(detail), prior, item.options, version)
    by = None
    if isinstance(result, api.Answer):
        require(detail.get("madeByType") == "human")
        by = checked_name(detail.get("acceptedByUserId"))
        require(administrator(by) is True)
    with deploys.writing(db, clock, housekeeping=False) as journal:
        _, disposition, attached, _, recorded, floor = binding(db, item)
        require(recorded == prior and floor == candidate.version and attached in (None, prior))
        if attached is None:
            db.execute("UPDATE deploy_decisions SET decision_id=?, identifier=? WHERE deploy=? AND attempt=? "
                       "AND target_digest=? AND key=?", (prior, candidate.identifier, *choice.identity()))
            if disposition == "open":
                deploys.decision_pointer(journal, choice.deploy, {"key": choice.key, "identifier": candidate.identifier})
        if by is not None:
            return answer_locked(journal, choice, result.option, by, "subspace")
    return None


@dataclass(frozen=True)
class Detail:
    """Let poll validate the same response whose proposal fields were verified."""
    row: dict

    def get(self, _identity):
        return self.row
