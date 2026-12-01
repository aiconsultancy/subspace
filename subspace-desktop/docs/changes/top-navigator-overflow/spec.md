# Specification

- Keep supported destinations as `NavRow`s until the shared top navigator
  projects them into `OverflowToolbar`'s native menu.
- Preserve selection and activation semantics, plus known create/join actions.
- Treat top destinations as independently toggleable buttons, not one radio
  group across unrelated sections.
- Keep the first visible actionable row as the tab stop when there is no
  visible selection. When a focused row overflows, move focus to the first
  visible actionable row, or to the visible overflow trigger if none fits.
  Hidden rows are menu items, not tab stops.
- Keep custom vertical lists such as Channels in the side dock, with side-row
  and section semantics, even when the global navigator preference is Top.
- Keep Space Lab's Projects section visible whether its project list is empty
  or populated.
- Keep Issues' dock-width budget aligned with the effective navigator
  placement; preserve ordinary accessory elements and side navigation.
