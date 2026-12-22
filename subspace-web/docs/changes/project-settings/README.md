# Project settings

Open **Projects**, choose a project and select **Project settings**.
Anyone who can read the project can see its settings. The project lead
with edit access or an administrator can change them. The project’s
settings permission takes precedence when the API supplies it.

## Details and access

Change the name, description, lead, status, priority or dates and choose
**Save details**. The project key stays fixed. The target date must be on
or after the start date.

Administrators can follow **Initiative access** to manage membership.
Where direct project roles are available, **Project access** opens
**People**. Select a person there to change their role. Projects with an
initiative repository catalogue use the same **GitHub repositories**
panel as the overview.

## Workflow and estimates

- Choose **Add state** to create a named state within a type. Use **Edit**
  to rename a state or change its position within its type. Triage, backlog
  and unstarted states can be the default for new issues.
- **Remove** is available only if another state of that type will remain
  and the state is not the default. Choose a replacement before confirming.
  Issues move to the replacement. Trackers stay within their original type.
- Select an **Estimate scale** and review the preview before confirming.
  Switching estimates off keeps the saved values.

Each change uses the current project version. If someone else saves
first, review the refreshed values. For details and workflow, choose
**Keep my edits** to carry the draft forward, then save again. No change
is retried automatically.

## Archive and restore

Administrators can archive and restore projects. In organisation mode
the project lead can also do this. Save any edits before archiving.
An archived project is read-only. To recover it, choose **Archived projects**
in **Projects**, select the project, then confirm **Restore project**.

## Mock examples

![Project settings in the dark theme](evidence/card-dark.png)

![Project settings in the light theme](evidence/card-light.png)
