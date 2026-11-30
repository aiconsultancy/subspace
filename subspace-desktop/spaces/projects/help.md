# Projects guide

## Overview

Open **Projects**, next to **Issues**, to browse projects and manage their milestones and documents.

App-wide **Search** finds previously fetched projects and milestones in the
local cache. Choose **Search → Sources & model** to turn off or clear that
source. The running app exposes these reads through `projects_read` in chat and
HTTP MCP.

## Before you start

Sign in under **Settings > Account**. Projects uses the same API account and initiative selection as Issues.

## Main view

Select a project in the navigator. **Overview** shows the project timeline,
description and latest update. The inspector shows the status, health,
priority, lead and dates in both **Overview** and **Milestones**.

**Recent documents** shows up to ten documents linked to this project, with
the most recently edited first. Select a title to read it, then use **Back to
overview** to return. **See all documents** opens the project's **Documents** tab.

The initiative and project views share one toolbar. When you open a
milestone, **Back** leads the toolbar. In a narrow window, the project
views can move into the toolbar menu.

Hover over a milestone on the timeline to preview its linked issues and their
statuses. The preview grows to fit as the issues load. Select a milestone to
open its details.

## Toolbar and filters

Use the initiative switcher to change the project list. The chosen initiative applies across Spaces. Select **Milestones** to see the project's milestones.

## Details

The milestone list shows target dates, status and progress from linked
issues. Open a milestone to read its description and linked issues.
The inspector then shows the milestone's project, status, target date and
issue progress. Use the inspector switch in the status bar to hide or show
the panel. While it is hidden, the properties appear in the page.

Open a linked issue to work on it in Issues. **Back** returns to the milestone
and its scroll position. **Back** from the milestone restores the project view
you came from.

## Actions

Select **Documents** in a project to read its linked Markdown documents. Use
**New document** to draft a document and choose a type from the API catalogue.
**Attach existing** links a document already available in your organisation.

Use **New milestone** to add a milestone. Each milestone offers editing, moving and deleting. **Mark as done** completes it manually. **Reopen** is available for a manually completed milestone whose issues do not still complete it.

Use **Edit project** in Overview to change the name, description, status, priority, start date or target date. The API checks your permission and the version you opened.

## Keyboard shortcuts

Use the app's Reload command to refresh Projects and Escape to dismiss an editor.

## Settings

Projects is available in builds with an API backend.

Open **Settings → Projects → Document types** to see the organisation's
catalogue. Administrators can add, rename, retire and restore types. Retired
types stay visible on documents already using them.

## Troubleshooting

If a project or milestone changed while you were editing, keep a copy of your draft, cancel the dialog and reload before editing again.

## Limits

Project updates, leads and initiative assignments are read-only here. Archived projects and their milestones are read-only.
