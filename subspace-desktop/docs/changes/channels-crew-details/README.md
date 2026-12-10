# Channels crew details

## Intent

SUB-68 adds a crew view to the Ship tab so that people can see what a
crew member is doing across projects without leaving the conversation.

## Delivery

Select a crew member in the Ship tab. The inspector shows their state,
model and current task, and each project's Git state and pull request.
**Back to Ship** restores the crew list's scroll position and focuses the crew
row. **Open PR** uses the existing
pull request navigation. Branch diffs and activity are separate work.
The roster initially shows up to 24 members. **Show all N members** expands
only the rows Stargate sent, in the same scrolling inspector. The Ship tab
labels a partial roster; finding omitted members is separate work (STAR-14).
Without the Fleet API service or a route to the member, the rows are plain text.

The view reads the crew detail endpoint in the background and refreshes it
when the member changes on the live roster. Routine changes such as Git's
last check time or a queue count neither start a read nor discard one in
flight. A current task's identity, status or `updatedAt` queues a roster-driven
read, with at most one follow-up. The roster carries the first 180 code points
of the summary, the first 80 of the phase, and the last 400 of progress, with
no ellipsis. When timestamps establish a strictly newer feed revision of the
same task, the view compares each field with the fetched reply, not the roster
at request start. An exact match or a matching capped head or tail keeps the
fetched text. Other fields are replaced whole by their roster value; a value at
the cap is marked with an ellipsis at the cut edge and a note. The newer feed
also supplies the task status. If the follow-up read fails, the marked preview
stays visible. A definitely newer fetched task takes precedence even over a
roster task with a different ID. Missing timestamps alone do not establish
which task is newer. A divergent preview for the same revision keeps the
fetched text and queues one reread; replaying that preview does not poll.
A task assignment change invalidates an older in-flight response, not
detail already held for the same crew member. If the roster catches up to
the fetched task and revision in the same project, the confirmed text
survives even a failed reread. A strictly newer observation of a different
checkout brings its own pull request state, including a known absence. An
older observation keeps the held checkout and pull request together. This
does not change which task revision supplies the text. A partial roster keeps
held details for omitted projects and verifies an omitted member through
the member detail route. Confirmed removal, an unavailable roster or a change
of member identity or fleet connection discards the held detail. Directory
changes also drop the old request and allow a new one without waiting for
it. A transient failure offers **Try again**
and up to five automatic retries, with delays of one to 16 seconds or
the gateway's longer requested wait (up to 30 seconds). Reloading Channels
or reconnecting to the fleet also rearms the read. Opening a thread or Comms
pauses detail reads. Showing a retained view rearms the read and ignores any
older response. A 404 falls back to the roster without polling or offering
**Try again**. Its cut markers remain, and its notes identify roster text
without promising that full detail will load. Showing the detail again,
Reload, a reconnect or a returning member each probes the route.
Only a successful crew reply with `taskText: "full"` confirms full task text.
Other successful replies still show all text they supplied, with the same
pager and a note that Stargate may have shortened or replaced parts of it.
A subsequent reply marked `full` clears the note. The 404 fallback is separate.
Each project's current task text displays in 512-code-point pages with no
truncation. Each field's Previous, Next and page-count jump menu sit below its
value and fit the minimum 260 px inspector. The member header shows the primary
task's ID and status without repeating its text. Control and bidirectional
formatting codes are shown as code-point markers, including tabs and line
breaks in task fields.

The crew detail read budgets 15 tasks per project context, each with two
64,000-code-point fields at up to six JSON bytes per code point. It multiplies
that budget by the member's context count in the latest roster (at least one),
then rounds it up to a power of two to allow for JSON metadata: 16 MiB for one
context, 32 MiB for two, and 64 MiB for three. If the cap grows during a read,
one follow-up uses the larger cap unless a successful read already used a
cap large enough. A partial roster may omit some of a member's project
contexts. Only if that read exceeds its cap does the client try once more,
up to 128 MiB for the pinned gateway's maximum of nine contexts. A reply
beyond that limit shows the marked roster text and
explains that the gateway's reply was larger than any valid one. Malformed
JSON does not trigger another read at the same cap. A 404 or Retry-After
retains its usual handling. Fleet and ship reads still allow 8 MiB.

## Verification

- The Fleet client tests cover the read, the task-text marker, missing route,
  response identity and JSON budgets for different context counts.
- The Channels tests cover roster changes, whole Git observations, checkout
  changes and pull request identity, including same-revision previews and
  a context added during a read. Ordering tests cover a newer feed both
  before and during a read, a failed follow-up, field and status changes, a
  fetched successor and missing timestamps. Ship tab tests check accessible
  names, keyboard focus, clearing detail on a buffer change, and paging to the
  end of a 64,000-code-point progress field at the minimum inspector width
  without losing control markers. The detail render tests check the cut marks
  and notes, their removal on receipt of full text, neutral notes when the
  detail route returns 404, and paging of unchanged text returned by gateways
  that don't confirm completeness.

### Captures

Captured on Linux with `make capture` in Twilight Two at 1440 × 900, using
the fictional Fleet API and loopback IRC fixtures described in
[Desktop capture](../../capture.md). The Ship tab stays beside the open
conversation as the inspector moves from the roster to a crew member.

![Lark’s crew roster with the shared crew rows beside the conversation](evidence/ship-crew-roster.png)

![Lark’s Ship tab labels the 20 delivered members as a partial roster](evidence/ship-crew-partial-roster.png)

![Quill’s confirmed crew detail, with the pager below Progress](evidence/crew-detail-quill.png)

![An older successful reply shows all the text it supplied and one note about completeness](evidence/crew-detail-legacy.png)

![A missing crew-detail route falls back to roster data and marks the progress tail with an ellipsis and a neutral note](evidence/crew-detail-roster-preview.png)

![Quill’s detail keeps the marked roster preview and explains that the reply exceeded the size limit](evidence/crew-detail-over-cap.png)

![The open crew view shows the Settings › Fleets hint after the fleet token is cleared and the roster is unavailable](evidence/crew-detail-no-token.png)

![After a failed refresh, Quill’s new maps checkout shows no pull request instead of offering the old checkout’s Open PR action](evidence/crew-detail-new-checkout.png)

Quill's confirmed progress exceeds one page. The Fleet API fixture ran with
`--tick 0` to keep routine task updates from changing the captures. The
missing-token view did not change. The target branch has no crew detail
view to capture. The Fleet API fixture defaults to confirmed detail and can
also simulate an older HTTP 200 reply (`--crew-detail-mode old-200`) or a
missing route (`not-found`).

To reproduce the three round-10 captures, run `scripts/irc-test-server.sh`
and `python3 scripts/irc-history-fixture.py --server 127.0.0.1:16667 --status`
from `subspace-desktop` in separate terminals. Wait for the history fixture
to report that it posted the lines. Then, from `subspace-desktop`, set up the
same Channels view:

```sh
mkdir -p .cache
cat > .cache/crew-capture-irc.json <<'EOF'
{"networks":[{"id":"local","name":"Aurora","host":"127.0.0.1","port":16667,"tls":false,"nickname":"subspace",
"channels":["#aurora-starbase","#aurora-command","#aurora-castor","#aurora-lark","#aurora-ouzel","#aurora-vireo","#design","#releases"]}],"highlights":[]}
EOF
export CAPTURE_THEME='Twilight Two' CAPTURE_IRC_CONFIG=.cache/crew-capture-irc.json
export CAPTURE_FLEET=1 CAPTURE_FLEET_API=1 CAPTURE_FLEET_IRC_PORT=16667 CAPTURE_FLEET_TICK=0
export CAPTURE_STATE='{"app.dashboard":"irc","app.window":"[0,0,1440,900]",
"irc.dock-layout":"{\"center\":{\"kind\":\"tabs\",\"buffers\":[{\"network\":\"local\",\"target\":{\"Channel\":\"#aurora-lark\"}}],\"active\":0}}"}'
crew_steps='wait:5000;move:321,55;click:321,55;wait:400;type:Fallow;wait:700;move:321,125;click:321,125;wait:4500'
crew_steps="$crew_steps;move:68,247;click:68,247;wait:3000;move:1155,55;click:1155,55;wait:1000"
```

For `ship-crew-partial-roster.png` and `crew-detail-over-cap.png`, start
`fleet_api_test_server.py` through `make capture` in `--crew-detail-mode over-cap`.
It delivers a 20-member partial Lark roster and a reply one byte above 128 MiB
on Quill's detail route:

```sh
CAPTURE_CREW_DETAIL_MODE=over-cap make capture OUT=.cache/crew-over-cap \
  STEPS="$crew_steps;move:16,840;wait:500;shot:ship-crew-partial-roster;click:1174,282;move:16,840;wait:4500;shot:crew-detail-over-cap"
```

For `crew-detail-new-checkout.png`, use `--crew-detail-mode checkout-update`.
The first Quill read returns the old Maps checkout with a PR. Three seconds
later the fixture sends one partial-roster update with the new checkout and
no PR, then answers the refresh with the wrong ship ID so the client rejects it:

```sh
CAPTURE_CREW_DETAIL_MODE=checkout-update make capture OUT=.cache/crew-checkout-update \
  STEPS="$crew_steps;click:1174,282;move:16,840;wait:7000;shot:crew-detail-new-checkout"
```

## Crew inspector layout

The crew inspector uses the wider fact labels for member and project details,
including task text. Values share one alignment across the view. In a narrow
dock, the labels give back space for long values.

The member's status sits beside their name. A quiet rule separates projects
so their tasks and checkout details can be scanned as groups. The name and
project titles are also headings for assistive technology.

- [x] Check the label and value columns at normal and narrow dock widths in
  a headless layout test.
- [x] Capture the change in Twilight Two with the fictional Aurora fleet.

![Crew details on main before the layout change](evidence/crew-layout-before.png)
![Aligned crew details and the compact member heading](evidence/crew-layout-after.png)
![Crew details in a narrow dock](evidence/crew-layout-narrow.png)
![Two project groups in the checkout-update fixture’s refresh fallback](evidence/crew-layout-projects.png)

## Space checklist

This extends the existing Channels inspector, without adding a board,
changing its zones or adding a command, setting or board-to-board role.
The inspector uses shared sections and action components, including the
crew row and page menu trigger. The existing [Channels guide](../../irc.md)
describes how to open and leave the view.
