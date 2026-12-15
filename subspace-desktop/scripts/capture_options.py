"""The CAPTURE_* options of scripts/capture.py: one table that drives validation,
`scripts/capture.sh --help` and the option reference in docs/capture.md.

capture.py loads this file by its own path, so it works under `python3 -I`
and `uv run --script`, which add no folder to the import path. Standard
library only.
"""

from __future__ import annotations

import textwrap
from dataclasses import dataclass

USAGE = "usage: scripts/capture.sh <out-dir> [steps]"


@dataclass(frozen=True)
class Option:
    """One CAPTURE_* variable. Unset and empty mean the same. `choices` are
    the values it takes; capture refuses any other only when `checked` is
    set, because the fixture servers check the rest themselves."""

    name: str
    value: str
    help: str
    choices: tuple = ()
    checked: bool = False
    default: str = ""


OPTIONS = (
    Option("CAPTURE_THEME", "<name>", "saved appearance.theme (default: none saved, which shows Cupertino Dark)"),
    Option("CAPTURE_FIRST_RUN", "1", "no state.json or config.json, as at a new install's first start; it refuses "
           "CAPTURE_THEME, CAPTURE_STATE, CAPTURE_CONFIG, CAPTURE_IRC_CONFIG and CAPTURE_FLEET_API"),
    Option("CAPTURE_STATE", "'{...}'", "keys merged into state.json"),
    Option("CAPTURE_CONFIG", "'{...}'", "keys merged into config.json, such as boards (Linux rejects a "
           "webBoards.fleet-console entry)"),
    Option("CAPTURE_STARTUP_FAILURE", "<1|system|headscale-error>", "capture the missing Headscale profile for "
           "device pairing; system for a missing sign-in invite, headscale-error for unreadable embedded "
           "network settings"),
    Option("CAPTURE_RUNS_DELAY", "<secs>", "hold each Actions run list"),
    Option("CAPTURE_ITEM_DELAY", "<secs>", "hold each GitHub issue or pull request detail read"),
    Option("CAPTURE_IRC_CONFIG", "<file>", "IRC board config; use scripts/irc-test-server.sh"),
    Option("CAPTURE_TSX_PACKAGE", "<file>", "a TSX Spaces package, such as mise run tsx-package's output, kept "
           "under its app ID as the Space keeps an install"),
    Option("CAPTURE_TSX_KEY", "<key id>", "with CAPTURE_TSX_PACKAGE, its release key ID: the install is then "
           "recorded as `capture`, so CAPTURE_CONFIG can grant its capabilities"),
    Option("CAPTURE_NO_GH", "1", "no gh accounts, as for a user without the GitHub CLI"),
    Option("CAPTURE_NO_API", "1", "no Subspace API variables for the app, for a build with no API backend "
           "(SUBSPACE_BUILD_CONFIG naming {\"api_backend\": \"none\"}), which refuses to start with them"),
    Option("CAPTURE_NO_UPDATES_STREAM", "1", "the Subspace API fixture has no live updates stream"),
    Option("CAPTURE_NO_EVIDENCE", "1", "the Subspace API fixture has no issue evidence routes"),
    Option("CAPTURE_RELATIONS_UNAVAILABLE", "1", "the Subspace API fixture omits embedded relations and refuses "
           "the separate read; the fixture reads this variable itself"),
    Option("CAPTURE_DECISION_SCENARIO", "<scenario>", "the Decisions fixture",
           ("normal", "missing", "forbidden", "unavailable", "conflict", "paging", "choices", "choices-expired",
            "answer-notes", "design-approval", "document-approval", "named-approval-group")),
    Option("CAPTURE_IRC_CREDENTIAL", "1", "the Subspace API fixture issues fictional IRC sign-ins, so Channels "
           "keeps a network for each server the fixture's fleets use"),
    Option("CAPTURE_MANAGED_IRC", "<1|credential-error>", "start loopback Ergo with the real IRC auth hook and "
           "one initiative; credential-error shows the failed credential read", ("1", "credential-error")),
    Option("CAPTURE_INITIATIVE_SETTINGS", "1", "let the fictional administrator edit initiative settings"),
    Option("CAPTURE_HEADSCALE_SETTINGS", "1", "show the Headscale settings with paired fixture devices"),
    Option("CAPTURE_PHONE_PAIRING", "<state>", "the Headscale settings, with Pair a phone or tablet in that state",
           ("creating", "showing", "expired", "unconfirmed", "paired", "failed", "signin-only")),
    Option("CAPTURE_FLEET_CHECKOUT", "1", "enable the repository checkout settings for the fixture admin"),
    Option("CAPTURE_NO_MEMBERSHIPS", "1", "the Subspace API fixture's person belongs to no initiative"),
    Option("CAPTURE_DIRECT_PROJECT_ROLE", "<role>", "the fixture person also holds this direct role on its "
           "project, for a project member's view", ("viewer", "contributor")),
    Option("CAPTURE_API_UNREACHABLE", "1", "the app's Subspace API address is a loopback port nothing listens "
           "on, so every read finds the API unreachable"),
    Option("CAPTURE_INITIATIVES_DELAY", "<secs>", "the Subspace API fixture holds each memberships read"),
    Option("CAPTURE_CHANGE_AFTER", "<secs>", "the fixture retitles SUB-1 after <secs> seconds, as a change "
           "elsewhere"),
    Option("CAPTURE_FLEET", "1", "the fixture adds the neutral FLT project and the demo world's NAV, MAP, WARP "
           "and RELAY issues for web Space evidence"),
    Option("CAPTURE_FLEET_SITES", "<file>", "copy a fictional fleet-sites.json beside the fixture connection "
           "file"),
    Option("CAPTURE_SHARED_FLEETS", "1", "give the fleet fixture initiative a second assigned fleet"),
    Option("CAPTURE_SECONDARY_FLEET_IRC_PORT", "<port>", "put the fixture's second fleet on another loopback "
           "server"),
    Option("CAPTURE_MEMBER_MANAGEMENT", "1", "show Projects membership controls with fictional people"),
    Option("CAPTURE_FLEET_API", "1", "a fictional Stargate Fleet API (the aurora fleet) on loopback; saves the "
           "Settings > Fleets token and configures the built-in Fleet Console on macOS. With CAPTURE_FLEET=1 "
           "the API's aurora fleet records the address as its fleetApiUrl, so the app uses it"),
    Option("CAPTURE_FLEET_REFUSE_DIFF_PAGES", "1", "still fleet with busy file continuations (Retry-After: 30); "
           "requires CAPTURE_FLEET_API=1"),
    Option("CAPTURE_FLEET_TICK", "<secs>", "seconds between fictional crew changes (0 holds the fixture still)"),
    Option("CAPTURE_FLEET_STALE", "1", "serve a retained fleet overview to exercise Starbase refresh"),
    Option("CAPTURE_CREW_DETAIL_MODE", "<mode>", "the Fleet crew fixture mode",
           ("full", "old-200", "not-found", "over-cap", "checkout-update")),
    Option("CAPTURE_FLEET_IRC_PORT", "<port>", "with CAPTURE_FLEET=1, advertise the loopback Ergo fixture"),
    Option("CAPTURE_FLEET_TOKEN", "<saved|none|moved>", "with CAPTURE_FLEET_API=1, the aurora fleet's Settings > "
           "Fleets token: saved for the fixture's address (the default), none saved, or fixture-fleet-moved "
           "saved for https://aurora-old.example.test, so the fleet shows Address changed; the fixture's log "
           "(CAPTURE_KEEP_LOG=1) fingerprints each request's token",
           ("saved", "none", "moved"), checked=True, default="saved"),
    Option("CAPTURE_MOVE_UNCONFIRMED", "1", "a committed move lists its sub-issues as not confirmed, as a NETT "
           "move can"),
    Option("CAPTURE_UPLOAD_SCENARIO", "<unknown|absent>", "the first issue opened shows an upload NETT left "
           "unresolved", ("unknown", "absent"), checked=True),
    Option("CAPTURE_AGENTSVIEW_CONFIG", "<file>", "copy synthetic AgentsView settings into the capture home"),
    Option("CAPTURE_KEEP_LOG", "1", "copy the app's logs into <out-dir>"),
    Option("CAPTURE_FEATURES", "<list>", "comma-separated Cargo features added to the build, such as "
           "space-lab,component-gallery; built in, they start off until CAPTURE_CONFIG turns them on"),
)
OPTIONS_BY_NAME = {option.name: option for option in OPTIONS}


def help_text() -> str:
    lines = [USAGE, "", "Optional variables (unset and empty are the same):"]
    for option in OPTIONS:
        lines.append(f"  {option.name}={option.value}")
        lines += textwrap.wrap(option.help, 78, initial_indent="      ", subsequent_indent="      ")
        if option.choices and "|" not in option.value:
            lines.append(f"      one of: {', '.join(option.choices)}")
    return "\n".join(lines) + "\n"
