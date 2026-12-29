# A public demo of the web app

Anyone can now try the web app without signing up or installing anything.
The demo is a static build of this app with the sample data of mock mode. It
needs no server, can sit in a folder of another site, and saves nothing. A
site that builds it again each time it publishes shows the latest version.

- **One command builds it.** `pnpm build:demo` writes `dist-demo/` for the
  folder named in `SUBSPACE_DEMO_BASE`. See
  [the public demo](../../../README.md#the-public-demo) for what its host
  must do.
- **The API is in the page.** The mock handlers answer the app's own `fetch`
  calls. There is no service worker, so none stays behind in a visitor's
  browser on a site that also has other pages. Only the app's own
  preferences, such as the theme, are kept there.
- **Read-only in one place.** Every request that is not a read is refused
  before any handler runs, so an endpoint added later is refused too. The
  page says why where it shows any refusal, and keeps what the visitor typed.
- **The clock starts at the sample data's own time**, 3 December 2026 at
  17:45 UTC, in the demo and in mock mode. Overdue marks and "today" agree
  with the data on any day, and captures stay the same.
- **A strip says what it is**, with links to the Subspace site and GitHub.
  The account menu switches between an administrator, a contributor and a
  viewer.
- **Production stays free of it.** The demo and mock mode are build modes, and
  `check:dist` proves that no mock code reaches the production build. One
  message changes there: when the API refuses to save a draft, the page no
  longer adds "Check your edits and try again", which would not help.

`e2e/demo.test.ts` drives the finished build from a folder, as another site
would serve it. It opens each page from its address, tries the writes a
visitor would try, and fails on any request outside the folder.

One refusal does not give the reason: **Mark selected read** in the inbox
only says that the failed notifications stay selected.

## Evidence

All captures come from the demo build and its sample data, in Chromium.

| Screen               | Twilight Two                                                                  | Subspace Channel Light                                                          |
| -------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| The demo, 1280 px    | [Card](evidence/card-demo-dark.png) · [Capture](evidence/desktop-dark.png)    | [Card](evidence/card-demo-light.png) · [Capture](evidence/desktop-light.png)    |
| A comment it refuses | [Card](evidence/card-refused-dark.png) · [Capture](evidence/refused-dark.png) | [Card](evidence/card-refused-light.png) · [Capture](evidence/refused-light.png) |
| The demo, 390 px     | [Card](evidence/card-phone-dark.png) · [Capture](evidence/phone-dark.png)     | [Card](evidence/card-phone-light.png) · [Capture](evidence/phone-light.png)     |
