# Fleet Console inspector text

## Intent

Keep Git and project details within reach when a crew task or outcome contains
several paragraphs. Keep a ship's summary focused on the ship and its crew.

## Behaviour

- Long task summaries, progress notes and outcomes show a preview of up to
  three lines. **Show full text** opens the reported text, including paragraphs,
  lists, emphasis and code. Expanded text and keyboard focus survive refreshes
  for the same task.
- The crew inspector gives **Last outcome** its own section when no task is
  running. The Git section continues to identify the displayed checkout.
- Fleet and ship summaries omit the default checkout. The Fleet API supplies
  that one repository in its ship summary. A complete inventory would require
  the API to supply the ship's configured repositories.

## Board checklist

- The existing built-in Web Space owns this inspector and disclosure. The
  disclosure uses the native HTML `details` control and the Space's existing
  theme tokens.
- The crew detail read still supplies the available full text. Rendering escapes
  service text before inserting it in the page.
- Inspector refreshes restore scroll, open disclosures and keyboard focus
  within the same view. Navigation uses the existing Fleet Console tiers.
- The Web Space guide documents the interaction. The existing Fleet Console
  registration and service permissions cover it.

## Evidence

The Fleet Console tests cover the compact preview, formatted full text, escaped
service content and checkout-specific repository names. The isolated capture
build shows the fleet row and crew inspector against the same sample fleet.

| View | Before | After |
| --- | --- | --- |
| Fleet ship summaries | [Default checkout displayed](evidence/ships-before.png) | [Ship and captain summaries](evidence/ships-after.png) |
| Crew task progress | [Full raw text](evidence/task-before.png) | [Compact preview](evidence/task-collapsed.png) and [formatted expanded text](evidence/task-expanded.png) |
