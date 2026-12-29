# Rows that keep their height

A browser makes the items of a scrolling column smaller before it scrolls.
Three columns let that happen, and now tell their items not to shrink:

- **The list in [Channels](../web-channels/README.md).** When the list was
  taller than the window, the **Initiative** filter and **Comms** shrank: on a
  phone to about half their height, and on a computer by about a quarter. In
  WebKit, which Safari uses, the filter's text was cut off.
- **An issue's preview.** In a short window its summary could disappear, and
  scrolling the preview did not bring it back.
- **The collapsed menu.** In a short window the lines between its parts
  disappeared.

## Checks

- `e2e/channels.test.ts` opens a list that is longer than the window, at 390 and
  1100 px, and checks that the filter and Comms are as high as a channel's row.
- `e2e/issues-board.test.ts` opens a preview in a window of 900 × 320 px and
  checks that its summary is whole.
- `e2e/shell.test.ts` checks a line of the collapsed menu in a window 320 px
  high.

Each failed before its fix. The channel list was also measured in WebKit.

## Evidence

All captures come from mock mode with sample data. Each "before" is this
version with the fix taken off in the browser.

| Screen             | Twilight Two                           | Subspace Channel Light                  |
| ------------------ | -------------------------------------- | --------------------------------------- |
| The channel list   | [Card](evidence/card-list-dark.png)    | [Card](evidence/card-list-light.png)    |
| An issue's preview | [Card](evidence/card-preview-dark.png) | [Card](evidence/card-preview-light.png) |
| The collapsed menu | [Card](evidence/card-menu-dark.png)    | [Card](evidence/card-menu-light.png)    |
