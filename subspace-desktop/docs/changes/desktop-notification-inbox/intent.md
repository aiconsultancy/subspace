# Intent: notification inbox

See the [spec](spec.md), [tasks](tasks.md) and [delivery](delivery.md). Back
to [change records](../README.md).

The Subspace API keeps a notification for each person when someone mentions
them, assigns them an issue, changes or comments on an issue they follow, or
changes or comments on a decision. Agents read them through the API's MCP
tools. People had nowhere in the desktop to see them, so a mention or an
assignment could wait unseen until someone asked in Channels.

## Owner direction

The owner approved a clickable mock-up of an inbox in the Issues Space. In
short:

- **One place, no new Space.** Inbox is the first view in the Issues
  navigator. Its badge counts what matters and turns to a red `@` while a
  mention or an assignment waits. The Issues tab in the title bar carries
  the same number. Agents' comments alone never raise it.
- **Filter, then clear.** Unread or All, who sent it, important only and
  the kinds of notification, each with its count; one **Mark N read** that
  covers exactly what the filters show, with Undo.
- **Read without losing your place.** A click shows the issue or decision
  beside the list and marks it read, and the row stays put until the
  filters change. Double-click, Enter or Open goes to the record.
- **Several at once.** Command-click, Shift-click and a hover check box
  choose several; Mark read and Mark unread for them sit in the inspector
  and the context menu, never in the toolbar.
- **The keyboard works.** `j`, `k`, the arrows, Enter, `x`, `u` and Esc.
- **The usual rules.** Selection, unread and focus through the row's own
  fill and even borders, never a side stripe; nothing scrolls sideways; the
  docks yield before the list.

The mock-up used its own sample names. The fixtures here use the
repository's fixture people (Ada Fixture, Grace Fixture and the Orbit
Fixture agent) and the `SUB` project.
