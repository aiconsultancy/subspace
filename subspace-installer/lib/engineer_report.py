"""The Chief Engineer's report on a settled run, an alert or a rollout change: one bounded IRC line. Standard library
only."""

from engineer_model import Action, Outcome, restored_count
from irc_client import LINE_LIMIT

# A report is one IRC line. These bound its variable fields, longest first, so the cause and next step survive.
TARGET_LIMIT, DETAIL_LIMIT, IMPACT_LIMIT, PASSED_LIMIT = 75, 140, 65, 75
REVISION_LIMIT = 12  # A commit as a report shows it.
OBSERVED_LIMIT = 90  # A rollout report's observed revisions.


def label(fault):
    return {Action.REAPPLY: "installer reapply", Action.ESCALATE: "novel fault"}.get(fault.action, fault.action.value)


def detail(fault, repair_error=None):
    return "; ".join(part for part in (fault.cause, repair_error) if part)[:DETAIL_LIMIT]


def line(run, head, scan, channel, next_step, unverified=()):
    """Engineer #run: head, the checks that passed, the impact and next_step, within one IRC line to channel.
    unverified names checks the pass could not make; without a scan, nothing was checked."""
    checks = scan.checks() if scan is not None else {}
    impact = ", ".join(name for name, ok in checks.items() if ok is False)[:IMPACT_LIMIT] or (
        "none observed" if checks else "not checked")
    impact += "".join(f"; {check} unverified" for check in unverified)
    passed = ", ".join(name for name, ok in scan.endpoints.items() if ok)[:PASSED_LIMIT] if scan is not None else ""
    return bounded(run, head, passed or "no endpoint checks", impact, channel, next_step)


def bounded(run, head, passed, impact, channel, next_step):
    """Engineer #run: head, passed, impact and next_step, cut so the next step survives within one IRC line."""
    summary = f"Engineer #{run}: {head}; passed: {passed}; impact: {impact}"
    budget = max(0, LINE_LIMIT - len(f"PRIVMSG {channel} :\r\n".encode()))
    suffix = f"; next: {next_step[:DETAIL_LIMIT]}.".encode()[:budget]
    return (summary.encode()[:budget - len(suffix)].decode(errors="ignore") + suffix.decode(errors="ignore"))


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
    pending = sum(result is Outcome.PENDING for result in units.values())
    waiting = f", {pending} awaiting verification" if pending else ""
    head = (f"{label(fault)} {outcome.value}, {restored_count(units)} units restored{waiting}{listed}; "
            f"{detail(fault, repair_error)}")
    return line(run, head, scan, channel, next_step, unverified)


def short(revision):
    return (revision or "unknown")[:REVISION_LIMIT]


def ascii_text(text):
    """text with anything but printable ASCII replaced, so a character cut is also a byte cut."""
    return "".join(char if char.isascii() and char.isprintable() else "?" for char in text)


def observed(revisions):
    """As many whole component=commit pairs as fit OBSERVED_LIMIT, counting the rest, so a long list never pushes
    the impact and next step out of the line."""
    pairs, shown = [f"{name}={short(commit)}" for name, commit in sorted(revisions.items())], []
    for pair in pairs:
        if len(" ".join([*shown, pair])) > OBSERVED_LIMIT:
            break
        shown.append(pair)
    more = f" +{len(pairs) - len(shown)} more" if len(shown) < len(pairs) else ""
    return " ".join(shown) + more


def rollout_line(run, scope, event, channel, next_step, *, change=None, target=None, verification=None, impact=None):
    """Engineer #run: a rollout of scope changed (event, on target if given), with change, (old, new) revisions, the
    observed revisions and checks of verification (a deploy run's {"revisions": {component: commit}, "checks":
    [{"name", "ok"}]}), and its impact: the failing checks unless impact names it, such as the fleets left untouched."""
    moved = f" {short(change[0])}->{short(change[1])}" if change else ""
    where = f" on {target[:TARGET_LIMIT]}" if target else ""
    head = f"{scope[:TARGET_LIMIT]}{moved} {event[:DETAIL_LIMIT]}{where}"
    checks = (verification or {}).get("checks", ())
    revisions = (verification or {}).get("revisions", {})
    if revisions:
        head += "; observed " + observed(revisions)
    passed = ", ".join(check["name"] for check in checks if check.get("ok") is True)[:PASSED_LIMIT]
    failing = ", ".join(check["name"] for check in checks if check.get("ok") is not True)
    found = impact or failing or ("none observed" if checks else "not checked")
    return ascii_text(bounded(run, head, passed or "no checks", found[:IMPACT_LIMIT], channel, next_step))
