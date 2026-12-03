# Issue property editing

Choose a value in the issue inspector to save that property immediately. While
the request is in flight, the inspector shows its saving state. A successful
write briefly changes the edit pencil to a checkmark. Closing an unchanged
picker leaves the issue alone.

The full Edit issue form includes Ready for agents when the connection exposes
it. The issue must be open, unassigned and a regular issue to be marked ready.
A full edit can clear the assignee and set the flag in the same save. Project
changes go through the existing move preview and confirmation.

Issue fixtures exercise sparse versioned saves, closing a picker without a
write, the project move entry point, and clearing the assignee and marking an
issue ready together. Existing tracker confirmations and the unsaved-changes
prompt for form edits still apply.

![Inspector before immediate save](evidence/inspector-before.png)

![Inspector after saving a priority choice](evidence/inspector-saved.png)

![Edit issue before Ready for agents](evidence/edit-properties-before.png)

![Edit issue properties for an assigned issue](evidence/edit-properties.png)

![Tracker confirmation with a separate field cancel button](evidence/tracker-confirm-before.png)

![Tracker confirmation with Cancel alongside the two choices](evidence/tracker-confirm.png)
