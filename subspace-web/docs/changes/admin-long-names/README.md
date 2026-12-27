# Long names in the administration tables

The People table and an initiative's members fit any width with long but
ordinary names, usernames and initiatives.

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
  With larger text they stack earlier still.
- **The question before a removal** leaves the person's name room when the
  row is stacked.

`e2e/phone-layout.test.ts` gives people and initiatives long names. It then
narrows each table from 920 to 260 px and checks that neither the table nor
any cell is too narrow for what it holds. It also checks both sides of the
width where the members table stacks.

The captures are from mock mode in Chromium at 1000 × 760 and 320 × 600. The
cards compare People ([dark](evidence/card-people-dark.png),
[light](evidence/card-people-light.png)), an initiative's members
([dark](evidence/card-members-dark.png),
[light](evidence/card-members-light.png)) and the same members on a phone
([dark](evidence/card-phone-dark.png),
[light](evidence/card-phone-light.png)).
