# One Add row instead of empty sections

An issue without a description, evidence or attachments showed an empty box
for each. Editors now see one row of buttons for the parts that are missing,
and viewers see nothing in their place. On an issue with none of the three,
an editor's Activity section starts this far down the page:

| Screen width | Before | After  |
| ------------ | ------ | ------ |
| 393 px       | 980 px | 602 px |
| 1440 px      | 869 px | 472 px |

- The row appears once, when both reads finish, and `#issue-evidence` scrolls
  then. A failed read keeps its section, with the button to try again.
- While Attachments is closed, files dropped anywhere on the page are added.
- To add an action, add an entry to `actions` in `IssueAddRow.tsx`.

Mock mode captures in Chromium: a phone at 393 × 852
([dark](evidence/card-phone-dark.png), [light](evidence/card-phone-light.png)), a desktop
at 1440 × 900 ([dark](evidence/card-desktop-dark.png), [light](evidence/card-desktop-light.png)).
