# Theme, live status and sign out in the account menu

The foot of the main menu held live status, the dark mode switch and
**Sign out**. All three now sit in the account menu, at the top right, and
the foot is gone. The main menu is for where to go.

- **Live status.** The foot was always in view, so the account button is now
  marked while live updates fail. The mark is an exclamation mark over the
  avatar, and the button's name and tooltip say what is wrong, such as
  "Live updates paused". It stays through each retry and goes when updates
  are back. A routine reconnection does not raise it.
- **What counts as failing.** A connection that is refused, or that closes
  or hangs for 45 seconds before the server is ready. Only a refused one
  used to say "Live updates paused". The others said they were connecting or
  reconnecting for as long as the trouble lasted.
- **Small screens.** The account menu scrolls when it is taller than the
  screen, as on a phone turned sideways.

`e2e/shell.test.ts` signs out from the menu at 568 × 320, switches the theme
by keyboard, and sees the mark come and go.
`src/lib/live/live-updates.test.ts` checks what counts as failing.

The captures are from mock mode in Chromium at 1000 × 720 with live updates
failing, in the [dark](evidence/card-dark.png) and
[light](evidence/card-light.png) themes.
