# Isolated desktop capture

Use `make capture` from either repository directory to capture a debug build
with fictional accounts and loopback fixture APIs. The app captures its own
windows to PNG and then exits. See [UI change evidence](../AGENTS.md#ui-change-evidence)
for required states, themes and screenshot sizes.

```bash
make capture CAPTURE_SAMPLE_DATA=1 OUT=dist/capture STEPS='wait:8000;shot:main'
```

`CAPTURE_SAMPLE_DATA=1` shows the shared [sample data](#sample-data), which
needs the web app's packages.

macOS builds a temporary `.app` bundle and launches it with `open -g -n -W`,
so capture does not take the foreground. Linux builds and launches the native
executable in a private D-Bus session and a private authenticated Xvfb display.
This also works from a Wayland desktop: capture uses its own X server and
never reads the desktop session's windows or input. Each app window is raised
and repainted on that private display before its pixels are read, so overlapping
app windows are captured independently.

## Prepare PR evidence with Capn

Use `make capture` to take the screenshots, then use
[Capn](../../tools/capn/README.md) to prepare the review cards for the PR.
Run it from the repository root:

```sh
uv run tools/capn/capn.py path/to/review.json path/to/review.png
```

Start with a plain before-and-after card. View it at the size it will appear
in the PR. If you can see what's changed without hunting for it, leave out
the callouts. The [AgentsView dropdown](changes/operator-space-fleet-picker/evidence/agentsview-review.png)
is visible in a plain comparison.

For a small alignment or wording change in a full window, try the same
closer crop on both captures if it preserves enough context. If the change
is still easy to miss, or reviewers need to find several separate changes,
prefer numbered markers with a key. In the
[Channels comparison](changes/operator-space-fleet-picker/evidence/channels-review.png),
the number helps reviewers find the new fleet group among the other rows.
Put each marker beside the target and keep its label short. Use a box when
the boundary matters, or an arrow when a nearby number would leave the
exact target unclear.

Keep the spec beside the evidence so the card can be regenerated. Use one
panel for a state with no before equivalent.

Open the card and its source captures at PR size. Check that each label
points to the intended control, that sensitive data is absent and that the
text is readable. Embed the card under **Screenshots** and link to its
source captures. Use commit-pinned URLs for both. Then add the same cards to
the pull request's single evidence entry on its tracker issue, as
[UI change evidence](../AGENTS.md#ui-change-evidence) describes.

## Prerequisites

Every capture needs Node 22 or later, Git and uv (for Capn). Check them, and
the desktop's own needs below, with the preflight before you capture. It
checks locally, never signs in and never installs anything. With the skills
installer:

```sh
node ~/.subspace/bin/subspace_evidence.mjs doctor --capture desktop
```

The [`subspace-evidence` skill](../../agent-skills/skills/subspace-evidence/SKILL.md)
gives the plugin and deployment-kit forms. Windows desktop capture is not
supported yet (SUB-155).

On Linux, install the repository's pinned mise toolchain and the native build
prerequisites. The runtime needs `dbus-run-session`,
`dbus-daemon`, system fonts, `xvfb-run`, `Xvfb`, `xauth` and a Vulkan driver. Mesa lavapipe supplies software
Vulkan when no GPU is available.
On Ubuntu 24.04 these runtime packages are `dbus-daemon`, `fonts-dejavu-core`,
`libvulkan1`, `mesa-vulkan-drivers`, `xvfb` and `xauth`.

An X server alone does not provide the GPU API. If GPUI reports no suitable
adapter or cannot initialise its renderer, check that the Vulkan loader and
a usable driver are installed.

## Sample data

Pass `CAPTURE_SAMPLE_DATA=1` to show the shared
[sample data](../../subspace-web/docs/sample-data.md), which the web app's
mock mode and the public demo show too:

```bash
make capture CAPTURE_SAMPLE_DATA=1 CAPTURE_THEME="Twilight Two" OUT=dist/capture STEPS='wait:8000;shot:main'
```

It serves the web app's mock API on loopback in place of the Subspace API
fixture below, so it needs that project's Node and packages: run
`mise install` and `mise run deps` in `subspace-web/` first. Use it for every
capture that the shared data can show. The options that change the Subspace
API fixture, such as `CAPTURE_DECISION_SCENARIO` or `CAPTURE_FLEET`, do not
apply to it, and capture refuses them together.

The other fixtures tell the same story with `--sample-data`, which capture
passes for you:

- **PRs and Actions.** `scripts/github_sample_data.py` has the open pull
  requests of `marsh/portal` and `marsh/tracker`, as `ada` sees them. To show
  one opened, use `marsh/portal#26`: only it has files of its own.
- **Fleets.** With `CAPTURE_FLEET_API=1`, `scripts/fleet_sample_data.py` has
  the Example fleet, held still, and the sample data lists the fixture's
  address as that fleet's `fleetApiUrl`. The options that tell the aurora
  fleet's story are refused: `CAPTURE_FLEET_TICK`, `CAPTURE_FLEET_ENGINEER`,
  `CAPTURE_FLEET_TOKEN=moved`, and `CAPTURE_CREW_DETAIL_MODE=over-cap` and
  `checkout-update`.

`scripts/test-sample-data.py` compares both, and the channel conversation,
with the web app's data. When it fails, change the fixture: the web app's data
decides.

Lynx's checkout opens in PRs once the app has loaded the fleet. On macOS,
start in Fleet Console:

```bash
make capture CAPTURE_SAMPLE_DATA=1 CAPTURE_FLEET_API=1 \
  CAPTURE_STATE='{"app.dashboard":"fleet-console"}' OUT=dist/capture \
  STEPS='wait:12000;shot:fleet;link:github,subspace-crew-diff://open?fleet=00000000-0000-4000-8000-000000000040&ship=example-perseus&member=lynx&project=portal;wait:5000;shot:checkout'
```

On Linux, open **Settings › Fleets** before the `link:` step instead, as the
[Fleet fixture](#fleet-fixture) explains.

For Channels, start the loopback IRC server, play the conversation that
belongs to the data, and connect as `ada`, whom the data signs in:

```bash
export IRC_TEST_LISTEN=127.0.0.1:16701
scripts/irc-test-server.sh &
python3 -B scripts/irc-history-fixture.py --server "$IRC_TEST_LISTEN" --sample-data --thread --reactions --status &
```

The fixture waits for the server, then takes about 40 seconds. When it has
printed `played 2 threads in #example-beacon`, capture:

```bash
mkdir -p dist
cat > dist/irc.json <<'JSON'
{"networks": [{"id": "local", "name": "Example fleet", "host": "127.0.0.1", "port": 16701, "tls": false,
  "nickname": "ada", "channels": ["#example-starbase", "#example-beacon"]}]}
JSON
make capture CAPTURE_SAMPLE_DATA=1 CAPTURE_THEME="Twilight Two" CAPTURE_FLEET_IRC_PORT=16701 \
  CAPTURE_IRC_CONFIG=dist/irc.json OUT=dist/capture \
  STEPS='wait:14000;click:75,385;wait:2500;click:384,121;wait:3500;shot:channels'
```

The clicks open Beacon's channel and its **Messages** tab. Without them the
picture shows the server's welcome text. Restart the server and the fixture
before each capture.

## Isolation and options

The app starts under `env -i` with a fresh HOME, separate XDG directories,
fictional `octo-dev` accounts (`ada` and `ada_work` with the sample data) and a
fixture `gh`. Its GitHub and Subspace API
URLs point to temporary loopback servers. A private file contains the fixture
bearer token. Caller tokens, proxy settings, tool paths and D-Bus session
addresses are not inherited. Linux also discards the caller's X11 and Wayland
connection variables and creates its own runtime directory and X authentication
file.

Linux writes `state.json` under the fixture's `.local/state/subspace/` and
`config.json` under `.config/subspace/`. macOS keeps both under the fixture's
`Library/Application Support/subspace/`. The fixture directories, servers and
private display are removed when capture exits.

`CAPTURE_THEME` selects a theme. The fixture always writes both files, so
a capture is an existing install: without `CAPTURE_THEME` it has no saved
theme and starts in Cupertino Dark, the app's default. Screenshots for pull
requests and the README are taken in Twilight Two
(`CAPTURE_THEME="Twilight Two"`), as
[UI change evidence](../AGENTS.md#ui-change-evidence) says.
`CAPTURE_FIRST_RUN=1` writes neither file, as at a new install's first
start, which opens in Twilight Two; it refuses `CAPTURE_THEME`,
`CAPTURE_STATE`, `CAPTURE_CONFIG`, `CAPTURE_IRC_CONFIG` and
`CAPTURE_FLEET_API`. With no saved window bounds the window opens at its
default size, so add a `resize:<width>,<height>` step, such as
`resize:1440,900`, before the shot to capture it at another size.
`CAPTURE_STATE` and `CAPTURE_CONFIG` merge JSON keys into the fixture files. `CAPTURE_IRC_CONFIG` copies a configuration for a
local IRC fixture. `CAPTURE_FLEET_API=1` starts the Stargate Fleet API fixture
(see [Fleet fixture](#fleet-fixture)) and, on macOS, points the built-in Fleet
Console at it. `CAPTURE_FLEET=1` adds the fleet's issues to the Subspace API
fixture.
`CAPTURE_IRC_CREDENTIAL=1` has that fixture issue fictional IRC sign-ins
for the servers its fleets use, such as the aurora fleet's with
`CAPTURE_FLEET=1` (`POST /api/v1/me/irc-credential` with the server's `host`
and `port`; 404 for any other server, and for all without it), so Channels
keeps a network for each of them. `CAPTURE_NO_MEMBERSHIPS=1` has the
fixture's person belong to no initiative, for the state Channels and Issues
show then. `CAPTURE_API_UNREACHABLE=1` gives the app a loopback Subspace API
address nothing listens on, for the state every Space shows when the API
cannot be reached. `CAPTURE_INITIATIVES_DELAY=<seconds>` holds each
memberships read that long, for the state Channels shows while it waits for
the first. `CAPTURE_NO_UPDATES_STREAM=1` starts the Subspace API fixture
without its live updates stream. `CAPTURE_CHANGE_AFTER=<seconds>` retitles
SUB-1 that long after the first detail read to simulate a change made
elsewhere. `CAPTURE_ITEM_DELAY=<seconds>` holds each GitHub
issue or pull request detail read that long, so a Channels pull request
tile can be captured while it loads. `CAPTURE_KEEP_LOG=1` keeps the app and API fixture logs in
the output directory for diagnosis. A failed launch or render fails the
command; inspect retained logs before using the evidence.

`CAPTURE_INITIATIVE_SETTINGS=1` lets the fictional administrator create
initiatives and edit fleet assignments and repository links. Add
`CAPTURE_FLEET=1 CAPTURE_SHARED_FLEETS=1` for two assignable fleets.

`CAPTURE_HEADSCALE_SETTINGS=1` serves fictional paired devices in Settings.
`CAPTURE_PHONE_PAIRING=<state>` also serves **Pair a phone or tablet** in
one of `creating`, `showing`, `expired`, `unconfirmed`, `paired`, `failed` or
`signin-only`. The invite, its Headscale key and the fixture profile's private root
(`clients/subspace-api/tests/private-root.pem`) are fixed and fictional, so the
link carries `key`, `control` and `ca`; its `api` is `https://api.example.test`
in a capture build. Only the expiry, and so the code and countdown, change
between runs. `creating` delays the invite by 8 seconds, `expired` issues one
that lasts 3 seconds, `unconfirmed` issues one as short whose status reads
fail, `paired` reports a device named **Fixture phone** at the
first status read, after 3 seconds, `failed` refuses the invite, and
`signin-only` leaves the managed coordinator out, so the invite is a sign-in
invite. In an 800 by 1000 window, Headscale is at `107,482` and the button at
`362,461`, or `535,430` for `signin-only`:

```sh
CAPTURE_THEME="Twilight Two" CAPTURE_PHONE_PAIRING=showing \
  make capture OUT=docs/changes/subspace-ios/evidence \
  STEPS='resize:800,1000;wait:500;action:subspace_app::OpenSettings;wait:1500;click:107,482;wait:2500;click:362,461;wait:1500;shot:phone-pair-showing'
```

Take the shot 600 ms after the click for `creating`, and after 5.5 seconds for
`expired`, `unconfirmed` and `paired`.

`CAPTURE_FEATURES=<features>` adds Cargo features of the app to the capture
build, for evidence of a Space that the default build leaves out. Without it
the capture build is unchanged and shows neither unreleased Space. A Space
built in this way still starts off, so turn it on with `CAPTURE_CONFIG`, for
example `CAPTURE_FEATURES=space-lab
CAPTURE_CONFIG='{"boards":{"space-lab":true}}'` on macOS ARM64.

The build runs in your environment, so `SUBSPACE_BUILD_CONFIG` selects its
build configuration. A build with no API backend (`{"api_backend":
"none"}`) refuses to start with the Subspace API fixture's variables, so
capture it with `CAPTURE_NO_API=1`, which leaves them out of the app's
environment. On macOS, add `CAPTURE_FLEET_API=1` to show Fleet Console,
which such a build shows only once its own address and token are saved.

The step syntax is listed in [AGENTS.md](../AGENTS.md#ui-change-evidence).
Use `link:<space-id>,<url>` to open an internal route in a Space that accepts
it. Commas after the Space ID are part of the URL. A literal semicolon
ends the step, so percent-encode semicolons as `%3B` in the URL. An unknown
Space or a refused link fails the capture instead of taking a screenshot of
the wrong view. Put a `wait:` step before the link when its destination needs
fixture data first.

Capture uses the same steps and fixture data on both platforms. Window
decorations and text rasterisation can differ between operating systems.
macOS reads the GPUI-rendered image. The pinned GPUI version does not implement
native Linux image readback, so Linux reads pixels from the app's exact native
X11 window after presenting its frame. It does not capture the entire display.

The app embeds Inter and JetBrains Mono and registers them before it applies
the theme, so screenshots in Twilight Two use those fonts on both platforms
whether or not the machine has them installed, and start without a font
notice. Themes that name no font still use the machine's own fonts. See
[Embedded fonts](../../subspace-framework/docs/appearance.md#embedded-fonts).
Use `file-drag:x,y,path` to capture a fixture file hovering over a drop
target. Follow it with `drop:x,y,path` to capture the attached file.

For update evidence, use `update-fixture:available`, `update-fixture:download`
or `update-fixture:finished`. These steps show a fictional release and do not
install it.


## Fleet fixture

To capture the native crew diff without using the Channels drill-in, start
in Fleet Console on macOS so it starts the shared Fleet API service. Let the
fixture fleet load before opening Wren's checkout in PRs:

```bash
CAPTURE_THEME="Twilight Two" CAPTURE_FLEET_API=1 CAPTURE_FLEET=1 \
  CAPTURE_STATE='{"app.dashboard":"fleet-console"}' \
  make capture OUT=dist/capture STEPS='wait:9000;link:github,subspace-crew-diff://open?fleet=aurora&ship=aurora-lark&member=wren&project=navigation-console;wait:1000;shot:crew-diff'
```

Linux does not ship Fleet Console. Open **Settings › Fleets** to start the
same service, wait for Aurora, then close Settings before the `link:` step.
The [crew diff evidence](changes/crew-diff-view/README.md#screenshot-evidence)
uses this path.

Add `CAPTURE_FLEET_REFUSE_DIFF_PAGES=1` to hold the fleet still and return
`503` with `Retry-After: 30` for valid text and binary file continuations.
The file list and initial pages remain available, so a capture can show the
disabled **Retry page** control alongside the already loaded content.

`CAPTURE_FLEET_API=1` runs `scripts/fleet_api_test_server.py` on loopback: a
fictional Stargate Fleet API v1 serving the demo world's `aurora` fleet (host
`aurora-vm-01`, Stargate 0.43.0) with the routes, fields and event stream of
Stargate's `src/api/v1/types.ts`. The rear admiral `aurora-admiral` runs four
ships, Lark, Ouzel, Vireo and Castor, with 16 crew: nine busy, five tasks
queued, one uncertain, idle and not yet provisioned crew, branches, pull
requests, subagents and 24 hours of outcomes. Every few seconds a crew member
moves to the next phase, opens a pull request, finishes or picks up queued
work, so the stream stays live. On macOS, capture writes its address and the
fictional token `fixture-fleet` into `webBoards.fleet-console`, and the app
adds its built-in Fleet Console to that entry at start, with its permissions
allowed, so Fleet Console shows the fleet live, not in sample mode. Set
`CAPTURE_FLEET_TICK=0` to hold the fixture still or `CAPTURE_FLEET_STALE=1`
to show Starbase with a retained fleet overview. For crew detail, use
`CAPTURE_CREW_DETAIL_MODE=old-200` to omit the full-text marker, or
`not-found` to omit the route. The default is `full`. Use `over-cap` for
Lark's 20-member partial roster and Quill's oversized reply, or
`checkout-update` for one scripted checkout change and a rejected refresh.
See the [Channels crew capture commands](changes/channels-crew-details/README.md#captures).
When capturing Channels with the Aurora fleet, set `CAPTURE_FLEET_IRC_PORT`
to the local Ergo fixture's port and pass a matching `CAPTURE_IRC_CONFIG`
for `127.0.0.1` without TLS.

`CAPTURE_FLEET_API=1` also saves the aurora fleet's token for the fixture's
address, as **Settings › Fleets** keeps it (`fleet-api-tokens.json`). On
Linux, use this saved token through **Settings › Fleets** instead. Only
with `CAPTURE_FLEET=1` as well does the Subspace API fixture's aurora fleet
record that address as its `fleetApiUrl`, so the app lists the fleet and
uses the token. `CAPTURE_FLEET_TOKEN` chooses that token:
`saved` (the default), `none` (no token saved), or `moved`, which saves the
fictional `fixture-fleet-moved` for `https://aurora-old.example.test`, so the
fleet shows **Address changed** and the token must never reach the fixture.
The fixture prints one line per request, with a fingerprint of its
`Authorization` header (the first 12 hex digits of its SHA-256, or `none`),
never the header itself; `CAPTURE_KEEP_LOG=1` keeps that log as
`fleet-api.log`. On macOS, to show only the API's fleet in Fleet Console,
without its own Settings fleet at the same address, pass
`CAPTURE_CONFIG='{"webBoards":{"fleet-console":{}}}'`.

Crew work names issues of the demo world's projects `NAV`, `MAP`, `WARP` and
`RELAY`. `CAPTURE_FLEET=1` adds those projects to the Subspace API fixture as
a busy team's tracker: 58 issues in every workflow state, trackers with their
sub-issues, labels, priorities, estimates, due dates, people and captains as
assignees, linked pull requests and comments, and 13 decisions in every status
with supersession chains, made by people and by captains. The issues the
crew works on have the same numbers, titles and states, so Fleet Console's
issue tiles resolve through the Issues Space. It also adds the neutral `FLT`
project. The GitHub fixture's pull requests and Actions runs include the same
work. The repository README's desktop screenshots use both options:

```bash
CAPTURE_THEME="Twilight Two" CAPTURE_FLEET_API=1 CAPTURE_FLEET=1 \
  CAPTURE_STATE='{"app.dashboard":"issues","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture STEPS='wait:6000;shot:issues'
```

The README's Fleet Console image is the fleet tier, live:

```bash
CAPTURE_THEME="Twilight Two" CAPTURE_FLEET_API=1 CAPTURE_FLEET=1 \
  CAPTURE_STATE='{"app.dashboard":"fleet-console","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture STEPS='wait:9000;shot:fleet-console'
```

The Fleet Console Engineer section reads the fleet document's optional
`engineer` field. `CAPTURE_FLEET_ENGINEER` sets the fictional Fleet API's
status: `omitted` (the default: no field, as an older gateway sends),
`healthy`, `canary`, `halted` or `deferred`. It needs `CAPTURE_FLEET_API=1`,
and `CAPTURE_FLEET_TICK=0` keeps the fleet still between captures. Capture it
on macOS: Fleet Console is a web Space, and Linux builds show no web Spaces.

For the before image, capture the base branch first with the same theme and
window, without `CAPTURE_FLEET_ENGINEER`, which the base does not know:

```bash
CAPTURE_THEME="Twilight Two" CAPTURE_FLEET_API=1 CAPTURE_FLEET=1 CAPTURE_FLEET_TICK=0 \
  CAPTURE_STATE='{"app.dashboard":"fleet-console","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture/engineer-base STEPS='wait:9000;shot:fleet-console'
```

Then capture each state on the branch:

```bash
for state in omitted healthy canary halted deferred; do
  CAPTURE_THEME="Twilight Two" CAPTURE_FLEET_API=1 CAPTURE_FLEET=1 CAPTURE_FLEET_TICK=0 \
    CAPTURE_FLEET_ENGINEER="$state" \
    CAPTURE_STATE='{"app.dashboard":"fleet-console","app.window":"[40,40,1440,900]"}' \
    make capture OUT="dist/capture/engineer-$state" STEPS='wait:9000;shot:fleet-console'
done
```

Check each shot before making cards: Fleet Console is open on the aurora
fleet's tier, with its name in the inspector's header, and the inspector shows
the Engineer section after System (none for `engineer-base` and
`engineer-omitted`). If the section is cut off at 1440 × 900, capture every
image again, the base included, with `resize:1440,1400;wait:1000;` before
`shot:`, so before and after keep one size.

For the Channels image, start `scripts/irc-test-server.sh`, then
`scripts/irc-history-fixture.py`, which posts a fictional `#aurora-lark`
conversation between people and captains that names fixture issues and links
the GitHub fixture's pull requests, and stays connected so the server keeps
it as chat history. Pass `CAPTURE_IRC_CONFIG` a config for that server with
`#aurora-lark` in its channels, with `CAPTURE_FLEET=1` so the issue tiles
resolve. `CAPTURE_FLEET=1` also lists the aurora fleet's initiative, after
the fixture's others, so Channels marks its captains and rear admiral on any
loopback connection. The fixture's first initiative, **Design Studio**, is
selected unless a choice is remembered, and its channels take the place of
the configuration's on the loopback connection. `--status` gives `aurora-lark` a nick status, and
`--late-after <s>` posts three more lines that many seconds after the
capture build joins, so a capture that shows another buffer meanwhile finds
them new; `--thread` adds two requests to `aurora-lark` with its threaded
progress notices and replies, one finished and one still working, for the
Thread tab. Add `--attributed` to `--thread` for requests sent on behalf of another person.
`--reactions` has people react to some lines and, with
`--thread`, sela react with ✋ to the running request; restart the server
and the fixture before each capture.

Set `CAPTURE_MANAGED_IRC=1 CAPTURE_CHANNEL_STATUS=1` for a loopback
connection with a single selected initiative, current and historical
briefings on Aurora's shared channel and Lark, a merge request and a decision.
Set `CAPTURE_STATE='{"app.fleet-universe":"movies"}'` to see the movie
terminology. The other keys are `space` and `business`.

For the README Channels screenshots, add `CAPTURE_SHARED_FLEETS=1` and
`CAPTURE_FLEET_API=1`. The fixture selects **Navigation console** first,
assigns Aurora and Borealis to it and keeps **Design Studio** and
**Observatory** in the Initiative menu. Both fleets use the fixture server
by default. With two loopback servers in `CAPTURE_IRC_CONFIG`, set their
ports using `CAPTURE_FLEET_IRC_PORT` for Aurora and
`CAPTURE_SECONDARY_FLEET_IRC_PORT` for Borealis.

The Subspace API fixture also takes Channels' tracker writes: `readyForAgents`
by the API's rule, the aurora fleet's captains as assignees by the user IDs
the fleet record gives them, and `POST /decisions` as the signed-in fixture
person ([Channels tracker commands](changes/channels-tracker-commands/README.md)).

Run `python3 scripts/fleet_api_test_server.py --port 18484` to serve the same
fleet for an installed copy of the app, and `--snapshot` to print it as one
JSON document. Like Stargate, the fixture answers only the app's own web
Space origins, so a Fleet Console opened in a browser cannot read it.

## Decisions fixture

Open **SUB-1** to capture three fictional decisions and their entries in the
**All** activity timeline. The most recently logged decision appears first,
even though it has the earliest decided-on date. **Use one review queue**
links to its superseded decision, **Keep separate review queues**, and to
issue **SUB-4**. Open **SUB-2** for an issue with no decisions.

Set `CAPTURE_DECISION_SCENARIO=missing` to leave the superseded decision
listed while its detail returns 404. Use `forbidden` for 403 or
`unavailable` for 503 on decision reads. The default is `normal`. These
modes use the same local fixture and leave other issue reads available. Use
`conflict` to simulate another editor changing the decision at the first write,
so the desktop can show its stale-version recovery with the draft preserved.
Use `CAPTURE_DECISION_SCENARIO=design-approval` in Decisions to open the
fictional uploads design, open revision 2 and view its embedded screenshot,
or request changes with notes.
Use `CAPTURE_DECISION_SCENARIO=any-approval-group` to see the two people who
can approve the uploads specification. With `named-approval-group` both people
must approve and one has already done so.
Use `CAPTURE_DECISION_SCENARIO=answer-notes` to select a required-notes option
on the fictional search decision, check its note field and confirm the answer.
The same fixture supplies two people for the project's human approver picker.
In every scenario, **Use one review queue** (`D-00002-SUB`) offers **Change
answer** and has one answer change, from rejected to accepted, and three
comments: one with a reply that mentions a member (`canRead`), and one that
mentions someone who has left (`notMember`). The fixture keeps its comments as
they are: comment writes answer 405.


## Move fixture

Moving **SUB-1** to **OPS** moves it with its sub-issues **SUB-2** and
**SUB-3**. Subspace API confirms every move it commits, so the fixture never
gives what a NETT move can: a committed move with sub-issues it could not
confirm in the destination. Set `CAPTURE_MOVE_UNCONFIRMED=1` to report a
committed move's sub-issues that way, so the move panel lists them before
the moved issue opens. The move itself happens on the fixture; the reasons
are invented: the first sub-issue was moved again since and the others
could not be read back. Only a debug capture build against the loopback
fixture reads the setting.

## Issue evidence fixture

**SUB-2** has two evidence entries, one with a pull request, a commit and two
screenshots. **SUB-3** has one entry with a screenshot. Set
`CAPTURE_NO_EVIDENCE=1` to make the loopback fixture answer 404 on evidence
routes, as an older Subspace API does. The corresponding fixture server flag
is `--no-evidence`.

## Upload fixture

Subspace API keeps no upload transfers, and adding a file needs the system
file picker, so a standalone upload that NETT left unresolved cannot be made
in a capture. Set `CAPTURE_UPLOAD_SCENARIO` to show one, invented, as
`fixture-checklist.txt` in the **Attachments** panel of the first issue
opened, such as **SUB-1**:

- `unknown`: its bytes went to a reserved transfer and the reply was lost,
  so it waits for **Check**. Checks against the fixture cannot tell whether
  it was stored either, so after three, the panel offers to send it again.
- `absent`: kept while its issue was closed, its bytes were let go, and a
  check then found it was not stored.

Everything after the seeded upload is the app's own handling. Only a debug
capture build against the loopback fixture reads the setting.

## File-drop evidence

Use `drop:<x>,<y>,<fixture-path>` in `STEPS` to dispatch a native file-enter/submit pair at a window position. Supply only a synthetic fixture file; it is read by the isolated capture build and uploaded only to the loopback fixture API. This supports file previews without using the system clipboard or foreground pointer.

The debug capture step `account:<state>` seeds a fictional account UI.
States are `unavailable`, `signed-out`, `waiting`, `switching`, `completing`,
`signed-in`, `reconnecting`, `offline`, `expired`, `keychain`, `denied` and
`failed` (a sign-in that could not reach the service, with no session);
`required-<state>`, such as `required-signed-out`, seeds the state for an app
that cannot be used without its account, which shows the sign-in dialog over
the window while there is no session. It performs no sign-in or keychain
lookup. All capture builds disable real account restoration, whatever identity
provider the build config selects. The one exception is the local development
provider (`dev`), which holds no real account: it signs in to a loopback API
with an in-memory token, so a capture can show the local stack's signed-in
state. Fixture captures set `SUBSPACE_IDENTITY_PROVIDER=` and use the fixture
bearer token instead.
