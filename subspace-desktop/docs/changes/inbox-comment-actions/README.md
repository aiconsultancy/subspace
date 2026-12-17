# Act on a comment from the Inbox

SUB-292 and SUB-294 let someone read a mention and reply without searching an issue
or decision for the comment. The existing Issues navigator badge counts
important unread notifications. The toolbar now labels both the unread
total and its important subset. Mark read still acts on the filtered set.

## Behaviour and limits

A single selection reads one comment from the signed-in Subspace API using
the issue or decision ID and comment ID. Selecting another row retires that
read. The inspector shows a plain-text excerpt of up to 360 characters.
A deleted or inaccessible comment has no preview or reply action.
A failed read offers Retry. Opening the issue or decision remains available.

Reply uses the shared Markdown composer and posts to the thread root,
including when a reply triggered the notification. Text stays in memory
for that source while moving between rows. Leaving the account or losing
access clears it. Quitting with an unsent reply warns first. A refused
reply keeps the draft. An unconfirmed write disables submission so it
cannot be repeated by accident. Check the discussion before discarding
the draft. No attachments are sent from the Inbox.

Enter, double-click and Open at comment reveal the selected issue
comment, including a nested reply. The existing issue activity reader
can load up to four additional pages to find an older comment. Switching
tabs or leaving the issue stops the search. If the comment is missing,
the issue remains open and a notice explains why.

Decision notifications use the same Open at comment action. A validated
comment fragment on the decision link gives Decisions the ID to locate.
It checks the first page and, if necessary, reads the target to identify
its thread. It loads at most four additional pages of roots and replies,
opening the relevant thread. If the comment was deleted or cannot be
read, a notice appears and the decision stays open. Back returns to the
Inbox while its account and scope are still current.

## Board checklist

- Registration, product descriptor, dock settings, project scope and
  broker declarations stay unchanged. The Decisions contract gains two
  link helpers. No new Space or service is required.
- The toolbar retains its existing filters, keyboard controls and palette
  actions. Counts use the same source as the badge and status bar.
- The inspector uses the existing section, action and composer components.
  The editor owns typing, submit and discard keys. The Space reports its
  unsent drafts through the quit warning.
- Comment previews follow the Inbox access scope. They are never indexed,
  written to settings or exposed through assistant tools.
- The issue page uses its existing scroll handle and tab state. Back
  returns to the Inbox.

## Validation

The offline fixture covers selecting a mention, replying to an issue and
a decision, restoring a draft after changing rows, and opening an issue
at the comment. No live accounts are needed.

The Issues GPUI tests in `spaces/issues/src/tests/inbox/comments.rs`
check the reply body and thread ID for each route. They also check
a mismatched source, the issue scroll offset and Back navigation.
The Decisions GPUI tests follow a link across root pages to a reply
and check that a missing target leaves the page readable. The API client
test covers Markdown and Unicode truncation. The
notification fixture test reads the same comment by ID and in activity.

## Fixture screenshots

These captures use Twilight Two at 1440 × 900. The
[before view](evidence/before.png) is the
[existing Inbox fixture](../desktop-notification-inbox/evidence/inbox-selection.png)
resized to the same window dimensions. The
[after view](evidence/preview.png) selects the same mention with
`i` and Down in Issues. Enter opens the
[issue discussion](evidence/jump.png).

![Preview and reply in the inspector](evidence/card-review.png)

![Unread and important counts in the toolbar](evidence/card-counts.png)

![The comment in the activity list](evidence/card-jump.png)
