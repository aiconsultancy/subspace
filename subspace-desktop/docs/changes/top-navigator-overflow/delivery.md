# Delivery

Desktop Spaces now use semantic navigator rows for supported destinations.
Issues, Channels and Space Lab's New actions can be represented in the native
overflow menu; Space Lab's view selector is semantic as well.

Channels keeps its custom, vertically scrolling network and buffer list in the
side dock even when the global navigator preference is Top. Its custom list
owns folding, selection, row context menus, keyboard navigation and opening
the detail panel; flattening that element into the top strip clipped its
content and obscured the list's interaction model. Side-only placement now
also keeps semantic rows and section captions in their side-dock presentation.

![With global Top selected, Channels keeps its Comms navigator vertical in the side dock.](evidence/channels-side-top.png)

Top destinations are independently toggleable buttons in a group, rather
than radio buttons that imply only one selection across all sections. If the
selected destination is not in the visible prefix, or there is no selection,
the first visible actionable destination is the tab stop. Hidden destinations
remain menu entries, not tab stops. A resize that hides the focused
destination hands focus to that visible tab stop after prepaint, unless focus
has moved elsewhere; if content-driven overflow hides every destination, focus
moves to the visible overflow trigger. Space Lab now labels its Views,
Environments and Projects groups explicitly, including when projects exist.

Issues calculates its pane budget without a side navigator width in Top mode.
The repeated Channels Join action uses the shared action-button treatment and
keeps its accessible name separate from its unavailable-reason tooltip.

Focused headless regressions cover top destination semantics and focus
fallback, side-only inactive rows and Tab, Channels' forced side placement,
Issues' effective dock budget, populated Space Lab Projects grouping, and
content-driven overflow with no surviving destination.

![Before: the Issues navigator sits to the left of the list.](evidence/before-side.png)

![After: the optional top navigator leaves the full pane width for the list.](evidence/top.png)

![Overflow keeps project and initiative destinations and New issue available.](evidence/overflow.png)

![Issues at narrow width: the top navigator and inspector dock remain visible alongside the full pane toolbar.](evidence/top-narrow.png)

![Decisions at 600 px: a long account label truncates beside the destination menu button.](evidence/decisions-footer-truncated.png)

![The Decisions destination menu opens beside the truncated account label.](evidence/decisions-footer-overflow.png)

![Space Lab shows the Views, Environments and Projects groups in its top navigator.](evidence/space-lab-groups.png)
