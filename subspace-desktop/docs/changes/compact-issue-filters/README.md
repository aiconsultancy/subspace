# Compact issue lists and named filters

## Intent

Help people scan a short list without paging past empty workflow groups,
then return to a useful combination of filters without rebuilding it.

## Behaviour

**Filters → Compact view** uses standard list row spacing, removes known
empty groups after nesting, and only offers the inspector for an issue
selection. Unread groups with work, unknown totals and page actions remain
reachable. The existing dock preference and fold choices survive both modes.
Search, Filters and Saved stay together. The toolbar can wrap at narrow widths.

**Saved** and **Saved issue filters…** open the same searchable menu. Enter
a new name to save a combination. Select an existing name to apply it.
Enter the full name to reveal its removal action. Each list can keep up to
40 combinations with single-line names of up to 48 characters.

The app stores menu values and names in its local preferences. The key uses
the initiative picker's digest of API origin, verified user and organisation,
plus the initiative, project and list view. A scope change dismisses the
picker. Applying a combination validates every choice against the current
menu before changing filters. Search text, issue content and credentials
are excluded. There are no new API calls to save or read preferences.

## Checks

- Toggle the layout in both directions. Check empty groups, folded groups,
  row selection and keyboard movement.
- Use the combined menu to select priority, assignee, due date and child visibility.
- Save filters, reload the preference file, apply the combination, change
  views and remove the saved name.
- Use the local API fixture for captures.

## Screenshots

All captures use the same local fixture, 1280 × 800 window and Twilight Two
theme.

![Before and after enabling Compact view](evidence/card-compact.png)

[Before](evidence/before.png) · [Compact view](evidence/compact.png)

![Standard view with the new Saved menu](evidence/card-standard.png)

[Standard view](evidence/standard.png)

![Typing a name in Saved](evidence/card-saved.png)

[Name a filter](evidence/save.png)
