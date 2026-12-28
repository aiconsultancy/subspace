# Search that reaches everything

Workspace search (Cmd+K or Ctrl+K) now reaches documents, every page in the
person's menu or under Admin, and two actions. People are not searched, because
the API does not search them.

- **Documents.** Search returns only a document's ID. It opens in the project
  chosen in search, else at [its address by ID](../document-links/README.md). A
  typed key such as `PLAT-DOC-4` also opens. Like other typed keys it is not
  remembered, because nothing has confirmed that it exists.
- **Pages.** Documents, Channels and the administration pages join the list.
  The menu and search share one list of the pages under Work, and the Admin
  tabs and search share another. Each page is offered when the app links to it
  for that person, and a test compares the two.
- **Actions.** New issue opens over the current page and leaves the address
  alone. Give access opens on People through `?grant=true`, which the page
  then removes. Each is offered only to people who may do it. Actions follow
  the pages unless an action's own name is being typed, so Enter still opens
  the page it did before.
- **The project of a new issue.** It is the one chosen in search, else the one
  in a typed key, else the one in the page's address. After a typed key such as
  `PLAT-12`, search offers New issue in that project, below the record itself.
- **Drafts.** Creating an issue goes to it. When an unsaved draft keeps the
  person on the page instead, a notice there links to the new issue.
- **Focus.** A question such as "Leave the editor?" or "Archive this project?"
  gives focus back to what had it, unless the page sends it elsewhere. Only the
  questions about a draft did so before.
- **The count** under the results includes pages and actions, so it no longer
  says "0 results" above a match.

The captures are from mock mode in Chromium: a search for "checklist"
([dark](evidence/card-documents-dark.png),
[light](evidence/card-documents-light.png)), search before typing
([dark](evidence/card-pages-dark.png), [light](evidence/card-pages-light.png)),
"admin" on a phone ([dark](evidence/card-phone-dark.png),
[light](evidence/card-phone-light.png)), and an issue created over a draft that
was kept ([dark](evidence/card-kept-dark.png),
[light](evidence/card-kept-light.png)).
