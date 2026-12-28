# Issue rows that keep their titles

An issue's row now lays itself out by the room its list has. Before, it went by
the width of the window, and stacked only up to 760 px. With the menu open
beside the page, a list is about 250 px narrower than the window, so the
details at the end of the row squeezed the title: to nothing on a phone turned
sideways, and to a few letters in a window a little over 760 px wide. On an
issue's page, whose list of sub-issues is narrower still, titles were cut to
nothing in a window of 980 px.

- **Stacked or in one line.** With less than 640 px, a row puts its details
  under the title. On a touch screen that is 880 px, because a row there also
  names its people and shows every label. The width is named once, as
  `narrow-row` in `src/styles/app.css`.
- **The title comes first.** In one line, the title and its Tracker label keep
  13 rem, however deep the issue is nested. With less than 720 px the row leaves
  out its date, as a stacked row does, and details that still do not fit wrap.
  A tracker's arrow stays beside its state icon when they do.
- **Every list.** My issues, Issues, Trackers and an issue's own lists all use
  the same row. The board's cards have not changed: they still go by the window,
  and list rows no longer do.

A row in a wide window looks as it did. The line below a parent's icon now meets
the line of its sub-issues, and a stacked row no longer has a piece of it.

`e2e/issue-rows.test.ts` opens My issues, a project's issues, its trackers and
the sub-issues of one issue, with a mouse and with touch. At window widths from
320 to 1440 px, with the menu open and closed, it checks that every title keeps
110 px or all of itself, and that nothing runs out of a row. It also checks where
rows stack and lose their date with each pointer, that a touch row names its
people, how far a sub-issue is indented, that a tracker four levels down keeps
its title, arrow and line in place, and that the window does not decide which
labels show.

The captures are from mock mode in Chromium, before and after: a project's
issues on a phone turned sideways, at 932 × 430 ([dark](evidence/card-sideways-dark.png),
[light](evidence/card-sideways-light.png)), and an issue's sub-issues in a
window of 1024 × 700 ([dark](evidence/card-sub-issues-dark.png),
[light](evidence/card-sub-issues-light.png)).
