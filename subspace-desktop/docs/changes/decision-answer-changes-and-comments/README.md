# Decision answer changes, comments and mentions

The Decisions Space can change an answered decision's answer, shows each
answer change on the page, and adds comments with replies and @mentions.
The Issues comment editors gain the same @mention completion.

- **Change answer.** On an accepted or rejected decision whose detail sets
  `canChangeAnswer`, the inspector offers **Change answer**. The dialog
  lists each other option, the other outcome and **Reopen as proposed**,
  leaving out the current answer. It asks for the option's notes and a
  reason, and sends `PUT /decisions/:id/answer` with the version shown.
  A document or design approval moves only between approved and changes
  requested: **Request changes** from approved, with a required **What
  needs to change** separate from the reason (`status: rejected`,
  `selectedOptionId: request-changes`, `revisionNotes`); **Approve
  document** or **Approve design** from changes requested; and **Reopen as
  proposed**. No approval rule version is sent: an answered decision's
  `approvalProgress.ruleVersion` is the rule it was first answered under,
  and the API checks the current approval itself. A 409 keeps the choice
  and reason and reads the decision again. When the decision changed, the
  dialog shows the current record and offers **Use current version**
  unless the answer itself changed elsewhere; when it did not, the refusal
  was about the answer (an approval's document is no longer current, or a
  design has no ready screenshot), and the dialog says so and keeps the
  answer for another try.
- **Answer changes.** The page lists `answerChanges` newest first: from and
  to, the reason, any new notes, who changed it and when.
- **Comments.** Root comments oldest first, 50 a page with **Load more
  comments**; a thread's replies each time it opens, under a hairline
  rule, with any read before showing until the new read lands.
  Post, reply, edit and delete each send the version shown and are attempted
  once. Delete asks first and leaves a tombstone. A conflict keeps the text,
  reads the comments again and saves over the version the person now sees;
  any other refusal keeps the text and says why. Editing is for the author;
  deleting for the author or an organisation administrator. In an archived
  project the comments show but nothing can be posted, replied to, edited
  or deleted. A server without decision comments (404 on the first read)
  shows no section.
- **Drafts.** The new comment, each open reply and each open edit keep
  their own draft, by comment, so opening another reply or edit keeps the
  first. Escape or **Leave editor** in the new comment moves focus out and
  keeps the text, as in Issues. Each decision keeps its drafts while the
  person browses other decisions; signing out drops them. A comment sent
  just before leaving the decision lands in its drafts: a written one
  empties the new comment or closes its reply or edit, and a refused one
  keeps its text and says why.
- **Mentions.** The Framework's `composer::mention::MentionCompletion`
  wraps a `Composer` (see the Framework's change record, *Comment thread
  and mentions*). Typing `@` offers the active people and agents who can
  see the decision's or issue's project (`GET /users?project=<id>`, read
  once per project), ranked by prefix, word prefix, then substring. Up,
  Down, Enter, Tab and Escape drive the list; choosing inserts
  `@[Name](member:<id>)`, the markup `subspace_api_client::mentions` hands
  the Framework, which the issue Markdown preparation, now in the API
  client crate so both Spaces share it, renders as the person's name.
- **One comment row.** Both Spaces draw a comment, its byline and its
  replies with the Framework's `comment_thread::CommentRow`, so a thread
  looks the same in Issues and Decisions.
- **Default view.** With no saved view the list opens on **Proposed**.
- **Wrapping.** An evidence reference that is a web address wraps within
  its column instead of shortening to an ellipsis.

## Live updates

While a decision's page is open, the Space follows its project's update
stream (`GET /updates?project=<id>`) for the signed-in account through
`Client::follow_decisions`, which reads `decisionChanged` into a typed
`DecisionChanged` (`decisionId`, `projectId`, `identifier`, `action`,
`actorType`). A `comment.*` action on the open decision reads its comments
again; any other action on it, and a stream that opens and may have missed one,
read the page and its comments again. Either way the page keeps what it
shows until the new read lands, and drafts stay. Hints for other decisions
are ignored. Browsing to another decision in the same project keeps the
stream; one in another project replaces it. The stream closes when the
page closes or the account changes, and reconnects with the same back-off
as the Issues hub. Comments are also read again with the page on Refresh
or `r`, after the Space's own writes, on reopening the decision, and when
the Space is shown again with comments read over a minute before.

## Tests

- `subspace-api-client`: answer-change decoding and request bodies, reason
  and notes validation, an approval's changes request with no rule
  version, a 409 with no replay, comment reads, writes and versions,
  refusal mapping, mention candidates from `GET /users?project=`, the
  typed `decisionChanged` record, and the follower forwarding hints,
  resuming after a drop and stopping when refused.
- `subspace-decisions-board`: the answer choices, including an approval's;
  Request changes with what needs to change; a refused approval on an
  unchanged decision; the Change answer flow through a conflict and Use
  current version; the button's absence without `canChangeAnswer`; the
  Answer changes section; comment threads and tombstones, posting, an edit
  conflict that keeps the editor's text, delete confirmation, replies, a
  reload that keeps drafts, Escape keeping the new comment, a reply and an
  edit open together, drafts kept while browsing, a comment written or
  refused after its decision was left, an archived project, live refresh,
  one stream across a project's decisions until the page closes, a thread
  reopened after a reply was added, an unsupported server, mention
  completion from the project's people, the default view, and narrow-
  window layout tests for long values, including an evidence address.
- `subspace-issues-board`: mention completion in the comment editor against
  the offline fixture, reading the issue's project's people.
- `scripts/test-subspace-api-test-server.py`: the fixture's answer change
  and comments.

## Evidence

Captured from the loopback fixture in Twilight Two. The fixture gives the
accepted decision **Use one review queue** an answer change from rejected,
`canChangeAnswer` and three comments whose mentions carry the API's
`canRead` and `notMember` statuses
(`scripts/subspace_api_fixture_decision_comments.py`).

Review cards, made with Capn from the captures beside them (each card's
JSON spec sits next to it):

- [Answer changes and comments](evidence/comments-review.png), from
  [the page at 1440 × 900 with a thread open](evidence/answer-changes-and-comments.png).
- [@ offers the people who can see the project](evidence/mention-review.png),
  from [the comment composer after typing @](evidence/mention-completion.png).
- [A long evidence address wraps](evidence/wrap-review.png): before, an
  `origin/main` build, [ending in an ellipsis](evidence/evidence-address-before.png);
  after, [wrapped within its column](evidence/evidence-address-after.png),
  both in a 900 × 900 window.
- [Issue comments look the same with the shared row](evidence/issues-thread-review.png):
  [before](evidence/issues-thread-before.png), an `origin/main` build, and
  [after](evidence/issues-thread.png), SUB-1's activity at 1440 × 900.
- [The page in a 900 × 900 window with a thread open](evidence/narrow-window.png).

The status bar's last item is cut at the window's edge at 900 points in
both builds; this change does not touch it.

To capture the page again (the Issues thread is reached from the
decision's linked issue SUB-1):

```sh
CAPTURE_THEME="Twilight Two" \
CAPTURE_STATE='{"app.dashboard":"decisions","app.window":"[40,40,1440,900]"}' \
make capture OUT=docs/changes/decision-answer-changes-and-comments/evidence \
  STEPS='wait:6000;link:decisions,subspace-decision:D-00002-SUB;wait:3000;scroll:900,600,-3000;wait:1000;click:463,535;wait:2000;scroll:900,600,-3000;wait:1000;shot:thread;click:700,730;wait:500;type:@;wait:1500;shot:mention;click:1273,534;wait:4000;scroll:900,600,-3000;wait:1000;shot:issue-thread'
CAPTURE_THEME="Twilight Two" \
CAPTURE_STATE='{"app.dashboard":"decisions","app.window":"[40,40,900,900]"}' \
make capture OUT=docs/changes/decision-answer-changes-and-comments/evidence \
  STEPS='wait:6000;link:decisions,subspace-decision:D-00002-SUB;wait:3000;scroll:400,450,-128;wait:1000;shot:wrap;scroll:400,450,-3000;wait:1000;click:394,511;wait:2000;scroll:400,450,-3000;wait:1000;shot:narrow-bottom'
```

The captures are at twice the window's size; scale each to 1600 pixels
wide (`sips --resampleWidth 1600`) before committing. The first click opens
the first comment's replies. The before captures come from an `origin/main`
checkout with the same settings and these steps, as that build has no
comments and no **Change answer** above SUB-1:

```text
1440 × 900: wait:6000;link:decisions,subspace-decision:D-00002-SUB;wait:3000;click:1300,490;wait:4000;scroll:900,600,-3000;wait:1000;shot:issue-thread
900 × 900:  wait:6000;link:decisions,subspace-decision:D-00002-SUB;wait:3000;scroll:400,450,-128;wait:1000;shot:wrap
```

Avoid `key:escape` in these steps: a `key:` step focuses the Space first,
so Escape leaves the page.
