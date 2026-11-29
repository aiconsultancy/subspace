# Desktop search and issue navigation

## Intent

Use the search field already on the page, help people find sub-issues that
Issues is hiding, and make editing and returning to an open issue easier.
In Channels, keep the PR reference when its details cannot be read.

## Behaviour

- Cmd/Ctrl+F focuses the search field on the Issues and Decisions lists.
  On issue pages, Find includes the titles of loaded sub-issues.
- Issues offers to show matching hidden sub-issues, even beside results
  the list already shows. For a trackers-only search the action also clears
  the Trackers filter. The current view, project, query and other filters stay.
- My issues and its open-issue count include both issues you own and issues
  assigned to you. Older Subspace API servers and NETT continue to show
  assignments. NETT keeps the Assignee label.
- Click an editable inspector row or its pencil to open the same editor.
  Right-click opens the value's text menu. Drag to select the value, or
  click the arrow to open the parent.
- Switching Spaces keeps the issue tab and its scroll position. Closing
  the tab or changing accounts clears it.
- A pull request tile shows while loading and once details are available.
  If the read settles without details, only the inline reference remains.

## Verification

The Issues, Decisions, Channels, and Subspace API client library suites
passed. They exercise the native Find shortcut, hidden-child recovery,
inspector clicks and the text menu, issue tab retention, and the Channels
transcript after a PR lookup settles.

The updated Issues and API client suites passed 756 tests, including drag
selection, the Trackers filter with nesting already on, exact issue keys,
and the NETT query boundary. The API suite passed 413 tests against local
PostgreSQL with eight skipped. Its personal-filter test checks the union,
counts, paging, and the assignment-only query.

Desktop `make check` passed, along with the Framework's lint and test variants.

Captured on macOS with the Twilight Two theme and fictional fixture data.
The original before images use `origin/main` at `4c95fa1b`. The My issues
comparison uses `3869a564` with the same fixture on both builds.

| Interaction | Before | After |
| --- | --- | --- |
| Command-F on the Issues list | [Two search fields](evidence/find-before.png) | [The list search receives focus](evidence/find-after.png) |
| Search with matching children hidden | [Visible matches only](evidence/hidden-matches-before.png) | [Prompt beside the visible matches](evidence/hidden-matches-after.png) |
| Find a child's title on a tracker | [No match](evidence/child-find-before.png) | [The matching title is highlighted](evidence/child-find-after.png) |
| View My issues in an initiative with an owned, unassigned issue | [The list omits the issue](evidence/my-issues-before.png) | [The issue appears and the open-issue count increases](evidence/my-issues-after.png) |
| Return to Issues from Channels | [The issue tab closed](evidence/return-before.png) | [The issue tab and scroll position are retained](evidence/return-after.png) |
| Click a priority value | [The row stays in view mode](evidence/property-before.png) | [The existing priority editor opens](evidence/property-after.png) |
| Read a message with an unavailable PR | [The empty tile takes up a row](evidence/missing-pr-before.png) | [The inline reference remains](evidence/missing-pr-after.png) |

Revealing the two matching sub-issues keeps the search text.
Command-F on the Decisions list focuses its search field.
[Revealed sub-issues](evidence/revealed-after.png) and
[Decisions search focus](evidence/decisions-search-after.png).

The desktop guidance describes the pull-through cache target,
service-backed Space search, verified ONNX setup and scoped MCP tools.
The Space audit records missing desktop adapters and tools. MCP
`tools/list` checked the installed app's default headless catalogue and
confirmed that the running fixture app also serves the Channels tools.
[Desktop guidance](../../../AGENTS.md) and [Space audit](../../spaces-audit.md).

## Board checklist

| Area | Issues, Decisions and Channels |
| --- | --- |
| Identity and registration | The existing descriptors, artwork, registrations and process lifetimes cover these interactions. |
| Layout and UI | The same workspace supplies the docks, strips, text edge, list hooks and status. The toolbar keeps its shortcuts and the recovery notice uses the existing action component. Inline editing follows the existing menu and dismissal rules. Quit warnings are outside this change because it starts no process. |
| Settings and configuration | Outside this change because it adds no settings, connections or experiments. |
| Caching and refresh | The sub-issues preference uses the existing key. Hidden-match counts use the scoped hub worker. The cache migration is recorded separately in the audit. |
| Search and references | The Framework Find hook focuses list search. It searches visible detail text, including child labels. Issues' item search uses the same focus test. The audit records where full-text indexing is available. The existing reference contract resolves the Channels PRs. |
| Agent tools, MCP, CLI and chat context | The existing catalogue and app-only Channels tools were checked. New tools and chat context are outside this change because the existing service and its agent operations carry the requests. |
| Notifications and attention | Outside this change because it introduces no process-owned alerts or badges. |
| Help and docs | The existing Issues, Decisions and Channels guides describe the shortcut, inspector and tile behaviour. This record is reached from the docs index through the change log. |
| Contracts and shared state | Issues uses the same hub and account scope. Channels consumes the existing PR reference contract and renders according to the lookup result. |
| Links, logging and diagnostics | The inline PR link uses its existing opener and tooltip. No new writes or configuration need diagnostic paths. |
| Testing and evidence | The focused suites and fixture captures above cover the changed interactions. |
