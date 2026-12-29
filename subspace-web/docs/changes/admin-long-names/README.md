# Long names in tables and properties

The People table and an initiative's members fit any width with long but
ordinary names, usernames and initiatives. A person's name also wraps on the
issue, decision and project pages.

Both tables already stacked on a phone (see
[Pages that fit a phone](../phone-layout/README.md)). Above the width where
they stack, a long name or username still made them wider than the page, and
they scrolled sideways. The members table did so even with short names. On a
phone, a long name ran under the button beside it.

- **Names, usernames and role pills wrap** instead of widening the table or
  being hidden. The name, username and access columns keep a minimum width, so
  most words and ordinary usernames stay whole.
- **Both tables stack a little earlier**, where those columns stop fitting:
  People below 784 px instead of 720, and the members below 504 instead of 400.
  With larger text they stack earlier still, and so do the projects table and
  the fleet grants.
- **The role select keeps its width on a phone**, since a stacked row has room
  for it.
- **The question before a removal** leaves the person's name room when the
  row is stacked.
- **A name wraps in the properties too.** Beside an issue, a decision or a
  project, a long name used to leave its panel, and the whole page scrolled
  sideways.

The four tables share one rule for when their rows stack, the `stacked:`
variant in `src/styles/app.css`.

`e2e/phone-layout.test.ts` gives people, projects and initiatives long names.
It then narrows each table from 1300 to 260 px and checks that neither the
table nor any cell is too narrow for what it holds, also with larger text and
with a grant open. It checks both sides of the width where each table stacks,
and a project's properties on a phone.

The captures are from mock mode in Chromium at 1000 × 760, 320 × 600 and
1280 × 560. The cards compare People ([dark](evidence/card-people-dark.png),
[light](evidence/card-people-light.png)), an initiative's members
([dark](evidence/card-members-dark.png),
[light](evidence/card-members-light.png)), the same members on a phone
([dark](evidence/card-phone-dark.png),
[light](evidence/card-phone-light.png)) and an issue's properties
([dark](evidence/card-issue-dark.png),
[light](evidence/card-issue-light.png)).
