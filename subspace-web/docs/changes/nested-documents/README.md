# Documents as a tree of pages

A project's documents were one flat list, newest first, and could only be
created, ordered or archived through the API. **Documents** now shows them as
a tree of pages, up to five levels deep, and the app can create, nest, order,
move, archive and unarchive them.

- **The tree.** Pages show in their set order. The arrow beside a page opens
  its child pages. Going Back to Documents finds the same pages open. A search
  still lists the matches from every level. The tree shows a project's first
  2,000 pages, and says so when there are more.
- **New document** creates one in a project that you lead or administer. **New
  child page**, in a page's menu and under its text, creates one below that
  page, in the project that the page belongs to. Both open the new page ready
  to write.
- **Move under…** offers every page of the same project, or the top level. It
  says how many pages move along, and why a place does not fit before you can
  move the page there. **Move up** and **Move down** change the order.
- **Archive…** asks what should happen to the pages below: move the child pages
  up a level, where each keeps the pages below it, or archive them all too.
- **Unarchive** is at the end of an archived document's row under **Other
  documents** and in search results, and at the top when you read it. It brings
  back that page alone, to its old place. While the page above it is still
  archived, it goes to the end of the top level instead, and the message says
  so.
- **Reading a page.** The path above the title starts at the document's home and
  goes through each page above it. **Child pages** is below the text. The pages
  in both open in the project that they belong to, or where you are when you
  can't open that one. Both also show for a document that no project of yours
  has, which opens by its ID.
- **Other documents**, under the tree, lists the archived documents, and those
  that the project uses but that belong to another project or initiative. It
  says so when the ones from elsewhere did not load.

People see only what they may do. Creating, archiving and unarchiving need the
lead of the project that the page belongs to, the owner of its initiative, or
an administrator. Moving and ordering need the right to edit the project's
work. New pages can't be added to an initiative's documents here, because the
app edits a document only in a project.

When somebody else changed a page before your move, it does not move. The tree
reloads and says what happened. **Archive…** goes by the pages below at the
moment you confirm: if the page had none when it asked and somebody has added
one since, nothing is archived and it asks again, but **Archive them too**
includes a page that was added while you were choosing.

Without a network, a change to the tree fails at once and says so. It is not
sent later.

If somebody archives a document while you edit it, or you lose the right to
edit it, the editor stays open with your text so that you can copy it. It says
why the text can no longer be saved. If the document comes back and you may
edit it, you can go on and your text is saved.

When your access changes, for example because somebody adds you to another
project, an open document is read again. The editor is hidden until then and
comes back with your text. If you can no longer read the document, the editor
closes and the text is gone.

The API sends no live event when a page is added, moved or archived, so the
tree, **Other documents** and an open document are read again every minute
while the page is visible. The tree and **Other documents** are also read again
when any document gets a new revision or a comment, but not when an issue
changes.

## Evidence

All captures come from mock mode with sample data.

| Screen                                                      | Twilight Two                                                                                | Subspace Channel Light                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| The tree, five levels deep, before and after, 1440 px       | [Card](evidence/card-tree-1440-dark.png) · [Capture](evidence/tree-1440-dark.png)           | [Card](evidence/card-tree-1440-light.png) · [Capture](evidence/tree-1440-light.png)           |
| The tree, five levels deep, before and after, 390 px        | [Card](evidence/card-tree-390-dark.png) · [Capture](evidence/tree-390-dark.png)             | [Card](evidence/card-tree-390-light.png) · [Capture](evidence/tree-390-light.png)             |
| A document and its child pages, before and after, 1440 px   | [Card](evidence/card-page-1440-dark.png) · [Capture](evidence/page-1440-dark.png)           | [Card](evidence/card-page-1440-light.png) · [Capture](evidence/page-1440-light.png)           |
| A document and its child pages, before and after, 390 px    | [Card](evidence/card-page-390-dark.png) · [Capture](evidence/page-390-dark.png)             | [Card](evidence/card-page-390-light.png) · [Capture](evidence/page-390-light.png)             |
| The path above a page on the fourth level, 1440 px          | [Card](evidence/card-path-1440-dark.png) · [Capture](evidence/path-1440-dark.png)           | [Card](evidence/card-path-1440-light.png) · [Capture](evidence/path-1440-light.png)           |
| The path above a page on the fourth level, 390 px           | [Card](evidence/card-path-390-dark.png) · [Capture](evidence/path-390-dark.png)             | [Card](evidence/card-path-390-light.png) · [Capture](evidence/path-390-light.png)             |
| A page's menu at the deepest level, 1440 px                 | [Card](evidence/card-menu-1440-dark.png) · [Capture](evidence/menu-1440-dark.png)           | [Card](evidence/card-menu-1440-light.png) · [Capture](evidence/menu-1440-light.png)           |
| A page's menu at the deepest level, 390 px                  | [Card](evidence/card-menu-390-dark.png) · [Capture](evidence/menu-390-dark.png)             | [Card](evidence/card-menu-390-light.png) · [Capture](evidence/menu-390-light.png)             |
| New document, 1440 px                                       | [Card](evidence/card-new-1440-dark.png) · [Capture](evidence/new-1440-dark.png)             | [Card](evidence/card-new-1440-light.png) · [Capture](evidence/new-1440-light.png)             |
| New document, 390 px                                        | [Card](evidence/card-new-390-dark.png) · [Capture](evidence/new-390-dark.png)               | [Card](evidence/card-new-390-light.png) · [Capture](evidence/new-390-light.png)               |
| **Move under…**, a place that does not fit, 1440 px         | [Card](evidence/card-move-1440-dark.png) · [Capture](evidence/move-1440-dark.png)           | [Card](evidence/card-move-1440-light.png) · [Capture](evidence/move-1440-light.png)           |
| **Move under…**, a place that does not fit, 390 px          | [Card](evidence/card-move-390-dark.png) · [Capture](evidence/move-390-dark.png)             | [Card](evidence/card-move-390-light.png) · [Capture](evidence/move-390-light.png)             |
| **Archive…**, a page with child pages, 1440 px              | [Card](evidence/card-archive-1440-dark.png) · [Capture](evidence/archive-1440-dark.png)     | [Card](evidence/card-archive-1440-light.png) · [Capture](evidence/archive-1440-light.png)     |
| **Archive…**, a page with child pages, 390 px               | [Card](evidence/card-archive-390-dark.png) · [Capture](evidence/archive-390-dark.png)       | [Card](evidence/card-archive-390-light.png) · [Capture](evidence/archive-390-light.png)       |
| **Unarchive** on an archived document's row, 1440 px        | [Card](evidence/card-unarchive-1440-dark.png) · [Capture](evidence/unarchive-1440-dark.png) | [Card](evidence/card-unarchive-1440-light.png) · [Capture](evidence/unarchive-1440-light.png) |
| **Unarchive** on an archived document's row, 390 px         | [Card](evidence/card-unarchive-390-dark.png) · [Capture](evidence/unarchive-390-dark.png)   | [Card](evidence/card-unarchive-390-light.png) · [Capture](evidence/unarchive-390-light.png)   |
| A draft that is open when its document is archived, 1440 px | [Card](evidence/card-closed-1440-dark.png) · [Capture](evidence/closed-1440-dark.png)       | [Card](evidence/card-closed-1440-light.png) · [Capture](evidence/closed-1440-light.png)       |
| A draft that is open when its document is archived, 390 px  | [Card](evidence/card-closed-390-dark.png) · [Capture](evidence/closed-390-dark.png)         | [Card](evidence/card-closed-390-light.png) · [Capture](evidence/closed-390-light.png)         |
