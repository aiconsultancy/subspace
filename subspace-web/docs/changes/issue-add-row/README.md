# One Add row instead of empty sections

An issue without a description, evidence or attachments showed an empty box
for each. Editors now see one row of buttons for the parts that are missing,
and viewers see nothing in their place. On an issue with none of the three,
an editor's Activity section starts this far down the page:

| Screen width | Before | After  |
| ------------ | ------ | ------ |
| 393 px       | 980 px | 602 px |
| 1440 px      | 869 px | 472 px |

- A button appears once its own part was read and is empty. Until then, the
  row says what is loading. **Add description** waits for nothing.
- A failed refresh keeps the row and adds one notice under it. A failed first
  read keeps its section, with the button to try again.
- The row takes dropped files while it has **Add files**.
- `#issue-evidence` scrolls there again as each part arrives, until the reader
  scrolls, clicks or types.
- To add an action, add an entry to `actions` in `IssueAddRow.tsx`.

Mock mode captures in Chromium: a phone at 393 × 852
([dark](evidence/card-phone-dark.png), [light](evidence/card-phone-light.png)), a desktop
at 1440 × 900 ([dark](evidence/card-desktop-dark.png), [light](evidence/card-desktop-light.png)).
