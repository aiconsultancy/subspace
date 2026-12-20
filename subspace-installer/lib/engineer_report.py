"""The Chief Engineer's report on a settled run or an alert: one bounded IRC line. Standard library only."""

from engineer_model import Action, Outcome
from irc_client import LINE_LIMIT

# A report is one IRC line. These bound its variable fields, longest first, so the cause and next step survive.
TARGET_LIMIT, DETAIL_LIMIT, IMPACT_LIMIT, PASSED_LIMIT = 75, 140, 65, 75


def label(fault):
    return {Action.REAPPLY: "installer reapply", Action.ESCALATE: "novel fault"}.get(fault.action, fault.action.value)


def detail(fault, repair_error=None):
    return "; ".join(part for part in (fault.cause, repair_error) if part)[:DETAIL_LIMIT]


def restored_count(units):
    """How many of units ({unit: Outcome}) a run restored, as "restored/all", leaving out those REMOVED."""
    present = [result for result in units.values() if result is not Outcome.REMOVED]
    return f"{sum(result is Outcome.RESTORED for result in present)}/{len(present)}"


def line(run, head, scan, channel, next_step, unverified=()):
    """Engineer #run: head, the checks that passed, the impact and next_step, within one IRC line to channel.
    unverified names checks the pass could not make; without a scan, nothing was checked."""
    checks = scan.checks() if scan is not None else {}
    impact = ", ".join(name for name, ok in checks.items() if not ok)[:IMPACT_LIMIT] or (
        "none observed" if checks else "not checked")
    impact += "".join(f"; {check} unverified" for check in unverified)
    passed = ", ".join(name for name, ok in scan.endpoints.items() if ok)[:PASSED_LIMIT] if scan is not None else ""
    summary = f"Engineer #{run}: {head}; passed: {passed or 'no endpoint checks'}; impact: {impact}"
    suffix = f"; next: {next_step}."
    return summary[:LINE_LIMIT - len(f"PRIVMSG {channel} :\r\n") - len(suffix)] + suffix


def report_line(run, fault, outcome: Outcome, after, scan, channel, next_step, repair_error=None, unverified=()):
    """A run on one target: what was seen and why, what was done and how it ended."""
    head = f"{fault.key[:TARGET_LIMIT]} {fault.observed}; {detail(fault, repair_error)}; {label(fault)}: " \
           f"{outcome.value} ({after})"
    return line(run, head, scan, channel, next_step, unverified)


def fleet_line(run, fault, outcome: Outcome, units, scan, channel, next_step, repair_error=None, unverified=()):
    """A fleet-wide run, leading with its action, outcome and how many of its units ({unit: Outcome}) it restored,
    naming as many of the rest as fit, whole, and counting the others (the journal keeps them all)."""
    unrestored = [unit for unit, result in units.items() if result is Outcome.UNRESOLVED]
    named = []
    for unit in unrestored:
        if len(", ".join([*named, unit])) > TARGET_LIMIT:
            break
        named.append(unit)
    more = f" +{len(unrestored) - len(named)} more" if len(named) < len(unrestored) else ""
    listed = f" (not restored: {', '.join(named)}{more})" if unrestored else ""
    head = (f"{label(fault)} {outcome.value}, {restored_count(units)} units restored{listed}; "
            f"{detail(fault, repair_error)}")
    return line(run, head, scan, channel, next_step, unverified)


def alert_line(run, fault, outcome: Outcome, after, channel, next_step):
    """A condition reported once, without a pass to show: what was seen and why, its outcome and what comes next."""
    head = f"{fault.key[:TARGET_LIMIT]} {fault.observed}; {detail(fault)}; {label(fault)}: {outcome.value} ({after})"
    return line(run, head, None, channel, next_step)
