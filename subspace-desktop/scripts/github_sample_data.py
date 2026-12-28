"""Marsh's pull requests of the shared sample data, for the GitHub API fixture.

They are the open ones in `subspace-web/src/mocks/fixtures/pull-requests.ts`,
seen by Ada, the person the sample data signs in as. Keep the two in step:
`test-sample-data.py` compares numbers, titles, branches, authors, states and
times. Checks, sizes and reviewers are only here, as Subspace does not keep them.

Open marsh/portal#26 when a picture needs one pull request in full: it has the
files its crew pushed. The others open with the server's default files, and
with comments and reviews dated from now, which their rows do not match.
"""

from datetime import datetime

from fleet_sample_data import COMMITTED, PORTAL, TRACKER
from github_story import Story

SAMPLE_TIME = datetime.fromisoformat("2026-12-03T17:45:00+00:00")


def before(at):
    """How long before the sample time something happened, as the fixture's times are kept."""
    return dict(seconds=int((SAMPLE_TIME - datetime.fromisoformat(at)).total_seconds()))


def pull(repo, number, title, head, author, at, *, checks, review, size, opened, reviewers, comments=0, draft=False,
         section="review"):
    return dict(repo=repo, number=number, title=title, head=head, author=author, updated=before(at),
                created=before(opened), sections=[section], draft=draft, labels=[], checks=checks, review=review,
                additions=size[0], deletions=size[1], comments=comments, assignees=[author], reviewers=reviewers)


PRS = [
    pull(PORTAL, 26, "Charge the difference when a plan goes up", "plan-change-charge", "lynx",
         "2026-12-03T15:04:00+00:00", opened="2026-12-01T09:40:00+00:00", checks="PENDING", review="REVIEW_REQUIRED",
         size=(22, 4), comments=1, reviewers=[("ada", "PENDING"), ("rui", "PENDING")]),
    pull(PORTAL, 23, "Send a receipt after each payment", "payment-receipts", "lynx", "2026-12-03T12:38:00+00:00",
         opened="2026-11-30T14:05:00+00:00", checks="SUCCESS", review="REVIEW_REQUIRED", size=(318, 24), comments=2,
         reviewers=[("ada", "PENDING"), ("rui", "COMMENTED")]),
    pull(PORTAL, 24, "Warn customers at 80% of their daily limit", "usage-warning", "perseus",
         "2026-12-03T10:48:00+00:00", opened="2026-12-01T13:20:00+00:00", checks="SUCCESS", review="APPROVED",
         size=(146, 12), comments=1, reviewers=[("ada", "PENDING"), ("rui", "APPROVED")]),
    pull(PORTAL, 25, "Add the Change plan page", "change-plan", "perseus", "2026-12-03T15:30:00+00:00",
         opened="2026-12-02T09:50:00+00:00", checks="SUCCESS", review=None, size=(611, 38), draft=True,
         section="involved", reviewers=[]),
    pull(TRACKER, 46, "Refresh watched lists in the background", "refresh-watched-lists", "perseus",
         "2026-12-03T10:05:00+00:00", opened="2026-12-02T11:15:00+00:00", checks="SUCCESS", review="REVIEW_REQUIRED",
         size=(204, 57), comments=1, reviewers=[("ada", "PENDING")]),
    pull(TRACKER, 43, "Back off before reconnecting the update stream", "stream-reconnect-backoff", "perseus",
         "2026-12-02T16:45:00+00:00", opened="2026-12-01T10:10:00+00:00", checks="SUCCESS", review="APPROVED",
         size=(92, 17), comments=2, reviewers=[("rui", "APPROVED"), ("ada", "PENDING")]),
    pull(TRACKER, 47, "Rotate agent tokens before they expire", "rotate-agent-tokens", "lynx",
         "2026-12-02T09:35:00+00:00", opened="2026-12-01T15:00:00+00:00", checks="SUCCESS", review="CHANGES_REQUESTED",
         size=(274, 41), comments=2, reviewers=[("rui", "CHANGES_REQUESTED"), ("ada", "PENDING")]),
    pull(TRACKER, 48, "Explain how agent tokens rotate", "token-rotation-guide", "lynx", "2026-12-02T09:35:00+00:00",
         opened="2026-12-01T15:30:00+00:00", checks="SUCCESS", review=None, size=(63, 0), draft=True,
         reviewers=[("ada", "PENDING")]),
]

CONCLUSIONS = {"SUCCESS": ("completed", "success"), "PENDING": ("in_progress", None)}

MARSH = Story(
    viewer="ada",
    work_viewer="ada_work",
    sign_in="rui",
    user_code="MRSH-1234",
    people={"ada": "Ada Kim", "rui": "Rui Barros", "perseus": "Perseus", "lynx": "Lynx", "ada_work": "Ada Kim"},
    repos={PORTAL: 5101, TRACKER: 5102},
    prs=PRS,
    issues=[],
    pr_bodies={
        "plan-change-charge": (
            "<p>Works out what is owed for the days left, charges it and moves the customer to the new plan in one "
            "transaction. Closes WEB-7.</p><h3>Testing</h3><ul><li>Compared with 40 past changes that support "
            "made by hand</li><li>A refused card leaves the plan as it was</li></ul>"),
        "payment-receipts": (
            "<p>Sends a receipt to each billing contact as soon as a payment succeeds, and never twice for the same "
            "payment. Closes WEB-4.</p>"),
        "usage-warning": (
            "<p>One email and one banner at 80% of the daily limit, as D-00017-WEB says. Closes WEB-11.</p>"),
        "change-plan": "<p>Every plan beside the one the customer has, and the amount before they confirm. Closes WEB-3.</p>",
        "refresh-watched-lists": "<p>Reads a list's rows again and keeps what is on screen. Closes PLAT-4.</p>",
        "stream-reconnect-backoff": "<p>Waits longer after each failed attempt to reconnect. Closes PLAT-3.</p>",
        "rotate-agent-tokens": "<p>Replaces an agent's token before it expires. A first version for PLAT-12.</p>",
        "token-rotation-guide": "<p>How long a token lasts waits for D-00042-PLAT.</p>",
    },
    diffs={"plan-change-charge": [
        dict(filename=file["path"], patch="".join(patches),
             **{key: file[key] for key in ("status", "additions", "deletions")}) for file, patches, _ in COMMITTED]},
    teams={},
    comments=[("rui", "I read it through. One question about a name, otherwise good."),
              ("lynx", "Renamed it, and added a test for it.")],
    tasks=[],
    runs=[(pull["repo"], 9000 + pull["number"], 101, *CONCLUSIONS[pull["checks"]], pull["head"], "pull_request",
           pull["author"], pull["title"], pull["updated"]) for pull in PRS],
    reruns=set(),
    environments=[(301, "staging", []), (302, "production", [])],
    releases={},
    searchable_repos=[(PORTAL, "The customer portal", True), (TRACKER, "The Platform API and its web app", True)],
    job_log=("##[group]Run actions/checkout@v4", "##[endgroup]", "##[group]Run npm test", "> vitest run", "",
             " Test Files  3 passed (3)", "      Tests  44 passed (44)", "##[endgroup]"),
)
