# Subspace Framework documentation

Start here. This page links every page under `docs/`, grouped by area, with
one line on what each covers. Agents: read [AGENTS.md](../AGENTS.md) first.
`make check` fails when a page under `docs/` or a Space guide is not linked
from here or from a page it links.

## Using the Framework

- [Developer overview](../README.md): what the Framework is, the facade crate
  and its features, how an app depends on it, the required Markdown patch
  and the optional GPUI Kit text patch.
- [Glossary](glossary.md): Framework, App, Space, board, channel, update source
  and the cache terms.
- [AGENTS.md](../AGENTS.md): the layer rules, component rules, conventions and
  code quality rules for Framework changes.

## Publishing

- [Publishing the Framework](publishing.md): prerequisites, the owner's
  checklist, the commands, the next release and how an app switches to the
  published crate.
- [What publishing exposes](publishing-audit.md): the audit of the packaged
  files, package sizes, licences and notices, and what the owner decides
  before the first publish.

## Building a Space

If you want to build a Space or know what the Framework offers one, read
[What the Framework gives a board](board-integration.md), then fill in the
[board checklist](board-checklist.md).

- [What the Framework gives a board](board-integration.md): every hook and
  service a board can use, with examples, and board-to-board contracts.
- [Board checklist](board-checklist.md): the integration points to complete or
  rule out in a board's change record and pull request.
- [Board guide template](board-guide-template.md): the sections of every
  Space's in-app guide.
- [Features and experiments](feature-flags.md): board enablement, experiment
  registration, graduation and removal.
- [Settings editors](settings.md): per-Space files and shell-owned secret
  drafts.

## Shared UI

- [Design guide](design-guide.md): how every Space is laid out on the
  workspace shell, the anatomy image reviewers compare screenshots with, and
  how to build a new Space on it.
- [UI component catalogue](ui-components.md): every component and style, which
  crate owns it and the component rules.
- [Component gallery](../spaces/component-gallery/help.md): the in-app guide to
  the catalogue Space.
- [GPU content in a Space](changes/gpu-view/README.md):
  `gpu_view::GpuView` behind the `gpu-view` feature.
- [Appearance](appearance.md): bundled themes, the theme designer and fonts.
- [Developer tools](developer-tools.md): the debug-build element inspector,
  component names, the Developer menu and Developer mode.

## What every app gets

- [Menu bar](menu-bar.md): the native menus on macOS, and their Windows and
  Linux layouts.
- [Logging](logging.md): `subspace_core::log`, the log file and the log viewer.
- [Full-text search](search.md): the Search view, its sources and the index.
- [Report an issue](report-issue.md): the report dialog, diagnostics and
  privacy controls, and the `report-issue` feature and repository an app
  supplies.
- [Command-line interface](cli.md): headless board commands.
- [Web research](web-research.md): `web_read` and its allowed hosts.

## Chat, agents and MCP

- [Agent chat](agent-chat.md): the chat pane, engines, sessions, approvals and
  canvases.
- [Copilot cloud tasks](copilot-cloud-tasks.md): app-owned subject kinds,
  private task references, dispatch state and GitHub evidence reads.
- [Pi chat engine](pi-chat.md): setup, tool permissions and limits.
- [ACP agent chat engine](acp-chat.md): OpenCode, Claude Code, Codex, Gemini CLI
  and custom agents over ACP.
- [MCP server](mcp.md): the `mcp` command, the app server and tool groups.

## Change records

- [Faster test fixtures](changes/faster-test-fixtures/README.md): shared
  immutable test inputs and lighter shell fixtures.
- [Linked screenshots and wider docks](changes/linked-screenshots-and-docks/README.md)
  covers service-rendered screenshot links and the workspace dock width limits.
- [Reveal focused controls](changes/reveal-focus/README.md): shared keyboard
  focus scrolling for controls inside a scrollable panel.
- [Dragging the macOS title bar](changes/macos-title-bar-drag/README.md):
  native window dragging from the empty tab strip beside **Add a Space**.
- [Hide the Space title in the navigator](changes/navigator-title-setting/README.md):
  the Settings › Layout switch, `ProductBuild::navigator_title` and the
  navigator without its header.
- [Top navigator overflow](changes/top-navigator-overflow/intent.md): semantic
  destinations and declared actions in a narrow top-position navigator.
- [Embedded fonts](changes/bundled-fonts/README.md): `ProductBuild::fonts`,
  registration before the theme, and automatic choices that keep the
  platform's fonts.
- [Product mark colours and size](changes/product-logo/README.md):
  `ProductBuild::logo`, `ProductLogo` and `LogoStyle`.
- [Font role family lists](changes/font-role-family-lists/README.md): a
  theme's font role names a comma-separated list, and the first installed
  family wins.
- [An app's default chat engine](changes/default-chat-engine/README.md):
  `core::config::configure_default_chat_engine` for configs that name none.
- [The whole request on an ACP approval card](changes/acp-approval-card/README.md):
  every part of a permission request, with Deny and Allow in view.
- [Selectable text in find in page](changes/gpui-text-patch/README.md): native
  range highlights, reveal and Markdown link context actions.
- [App-owned Copilot task subjects](changes/copilot-task-subjects/README.md):
  registered subject kinds and tasks started for them.
- [Restart after an update](changes/restart-after-update/README.md): About and Settings restart routing and regression coverage.
- [A start-up failure people can see](changes/startup-failure-window/README.md):
  `shell::report_startup_failure`, the window an app shows when its own
  start-up checks fail.
- [Web Space installs from large repositories](changes/web-large-repo-install/README.md):
  the download cap and the pinned sparse checkout.
- [WorkOS sign-in quality gate](changes/workos-sign-in-quality/README.md):
  the Framework refactor that restores the gate after device authorisation.
- [Agent identity components](changes/agent-identity-components/README.md):
  pill hues, the agent and external avatars, the crew ring and the crew
  meter.
- [Workspace shell review findings](changes/workspace-shell-review-findings/README.md):
  the shared kit and host app fixes for the open review findings of the
  workspace shell, with a test for each.
- [Long secrets in Windows Credential Manager](changes/windows-credential-limit/README.md):
  how `Keychain` splits a secret over one Windows credential across several,
  and keeps short and earlier secrets as one.
- [Space secrets in the per-Space settings file](changes/space-secret-settings/README.md):
  declared secret keys and the Settings secret field.
- [An idiomatic menu bar](changes/idiomatic-menu-bar/README.md): the app,
  Edit, View, Window and Help menus on macOS, and File and Help on Windows
  and Linux.
- [Workspace hairlines](changes/workspace-hairlines/README.md): every strip
  along the top of the workspace exactly `strip_height` high, `Toolbar::strip`,
  and one line per edge, with the rules and layout tests that hold them.
- [Faster first frame](changes/first-frame/README.md):
  startup measurements, lazy Theme Designer and shared font enumeration.
- [Log view virtualisation](changes/log-view-virtualisation/README.md):
  only the log rows in and near the viewport are built.
- [Review follow-ups](changes/review-follow-ups/README.md): the overflow
  toolbar's focus, scrolling menu and general icon button, both
  strip sides' menu-button room, pane tabs at the strip's height, and the
  menu bar's command tests (closes #164, #165, #167, #168 and #174).
- [Failed-state actions for list Spaces](changes/list-failed-actions/README.md):
  `ListDashboard::failed_actions` and `failed_note` before Retry.
- [Records a board hides from search](changes/search-hidden-records/README.md):
  `Service::set_hidden` and `Service::shows`, asked while every search
  selects candidates, by related items and citation reads, and by the Search
  view before it shows a result.
- [Text skeleton](changes/text-skeleton/README.md):
  `feedback::text_skeleton`, placeholder lines for prose that is still loading.
- [Links in prepared Markdown](changes/prepared-links/README.md):
  handling links in text with marked passages.
- [Copilot task queue](changes/copilot-task-queue/README.md):
  `core::copilot_task_queue` and the Copilot Agents Queue view.
- [Navigator at the top](changes/navigator-position-top/README.md):
  Settings › Layout › Navigator position and `lozenge::LozengeGroup`.
- [Comment thread and @mention completion](changes/comment-thread-and-mentions/README.md):
  `comment_thread::CommentRow`, `composer::mention::MentionCompletion` and
  `chat_input::completion::popup`, shared by Issues and Decisions.
