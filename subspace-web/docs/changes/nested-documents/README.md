# Documents as a tree of pages

A project's documents were one flat list, newest first, and could only be
created, ordered or archived through the API. **Documents** now shows them as
a tree of pages, up to five levels deep, and the app can create, nest, order,
move and archive them.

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
- **Reading a page.** The path above the title starts at the document's home and
  goes through each page above it. **Child pages** is below the text.
- **Other documents**, under the tree, lists the archived documents, and those
  that the project uses but that belong to another project or initiative.

People see only what they may do: creating and archiving need a project lead or
an administrator, moving and ordering need the right to edit the project's
work. When somebody else changed a page first, nothing is moved or archived. The
tree reloads and says what happened.

The API sends no live event when a page is added, moved or archived, so the
tree and an open document are read again every minute while the page is visible.

## Evidence

All captures come from mock mode with sample data.
