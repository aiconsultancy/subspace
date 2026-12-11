# Decision answer changes, comments and mentions

The Decisions Space can change an answered decision's answer, shows each
answer change on the page, and adds comments with replies and @mentions.
The Issues comment editors gain the same @mention completion.

- **Change answer.** On an accepted or rejected decision whose detail sets
  `canChangeAnswer`, the inspector offers **Change answer**. The dialog
  lists each other option, the other outcome and **Reopen as proposed**,
  leaving out the current answer. It asks for the option's notes and a
  reason, and sends `PUT /decisions/:id/answer` with the version shown and,
  when the decision has one, the approval rule's version. A 409 keeps the
  choice and reason, shows the current record and offers **Use current
  version** unless the answer itself changed elsewhere.
- **Answer changes.** The page lists `answerChanges` newest first: from and
  to, the reason, any new notes, who changed it and when.
- **Comments.** Root comments oldest first, 50 a page with **Load more
  comments**; a thread's replies when it opens, under a hairline rule.
  Post, reply, edit and delete each send the version shown and are attempted
  once. Delete asks first and leaves a tombstone. A conflict keeps the text,
  reads the comments again and saves over the version the person now sees;
  any other refusal keeps the text and says why. Editing is for the author;
  deleting for the author or an organisation administrator. A server
  without decision comments (404 on the first read) shows no section.
- **Mentions.** The shared `MentionCompletion` in
  `subspace_api_client::mentions::completion` wraps a framework `Composer`.
  Typing `@` offers the project's members (`GET /projects/:id/members`), or
  the organisation's people and agents (`GET /users`) when the roster is
  refused or empty, ranked by prefix, word prefix, then substring. Up, Down,
  Enter, Tab and Escape drive the list; choosing inserts
  `@[Name](member:<id>)`, which the issue Markdown preparation, now in the
  API client crate so both Spaces share it, renders as the person's name.
- **Default view.** With no saved view the list opens on **Proposed**.
- **Wrapping.** An evidence reference that is a web address wraps within
  its column instead of shortening to an ellipsis.

## Live updates

The Decisions Space has no live stream (the Issues hub's stream covers
Issues projects only), so it does not handle `decisionChanged`. Comments
are read again with the page on Refresh or `r`, after the Space's own
writes, on reopening the decision, and when the Space is shown again with
comments read over a minute before.

## Tests

- `subspace-api-client`: answer-change decoding and request bodies, reason
  and notes validation, a 409 with no replay, comment reads (with the
  `actualAuthor` alias), writes and versions, refusal mapping, the roster
  then people fallback, and the mention query and ranking.
- `subspace-decisions-board`: the answer choices, the Change answer flow
  through a conflict and Use current version, the button's absence without
  `canChangeAnswer`, the Answer changes section, comment threads and
  tombstones, posting, an edit conflict, delete confirmation, replies, a
  reload that keeps drafts, an unsupported server, mention completion, the
  default view, and narrow-window layout tests for long values.
- `subspace-issues-board`: mention completion in the comment editor against
  the offline fixture.
- `scripts/test-subspace-api-test-server.py`: the fixture's answer change
  and comments.

## Evidence

Captured from the loopback fixture in Twilight Two. The fixture gives the
accepted decision **Use one review queue** an answer change,
`canChangeAnswer` and three comments
(`scripts/subspace_api_fixture_decision_comments.py`).

- [Answer changes, comments and an open thread](evidence/answer-changes-and-comments.png)
- [Mention completion in the comment composer](evidence/mention-completion.png)
- [The page in a 900-point window, with the evidence address wrapped](evidence/narrow-window.png)

To capture the page again:

```sh
CAPTURE_THEME="Twilight Two" \
CAPTURE_STATE='{"app.dashboard":"decisions","app.window":"[40,40,1440,900]"}' \
make capture OUT=docs/changes/decision-answer-changes-and-comments/evidence \
  STEPS='wait:6000;link:decisions,subspace-decision:D-00002-SUB;wait:3000;scroll:900,600,-3000;wait:1000;click:463,535;wait:2000;scroll:900,600,-3000;wait:1000;shot:thread'
```

The click opens the first comment's reply. Avoid `key:escape` in these
steps: a `key:` step focuses the Space first, so Escape leaves the page.
