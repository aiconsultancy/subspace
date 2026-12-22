"""One local recovery choice per deployment attempt, independent of the READY plan."""

from dataclasses import dataclass
import re
import time

from engineer_decisions import KEY, OPTION_ID
import engineer_deploys as deploys
from engineer_model import printable, valid_request_number
from engineer_plans import checked_name, digest, encoded, loaded


@dataclass(frozen=True)
class Choice:
    deploy: int
    attempt: int
    target: str
    key: str

    def __post_init__(self):
        if not (valid_request_number(self.deploy) and valid_request_number(self.attempt)
                and isinstance(self.target, str) and re.fullmatch("[0-9a-f]{64}", self.target)
                and isinstance(self.key, str) and KEY.fullmatch(self.key)):
            raise ValueError("Invalid deploy decision selector")

    def matches(self, row):
        return (row and row["state"] in ("failed", "restored") and row["attempts"] == self.attempt
                and digest(row["target"]) == self.target)

    def identity(self):
        return self.deploy, self.attempt, self.target, self.key

    def report(self, options):
        return (f"deploy {self.deploy} attempt {self.attempt} target {self.target} "
                f"answer key {self.key} options {', '.join(options)}")


def settle(db, choice, options, *, expected, state, failure=None, clock=time.time):
    """The executor's terminal move and recovery offer are a single journal write."""
    state = deploys.S(state)
    if state not in (deploys.S.FAILED, deploys.S.RESTORED):
        raise deploys.DeployRefused("Only failed or restored deployments can ask a recovery question")
    with deploys.writing(db, clock) as journal:
        row = deploys.one(db, "d.id=?", choice.deploy)
        if not row or row["state"] != deploys.S(expected).value:
            raise deploys.DeployRefused("Deployment moved before settlement")
        fields = {} if failure is None else {"failure": deploys.Failure(failure).value}
        run = deploys.move(journal, row, state, deploys.STEP, **fields)
        if not offer_locked(journal, choice, options):
            raise deploys.DeployRefused("Recovery choice does not match the ending attempt")
        return run


def offer(db, choice, options, *, clock=time.time):
    """Offer the same options on replay. A stale executor may never ask for the new attempt."""
    with deploys.writing(db, clock, housekeeping=False) as journal:
        return offer_locked(journal, choice, options)


def offer_locked(journal, choice, options):
    db = journal.db
    if not (isinstance(options, (list, tuple)) and 2 <= len(options) <= 4
            and all(isinstance(v, str) and OPTION_ID.fullmatch(v) for v in options)
            and len(set(options)) == len(options)):
        raise ValueError("Invalid recovery options")
    row = deploys.one(db, "d.id=?", choice.deploy)
    if not choice.matches(row):
        return False
    previous = db.execute("SELECT key, options, disposition FROM deploy_decisions "
                          "WHERE deploy=? AND attempt=? AND target_digest=?", choice.identity()[:3]).fetchone()
    pending = row["decision"]
    if previous:
        if not isinstance(pending, dict) or pending.get("key") != choice.key:
            return False
        return tuple(previous) == (choice.key, encoded(options), "open")
    if row["decision"] is not None:
        return False
    db.execute("INSERT INTO deploy_decisions (deploy, attempt, target_digest, key, options, disposition) "
               "VALUES (?,?,?,?,?,'open')", (*choice.identity(), encoded(options)))
    pointer(journal, choice, {"key": choice.key, "identifier": None})
    journal.write_observation("deploy decision", "requested", "recovery choice",
                              lambda run: printable(f"Engineer #{run}: {choice.report(options)}", deploys.REPORT_LIMIT))
    return True


def pointer(journal, choice, value):
    journal.db.execute("UPDATE deploys SET decision=?, updated=?, version=version+1 WHERE id=?",
                       (encoded(value), journal.now(), choice.deploy))


class NotOffered(ValueError):
    """The supplied option does not belong to this choice."""


def current_answer(db, choice):
    """Only the answer to this terminal attempt, even if a later attempt repeats the question."""
    found = db.execute("SELECT c.answer, d.target FROM deploy_decisions c JOIN deploys d ON c.deploy=d.id "
                       "WHERE c.deploy=? AND c.attempt=? AND c.target_digest=? AND c.key=? "
                       "AND c.disposition='answered' AND d.attempts=c.attempt AND d.state IN ('failed','restored')",
                       choice.identity()).fetchone()
    return found[0] if found and digest(loaded(found[1])) == choice.target else None


def answer_local(db, choice, option, by, *, clock=time.time):
    """Return the answer that stands or None for a stale or unknown question. No recovery runs here."""
    checked_name(by)
    if not isinstance(option, str) or not OPTION_ID.fullmatch(option):
        raise ValueError("Invalid choice")
    with deploys.writing(db, clock, housekeeping=False) as journal:
        row = deploys.one(db, "d.id=?", choice.deploy)
        if not row:
            return None
        found = db.execute("SELECT options, disposition, answer FROM deploy_decisions "
                           "WHERE deploy=? AND attempt=? AND target_digest=? AND key=?", choice.identity()).fetchone()
        if not found or not choice.matches(row) or found[1] == "stale":
            record(journal, choice, option, by, "stale")
            return None
        if option not in loaded(found[0]):
            raise NotOffered("Option not offered")
        if found[1] == "answered":
            outcome = "copy" if option == found[2] else "conflict"
            if record(journal, choice, option, by, outcome) and outcome == "conflict":
                journal.write_observation("deploy decision", "conflict", "first answer retained",
                                          lambda run: f"Engineer #{run}: conflicting answer for deploy "
                                          f"{choice.deploy} attempt {choice.attempt}, kept {found[2]}")
            return found[2]
        if not isinstance(row["decision"], dict) or row["decision"].get("key") != choice.key:
            record(journal, choice, option, by, "stale")
            return None
        db.execute("UPDATE deploy_decisions SET disposition='answered', answer=?, source='local', "
                   "answerer=?, answered=? WHERE deploy=? AND attempt=? AND target_digest=? AND key=?",
                   (option, by, journal.now(), *choice.identity()))
        pointer(journal, choice, None)
        record(journal, choice, option, by, "accepted")
        return option


def record(journal, choice, option, by, outcome):
    return journal.db.execute("INSERT INTO deploy_answers (deploy, attempt, target_digest, key, option, source, "
                              "answerer, disposition, received) VALUES (?,?,?,?,?,'local',?,?,?) "
                              "ON CONFLICT DO NOTHING", (*choice.identity(), option, by, outcome, journal.now())).rowcount
