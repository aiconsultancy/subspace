"""Bind a single fresh check settlement to the admitted fleet deployment."""

from engineer_deploy_check import Outcome, settle_collected
from engineer_deploy_proof_reader import Check, Deploy, Refusal, read
from engineer_deploy_scope_verify import (Gathered, InstalledDeployment, Reason, Request, canonical_digest,
                                          prove, validate)
import engineer_installed_pins as installed


def settle_and_prove(db, *, deploy, held, config, request, expected, collect, drift, max_age, clock):
    """Under the installation lock, settle and re-read once. A loser or restart needs a new request.

    collect must gather fresh evidence for this request. The receipt is sampled before those probes,
    independently of the survey. Neither a matching stored result nor a remote head replaces this batch.
    """
    validate(held, config, request, expected, drift, max_age, int(clock()))
    before = read(db, deploy=deploy, plan=held.plan, check=request.check)
    if type(before) is Refusal:
        return Outcome.UNAVAILABLE, Reason.UNREADABLE
    if type(before.deploy) is not Deploy or canonical_digest(before.deploy.target) != held.digest:
        return Outcome.INVALID, Reason.RECEIPT
    if "deployment" in before.deploy.target and not config.get("deploymentRepositoryUrl"):
        return Outcome.INVALID, Reason.SCOPE
    receipt = None

    def batch():
        nonlocal receipt
        if "deployment" in before.deploy.target:
            at = int(clock())
            receipt = (at, installed.capture())
        return collect()

    outcome, won = settle_collected(db, request.check, batch, expected=expected, clock=clock,
                                     identity=(request.run, request.requested))
    if won is None:
        return outcome, None
    if Request(won.check, won.run, won.requested) != request:
        return outcome, Reason.REQUEST
    snapshot = read(db, deploy=deploy, plan=held.plan, check=request.check)
    if type(snapshot) is Refusal:
        return outcome, Reason.UNREADABLE
    row = snapshot.check
    if type(row) is not Check or row.verification != won.verification:
        return outcome, Reason.INVALID
    sample = None
    if receipt and receipt[1]:
        at, local = receipt
        sample = InstalledDeployment(request, local.repository, local.commit, at, local.components)
    gathered = Gathered(request, won.samples["checks"], won.samples["pins"], sample)
    result = prove(snapshot=snapshot, held=held, config=config, request=request, expected=expected,
                   gathered=gathered, drift=drift, max_age=max_age, now=int(clock()))
    return outcome, result
