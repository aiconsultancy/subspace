"""Reconcile one recovery question through the installation's enrolled Decisions client.

A submission reservation survives loss of the HTTP reply. A later pass may find
the proposal, but never repeats the send. No network I/O holds the SQLite writer.
The supervisor supplies its existing service client and trusted administrator
check. Nothing here enables the service or performs the recovery.
"""

from dataclasses import dataclass, replace
import secrets
import time

import engineer_decisions as api
from engineer_deploy_choices import Choice, answer_locked, current_answer
import engineer_deploys as deploys
from engineer_plans import checked_name, digest, encoded, loaded


@dataclass(frozen=True)
class Proposal:
    choice: Choice
    scope: str
    body: dict

    tag: str

    @property
    def options(self):
        return [option["id"] for option in self.body["choices"]["options"]]


def correlation(db, choice, clock):
    """Allocate once before discovery, including for offers made before remote support."""
    identity = choice.identity()[:3]
    with deploys.writing(db, clock, housekeeping=False):
        if not choice.matches(deploys.one(db, "d.id=?", choice.deploy)):
            raise Stale("Deployment attempt changed")
        require(db.execute("SELECT 1 FROM deploy_decisions WHERE deploy=? AND attempt=? AND target_digest=? "
                           "AND key=?", choice.identity()).fetchone())
        db.execute("INSERT INTO deploy_proposals (deploy,attempt,target_digest,nonce) VALUES (?,?,?,?) "
                   "ON CONFLICT DO NOTHING", (*identity, secrets.token_hex(16)))
        return db.execute("SELECT nonce,scope,contract FROM deploy_proposals WHERE deploy=? AND attempt=? "
                          "AND target_digest=?", identity).fetchone()


def proposal(db, service, choice, question, clock=time.time):
    if not service.recorder or not service.project_id:
        raise api.DecisionsUnavailable("No enrolled recorder")
    checked_name(question.installation)
    require(choice.key == question.key)
    nonce, prior, contract = correlation(db, choice, clock)
    scope = digest([nonce, service.client.base, service.recorder, service.project_id.lower()])
    require(prior in (None, scope))
    identity = digest(["deploy-choice", nonce, question.installation, *choice.identity()])
    tag = "engineer-deploy-" + identity[:24]
    if contract:
        body = loaded(contract)
        require(body["tags"] == [tag])
        return Proposal(choice, scope, body, tag)
    question = replace(question, options=tuple(sorted(question.options, key=lambda option: option.id)))
    body = api.decision_body(question, project_id=service.project_id.lower(), decided_on=service.today(),
                             agent=service.agent, assignee_id=service.assignee_id)
    body["tags"] = [tag]
    body["context"] += f"\nRecovery for deployment {choice.deploy}, attempt {choice.attempt}, target {choice.target}."
    return Proposal(choice, scope, body, tag)


def require(condition):
    if not condition:
        raise api.InvalidDecision("Deployment choice or proposal identity changed")


@dataclass(frozen=True)
class Binding:
    disposition: str
    attached: str | None
    reserved: bool
    identifier: str | None
    answer: str | None
    candidate: str | None


class Stale(api.InvalidDecision):
    """Stop reconciling this attempt."""


def binding(db, item):
    choice = item.choice
    row = db.execute("SELECT c.options, c.disposition, c.decision_id, p.reserved, c.identifier, c.answer, p.candidate, p.scope, p.contract "
                     "FROM deploy_decisions c LEFT JOIN deploy_proposals p USING (deploy,attempt,target_digest) "
                     "WHERE c.deploy=? AND c.attempt=? AND c.target_digest=? AND c.key=?", choice.identity()).fetchone()
    require(row)
    if row[1] == "stale" or not choice.matches(deploys.one(db, "d.id=?", choice.deploy)):
        raise Stale("Deployment attempt changed")
    require(sorted(loaded(row[0])) == sorted(item.options) and row[7] in (None, item.scope))
    require(row[8] is None or loaded(row[8]) == item.body)
    return Binding(*row[1:7])


def bind_scope(db, item, *, reserved):
    db.execute("UPDATE deploy_proposals SET scope=?, contract=?, reserved=? WHERE deploy=? AND attempt=? "
               "AND target_digest=?", (item.scope, encoded(item.body), reserved, *item.choice.identity()[:3]))


def reserve(db, item, clock):
    """The last check before the client sends. An earlier sender may still commit."""
    with deploys.writing(db, clock, housekeeping=False):
        state = binding(db, item)
        if state.reserved or state.attached or state.disposition != "open" or state.candidate:
            raise api.CreateUncertain("The proposal cannot be sent again")
        bind_scope(db, item, reserved=True)


def submit(db, service, item, clock):
    """The unique tag has never left this journal until the first reserved POST."""
    reserved = False

    def before_send():
        nonlocal reserved
        reserve(db, item, clock)
        reserved = True

    try:
        found = service.client.create(item.body, before_send=before_send)
    except api.ProposalRefused:
        if reserved:
            with deploys.writing(db, clock, housekeeping=False):
                db.execute("UPDATE deploy_proposals SET reserved=0,scope=NULL,contract=NULL WHERE candidate IS NULL "
                           "AND deploy=? AND attempt=? AND target_digest=? "
                           "AND scope=? AND NOT EXISTS (SELECT 1 FROM deploy_decisions WHERE deploy=? "
                           "AND attempt=? AND target_digest=? AND decision_id IS NOT NULL)",
                           (*item.choice.identity()[:3], item.scope, *item.choice.identity()[:3]))
        raise
    candidate = api.attached(found)
    observe(db, item, candidate, clock)
    return candidate.id


def floor(db, item, identity):
    row = db.execute("SELECT version FROM deploy_candidates WHERE deploy=? AND attempt=? AND target_digest=? "
                     "AND scope=? AND candidate=?", (*item.choice.identity()[:3], item.scope, identity)).fetchone()
    return row[0] if row else 0


def observe(db, item, candidate, clock):
    """Retain a floor per candidate. An unverified record cannot claim the attachment."""
    require(candidate.version < 2**63)
    with deploys.writing(db, clock, housekeeping=False):
        state = binding(db, item)
        require(state.attached in (None, candidate.id))
        bind_scope(db, item, reserved=state.reserved)
        db.execute("UPDATE deploy_proposals SET candidate=? WHERE deploy=? AND attempt=? AND target_digest=?",
                   (candidate.id, *item.choice.identity()[:3]))
        db.execute("INSERT INTO deploy_candidates (deploy,attempt,target_digest,scope,candidate,version) "
                   "VALUES (?,?,?,?,?,?) ON CONFLICT (deploy,attempt,target_digest,scope,candidate) "
                   "DO UPDATE SET version=max(version,excluded.version)",
                   (*item.choice.identity()[:3], item.scope, candidate.id, candidate.version))


def verified(db, service, item, state, clock):
    def read(identity):
        detail = service.client.get(identity)
        result = api.read_detail(detail, identity, item.options, floor(db, item, identity),
                                 lambda row: observe(db, item, api.attached(row), clock))
        api.verified_proposal(detail, item.body, service.recorder)
        return detail, result

    if state.attached:
        return read(state.attached)
    if not state.reserved:
        return read(submit(db, service, item, clock))
    failure = api.CreateUncertain("The proposal is not yet visible")
    if state.candidate:
        try:
            return read(state.candidate)
        except (api.InvalidDecision, api.DecisionMissing) as error:
            failure = error
    for hit in service.client.matches(item.body["projectId"], item.tag):
        try:
            candidate = api.attached(hit)
            observe(db, item, candidate, clock)
            return read(candidate.id)
        except (api.InvalidDecision, api.DecisionMissing) as error:
            failure = error
    raise failure


def reconcile(db, service, choice, question, *, administrator, clock=time.time):
    """Recovery never waits for a remote response if a local answer stands."""
    answer = current_answer(db, choice)
    if answer is not None:
        return answer
    try:
        return sync(db, service, choice, question, administrator=administrator, clock=clock)
    except (api.DecisionsUnavailable, api.InvalidDecision):
        answer = current_answer(db, choice)
        if answer is not None:
            return answer
        raise


def sync(db, service, choice, question, *, administrator, clock=time.time):
    """Independent conflict reconciliation. Stale ends polling for this attempt."""
    item = proposal(db, service, choice, question, clock)
    state = binding(db, item)
    if state.answer and not state.reserved and not state.attached:
        return state.answer
    detail, result = verified(db, service, item, state, clock)
    candidate = api.attached(detail)
    identity = candidate.id
    by = None
    if isinstance(result, api.Answer):
        require(detail.get("madeByType") == "human")
        try:
            by = checked_name(detail.get("acceptedByUserId"))
        except ValueError as error:
            raise api.InvalidDecision("Invalid recovery answer maker") from error
        require(administrator(by) is True)
    with deploys.writing(db, clock, housekeeping=False) as journal:
        state = binding(db, item)
        require(state.attached in (None, identity) and floor(db, item, identity) == candidate.version)
        bind_scope(db, item, reserved=False)
        if isinstance(result, api.Closed):
            db.execute("UPDATE deploy_decisions SET decision_id=?, identifier=NULL WHERE deploy=? AND attempt=? "
                       "AND target_digest=? AND key=?", (identity, *choice.identity()))
            if state.disposition == "open" and state.identifier:
                deploys.decision_pointer(journal, choice.deploy, {"key": choice.key, "identifier": None})
        elif not state.attached or (not state.identifier and candidate.identifier):
            db.execute("UPDATE deploy_decisions SET decision_id=?, identifier=? WHERE deploy=? AND attempt=? "
                       "AND target_digest=? AND key=?", (identity, candidate.identifier, *choice.identity()))
            if state.disposition == "open" and candidate.identifier:
                deploys.decision_pointer(journal, choice.deploy, {"key": choice.key, "identifier": candidate.identifier})
        if by is not None:
            return answer_locked(journal, choice, result.option, by, "subspace")
        return state.answer or result
