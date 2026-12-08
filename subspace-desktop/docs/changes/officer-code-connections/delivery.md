---
from: spec.md
scope: REQ-02
---

# Deliver fleet selection in OfficerCode

Ship the macOS OfficerCode change on its own. Populate the Space from
the configured officer rosters at creation. Do not subscribe OfficerCode
to the initiative catalogue or share its selection with another Space.
Leave other fleet services on their existing selection paths.

Use the existing scoped WebView and paired sign-in for each officer. Changing
the selection drops the previous view before opening a new one. No profile
migration, installer change or Caddy change is required.

[Task 01](task-01-fleet-selection.md) records the implementation and checks.
A Beta containing the change still needs a smoke test with a paired operator.
