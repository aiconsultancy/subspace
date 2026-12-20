"""The Chief Engineer's report on a settled run: one bounded IRC line. Standard library only."""

from engineer_model import REPORT_NEXT_STEP, Action, Outcome
from irc_client import LINE_LIMIT

# A report is one IRC line. These bound its variable fields, longest first, so the cause and next step survive.
TARGET_LIMIT, DETAIL_LIMIT, IMPACT_LIMIT, PASSED_LIMIT = 75, 140, 65, 75


def report_line(run, fault, outcome: Outcome, after, scan, channel, next_step, repair_error=None, unverified=()):
    """The run's report: target, what was seen and why, what was done and how it ended, the checks that passed,
    the impact and next_step, within one IRC line to channel. unverified names checks the pass could not make; scan is
    None when the fleet could not be re-scanned."""
    label = {Action.REAPPLY: "installer reapply", Action.ESCALATE: "novel fault"}.get(fault.action, fault.action.value)
    if scan is None:  # The fleet could not be scanned after the run: nothing is known to pass or fail.
        impact, passed = "unknown, fleet not re-scanned", ""
    else:
        impact = ", ".join(name for name, ok in scan.checks().items() if ok is False)[:IMPACT_LIMIT] or "none observed"
        impact += "".join(f"; {check} unverified" for check in unverified)
        passed = ", ".join(name for name, ok in scan.endpoints.items() if ok)[:PASSED_LIMIT]
    detail = "; ".join(part for part in (fault.cause, repair_error) if part)
    summary = (f"Engineer #{run}: {fault.key[:TARGET_LIMIT]} {fault.observed}; {detail[:DETAIL_LIMIT]}; {label}: "
               f"{outcome.value} ({after}); passed: {passed or 'no endpoint checks'}; impact: {impact}")
    suffix = f"; next: {next_step}."
    limit = LINE_LIMIT - len(f"PRIVMSG {channel} :\r\n") - len(suffix)
    return summary[:limit] + suffix


def report(run, fault, outcome, after, scan, channel, reason=None):
    return report_line(run, fault, outcome, after, scan, channel, REPORT_NEXT_STEP[outcome], reason,
                       scan.unverified(fault.key) if scan is not None else ())
