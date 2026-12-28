# One list of pages for the menu and search

The main menu and workspace search (Cmd+K or Ctrl+K) each had a list of the
pages, and search missed Needs you, Documents, Channels and everything under
Admin. The menu's pages are now one list, in `src/pages/shell/work-pages.ts`,
that both use. Search takes the administration pages from the list behind the
Admin tabs.

- **The menu** looks and behaves as before. Needs you is in the list, but has no
  item under Work, because the logo links to it.
- **Search** offers a page when the menu or the Admin tabs link to it for that
  person, so Inbox is left out when it cannot be read, and Needs you when home
  opens a project. A test compares the two for five kinds of person.
- **Administration pages** say "Admin" below their name. "Admin" finds them
  all, and so do the tab's name and the words in the address: "fleets", or
  "document types" for Organisation. Fleet activity opens on the failures, as
  its tab does.
- **Enter** opens what it did before: My issues when nothing is typed, Inbox
  for "in" and My issues for "issue".
- **The count** under the results includes the pages. It used to say "0 results"
  below a page that matched.
- **Requests.** Opening search reads the list of projects, as before, and
  nothing else. It takes the rest from what the menu has read. Reading it again
  would forget that Inbox was refused, and show it until the next answer.
- **The chosen row** stays chosen when a page joins the list late.

## Adding a page

Add it to `work-pages.ts` in the place it has in the menu, with an icon and an
answer in `activeRailItem` under the same ID. A test fails when the ID and the
address do not match. A page that not everyone has is left out in `workPages`.
One that shows a count, as Inbox does, also needs its own menu item in
`Rail.tsx`. If that item can hide itself, `use-search-pages.ts` needs the same
condition, from the same read with `enabled: false`.

The captures are from mock mode in Chromium: search before typing
([dark](evidence/card-pages-dark.png), [light](evidence/card-pages-light.png))
and "admin" on a phone ([dark](evidence/card-phone-dark.png),
[light](evidence/card-phone-light.png)).
