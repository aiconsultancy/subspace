# Fleet Console Movies and Business boards

Back to the [change records](../README.md).

## Intent

Give the Movies and Business universes their own Fleet Console views in
place of the flat roster they shared. Movies reads as a film production:
slates, sets, runners as film frames and the day's takes. Business reads as
an engineering organisation: an org chart of teams, engineer cards, a
standup and delivery per hour. Space stays as it is.

## Spec

- **Fleets tier.** Movies shows a slate titled Productions and a card per
  production with its sets as frames. Business shows a card per engineering
  group with a row per team.
- **Fleet tier.** Movies shows the production slate, the director's monitor,
  a card per set with its runners as film frames, and Dailies: every take per
  set over the last 12 hours. Business shows the group, the head of
  engineering and host load, an org chart of team cards with a segment per
  engineer, and Delivery: tasks finished per team in each of the last 12
  hours, with failed and unconfirmed tasks marked.
- **Ship tier.** Movies shows the set's slate and actor, a storyboard shot
  per runner and Dailies per runner. Business shows the team and its tech
  lead, an engineer card each, and a standup with Done, In progress, Up next
  and Needs a look over the last 12 hours.
- **Crew tier.** Movies shows the runner's slate, what is rolling now, the
  reel (every take in 24 hours on a ring), project cards, stand-ins and the
  take log. Business shows the engineer, the current task, pull request,
  issue and next task with helpers, a 24-hour worklog per project and the
  recent tasks.
- **Words.** Movies lamps read ROLLING, STANDBY (queued work only), IDLE,
  UNCERTAIN and UNAVAILABLE. Business statuses read In progress, Waiting,
  Idle, Needs a look and Unavailable. The inspector, breadcrumb toolbar,
  tooltips, hints, chat context and the screen-reader description use them.
- **Motion.** Opening a tier in Movies snaps the clapstick shut in 120 ms,
  then the film rolls in; going back rolls the other way with no clap. Only
  ROLLING lamps pulse. Business slides the panels sideways and draws the org
  chart's line down into the card you opened; a status change fades in
  place. Reduced motion dissolves, with no pulse or fade.
- **Layout.** Every board fits the stage's width: Movies sets go from two
  columns to one, Business teams from four to two to one, and text
  truncates or wraps. A board taller than the stage scrolls up and down with
  the wheel and the arrow, Page Up, Page Down, Home and End keys, and
  focusing an inspector row brings its card into view. The tier stack and
  hints sit in a footer band along the stage's foot, and the board scrolls
  in the stage above it, so no card or text is under them. Nothing scrolls
  sideways.
- **Data.** Everything shown comes from the Fleet API. Counts of finished
  work use each context's retained outcomes and its total; any count that
  may miss older outcomes shows `+`, including Delivery's totals and the
  standup's columns. A failed take is an abandoned task. Movies counts every
  take; Business counts only completed tasks as done.
- **Work issue.** The issue beside a member's current work comes from the
  task in flight and its own project's branch and pull request, and from
  that project's queue only when nothing is running.
- **Unavailable sets and teams.** When a gateway is not answering, its lead
  reads Unavailable and Not answering, its queue reads Queue unknown, its
  facts read `—`, its Delivery row is drawn empty with a total of `—`, and
  its Dailies lane reads Unavailable. Nothing claims zero work.
- **Inspector crew bars.** A ship row shows one mark per crew member while
  they fit an 84 px budget (nine in Movies, six in Business). A bigger crew
  shows one bar split by state, so the row never widens the inspector.
- **Cost.** A board at rest draws only what is in view, plus a margin, and
  keeps frames coming only while a lamp pulse or fade is in view. A clock
  tick redraws a board, so its charts and hit targets stay in step.

### Adapted from the mock-ups

- Channel names and the Open channel and Office buttons are replaced by the
  transport, as the API does not send channel names. The call sheet button is
  left out.
- Takes are labelled by project, not numbered, because outcomes are merged
  across contexts and older ones are not retained. The runner slate's Take
  fact counts every outcome the runner's contexts have recorded.
- The API sends no numeric progress, so the current task shows its phase and
  progress text instead of a bar or a file count.
- The slate date is the local clock and Up is the host's uptime.
- The actor and director panels reuse the monitor card, without a radial glow.
- The Needs a look note says which tasks it holds, without "until someone
  opens them", as the API does not record that.
- Delivery cells carry no tooltips; the inspector lists the tasks.
- The Fleets tier boards are new designs in the style of the mock-ups.

## Delivery

`mise run test` in the Space folder runs 508 tests, all passing. New tests
cover the column steps for sets and teams, no drawing or hit target past the
stage's sides at seven widths, even borders, inspector reach for every set,
team, runner and engineer, words per universe, the outcome selectors behind
Dailies, Delivery and the standup, text wrapping, board scrolling, status
fades, the toolbar's counts, the clapstick phase, the org line, content
ending above the footer band at several stage sizes, and Space frames
unchanged. Later tests cover completed-only done counts in Business, `+` on
partial totals, unavailable sets and teams, Delivery marks within their own
cell at narrow widths, finished takes painted over live work, reel arc hit
targets, the wheel handing over to the page at a board's ends and holding
during a transition, the deferred reveal, the work issue, culling, the crew
bar's budget and one frame loop at a time.

Space was compared with the code on `main` before this change, on the sample fleet at
three widths, with and without reduced motion: its frames, inspector panels,
breadcrumbs and screen-reader descriptions are identical.

Every Movies and Business tier was checked in a browser on the sample
fleets at 1,440 pixels wide, and the Fleets tier at 700 pixels in Movies
and Space. Business was checked again at 1,440 and 375 pixels after the
review fixes: the unavailable team, Delivery at a narrow stage, the wheel
reaching the page at a board's foot, and crew bars of 5 to 20 members.

### Screenshot evidence

Review cards, made with Capn from the captures beside them (each card's JSON
spec sits next to it):

- [Movies fleet tier](evidence/movies-fleet-review.png): before, an
  `origin/main` build, [the roster](evidence/movies-fleet-before.png); after,
  [the production board](evidence/movies-fleet-after.png).
- [Business fleet tier](evidence/business-fleet-review.png): before, an
  `origin/main` build, [the roster](evidence/business-fleet-before.png); after,
  [the engineering group board](evidence/business-fleet-after.png).

The captures use the Twilight Two theme and the live, fictional aurora fleet
in a 1440 × 900 window, with the fixture held still. Each universe was
captured from this branch and from an `origin/main` checkout with the same
settings and steps:

```sh
CAPTURE_THEME="Twilight Two" CAPTURE_FLEET_API=1 CAPTURE_FLEET=1 CAPTURE_FLEET_TICK=0 \
CAPTURE_STATE='{"app.dashboard":"fleet-console","app.window":"[40,40,1440,900]","app.fleet-universe":"movies"}' \
make capture OUT=dist/capture STEPS='wait:9000;shot:movies-fleet-after'
```

For Business, set `"app.fleet-universe":"business"` and name the shot
`business-fleet-after`; the `origin/main` captures are named `…-before`. The
captures are at twice the window's size; each was scaled to 1600 pixels wide
(`sips --resampleWidth 1600`) before committing.

The set and team, and runner and engineer tiers have no capture: in the
capture build, `click:` steps forwarded to Fleet Console's page do not reach
it, on `origin/main` as on this branch, so the capture cannot open a set or
team. The browser check under Delivery covers those tiers.

## Tasks

- [x] Words for statuses and terms per universe.
- [x] Outcome selectors for Dailies, Delivery, the standup and today's counts.
- [x] Movies tiers, the clapstick and the film roll.
- [x] Business tiers, status fades, the panel slide and the org line.
- [x] Vertical scrolling for tall boards and reveal on inspector focus.
- [x] Inspector, toolbar and hints in each universe's words.
- [x] Remove the shared roster.
- [x] Tests and the Space README.

### Board checklist for Fleet Console

| Checklist item | Implementation or applicability |
| --- | --- |
| Identity, registration, artwork and retention | Unchanged: the existing Fleet Console registration, artwork and lifecycle apply. |
| Workspace, text edge, strips and top navigator | The board keeps the existing Web Space shell; only the stage's drawing and the inspector's sections change per universe. |
| Docks, design guide and components | The inspector keeps its components and adds a tally row and a crew strip per ship. Cards use theme tones and even borders. |
| Status, toolbar, palette, keys, menus and quit warnings | The toolbar shows each tier's numbers in the universe's words. The stage adds the arrow, Page Up, Page Down, Home and End keys for scrolling. No new menus, dialogs or processes. |
| Empty, loading and error states | Each board draws the shared empty and loading states; unavailable sets and teams show the gateway's reason. |
| Settings, service connection, secret keys and feature flags | Not applicable because the universe is the existing Appearance preference and no setting or secret is added. |
| Stored choices, cache and refresh | Scroll offsets are kept per tier in memory and cleared when the universe changes. Data refresh is unchanged. |
| Search, recent items, index and references | Not applicable because no searchable item types or references are added. |
| Agent tools, cloud tasks, MCP and CLI | Not applicable because no agent-facing actions are added. |
| Chat context | The crew context and tier description use the universe's status words; the context stays bounded to the selection. |
| Notifications and badges | Unchanged. |
| Help and documentation | The [Fleet Console README](../../../web-spaces/fleet-console/README.md#movies-and-business) describes the boards. |
| Contracts and Framework state | Not applicable because no contract or Framework state changes. |
| Links, logs and diagnostics | Not applicable because no link targets or diagnostics are added. |
| Tests and screenshots | Console tests cover the boards, words, motion and layout. Screenshots belong in the pull request. |
