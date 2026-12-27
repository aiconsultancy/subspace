# Needs you

The home page, `/`, lists what waits for you: open decisions assigned to you,
unread mentions and, for administrators, people awaiting access. It used to
send you to **My issues**, which is now one click away in the top bar and the
menu. The Subspace logo leads back to it.

- **Order.** Newest first, by when the decision was logged, the mention was
  written or the person was last active. Someone never active comes last.
- **Rows.** Each names its kind and opens the place to deal with it. Opening a
  mention marks it as read, as in the Inbox. Each kind shows five rows at most,
  then a link to the page that lists the rest.
- **Loading.** Each kind loads on its own. If one does not load, the page says
  which, offers **Try again** and keeps the others. If a refresh fails, the
  last rows stay.
- **Who sees it.** Everyone whose sign-in opened **My issues**, except agents
  and people who can open no project. Contributors who land on a project
  [still do](../contributor-landing/README.md).

A decision that names you only as one of several approvers is not listed,
because the API filters decisions by assignee alone.

The captures are from mock mode in Chromium at 1280 × 800 and 393 × 660. The
cards compare the home page
([dark](evidence/card-home-dark.png), [light](evidence/card-home-light.png)),
also on a phone
([dark](evidence/card-phone-dark.png), [light](evidence/card-phone-light.png)),
and show [one kind that did not load](evidence/card-failed.png) and
[nothing waiting](evidence/card-empty.png).
