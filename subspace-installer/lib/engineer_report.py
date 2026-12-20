"""The Chief Engineer's report on a settled run: one bounded IRC line. Standard library only."""

from engineer_model import Action, Outcome
from irc_client import LINE_LIMIT

# A report is one IRC line. These bound its variable fields, longest first, so the cause and next step survive.
TARGET_LIMIT, DETAIL_LIMIT, IMPACT_LIMIT, PASSED_LIMIT = 75, 140, 65, 75


def report_line(run, fault, outcome: Outcome, after, scan, channel, next_step, repair_error=None, unverified=(),
                units=None):
    """The run's report: target, what was seen and why, what was done and how it ended, the checks that passed,
    the impact and next_step, within one IRC line to channel. unverified names checks the pass could not make. A
    fleet-wide run's units ({unit: Outcome}) lead it instead: the action, its outcome, how many were restored and
    which were not, as far as the line allows (the journal keeps them all)."""
    label = {Action.REAPPLY: "installer reapply", Action.ESCALATE: "novel fault"}.get(fault.action, fault.action.value)
    impact = ", ".join(name for name, ok in scan.checks().items() if not ok)[:IMPACT_LIMIT] or "none observed"
    impact += "".join(f"; {check} unverified" for check in unverified)
    passed = ", ".join(name for name, ok in scan.endpoints.items() if ok)[:PASSED_LIMIT]
    detail = "; ".join(part for part in (fault.cause, repair_error) if part)
    if units is None:
        head = (f"{fault.key[:TARGET_LIMIT]} {fault.observed}; {detail[:DETAIL_LIMIT]}; {label}: {outcome.value} "
                f"({after})")
    else:
        unresolved = [unit for unit, result in units.items() if result is not Outcome.RESTORED]
        listed = f" (not restored: {', '.join(unresolved)[:TARGET_LIMIT]})" if unresolved else ""
        head = (f"{label} {outcome.value}, {len(units) - len(unresolved)}/{len(units)} units restored{listed}; "
                f"{detail[:DETAIL_LIMIT]}")
    summary = f"Engineer #{run}: {head}; passed: {passed or 'no endpoint checks'}; impact: {impact}"
    suffix = f"; next: {next_step}."
    limit = LINE_LIMIT - len(f"PRIVMSG {channel} :\r\n") - len(suffix)
    return summary[:limit] + suffix
