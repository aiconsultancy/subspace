# Actions in search

Workspace search (Cmd+K or Ctrl+K) offers two actions, beside the records it
finds and [every page in the menu and under
Admin](../one-page-list/README.md). People are not searched, because the API
does not search them.

- **Actions.** New issue opens over the current page and leaves the address
  alone. Give access opens on People through `?grant=true`, which the page
  then removes. Each is offered only to people who may do it. Actions follow
  the pages unless an action's own name is being typed, so Enter still opens
  the page it did before.
- **The project of a new issue.** It is the one chosen in search, else the one
  in a typed key, else the one in the page's address, else in the first
  project you can edit. After a typed key such as `PLAT-12`, search offers New
  issue in that project, below the record itself. With a project chosen that
  you can only read, New issue is not offered.
- **Unopened issues.** Creating an issue goes to it. When an unsaved draft
  keeps the person on the page, or they closed the drawer while it saved, a
  notice links to the new issue instead.
- **Documents.** [Search already finds them](../linked-documents/README.md).
  With a project chosen in search, a document now opens in that project, else
  at [its address by ID](../document-links/README.md). A typed key such as
  `PLAT-DOC-4` also opens. Like other typed keys it is not remembered, because
  nothing has confirmed that it exists. An API that does not search documents
  gets no Documents filter, because it would refuse one.

The captures are from mock mode in Chromium: search before typing
([dark](evidence/card-actions-dark.png),
[light](evidence/card-actions-light.png)), a typed key on a phone
([dark](evidence/card-phone-dark.png), [light](evidence/card-phone-light.png)),
and an issue created over a draft that was kept
([dark](evidence/card-kept-dark.png), [light](evidence/card-kept-light.png)).
