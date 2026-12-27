# Search that reaches everything

Workspace search (Cmd+K or Ctrl+K) now reaches documents, every page in the
person's menu, and two actions. People are not searched, because the API does
not search them.

- **Documents.** Search returns only a document's ID, so `/documents/<ID>`
  finds where it is read: its home project, else a project that links to it.
  One that no project links to is read there, without editing. A typed key
  such as `PLAT-DOC-4` also opens. Like other typed keys it is not remembered,
  because nothing has confirmed that it exists.
- **Pages.** Documents, Channels and the administration pages join the list.
  Each follows the condition that shows its menu link.
- **Actions.** New issue opens over the current page and leaves the address
  alone. Give access opens on People through `?grant=true`, which the page
  then removes. Each is offered only to people who may do it.

The captures are from mock mode in Chromium: a search for "checklist"
([dark](evidence/card-documents-dark.png),
[light](evidence/card-documents-light.png)), search before typing
([dark](evidence/card-pages-dark.png), [light](evidence/card-pages-light.png))
and "admin" on a phone ([dark](evidence/card-phone-dark.png),
[light](evidence/card-phone-light.png)).
