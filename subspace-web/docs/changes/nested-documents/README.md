# Documents as a tree of pages

A project's documents were one flat list, newest first, and could only be
created, ordered or archived through the API. **Documents** now shows them as
a tree of pages, up to five levels deep, and the app can create, nest, order,
move, archive and unarchive them.

- **The tree.** Pages show in their set order. The arrow beside a page opens
  its child pages, which load then. Going Back to Documents finds the same
  pages open. A search still lists the matches from every level.
- **New document** creates one in a project that you lead or administer. **New
  child page**, in a page's menu and under its text, creates one below that
  page. Both open the new page ready to write.
- **Move under…** offers every page of the same project, or the top level. It
  says how many child pages move too, and why a place does not fit before you
  can move the page there. **Move up** and **Move down** change the order.
- **Archive…** asks what should happen to the child pages: move them up a level,
  or archive them too.
- **Unarchive** is in the menu of an archived document under **Other
  documents**, and at the top when you read it. It brings back that page alone,
  to its old place. While the page above it is still archived, it goes to the
  end of the top level instead, and the message says so.
- **Reading a page.** The path above the title starts at the document's home and
  goes through each page above it. **Child pages** is below the text.
- **Other documents**, under the tree, lists the archived documents, and those
  that the project uses but that belong to another project or initiative.

People see only what they may do: creating, archiving and unarchiving need a
project lead or an administrator, moving and ordering need the right to edit
the project's work. When somebody else changed a page first, nothing is moved
or archived. The tree reloads and says what happened.

The API sends no live event when a page is added, moved or archived, so the
tree and an open document are read again every minute while the page is visible.

## Evidence

All captures come from mock mode with sample data.

| Screen                                                    | Twilight Two                                                                                | Subspace Channel Light                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| The tree, five levels deep, before and after, 1440 px     | [Card](evidence/card-tree-1440-dark.png) · [Capture](evidence/tree-1440-dark.png)           | [Card](evidence/card-tree-1440-light.png) · [Capture](evidence/tree-1440-light.png)           |
| The tree, five levels deep, before and after, 390 px      | [Card](evidence/card-tree-390-dark.png) · [Capture](evidence/tree-390-dark.png)             | [Card](evidence/card-tree-390-light.png) · [Capture](evidence/tree-390-light.png)             |
| A document and its child pages, before and after, 1440 px | [Card](evidence/card-page-1440-dark.png) · [Capture](evidence/page-1440-dark.png)           | [Card](evidence/card-page-1440-light.png) · [Capture](evidence/page-1440-light.png)           |
| A document and its child pages, before and after, 390 px  | [Card](evidence/card-page-390-dark.png) · [Capture](evidence/page-390-dark.png)             | [Card](evidence/card-page-390-light.png) · [Capture](evidence/page-390-light.png)             |
| The path above a page on the fourth level, 1440 px        | [Card](evidence/card-path-1440-dark.png) · [Capture](evidence/path-1440-dark.png)           | [Card](evidence/card-path-1440-light.png) · [Capture](evidence/path-1440-light.png)           |
| The path above a page on the fourth level, 390 px         | [Card](evidence/card-path-390-dark.png) · [Capture](evidence/path-390-dark.png)             | [Card](evidence/card-path-390-light.png) · [Capture](evidence/path-390-light.png)             |
| A page's menu at the deepest level, 1440 px               | [Card](evidence/card-menu-1440-dark.png) · [Capture](evidence/menu-1440-dark.png)           | [Card](evidence/card-menu-1440-light.png) · [Capture](evidence/menu-1440-light.png)           |
| A page's menu at the deepest level, 390 px                | [Card](evidence/card-menu-390-dark.png) · [Capture](evidence/menu-390-dark.png)             | [Card](evidence/card-menu-390-light.png) · [Capture](evidence/menu-390-light.png)             |
| New document, 1440 px                                     | [Card](evidence/card-new-1440-dark.png) · [Capture](evidence/new-1440-dark.png)             | [Card](evidence/card-new-1440-light.png) · [Capture](evidence/new-1440-light.png)             |
| New document, 390 px                                      | [Card](evidence/card-new-390-dark.png) · [Capture](evidence/new-390-dark.png)               | [Card](evidence/card-new-390-light.png) · [Capture](evidence/new-390-light.png)               |
| **Move under…**, a place that does not fit, 1440 px       | [Card](evidence/card-move-1440-dark.png) · [Capture](evidence/move-1440-dark.png)           | [Card](evidence/card-move-1440-light.png) · [Capture](evidence/move-1440-light.png)           |
| **Move under…**, a place that does not fit, 390 px        | [Card](evidence/card-move-390-dark.png) · [Capture](evidence/move-390-dark.png)             | [Card](evidence/card-move-390-light.png) · [Capture](evidence/move-390-light.png)             |
| **Archive…**, a page with child pages, 1440 px            | [Card](evidence/card-archive-1440-dark.png) · [Capture](evidence/archive-1440-dark.png)     | [Card](evidence/card-archive-1440-light.png) · [Capture](evidence/archive-1440-light.png)     |
| **Archive…**, a page with child pages, 390 px             | [Card](evidence/card-archive-390-dark.png) · [Capture](evidence/archive-390-dark.png)       | [Card](evidence/card-archive-390-light.png) · [Capture](evidence/archive-390-light.png)       |
| **Unarchive** in an archived document's menu, 1440 px     | [Card](evidence/card-unarchive-1440-dark.png) · [Capture](evidence/unarchive-1440-dark.png) | [Card](evidence/card-unarchive-1440-light.png) · [Capture](evidence/unarchive-1440-light.png) |
| **Unarchive** in an archived document's menu, 390 px      | [Card](evidence/card-unarchive-390-dark.png) · [Capture](evidence/unarchive-390-dark.png)   | [Card](evidence/card-unarchive-390-light.png) · [Capture](evidence/unarchive-390-light.png)   |
