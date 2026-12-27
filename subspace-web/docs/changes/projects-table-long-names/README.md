# Long names in the projects table

The projects table no longer scrolls sideways when names are long.

The table shows columns where there is room and stacks each row where there
is not (see [Pages that fit a phone](../phone-layout/README.md)). It stacked
below 940 px, but a lead's name could not wrap, so ordinary long values needed
almost 1100 px. The table then scrolled sideways inside its box, in windows of
about 1200 to 1340 px with the menu open.

- **Names wrap.** The project, initiative and lead columns have a least
  width that holds ordinary words. A longer word breaks, so no name can widen
  the table.
- **The issue count goes under its bar** in the columns, which leaves the
  names more room.
- **The rows stack below 1024 px.** The columns need about 1020 px, however
  long the names are. A window 1280 px wide still shows them with the menu
  open, unless a scrollbar takes some of that room.

The projects list and an initiative's page both use this table. A test in
`e2e/phone-layout.test.ts` gives the projects long names and checks the table
at its narrowest, at its widest stack and on a small phone.

The captures are from mock mode in Chromium at 1280 px, before above after:
[dark](evidence/card-dark.png) and [light](evidence/card-light.png).
