# The bottom bar on phones

Where the main menu is a drawer (up to 640 px wide), a bar at the bottom of
the screen now has **My issues**, **Inbox**, **Decisions**, **Search** and
**Menu**. Before, all of them were behind two small buttons at the top.

- **Counts.** Inbox shows how many notifications are unread, which used to
  need the menu open. Decisions shows how many proposed decisions are assigned
  to the person, from `GET /api/v1/decisions/counts`. The page it opens lists
  everyone's, so it has a button with the same count that shows just those.
- **One of each.** The menu and search buttons leave the top bar at this width.
  The bar opens the same drawer and the same palette, and focus returns to it.
  For the keyboard, the bar comes before the page, as the menu does on a wide
  screen, so nobody has to go through a long page to reach Menu.
- **Only what works.** Inbox goes when the API refuses it, and Search when the
  API does not offer it. The rest share the width.
- **Nothing is covered.** The bar has its own room at the end of the page.
  Toasts, the account menu and keyboard focus stop above it. It is hidden while
  the on-screen keyboard is open over the page.
- **Sideways.** On a screen up to 480 px high and at least 560 px wide, the bar
  is 45 px high with the labels beside the icons. Most phones are wider than
  640 px sideways, and have the menu beside the page and no bar.
- **Larger text.** The bar's labels keep their size when a browser is set to
  larger text, as the labels in a phone's own tab bars do. The bar has a fixed
  height, and at twice the size its five labels do not fit beside each other.
  Pinching to zoom makes them larger.

The bar reaches the bottom of an iPhone's screen, with its entries above the
home indicator. That needs `viewport-fit=cover` in `index.html`, which lets
every page reach every edge, so these now keep clear by themselves: the page
(left and right), the top bar, the menu, drawers, toasts and the file viewer.
Media queries count the sides that a notch takes. So that a phone turned
sideways does not get two cramped columns, Channels needs a wider window for
them on a low touch screen, and Initiatives and access asks for the room as
well as the width. Both start two columns at the same width as before on a
desktop or a tablet.

Safari on iOS and Chrome on Android lay the on-screen keyboard over the page:
the [visual viewport](https://developer.chrome.com/blog/viewport-resize-behavior)
gets shorter, and the page's own viewport does not. That difference is what
hides the bar, so a window made smaller, a zoomed page or a turned phone does
not.

`e2e/bottom-bar.test.ts` checks the bar at 320 × 700, 320 × 460 and 568 × 320,
the edges with an iPhone's insets both ways up, and the keyboard as that
difference. `e2e/phone-layout.test.ts` checks that every signed-in page ends
above the bar. Chromium emulated the insets and the keyboard. The change has not
been tried on an iPhone or an Android phone.

The captures are from mock mode in Chromium, before and after: My issues at
393 × 660 ([dark](evidence/card-issues-dark.png),
[light](evidence/card-issues-light.png)) and Decisions on a small phone turned
sideways, at 568 × 320 ([dark](evidence/card-sideways-dark.png),
[light](evidence/card-sideways-light.png)).
