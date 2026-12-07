# Project-scoped desktop access

Issues, Decisions and Projects use the effective work and settings permissions
returned for each project. A direct project appears in the desktop even when
the initiative is hidden or no initiative is available. A Viewer can open and
read work. Creation menus, project move destinations, issue edits, comments,
decision authoring and milestone changes require work edit access.

Older API responses without a project access field use the existing desktop
permissions. The live connection listens for Subspace API access changes and
clears the old data and refreshes the identity and open views. Scoped
accounts read from the API because offline records cannot establish
current access. An account waiting for access can keep an access-only
subscription. Projects and Decisions keep the shared access stream
running when Issues is disabled. A temporary outage triggers a paced access
refresh. Large catalogues give the open and selected projects priority for
live issue updates. The server still authorises every request.

## Space checklist

- Keep the existing Space registration, routes, controls and Help. Apply the
  API's access fields at the existing action and scope checks.
- Use the existing shared Issues hub and live stream for the refreshed
  identity and project catalogue. Keep Space dependencies and declared
  broker contracts intact.
- Exercise direct Viewer and Contributor fixtures, compatibility with
  responses that omit access, the live access event and transient recovery.
- Verify that the existing workspace layout and controls follow the design
  guide in the fixture captures. The board registrations, palette actions,
  configuration, notifications and framework tools use the existing
  integrations.

For desktop review captures, set `CAPTURE_DIRECT_PROJECT_ROLE=viewer` or
`CAPTURE_DIRECT_PROJECT_ROLE=contributor` and open Issues, Decisions or
Projects. Both fixtures
have direct access to one project and an empty initiative list.

## Fixture evidence

- [Issues with a direct Viewer membership](evidence/issues-review.png)
- [Issues with a direct Contributor membership](evidence/issues-contributor-review.png)
- [Decisions with a direct Viewer membership](evidence/decisions-review.png)
- [Projects with a direct Viewer membership](evidence/projects-review.png)
