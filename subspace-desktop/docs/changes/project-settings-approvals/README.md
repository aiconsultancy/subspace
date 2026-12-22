# Project settings and document approval

## Intent

Manage project details and approval policy from either Projects Settings or Edit project. Send required agent-authored document revisions to Decisions and let people review them there.

## Specification

- Projects Settings provides project creation, archive, restore and the document type catalogue. Both editors use the same project fields, reviewer rows and switches.
- The human approval switch is per document type. An agent's publication creates one Decision for the current issue document revision. A person approves it or requests changes with feedback. The issue links to that Decision and the API checks the current revision when starting or handing off work.
- The frontend Design rule also requires a screenshot. Model reviews use free-text model IDs and minimum reasoning. Issue workflow settings open once the project exists.

## Named reviewers

In **Projects Settings**, choose the project and enable **Human approval**
for the document type. Use **Who must approve** to choose **Any named reviewer**
or **All named reviewers**. Add the people and save the project. On Subspace,
new rules can require everyone to approve when the API lists `all` in
`humanApprovalRuleModes`. Existing rules keep their selection.
The approval editor is available when connected to Subspace or NETT and the
API grants permission to manage the project policy. For NETT, Projects Settings
opens the approval editor. In Decisions, the progress count shows how many
required votes the current revision has received.

On Subspace, use **Frontend Design approval** for the separate frontend
requirement. You can choose **Any named reviewer** for frontend work alone.
One person from the list can approve the revision. Use **Human approval** in
the Design row to apply the policy to all Design documents.

## Delivery and verification

The API persists project policy and records version-specific Decisions. The desktop uses the shared editor and the existing Decisions board. Validation covers project writes, model review matching, required document approvals, and issue readiness against PostgreSQL. The native fixture checks both editor entry points and saving a switch.

## Captures

These captures use fictional data and the Twilight Two theme.

- [Projects Settings before](evidence/settings-before.png) and [Projects Settings with shared approval controls](evidence/settings-after.png)
- [Edit project before](evidence/edit-project-before.png) and [Edit project with shared approval controls](evidence/edit-project-after.png)
- [Issue awaiting approval](evidence/issue.png) and [specification approval in Decisions](evidence/decision.png)
- [Approval settings on main](evidence/named-reviewers-before.png), [all named reviewers](evidence/named-reviewers-all.png) and [any named reviewer](evidence/named-reviewers-any.png)
- [Decision on main](evidence/named-review-progress-before.png) and [decision with one of two required approvals](evidence/named-review-progress.png)
- Decision properties with [either reviewer](evidence/review-any.png) or [both reviewers](evidence/review-all.png) required. Compare the full [original](evidence/reviewers-before.png), [any](evidence/reviewers-any.png) and [all](evidence/reviewers-all.png) captures.

## Board checklist

- Identity, registration, artwork and retained processes use the existing Projects, Issues and Decisions registrations.
- Layout uses the existing workspace shell, navigation, status and modal lifecycle. Form controls use GPUI Kit or the Framework board kit. This change adds no shared component. Save and archive actions are scoped to the form. The project list shows loading and errors and can be reloaded.
- Settings report the existing Projects Space configuration. Project policy is stored in the API. No new connection, secret or experiment setting is needed.
- Reads and writes run in background tasks. The existing list refresh and project scope remain in use. The settings editor reloads the directory after writes.
- Search and recent items are unaffected because the changes are forms and an issue detail link. There is no new index or item type.
- This adds no desktop tool, CLI action, cloud task subject, chat context, notification setting or process ownership. The server exposes the document type catalogue to agents and records Decisions through its existing notification path.
- Projects help and the desktop documentation index describe the shared editor. The Issues request to open a Decision is declared in [the contract inventory](../../spaces-audit.md).
- Approval links go through the board broker. Errors use the existing API problem handling and form feedback.
- API integration, headless desktop tests and native captures cover the change.
