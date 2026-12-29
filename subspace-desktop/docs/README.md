# Subspace documentation

Start here. This page links every page under `docs/`, grouped by area, with
one line on what each covers. Read the area that matches your task, then only
the pages you need. Agents: read [AGENTS.md](../AGENTS.md) and
[Ways of working](ways-of-working.md) first, then choose from the areas below.

The published product guide starts at [Subspace](subspace/index.md); this page
is the developer and agent entry point. `make check` fails when a page under
`docs/` is not linked from here.

## Ways of working

If you want to know how to commit, branch, version and release, read
[Ways of working](ways-of-working.md).

- [Ways of working](ways-of-working.md): conventional commits, branches and
  pull requests, hooks, versioning and the release steps.
- [Before opening or merging a pull request](ways-of-working.md#before-opening-or-merging-a-pull-request):
  the pull request checklist, also in the repository's pull request template.
- [AGENTS.md](../AGENTS.md): rules for agents, including terminology, commands,
  structure, conventions and UI evidence.
- [Change records](changes/README.md): the intent, spec, delivery and tasks
  recorded for each change.
- [Glossary](glossary.md): the Subspace App's terms; the Framework's terms
  (App, Space, channel, update source) are in the
  [Framework glossary](../../subspace-framework/docs/glossary.md).

## Architecture and code structure

If you want to know how the crates are laid out and which layer may depend on
which, read the [layout](../README.md#layout) and the
[structure rules](../AGENTS.md#structure).

- [Developer overview](../README.md): the Framework dependency, layout, adding
  a Space, settings, keys and tasks.
- [The Framework](../README.md#the-framework): the one crate this folder
  imports, the two documented paths into `../subspace-framework`, working on
  a Framework change and a Space change together, and switching to the
  published crate.
- [Structure rules](../AGENTS.md#structure): dependency direction, crate
  ownership and what the architecture check enforces.
- [Canonical design and coding guides](../AGENTS.md#canonical-design-and-coding-guides):
  the GPUI Kit Design and Coding Guides every UI and architecture change follows.
- [Identity providers and the API URL](../README.md#identity-providers-and-the-api-url):
  the build config and run-time variables that select `dev`, WorkOS or Entra
  sign-in and the Subspace API.
- [Issues and Subspace API](issues.md): the API connection, projects, the
  shared hub, live updates, comments and offline fixtures.
- [Fleets and the Fleet API](fleet-api.md): the Stargate Fleet API client,
  the app-wide fleet service a Space follows a fleet through, one saved
  token per fleet bound to its address, Settings › Fleets and what the
  built-in Fleet Console receives.

## Code quality and checks

If you want to know what must pass before work is done, read
[Commands](../AGENTS.md#commands), [Code quality rules](../AGENTS.md#code-quality-rules)
and the [gates](ways-of-working.md#gates).

- [Commands](../AGENTS.md#commands): the make targets and what `make check`
  runs.
- [Desktop capture](capture.md): isolated macOS and Linux screenshots,
  display prerequisites and fixture configuration.
- [Code quality rules](../AGENTS.md#code-quality-rules): rustqual, IOSP,
  function size and test assertions.
- [Dependency audit](../AGENTS.md#dependency-audit): `mise run audit` and
  accepted advisories in `deny.toml`.
- [Gates](ways-of-working.md#gates): the commit and push hooks; there is no
  CI yet.

## Boards

If you want to know how a board behaves, read its in-app guide. Its developer
page, where there is one, covers configuration and internals. Guides follow
the Framework's [board guide template](../../subspace-framework/docs/board-guide-template.md).

If you want to build a Space, read [Add a Space](../README.md#add-a-space) and
the Framework's [What the Framework gives a board](../../subspace-framework/docs/board-integration.md),
then fill in its [board checklist](../../subspace-framework/docs/board-checklist.md).

- [Design guide](../../subspace-framework/docs/design-guide.md): the
  workspace shell every Space is built on, its zones and rules, and the
  anatomy image that pull request screenshots are compared with.
- [The Subspace App's Spaces](spaces-audit.md): the agent tools the app serves,
  the contracts its Spaces declare and exchange, and the audit of which
  Framework integration points each Space uses, with the gaps.
- [Build and package a web Space](web-spaces-guide.md): make a web app into a
  web Space, use the bridge, test it with Node, package it with
  `scripts/package-web-space.py` and install it from a folder, ZIP or GitHub.
  The [web Space reference](web-spaces-reference.md) lists every manifest
  field, package rule and error, and how a product signs a web Space in with
  the app's account; the packages live in
  [web-spaces/](../web-spaces/README.md).

| Board | In-app guide | Developer page |
| --- | --- | --- |
| PRs | [GitHub pull requests](../spaces/github/help.md) | [Merge and refresh](changes/github-pr-merge/README.md) |
| Copilot Agents | [Copilot agent tasks](../spaces/github-copilot-agents/help.md) | [Copilot Agents dashboard](github-copilot-agents.md) |
| Channels | [IRC networks, channels and private messages](../spaces/irc/help.md) | [Channels](irc.md): configuration, protocol support, initiatives and fleets, agent tools |
| Issues | [Subspace API issues and comments](../spaces/issues/help.md) | [Issues and Subspace API](issues.md): connection, shared hub and offline fixtures |
| Projects | [Projects, milestones, documents and evidence](../spaces/projects/help.md) | [Desktop documents](changes/desktop-documents/README.md), [Catalogue](changes/document-catalogue/README.md), [Project evidence](changes/project-evidence/README.md), [Sections and document tabs](changes/project-document-tabs/README.md), [Reading and editing documents](changes/document-editing/README.md), [Pages, templates and favourites](changes/document-pages/README.md), [Document conversations](changes/document-comments/README.md), [Review before publication](changes/document-reviews/README.md) |
| Decisions | [Subspace API decisions](../spaces/decisions/help.md) | [Decisions](decisions.md): reads, stored choices and opening linked issues |
| Space Lab | [Native dashboards and managed environments](../spaces/space-lab/help.md) | [Space Lab](space-lab.md): enablement and safety; [design evidence](agents/space-lab/README.md): retired harness history |
| Actions | [GitHub Actions](../spaces/actions/help.md) | [Actions board](actions.md) |
| Session Flow | [Fleet sessions and conversation flow](../spaces/session-flow/help.md) | [Change record](changes/session-flow-space/intent.md): live Stargate session flow graph, durable transcripts, file diffs, and Channels thread links |
| Component gallery | [Shared UI components](../../subspace-framework/spaces/component-gallery/help.md) | |
| TSX Spaces | [Signed TSX packages as native Spaces](../spaces/tsx/help.md) | [Change record](changes/tsx-spaces/delivery.md): design, GPUI Fast and QuickJS decisions (experimental) |
| Web Spaces | [Websites and installed web Spaces](../spaces/web/help.md) | [Web Space reference](web-spaces-reference.md): manifest, install sources, package rules, bridge, native sessions; [authoring guide](web-spaces-guide.md) |

- [Desktop UI components](ui-components.md): shared catalogue and component ownership.

## The Framework

The shared UI, the shell and everything every app gets are documented in the
Framework's own [documentation index](../../subspace-framework/docs/README.md). The pages most
often needed for work here:

- [UI component catalogue](../../subspace-framework/docs/ui-components.md): every component and
  style, which crate owns it and the component rules.
- [Agent chat](../../subspace-framework/docs/agent-chat.md), [MCP server](../../subspace-framework/docs/mcp.md) and
  [Command-line interface](../../subspace-framework/docs/cli.md): the chat pane and engines, the
  `subspace mcp` server and headless board commands.
- [Developer tools](../../subspace-framework/docs/developer-tools.md): the debug-build element
  inspector and the build version markers.
- [Appearance](../../subspace-framework/docs/appearance.md), [Logging](../../subspace-framework/docs/logging.md),
  [Full-text search](../../subspace-framework/docs/search.md),
  [Report an issue](../../subspace-framework/docs/report-issue.md),
  [Features and experiments](../../subspace-framework/docs/feature-flags.md) and
  [Web research](../../subspace-framework/docs/web-research.md).

## App-owned features

- [Terminal](terminal.md): the docked terminal panel, its layouts, build
  feature, platforms and configuration; the in-app
  [terminal guide](../terminal/panel/help.md).
- [Application icons](app-icons.md): checking and regenerating the native
  icons.

## Settings, configuration and secrets

If you want to know where settings, credentials and state are stored, read
[Settings and stored state](../README.md#settings-and-stored-state).

- [Settings and stored state](../README.md#settings-and-stored-state):
  `config.json`, credential priority, `state.json` and caches.
- [Settings and appearance](settings.md): the Settings dialog, updates and
  service connections.
- [Fleet API tokens](fleet-api.md#where-tokens-are-stored): where each
  fleet's token is kept (keychain, or `fleet-api-tokens.json` in debug
  builds) and the rule that sends it only to the address it was saved for.

## Releases, packaging and installation

If you want to know how to version or publish a release, read
[Versioning](ways-of-working.md#versioning) and
[Releases](ways-of-working.md#releases).

- [Install Subspace](installation.md): source builds, packaging, signing,
  publishing, release installers, pre-releases and updates.
- [Make your own build](build-your-own.md): the build configuration file, the
  build environment, the code constants a fork changes, and signing and
  publishing, with WorkOS and Entra examples.
- [Releases](../AGENTS.md#releases): the release rules for agents.

## Product documentation site

If you want to know how the published guide is organised, read
[Product documentation](../AGENTS.md#product-documentation). The site's
navigation is `toc.yml` in the project root and `subspace/toc.yml`; the
shared quick-start fragments live in `subspace/includes/`.

- [Subspace](subspace/index.md): the product landing page.
- [Install and update Subspace](subspace/installation.md): the product
  installation page.
- [Boards and board guides](subspace/boards.md): links to every board guide.
- [Subspace settings](subspace/settings.md): the product settings page.
- [The connection file](subspace/connection-file.md): pointing a downloaded
  build at a hosted API and sign-in with `connection.json`.
- [Logs and retention](subspace/logging.md): finding and keeping the app log.
- [Documentation versions](versions.md): main and frozen release snapshots of
  the site.

## Change records

- [Desktop document pages and conversations](changes/document-pages-client/README.md)
  records the page tree, comment and template operations, favourites and live updates.

- [Read issue evidence](changes/issue-evidence/README.md) records the issue
  section, inspector count and entry-scoped screenshot viewer.

- [Subspace and Initiatives settings](changes/subspace-initiative-settings/README.md)
  records the Settings groups and initiative management.

- [Read issue relations](changes/issue-relations-read/README.md) records
  first-page compatibility, with retry when the relations route is unavailable.

- [Review a proposal](changes/proposal-review/README.md) covers waiting time, options and persistent review actions.
- [Decision assignment and comments](changes/decision-assignment/README.md)
  records decision assignment, responses and withdrawal.

- [Other answer](changes/alternative-answers/README.md) covers alternatives on choice decisions.

- [Decision answer changes, comments and mentions](changes/decision-answer-changes-and-comments/README.md)
  records Change answer, the page's answer changes and comments, and
  @mention completion in Decisions and Issues.

- [Fleet universe](changes/fleet-universe/README.md) records the Space,
  Movies and Business presentations and the installer choice.

- [Fleet universe wording](changes/fleet-universe-wording/README.md) carries
  each universe's words for fleets, ships and crew across the desktop.

- [Account-managed connection settings](changes/managed-connection-settings/README.md)
  records the build option for account-assigned IRC networks and fleets.

- [Hidden sub-issue recovery](changes/hidden-sub-issue-recovery/README.md):
  show matching sub-issues from an empty Issues view.

- [Glass material controls](changes/glass-material-controls/README.md):
  live tint and shadow controls, a selection edge, and matched theme captures.

- [Pull-through search](changes/pull-through-search/spec.md) records local
  Search coverage, API toolbar queries, MCP reads and ONNX setup.

- [Channels composers and replies](changes/irc-thread-composer/README.md)
  records the separate thread editor and the compact channel composer.
- [Shared Channels composer](changes/channels-shared-composer/README.md)
  records shared attachments and the file-drop cue.
- [Channels thumbnail memory](changes/channels-thumbnail-memory/README.md)
  records thumbnail downscaling and texture release.
- [Stable Projects refresh](changes/projects-stable-refresh/README.md)
  records how Projects keeps its cached view during background reads.

- [Selectable find results and link menus](changes/gpui-text-patch/README.md):
  before-and-after evidence from the Component gallery fixture.
- [TSX shared build ownership and conflict recovery](changes/tsx-shared-build-lock-and-conflict-reload/README.md):
  serialized app and agent builds, atomic draft creation and confirmed editor
  reload after revision conflicts.
- [Fleet API client and shared fleet tokens](changes/fleet-api-client/README.md):
  native reads and the event stream of each initiative's fleet, one token
  per fleet in Settings › Fleets, and the built-in Fleet Console's share.
- [OfficerCode](changes/officer-code/README.md): the private OpenCode Space for
  the officers of the selected fleet. See the [connection intent](changes/officer-code-connections/intent.md)
  and [fleet selection and connection specification](changes/officer-code-connections/spec.md).
- [Subspace API, accounts and fleets](changes/subspace-api-accounts/README.md):
  the Issues client, provider-neutral sign-in, initiative and fleet switching
  in Channels, and what came across from a fork of this repository.
- [NETT backend design](changes/nett-backend/design.md): a second desktop
  build with NETT as its tracker, device-flow sign-in, its own organisation
  scope, NETT's update stream and features gated on what NETT serves.
  NETT-side prerequisites are tracked in the Indra repository.
- [A build with no API backend](changes/desktop-no-backend/README.md):
  `api_backend: "none"`, what it leaves out and where each part is decided.
- [Sign-in at start-up](changes/desktop-sign-in-gate/README.md): the sign-in
  dialog over the main window in a build with an API backend and no session.
If you want to know why something was built the way it was, read its change
record. [Change records](changes/README.md) explains the convention.

- [Pull request status filters](changes/pr-status-filters/README.md) explains review and check labels and local filtering.
- [Links in PRs and Decisions](changes/pr-and-decision-links/README.md)
  covers screenshot labels, clickable decision references and wider side docks.
- [Public repository examples](changes/public-repository-examples/README.md):
  fictional deployment settings, tracker references and fixture identifiers.
- [Agent activity mark](changes/agent-activity-mark/README.md): animated Subspace mark for active turns and Space reloads.
- [Markdown issue descriptions](changes/markdown-description-editor/README.md): formatted editing and highlighted Source in the issue form.
- [Markdown compatibility with GPUI Fast](changes/markdown-gpui-fast/README.md) restores the editor build and scrolling after the Framework upgrade.
- [Tracker parent picker in the Component gallery](changes/gallery-tracker-picker/README.md) shows search, paging and selection using local fixtures.
- [Wider issue editor](changes/wider-issue-editor/README.md): a larger issue form with Markdown and Plain text editing.
- [Project settings and document approval](changes/project-settings-approvals/README.md) covers the project editor and revision approvals in Decisions.
- [Project-scoped desktop access](changes/desktop-project-access/README.md) covers direct memberships in Issues, Decisions and Projects.
- [Initiative fleet checkout](changes/initiative-fleet-checkout/README.md) covers the repository opt-in in Projects settings.
- [Shared fleets and fleet activity](changes/fleet-activity/README.md) covers initiative fleet assignments, repositories and checkout reports in Subspace Web.
- [Issue Activity data](changes/issue-activity-data/README.md) and
  [Issue Activity pane](changes/issue-activity-pane/README.md): data retrieval,
  refresh and the Issues Space view.
- [Integration pre-releases](changes/integration-prereleases/README.md):
  download-only snapshots, commit-derived versions and disabled updates.
- [Framework split research](changes/framework-split/research.md): separating
  the Framework from the Spaces, what blocks publishing and white-labelling,
  the proposed Space author API and the migration plan.
- [Workspace shell](changes/workspace-shell/intent.md): one layout for every
  Space, the restyle to the owner's mock-ups, the dock switches in the status
  bar and the Twilight Two theme, with the captures and the known gaps.
- [Native Space toolbars and inspectors](changes/native-space-toolbar-alignment/README.md):
  interactive list and detail mockups, contextual actions and Back navigation.
- [Standard right-click menu](changes/standard-context-menu/intent.md): the
  seven groups every menu is built from, in one order.
- [Add a Space from the title bar](changes/add-space-from-title-bar/intent.md):
  the plus after the last Space tab and its menu of the Spaces that are off.
- [Decisions Space](changes/decisions-space/intent.md): a read-only Space
  listing every decision, built on the workspace shell.
- [Decision authoring](changes/decision-authoring/README.md): create and review
  proposals, handle version conflicts and read immutable revisions.
- [Decision references and workspace refinements](changes/desktop-decision-identifiers/README.md):
  decision links, initiative selection, refresh controls, PR review and typography.
- [Decision and pull request reference refresh](changes/desktop-reference-refresh/README.md)
  covers initiative reads, decision chip compatibility and Channels summary refresh.
- [Fleet roles in Channels](changes/channels-fleet-roles/README.md): rank
  marks for captains and the rear admiral, a ship channel's live status,
  connection commands in **More**, state dots on references and a counted
  unread divider.
- [Agent identity in Channels](changes/channels-agent-identity/README.md):
  ranks from the API's agent nicks and the fleet's recorded channels, agent
  avatars and coloured marks, no private conversation with an agent, and
  the base pull request's review fixes.
- [Connection guidance](changes/connection-guidance/README.md) explains what to check when a service is unreachable.
- [Channels initiative fleets](changes/channels-initiative-fleets/README.md):
  scope fleet groups and auto-join to the selected initiative.
- [Initiative repositories in PRs and Actions](changes/initiative-github-repositories/README.md):
  share the initiative selection and order linked repositories before favourites.
- [Channels navigator, request lines and composer hints](changes/channels-navigator-and-requests/README.md):
  the navigator grouped by fleet with a People section, request status lines
  that settle into `Done in …`, and the composer's hint row with `/ask`.
- [Top navigator overflow](changes/top-navigator-overflow/intent.md):
  semantic destinations and declared actions in a narrow top-position
  navigator, while Channels keeps its grouped buffer list generic.
- [Channels crew details](changes/channels-crew-details/README.md): open a
  crew member from the Ship tab to see their current work and project state.
- [Channels fleet live](changes/channels-fleet-live/README.md): each
  fleet's live state from its Fleet API in Channels: a ship's dot, the
  header pill and the Ship, Starbase and People inspector tabs.
- [Open records from the Channels inspector](changes/channels-inspector-links/README.md):
  issue and pull request navigation from the Ship tab.
- [Channels officer activity](changes/channels-officer-activity/README.md):
  the captain's turns from the Ship tab's Activity action, joined live from
  the fleet's one event stream, with paged items loaded in full.
- [Officer model and reasoning](changes/channels-officer-model/README.md)
  shows the captain's configured model and reasoning in the Ship tab.
- [Channels drafts](changes/channels-drafts/README.md) lists unfinished
  messages and thread replies across open conversations.
- [Channels Thread tab](changes/channels-thread-tab/README.md): the
  inspector's Thread tab with a request's status timeline and its replies,
  reply counts and status lines that open it, and reply mode.
- [Comms, reference tiles and window dragging](changes/comms-reference-tiles/README.md)
  covers formatted previews, unread rows and the macOS toolbar.
- [Channel status and personal requests](changes/channel-status/README.md)
  covers the briefing, status history and shared requests in Comms.
- [Channels threads and Comms](changes/channels-comms/README.md): thread links,
  the Comms inbox and fleet navigator grouping.
- [Channels reactions](changes/channels-reactions/README.md): message
  reactions as pills in Channels, toggling yours, the stop reactions on a
  running request, and the client layer's review findings closed.
- [Channels preview status colour](changes/irc-preview-status-colour/README.md)
  keeps issue and pull request status in their badges.
- [Channels draft keys and reference cards](changes/channels-composer-and-reference-library/README.md): keyboard navigation and gallery examples.
- [Keeping thread links visible](changes/thread-link-scroll/README.md) covers
  scrolling to the focused issue or pull request in long threads.
- [Keyboard access in Thread](changes/thread-reference-keys/README.md) covers
  inline issue and pull request links in replies and check counts in previews.
- [Channels inline references](changes/channels-inline-references/README.md):
  issue and pull request previews on hover and keyboard focus.
- [Channels tiles once](changes/channels-tiles-once/README.md): an issue or
  pull request tile only under the first message that names it, and fuller
  two-line tiles of a fixed size for both.
- [Reference card edge](changes/hover-card-edge/README.md): every issue,
  pull request, decision and document card, inline or hovering, on a surface
  set apart from the page with a 2 px edge.
- [Bundled Inter and JetBrains Mono](changes/bundled-fonts/README.md): the
  fonts the Subspace App embeds for Twilight Two, and why themes that name no
  font keep the platform's fonts.
- [Unreleased Spaces](changes/unreleased-spaces/intent.md): Space Lab (then
  Board Lab) and the Component gallery as Cargo features left out of release
  builds.
- [AgentsView Space](changes/agentsview/README.md): the fleet's session
  browser, included in standard macOS and Windows builds, with installer and
  in-app connection settings.
- [Fleet Console built in](changes/fleet-console-built-in/README.md): Fleet
  Console in every macOS and Windows build without an install, and the
  fictional Stargate Fleet API that captures show it live against.
- [Fleet Console officer activity](changes/fleet-console-officer-activity/README.md):
  the rear admiral's and captains' turns, tool calls and replies in full,
  live on the fleet's one event stream.
- [Fleet Console Engineer status](changes/fleet-console-engineer/README.md):
  the Chief Engineer's health, work, rollout and revisions for a fleet,
  read-only, from the fleet document's optional `engineer` field.
- [Crew changes in Channels](changes/crew-diff-toolbar/README.md)
  opens a checkout from the ship toolbar.
- [Fleet Console crew diffs](changes/fleet-console-crew-diff/README.md):
  View diff on each crew project opens the worktree's changes in full, with
  paged patches and a hex view of binary files.
- [Fleet Console inspector text](changes/fleet-console-task-preview/README.md)
  covers compact task previews, formatted expansion and ship summaries.
- [Desktop interaction fixes](changes/desktop-interaction-fixes/README.md)
  covers Channels selection, PR tiles, Starbase refresh, issue editing,
  updater actions and Fleet Console hover text.
- [Workspace shell review findings](changes/workspace-shell-review-findings/intent.md):
  the follow-up that takes every open review finding of the workspace shell,
  starting with Decisions dropping what it read when the account changes.
- [Space Lab rename](changes/space-lab-rename/intent.md): Board Lab renamed
  Space Lab, in its display name and every identifier, with no migration.
- [Space Lab store race](changes/space-lab-store-race/intent.md): Space Lab's
  project folders created without a start-up race.
- [Twilight Two for new installs](changes/default-twilight-two/README.md): a
  new install opens in Twilight Two, recorded at its first start, while an
  existing install keeps the theme it shows.
- [Parallel desktop script fixtures](changes/desktop-script-test-runner/README.md):
  four parallel fixture groups that keep coverage, platform skips and failure
  reporting.
