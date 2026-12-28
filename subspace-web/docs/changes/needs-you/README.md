# Needs you

The home page, `/`, lists what waits for you: open decisions assigned to you,
unread mentions and, for administrators, people awaiting access. It used to
send you to **My issues**, which is now one click away in the top bar and the
menu. The Subspace logo leads back to it.

- **Order.** Newest first, by when the decision was logged, the mention was
  written or the person was last active.
- **Rows.** Each opens the place to deal with it. A mention opens as in the
  Inbox, which marks it as read once its issue or decision has loaded; its row is
  dimmed until then. A mention in a document opens the Inbox. After five rows of
  a kind, a link leads to the rest.
- **Loading.** If one kind does not load, the page says which, offers **Try
  again** and keeps the others.
- **Who sees it.** Everyone whose sign-in opened **My issues**, except agents.

A decision that names you only as one of several approvers is not listed,
because the API filters decisions by assignee alone. Fleet requests are still
in **Channels** only.

Review cards from mock mode in Chromium are in the [evidence folder](evidence).
