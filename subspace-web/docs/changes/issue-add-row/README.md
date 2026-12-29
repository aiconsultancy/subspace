# One Add row instead of empty sections

An issue without a description, evidence or attachments showed an empty box
for each. Editors now see one row of buttons for the parts that are missing,
and viewers see nothing in their place. On an issue with none of the three,
an editor's Activity section starts this far down the page:

| Screen width | Before | After  |
| ------------ | ------ | ------ |
| 393 px       | 980 px | 602 px |
| 1440 px      | 869 px | 472 px |

The figures are from before issues had a Documents section. That section keeps
its box while it is empty, which adds 100 px at 393 px and 114 px at 1440 px
to both columns.

- A button appears once its own part was read and is empty. Until then, the
  row says what is loading. **Add description** waits for nothing.
- A failed refresh keeps the row and adds one notice under it, for viewers
  too. A failed first read keeps its section, with the button to try again.
- The row takes dropped files at any time, also while Attachments shows. After
  a drop it stays until the reader leaves the issue, as one line of text if
  nothing else is missing, so that the next file can go to the same place.
- Pressing a button that moves to its section, or pasting a file, scrolls to it
  if needed, with room for the new file. A change by someone else moves the
  focus with the button, not the page.
- A removal of evidence that fails says why in its question while that is open,
  and in a toast for 10 seconds after, because the section goes with its last
  entry.
- `#issue-evidence` scrolls there again as each part arrives, until the reader
  scrolls, clicks or types. After Back the page stays where the reader left it,
  once every part has loaded, for as long as the issue is kept in memory.
- A reader who follows that link and moves on in a way the page is not told of,
  such as find in page from the browser's menu or on a phone, is taken back to
  Evidence when a section next changes size. Project settings do the same.
- To add an action, add an entry to `actions` in `IssueAddRow.tsx`.

Mock mode captures in Chromium: a phone at 393 × 852
([dark](evidence/card-phone-dark.png), [light](evidence/card-phone-light.png)), a desktop
at 1440 × 900 ([dark](evidence/card-desktop-dark.png), [light](evidence/card-desktop-light.png)).
