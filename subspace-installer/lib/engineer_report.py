"""The Chief Engineer's report on a settled run: one bounded IRC line. Standard library only."""

from engineer_model import REPORT_NEXT_STEP, Action, Outcome
from irc_client import LINE_LIMIT

# A report is one IRC line. These bound its variable fields, longest first, so the cause and next step survive.
TARGET_LIMIT, DETAIL_LIMIT, IMPACT_LIMIT, PASSED_LIMIT = 75, 140, 65, 75


def report(run, fault, outcome: Outcome, scan, channel, repair_error=None):
    """The run's report: target, what was seen and why, what was done, how it ended and what scan, the pass after it
    (None if the fleet was not re-scanned), saw, the checks that passed, the impact and next step, in one IRC line."""
    label = {Action.REAPPLY: "installer reapply", Action.ESCALATE: "novel fault"}.get(fault.action, fault.action.value)
    if scan is None:  # Nothing is known to pass or fail.
        after, impact, passed = "not re-scanned", "unknown, fleet not re-scanned", ""
    else:
        after = scan.after(fault.key)
        impact = ", ".join(name for name, ok in scan.checks().items() if ok is False)[:IMPACT_LIMIT] or "none observed"
        impact += "".join(f"; {check} unverified" for check in scan.unverified(fault.key))
        passed = ", ".join(name for name, ok in scan.endpoints.items() if ok)[:PASSED_LIMIT]
    detail = "; ".join(part for part in (fault.cause, repair_error) if part)
    summary = (f"Engineer #{run}: {fault.key[:TARGET_LIMIT]} {fault.observed}; {detail[:DETAIL_LIMIT]}; {label}: "
               f"{outcome.value} ({after}); passed: {passed or 'no endpoint checks'}; impact: {impact}")
    suffix = f"; next: {REPORT_NEXT_STEP[outcome]}."
    limit = LINE_LIMIT - len(f"PRIVMSG {channel} :\r\n") - len(suffix)
    return summary[:limit] + suffix
