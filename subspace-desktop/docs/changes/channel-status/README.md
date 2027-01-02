# Channel status and personal requests

A channel with an enabled status opens on its briefing. Readers can
inspect prior revisions or open Messages for the normal transcript,
search results, replies and drafts. The member inspector starts closed.
The author’s role and channel glyph use the selected Fleet universe in
both the current and historical views. Changing universe leaves identities
and channel routes alone.

## Waiting on you

Read the officer’s headline and progress first. Every request appears below
them, urgent first and then oldest first. Each row opens its own destination.
The officer’s next step and Ask button follow the list. An assigned request
can arrive before the first briefing. It counts once across the two channels
and does not turn on message suppression by itself.

[Compare the layouts](evidence/briefing-review.png) ·
[Before](evidence/briefing-before.png) · [After](evidence/briefing-after.png)

For this comparison only, add three synthetic NAV-2 questions to the two
shared fixture requests on both revisions. Use the same IDs on Lark and
Starbase. At 1280 × 900 check that the five destinations and Ask fit in the
reading pane, with a count of five in Comms. The role and request order
checks also run in Movies and Business.

## Fixture screenshots

The merge and decision each appear once in Comms across both channels.
The fixture uses the Twilight Two theme and a synthetic fleet.

| Universe | Channel | Review | Source |
|---|---|---|---|
| Space | Starbase | [Rear admiral](evidence/starbase-review.png) | [Screenshot](evidence/starbase.png) |
| Movies | Lark | [Actor](evidence/movies-review.png) | [Screenshot](evidence/movies.png) |
| Business | Office | [Head of Engineering](evidence/business-review.png) | [Screenshot](evidence/business.png) |

### Thread replies

The shared sample has no matching IRC history. For both builds, use the
Aurora fixture in Twilight Two at 1280 × 900. Add two channel questions
to the Starbase and Lark status fixtures. Give the first the root message
ID of the NAV-2 thread from the local IRC history fixture. Leave the second
without a root. Open each from Starbase in a fresh capture.

| Review | Before | After |
|---|---|---|
| [Request buttons](evidence/status-review.png) | [Two channel requests](evidence/status-before.png) | [Separate destinations](evidence/status-after.png) |
| [Reply](evidence/reply-review.png) | [Channel draft](evidence/reply-before.png) | [Lark thread](evidence/reply-after.png) |
| [Ask in channel](evidence/ask-review.png) | [Request ID](evidence/ask-before.png) | [Request text](evidence/ask-after.png) |

## Reader contract

An all-clear requires a current, connected, explicitly confirmed briefing
with an author, no generated fallback and no requests for the reader.
A missing `confirmed` field defaults to false. Known requests remain visible
while confirmation is pending. Both ship and Starbase keep routine changes
and unconfirmed summaries quiet. An expired deadline shows **Status overdue**.
Failed reads and unverifiable coverage show **Status unverified**. These
warnings survive a missing briefing. Reconnecting with a valid snapshot
withholds the all-clear quietly until a fresh read succeeds. A prior read
failure stays visible through the reconnect. [Compare the pending fixture before
and after the change](evidence/quiet-review.png) with two live requests.

A channel question or approval can carry an IRC `threadRootId`. The fleet
and originating ship determine the channel, including when a reader opens
the request from Starbase or Comms. **Reply** opens Messages and focuses
the original thread's editor. Load missing history by message ID and check
that the request still belongs to the selected channel before moving focus.

Without a usable root, **Ask in channel** includes the request text in an
empty channel draft. A missing original after a history read gives the same
fallback with a notice. Preserve channel and thread drafts. Never infer a
thread from request text, request IDs or the most recent message. Cover
these paths in the briefing tests with the fixture fleet.

A review or merge opens the canonical pull request.
Opening a link never resolves it. Each new snapshot replaces the action list
independently of the narrative revision, so resolving a decision cannot
remove an outstanding merge.

While it runs with verified fleet memberships, Channels follows
`GET /api/v1/updates?badges=true` and reads
`GET /api/v1/fleets/{id}/channel-statuses` for a fleet when the API announces
that its statuses changed. It reads every fleet when that stream opens without
[resuming](../../issues.md#live-updates), and otherwise only those whose number
of requests differs from
`GET /api/v1/me/channel-request-counts`, as an officer that has stopped
announces none. It also reads every fleet when
access changes, when a person opens or returns to Channels or opens Status, and
on live issue and decision hints in the subscribed projects. It reads none for
what the PRs Space reads from GitHub: a status shows what the API knows of a pull
request. Bursts within one second share a read. A reply that was asked for before
access changed is dropped. While Channels is in front, a fleet is
also read again just after the first of its officers is overdue and at least
every two minutes, since an officer that stops renewing announces nothing, and
when its window comes back to the front, as after the computer slept.
Behind another Space nothing is read by age. The API announces the fleets a
person operates (`GET /api/v1/me/fleets`). One they only observe is read every
15 seconds, and so is every fleet after a failed read, while the stream is down
and with an API that does not announce statuses. The web app reads the fleets a person operates by the same rules. Channels maps the selected
initiative’s fleet IDs and captain ship IDs to unique roster channels.
The shared channel has no ship ID. Command and audit stay on Messages.
A disabled, missing or unsupported route leaves the transcript available.

A transient failure keeps the last successful projection for that reader
and marks it unverified for up to ten minutes from the last successful
read, or from when the stream that vouched for it dropped. A refusal, account change or loss of verified membership removes
access to the projection. No access to one fleet removes that fleet; a sign-in
that ended removes all of them at once. No briefing or request body
is written to the transcript or its local cache. History reads use
`GET /api/v1/fleets/{id}/channel-status` with an optional ship ID and
exclusive revision cursor.

Comms orders urgent requests first, then oldest first with an ID tie-break.
Each ship and Starbase shows its own unread requests. Channels and Comms
count the same ID once per fleet, even when it appears on both pages.
Reading Status acknowledges nothing. Opening a request or using **Mark all
read** dismisses its alert across views. Escalation alerts again. Only the
source service resolves a request. Desktop stores fingerprints of request
and delivery receipts per reader in local preferences. They survive restart.

For enabled ships, Starbase and Command, a verified officer or crew member
raises attention through a request. Even a direct reply to a broadcast the
reader sent stays in Messages. Other senders, including unverified nicks,
can address the reader explicitly (`@nick`, leading `nick:` or `nick,`)
or reply to the reader’s own message. A keyword alone adds no badge.
Native delivery and message counts use the same rule.
An offline or pending briefing cannot turn old progress into new alerts.

Request notifications open Comms. Mention notifications open Messages.
Returning to a channel after switching tabs or reconnecting opens Status
again. Drafts remain available under Messages.

![Two shared requests in Channels and Comms](evidence/attention-review.png)

Compare the [previous navigator](evidence/attention-before.png) with the
[updated counts](evidence/attention-after.png). Choose **Mark all read**
in the fixture and check both pages still list both requests.

## Fixture checks

Run `cargo test -p subspace-irc-board --lib` under the pinned toolchain
and `python3 -I scripts/test-subspace-api-test-server.py`.
Use the [desktop capture fixture](../../capture.md) with
`CAPTURE_MANAGED_IRC=1 CAPTURE_CHANNEL_STATUS=1` and Twilight Two.
Open Aurora's shared channel and Lark in Space, Movies and Business.
Check the role names, one merge and one decision in Comms, the prior revision,
the return to Messages and an unsent Ask draft. Repeat without
`CAPTURE_CHANNEL_STATUS` to verify transcript behaviour on an older API.

## Board checklist for Channels

[Before](evidence/lark-before-review.png) shows the transcript and inspector.
The [source](evidence/lark-before.png) reuses the v0.16.0 Lark fixture from
[inline references](../channels-inline-references/evidence/overview-after.png).
The three captures above show the new default for enabled channels.

- [x] Identity, title, icon, registration, artwork and process retention stay
  with the existing Channels board. No additional board or process is needed.
- [x] Keep the conversation dock because each tab owns its transcript, draft
  and thread. The navigator, its top placement, toolbar and inspector switches
  use the existing shell. The status tabs sit below the conversation header.
- [x] Use the workspace text edge, reading width and theme tokens. The
  fixture cards show the aligned strips, navigator and single reading column.
  Existing GPUI Kit controls compose the view. No new gallery component.
- [x] Keep connection, sync, busy state and counts in the existing shell.
  The tabs and actions belong to the selected conversation. No new toolbar
  command, shortcut, dialog, menu or quit warning is needed.
- [x] Messages remains available during initial load and when publication is
  disabled. Unverified data has a time limit and refresh retries automatically.
- [x] Use the existing service, account and notification settings. The fleet
  controls publication. Tab selection remains local to the session. Store
  only opaque reader and alert fingerprints for request acknowledgements
  and notification delivery. No new secret or config file.
- [x] Keep personalised status out of storage, startup caches, the full-text
  index, index metadata and agent context because access can change. Fetch
  asynchronously in the Channels process with its own coverage deadline.
- [x] Keep transcript search, find, recent items and message navigation in
  Messages. Status is a single current item with a separate revision list.
- [x] No MCP, app-only or cloud tools, task subjects or new CLI actions.
  The guide covers the reader controls. No tool catalogue changes.
- [x] Use existing process notifications and badges. Open requests in Comms
  and message mentions in their conversations.
- [x] Update the in-app guide and link this record from the documentation
  index. Board registration and the board directory entry are unchanged.
- [x] Reuse the initiative catalogue, fleet presentation and navigation
  contracts for source links. No new globals, board dependencies, direct
  browser URLs, citations or cross-board contracts.
- [x] No status publication from the client. Keep reader failures free of
  message text and credentials. No additional diagnostic config path.
- [x] Cover scope, attention, freshness and navigation in headless tests.
  Use the isolated capture build for visual evidence.
