# Comment thread and @mention completion

## Intent

Issues and Decisions both show comments with threaded replies and both
complete @mentions in their comment composers. Each Space drew its own
comment rows and the mention list lived in the API client, so the two
Spaces had begun to look different. One Framework component for each keeps
them the same and lets another Space use them.

## Spec

- `comment_thread::CommentRow` draws one comment from its
  `CommentFacts`, a plain struct whose fields default to an empty, root
  comment: a byline with the author (semibold) and muted small notes,
  " · Edited" after the notes when it was edited, then the owner's body and
  actions. A deleted comment shows "Comment deleted" in place of the byline
  and body, so its replies keep their place. `nested: true` draws a reply
  under the 1 px hairline rule, and `thread(root, replies)` stacks the
  replies under their root, each a little below the one before. Element
  IDs start with the owner's scope: `<scope>-comment:<id>`,
  `<scope>-tombstone:<id>`, `<scope>-author:<id>`, `<scope>-time:<id>` and
  `<scope>-notes:<id>`. The appearance is the Issues timeline's, unchanged.
- `composer::mention::MentionCompletion` wraps a `Composer`. When the word
  at the cursor starts with `@`, it lists up to eight people under the text
  area: names that start with the query, then names with a word that starts
  with it, then names that contain it. Up and Down move the highlight,
  Enter or Tab inserts the person, Escape closes only the list, and a click
  inserts the row. The text area keeps focus.
- The owner supplies the people through `MentionPeople`, one per surface,
  read off the app thread once per source, and a `Markup` function that
  writes the chosen person in its service's syntax. The Framework knows no
  service.
- `chat_input::completion::popup` floats a `CompletionList` under a focused
  input in the shared frame (pane background, line border, control radius,
  shadow). The mention list and the Decisions reference suggestions both
  use it.

## Delivery

Tests cover the query and ranking, Enter and Tab inserting the owner's
markup, Escape closing only the list, and a thread's layout: replies
indented below their root and a tombstone in place of a deleted comment.
The Component gallery's Messaging section has cards for
`composer::mention::MentionCompletion` and `comment_thread::CommentRow`, and
the UI components catalogue lists both. Issues and Decisions adopt them in
the desktop commits that follow; the Issues timeline looks the same.

## Tasks

- [x] `chat_input::completion::popup`.
- [x] `composer::mention`: `Person`, `MentionPeople`, `mention_query`,
  `rank`, `MentionCompletion`, its keys and tests.
- [x] `comment_thread`: `CommentFacts`, `CommentRow`, `nested`, `thread`
  and tests.
- [x] Component gallery cards and catalogue entries.
