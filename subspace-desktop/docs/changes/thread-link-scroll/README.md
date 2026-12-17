# Keeping thread links visible

## Intent and behaviour

In a long thread, Shift+Tab from the reply input could focus an issue or
pull request outside the visible replies. Enter could then open an unseen
target. When focus reaches a link, scroll just enough to show it. Leave
the reader free to scroll while the same link stays focused.

## Delivery and board checklist for irc

- [x] Use the existing focus reveal scope and the selected thread’s scroll
  handle. Keep the reply input fixed and the transcript cursor unchanged.
- [x] Test identical references in separate replies, forward and reverse
  traversal, and Shift+Tab with no links.
- [x] Update Channels help and the developer guide. Compare the
  [fixture views](evidence/) in Twilight Two.
- [x] No changes to registration, settings, storage, search, commands,
  tools, notifications, diagnostics, art or data contracts.
