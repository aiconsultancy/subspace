# Projects guide

## Overview

Open **Projects**, next to **Issues**, to browse projects, manage milestones and documents, and review project evidence.

App-wide **Search** finds previously fetched projects and milestones in the
local cache. Choose **Search → Sources & model** to turn off or clear that
source. The running app exposes these reads through `projects_read` in chat and
HTTP MCP.

## Before you start

Sign in under **Settings > Account**. Projects uses the same API account and initiative selection as Issues.

## Main view

Select a project in the navigator. Its sections appear under it:
**Overview**, **Milestones**, **Documents** and **Project evidence**. Select
the project again to fold them away. Subspace keeps the section and open
documents of each project while the app runs, so a project opens where you
left it.

**Overview** shows the project timeline, description and latest update. The
inspector shows the status, health, priority, lead and dates in every section.

When the navigator is hidden or at the top, or the window is too narrow for
it, the toolbar starts with a menu that names the current section. Use it to
choose another one, or another project while the navigator does not show.

**Recent documents** shows up to ten documents linked to this project, with
the most recently edited first. Select a title to read it, then use **Back to
overview** to return. **See all documents** opens the project's **Documents**.

When you open a milestone, **Back** leads the toolbar.

Hover over a milestone on the timeline to preview its linked issues and their
statuses. The preview grows to fit as the issues load. Select a milestone to
open its details.

## Toolbar and filters

Use the initiative switcher to change the project list. The chosen initiative applies across Spaces. Select **Milestones** to see the project's milestones.
Projects you have been granted access to directly also appear, including
when you do not have access to their initiative.

## Details

The milestone list shows target dates, status and progress from linked
issues. Open a milestone to read its description and linked issues.
The inspector then shows the milestone's project, status, target date and
issue progress. Use the inspector switch in the status bar to hide or show
the panel. While it is hidden, the properties appear in the page.

Open a linked issue to work on it in Issues. **Back** returns to the milestone
and its scroll position. **Back** from the milestone restores the project view
you came from.

### Open documents

A document opens in its own tab beside the section you opened it from. Open
as many as you need. Opening a document again goes to its tab. Going to a tab
reads the document's latest revision, as **Refresh** does. The toolbar shows
the project it belongs to, and the inspector shows its type, home and last
edit when Subspace knows them.

Use **Back** to return to the list where you left it and keep the tab. Close
the tab when you have finished with the document. When the tabs do not fit,
use the menu at the end of the tab strip to find the other open documents.

### Uses and revisions

The inspector lists the projects and issues that use the document under
**Used in**. Select one to open it. **Revisions** lists the saved versions,
newest first, with who saved each and when. In a narrow window, or with the
inspector hidden, both are under the text.

Select an older revision to see what has changed since. Text that is only in
the older revision is struck through, and text that is only in the latest is
underlined. Use the switch above the text to read either revision whole.
**Restore** makes a new revision with the older text and loses nothing.
**Back to the latest** leaves everything as it is.

### Discuss a document

Open **Comments** in the inspector, or scroll below the document in a
narrow window. Select text in the latest published revision to comment on
a passage. If the selection is ambiguous you can comment on the whole
document instead. Select a marked passage to find its thread, or its
quote to return to the text. Older revisions and drafts have no marks.

Use **@** to mention someone. You can reply, resolve or reopen a thread,
and edit or delete your own comments. Unsent comments stay available
when you close the document tab and return during the same session.
If the service cannot confirm a post, check the thread before trying again.

Under **Details**, choose **Follow** for Inbox notices about comments and
new published revisions. **Unfollow** stops these notices. Mentions still
reach you. Viewers can read and follow. An archived document is read-only.

### Edit a document

Select **Edit document** to change the title and text. What you write is a
private draft that nobody else sees. The status bar says whether the draft is
saved privately with the service or kept on this computer only. Select
**Publish revision** when it is ready for everyone, or **Discard draft…** to
delete it. While you edit, choose the document's type in the inspector. A new
type applies to the published document at once.

You can close the tab or the app at any time. The next time you open the
document it offers **Resume draft**. A lost connection or an error leaves your
text where it is, and Subspace tries again. If the connection fails while you
publish, select **Publish revision** again. If the text was published after
all, that only closes the draft.

If someone archives the document, your draft is kept. You can publish it once
the document is unarchived.

If someone publishes a revision while you are editing, the page shows how the
two texts differ. **Keep my edits** goes on with your text, and **Use
revision** goes on with theirs. You can still edit before you publish. The
text you did not choose is kept with the draft on this computer until you
publish or discard it: select **Go back to it** or **Copy it**. The same
choice appears if you changed the draft on another device.

### Review a document

If the home requires review, **Share draft** copies the title and Markdown
from your private draft. Keep editing privately or select **Request review**
to submit that numbered copy. To replace the request, edit the title or text
and share again.
If someone moves the document, confirm its new home before sharing or publishing.
From an older revision, **Propose revision** shares that version for review.
The first revision of a new document is always published immediately.

Open the document and select **Compare** beside the draft number. Switch
between the changes, the shared draft and the published revision. Eligible
reviewers can approve and publish that draft, or choose **Request changes**.
Explain what to change. To quote a passage exactly, choose **Copy draft
Markdown** and paste the relevant lines into **Passage**. If the words appear twice, include the heading above them. The
author sees the quote with the feedback, even while editing. Use **Retry**
if the connection drops. Managers set the review policy in the web app.

Links to imported pages reuse the document's tab if it is open. Otherwise,
Projects opens a new tab. Heading fragments are ignored.

### Project evidence

Select **Project evidence** under the project to see issues with evidence in
the selected project. Group the list by **Tracker** or **Milestone**, or choose
**None** for one list. Filter for **All states**, **Done** or **Open**. A group
heading shows how many issues match out of the total in that group. Use
**Load more issues** to continue through the results. If the next page fails
to load, the current rows stay visible and **Retry** requests that page again.

Each row shows the issue state and key, evidence titles, the latest entry's
date and author, and its screenshot previews. Select the issue title or a
screenshot to open the issue in **Issues**, where you can view the full
screenshots. **Back** restores the original filters and reveals the issue
you opened, loading further pages when needed.

The **Evidence** inspector group shows the number of matching issues and
entries, and how many completed issues have no evidence. The status bar shows
the number of matching issues. **Refresh** updates the list while keeping
the current results in view. **Project evidence** appears when the connected
API supports the project evidence read. If the project is unavailable, the
page shows the error and offers **Retry**. App-wide Search finds the underlying
issues and projects through their existing sources.

## Actions

Select **Documents** in a project to read its linked Markdown documents.
Use **Search titles** to filter them or the documents available to attach.
With the Subspace API, select **Show issue documents** to search by title, type,
issue key or document reference, and select a title to open it in **Issues**.
Select the issue key to check human approval or upload evidence on the issue.
Use **Clear** to remove a search, or **Show project documents** to return.
Use **New document** to write a document and choose a type from the catalogue.
**Attach existing** links a document already available in your organisation.

Where the service offers nested pages, expand a page to see its children.
Open a page from the list, the path above the title or **Child pages** below
the text. Use a page’s menu to add a child, change its order with **Move up**
or **Move down**, or choose **Move…** to put the page and its children under
another page. A tree can be five levels deep.

When **Start from** appears, choose a blank document or a template from the
project or organisation. A template gives you a separate copy. If its type
has been retired the copy has no type. Manage templates in the web app.

Select the star beside a document to keep it in **Favourites** above the
projects. Select it again to remove it. Drag a favourite in the side navigator or
choose **Move up** or **Move down** in its menu.

Select **Archive…** in a document's inspector to archive it, and
**Unarchive** to bring it back. An archived document can still be read. If it
has pages under it, choose whether to move them up a level or archive them
too.

Uses, revisions, editing and archiving appear when the connected service
supports them and you may use them.

Use **New milestone** to add a milestone. Each milestone offers editing, moving and deleting. **Mark as done** completes it manually. **Reopen** is available for a manually completed milestone whose issues do not still complete it.

Use **Edit project** in Overview to change the project's details. With the Subspace API, the same editor opens in **Settings → Projects**. Use **Approvals** to add model review requirements and turn on human approval for individual document types. An agent's new revision goes to Decisions automatically. A person reviews that exact revision before the issue starts or is marked ready for agents. Enable **Frontend Design approval** to require screenshot evidence for frontend issues. Choose **Any named reviewer** and add the people who may approve. One approval is enough. Turn on **Human approval** in the Design row only if the rule should apply to every Design document.

Use **Issue workflow** on an existing project to edit statuses, estimates and cycles. Each workflow section has its own save action.

On a Subspace API that supports membership roles, organisation
administrators can choose **Initiative members** or **Project members** in
the Projects toolbar. Use **Change initiative** or **Change project** to
manage a different roster. Search for a person and choose **Viewer**,
**Contributor** or **Remove**. Removing a direct project role restores any
access the person inherits from their initiative.

## Keyboard shortcuts

Use the app's Reload command to refresh Projects and Escape to dismiss an editor.

## Settings

Projects is available in builds with an API backend.

With the Subspace API, open **Settings → Projects** to create, edit, archive or restore a project. Use **Document types** to see the organisation's
catalogue. Administrators can add, rename, retire and restore types. Retired
types stay visible on documents already using them.

## Troubleshooting

If a project or milestone changed while you were editing, keep a copy of your draft, cancel the dialog and reload before editing again.

If a document says that your draft could not be stored on this computer, copy
the text before you close the tab. The tab stays open until the text is safe.

## Limits

Project updates and archived projects' milestones are read-only here.
