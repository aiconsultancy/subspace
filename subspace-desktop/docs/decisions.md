# Decisions

The Decisions Space (`spaces/decisions`, package `subspace-decisions-board`,
board id `decisions`) lists the decisions recorded in **Subspace API** in one
searchable place, grouped by status, with who made each one and what
superseded it. The [in-app guide](../spaces/decisions/help.md)
covers the controls, and the [change record](changes/decisions-space/intent.md)
the owner's request and the checks.

## Opening a comment

The existing decision navigation request accepts a validated comment
reference. A jump belongs to the current page. If the first page of
comments does not include the target, Decisions reads it by ID to find
its root and follows at most four additional root or reply pages. The
same account, project and draft rules apply to these reads. The
[Inbox change record](changes/inbox-comment-actions/README.md) covers
navigation, failure handling and verification.

## Ownership and structure

`clients/subspace-api` owns the wire models (`DecisionListItem`,
`DecisionDetail`, `DecisionQuery`) and the blocking reads `Client::decisions`
and `Client::decision`. The Space owns presentation, the reads it starts and
the contract request that opens a linked issue. It does not use the Issues
Space's hub, which follows one open issue, and it does not depend on the
Issues crate.

| Module | Holds |
| --- | --- |
| `model` | The navigator's choices (view, maker, project, tag, assignee) and the `DecisionQuery` they and the search build. |
| `load` | The `Reader`: a list read (account, projects, people, then the first batch of decisions), a detail read and the `Lease` each read returns on the account of the client that made it, run with `cx.background_spawn`. A list read carries a `Stop` that a newer read sets. Tests replace the reader with fixture answers. |
| `account` | Following the signed-in account: the watch that notices an account or organisation change, and what the Space drops when it does. |
| `state`, `listing`, `words`, `peek` | Pure: what the Space holds between reads, the status groups and their first folds, the counts, the wording and the inspector's facts. |
| `board`, `search`, `page` | The Space's changes: reads and answers, choices, the debounced search, and the decision page with its tab. |
| `navigator`, `toolbar`, `menus`, `lanes`, `inspector`, `page/view`, `render` | The workspace: navigator, tab strip and toolbar, the row lanes, the inspector and the reading column. |
| `open_issue` | The `issues@1/current-scope` request that opens a linked issue. |
| `author` | The decision forms, review writes, Change answer and field suggestions. |
| `comments` | The page's comments: reads and paging, versioned writes, drafts kept per comment and per decision, the composers with @mention completion, live refresh from the project's update stream, and the section's rows on the Framework's `CommentRow`. Tests replace its `Service` with fixture answers. |

## Reads

A read builds a `DecisionQuery` from the view (one status, or none), the
maker (`human` or `agent`), the project key, the tag, the assignee and the
committed search text (`q`, at most 200 characters). Each batch shows up to 100 decisions.
**Next** follows the continuation. **Previous** reads from the saved start of
the previous page. Only the current page is rendered, even after browsing
many pages. A new search, filter or refresh starts at Page 1.
Initiative views merge the heads of each project's cursor stream and buffer
rows that belong in the following batch. For NETT the initiative is filtered
locally because its decisions endpoint has no project predicate. A repeated
cursor fails the read. The toolbar and navigator counts refer to the visible page. A **+** after
a count means a next page exists.
The first read, a reload and showing a list that is more than a minute old
also read `GET /me`, every project and the account's people (`Client::issue_choices` with
`ChoiceSource::Assignees`), which name the people who made and recorded
decisions. A failure of the projects or people read leaves those parts empty.

Each list read has a number. A keystroke, new request or account change
supersedes old work and sets its `Stop`, which prevents further page requests.
Search debounces for 200 ms. The toolbar marks the search as running while
the previous results stay visible. The newest successful response replaces the
list and its cursor together. On a temporary search failure the list shows a
banner and labels the retained rows **Previous results**. A different choice
starts a fresh list. Sign-in failures, access refusals and missing organisations
clear the rows and continuation for the old account.

The page reads `GET /decisions/{id}` by UUID from the list or by reference
from Channels. It uses the returned UUID for later reads and writes. The
`decisions@1/open` navigation capability delivers the reference and the
conversation's return point through the shell. **Back** restores that
conversation, or the kept list and selection for a page opened in Decisions.

### Following the account

Each read, list or page, returns a `Lease` on the account and organisation
of the very client that made it, so the lease is as old as the client and
an account change at any point after the client was made ends it. A read
that can make no client reads nothing for any account: it has no lease,
shows only its refusal, and leaves the Space watching the account what it
holds was read for. The Space looks for an account or organisation change, or a
sign-out, every quarter of a second while it lives, shown or hidden (the
same interval as the Issues Space's hub poll), and again when it is shown or
drawn, before it opens a decision or a linked issue, and on a Back from
another Space.

When the lease has moved, the Space drops everything read for the previous
account: the list, the selection, the open page and its tab, the directory
(account, projects and people), the tags, the chosen tag and the search,
including the search field's text and any open menu, which a frame that
finds the change clears before it is drawn. Reads in flight stop,
and an answer that arrives under the old lease is discarded and drops what
the Space holds, as the change itself does. The Space bumps its account
epoch, then reads the list for the new account while it shows, or when it
is next shown. The view, maker and project choices stay.

## Linked issues

Decision prose links document identifiers and their revisions, issue
identifiers from the current tracker scope, decision identifiers, and qualified
pull request references such as `[PR:example-org/tools#7]`. Documents and
issues open in Issues, and decision links open the referenced decision.
Canonical pull request links open in PRs when available, with GitHub in the
browser as the fallback. GitHub links to specific tabs or comments retain
their destination. Markdown links and code keep their original text.

A decision's linked issues open in the Space that answers the `issues`
contract, as Channels and web Spaces open them. The Space declares
`requests issues@1/current-scope`, asks for the scope, builds
`{api_origin}/v1/issues/{identifier}` and binds it to the scope with
`IssueScope::navigation_url`, then emits `DashboardEvent::Navigate` with
`MessageKey::request::<CurrentScope>()` as the responder key. The shell calls
the answering Space's `open_link` and switches to it. With no answering
Space, or an identifier outside its scope, the Space shows a notice instead.
Nothing opens once the decision it was listed under was read for an account
that is no longer signed in. The declared role is in
[the Spaces audit](spaces-audit.md#declared-contracts).

The navigation carries an explicit `origin` for the destination's Back: the
open page (key `decision:<epoch>:<id>`), or, when the list shows, the
decision selected there (key `decision-row:<epoch>:<id>`), named by its
title. `Dashboard::return_location` gives the open page alone, for the
shell's own history. On a Back, `return_to` opens that page again, or shows
the list with that decision selected when the list still holds it. The
account epoch in the key changes on every account change, so a Back to a
place shown for a previous account does not return there.

## Multiple-choice proposals

A captain can ask a question that opens the same proposal in Channels and
Decisions. **Approve recommendation** accepts the recommended option. To accept
another option, select it and use **Confirm choice**. **Reject** records a
rejection. Decisions displays the accepted option on the proposal. If the chat
answer window has ended, use **Open decision** in Channels to answer in
Decisions.

## Answer changes and comments

`GET /decisions/:id` carries `canChangeAnswer` and `answerChanges`. Change
answer sends `PUT /decisions/:id/answer` with the decision's version, the
new status, the option, any notes and the reason. A document or design
approval moves between approved and changes requested: **Request changes**
sends `selectedOptionId: request-changes` with the required `revisionNotes`,
and **Approve document** or **Approve design** sends the approve option. No
approval rule version is sent, since an answered decision shows the rule it
was first answered under. A 409 keeps the dialog's choice and reason and
reads the decision again: a changed decision offers Use current version, an
unchanged one says the API refused the answer itself. The page lists
`answerChanges` newest first.

Comments read `GET /decisions/:id/comments` (50 roots a page, oldest first)
once the page shows, and `GET /decisions/:id/comments/:root/replies` each
time a thread opens. Posts, edits (`PUT`) and deletes (`POST …/delete`) send
the version shown and are attempted once. A 404 on the first read hides the
section, for servers without decision comments. Nothing can be written in an
archived project. The new comment, each reply and each edit keep their own
draft, and each decision keeps its drafts, with a write sent from them,
while the person browses others. While a page is open, the Space follows its
project's update stream (`GET /updates?project=<id>`), across that project's
decisions until the page closes: a `decisionChanged` hint for the open
decision reads its comments again, or the page and comments for any other
action, keeping what shows until the read lands. Comments are also read
again with the page when that stream opens without
[resuming](issues.md#live-updates), on Refresh, after the Space's own writes,
and when the Space is shown again with comments read over a minute before. @mention
completion reads `GET /users?project=<id>`, the active people who can see
the project, through `Client::mention_candidates`; the Framework's
`MentionCompletion` and `CommentRow` are the same ones the Issues comment
editors and timeline use.

## Stored choices and privacy

`state.json` keeps `decisions.view`, `decisions.maker`, `decisions.project`,
`decisions.navigator` and `decisions.inspector`. Without a saved view the
list opens on Proposed. The tag and the search are not kept. Decision content stays in memory: the Space has no agent tools,
chat context (`agent_context` is empty and row menus leave chat out),
full-text index, notifications or cache. It follows the update stream only
while a decision's page is open, and keeps nothing it hears.

## Fixtures and tests

`scripts/subspace_api_test_server.py` serves three fictional decisions
(superseded, accepted and proposed) with the list's filters, so
`make capture` with `CAPTURE_STATE` choosing `decisions` shows the Space with
fixture data. The crate's tests use their own fictional decisions in
`src/fixtures.rs`: pure tests of the query, grouping, folds, counts, wording,
peek and page facts, and headless tests of the list, the navigator, the
toolbar, the inspector, the page and the linked-issue navigation.
`src/fixtures/accounts.rs` switches between two fictional signed-in
accounts, so the account tests show what an account change, a sign-out and
an answer read for the previous account each leave on screen.

### Design approval decisions

A design approval links to the exact document revision. Open it and select
an embedded screenshot to inspect the design evidence. Choose
**Approve design** to approve that revision, or **Request changes** to record
feedback. The changes request keeps implementation blocked and leaves the
notes on the decision for the recording captain.
