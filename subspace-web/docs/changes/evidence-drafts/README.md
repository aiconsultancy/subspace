# Resume an issue evidence draft

## Intent

Leave an issue to look something up without losing unsent notes or screenshots.

## Behaviour

- Start adding or editing evidence. Type a note or choose a screenshot.
  The editor tells you that this tab holds a draft.
- Follow a link to another issue. **Keep editing** stops navigation.
  **Leave** keeps the draft for when you return to its issue in this tab.
  If you also have unsaved issue properties, leaving discards those changes.
- Save the evidence or choose **Cancel** to clear its draft. Unsent drafts
  stay in memory only. Closing or reloading the tab, signing out or losing
  access clears them.
- If a save is in progress, wait for the result before leaving. A rejected
  save leaves the draft available.
- A submitted entry with an uncertain result keeps its original retry key.
  The upload queue handles screenshots once the entry saves.

## Mock examples

The editor shows the same unsent note and staged file in both themes.

![Dark theme comparison](evidence/card-dark.png)
![Light theme comparison](evidence/card-light.png)
