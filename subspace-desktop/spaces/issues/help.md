# Issues guide

<!-- Sources: spaces/issues/src/{board,view,keys,settings,authoring,detail,inbox}. -->

## Overview

The Issues board reads Subspace API issues and trackers. Open an issue to
read its description, sub-issues, relations and discussion, edit its properties,
or post a comment or reply with images and files. Choose **New issue…** to create an issue.

Choose **Issues** in the board switcher. Open **Help** in **Commands**, or
press `?` while the board has focus.

### Find and copy text

Press **⌘F** on macOS or **Ctrl+F** on Windows and Linux to focus **Search
issues** on the list. On an open issue page, the same shortcut finds text
in the description, sub-issue titles, properties, comments, activity and
an open text attachment. Matching ignores case. The bar shows the current
match and total. **Enter** and **Shift+Enter** move forward and back;
**⌘G / ⇧⌘G** (Ctrl+G / Ctrl+Shift+G elsewhere) do the same. **Escape** closes
find and returns focus. App-wide Search keeps its **⌘⇧F / Ctrl+Shift+F** shortcut.

Select text, then right-click for **Copy**, **Select all** for that block and
**Add to local model chat** when Chat is enabled. On a link the menu also offers
**Copy link**. With no selection, Copy uses the block under the pointer. Adding
text to local Chat requires choosing the menu action. The issue key retains
its **Copy issue number** menu.

The Issues toolbar searches the API. App-wide **Search** also finds previously
fetched issue titles, summaries and open issue descriptions in the local cache.
Choose **Search → Sources & model** to turn off or clear that source. The
running app exposes the signed-in account's issue reads through `issues_read`
in chat and HTTP MCP.

## Before you start

Sign in under **Settings > Account**. Subspace API uses that account; you do
not enter a token.

## Main view

Issues uses the same layout as every Space. The navigator on the left lists
where you are looking: **Views** (**Inbox**, where the service keeps
notifications, **My issues**, with the count of your open issues,
**Active**, **Backlog**, **All issues** and **Activity**),
**Projects** (each active project in the selected initiative, or every
project and **All projects** until your initiatives are read) and, when you
belong to several initiatives, **Initiatives**. The selected
row is the one showing. **New issue** sits in the navigator's header. The tab
above the list names the view, and the toolbar under it holds search, filters
and actions. The inspector on the right shows the selected issue.

The list groups issues by workflow state within one project, or by state
type across projects. **Done**, **Cancelled** and **Duplicate** start folded.
Unfold a group to read its issues. The board remembers your folded groups.

Rows show the priority, project identifier (such as **SUB-12**), state,
tracker mark, title, progress, labels, due date, estimate, owner and assignee
when available. When the service supports issue owners, Owner has an outlined
badge with a shield beside Assignee. Hover over either badge to see the role
and full name. Labels use their service
colours. A narrow list omits label chips.
A group loads another page when you move near its end. **Show more** reads
the next page; a failed page offers **Retry**.

Click a row to select it. The inspector shows the issue or tracker's title
and summary, then the same properties as its issue page, including the
owner and coloured labels. It also shows relations, record and latest activity.
Double-click the row, press Enter, or choose **Open** on the selected row or
in the inspector's header to open the issue page.

The status bar shows **Subspace API**, who is signed in, how changes made
elsewhere arrive, the issue count, when the list was read and, while
sub-issues are hidden, how many are. A failed network read keeps previously
loaded rows under an **Offline** message.

### Navigator and inspector

The switches at the two ends of the status bar, at the bottom of the
window, show or hide the navigator and the inspector; **Close inspector** in the inspector's header also hides it.
Issues remembers both choices. While the navigator is hidden, the toolbar
starts with a view menu that names the current view, followed by the
initiative and project pickers. A window too narrow for both docks and the
list hides the inspector first, then the navigator, without changing your
choice.

### Activity

Choose **Activity**, or press `5`, for **Trackers in progress** and **Recently
updated · Past 7 days**. The chosen project scopes both sections. Recent rows
show the latest change, its actor when available, and its age. Open a row to
read the issue. **Back** returns to the same Activity selection. **Load more**
reads another page for that section. Activity is not updated live: press
**Reload**, or `r`, to read it again. Activity does not update live yet.

### Inbox

**Inbox**, or `i`, lists your notifications: mentions, assignments, state
changes and comments on issues you follow, and changes to decisions. It is
the first view where the service keeps notifications; otherwise Issues
does not show it. Its badge counts the important unread ones: mentions,
assignments and anything a person sent. A red **@** shows while a mention
or an assignment waits. Comments from agents alone never raise it. The
Issues tab at the top of the window shows the same number.

When the service supports document comments, Inbox also shows mentions,
comments on documents you follow and new published revisions. Open a
notice to read the document in Projects. A comment notice takes you to
the thread. You can also reply from Inbox.

Each row shows the title, when it arrived and a dot while it is unread,
then the kind of notification, the issue or decision and what happened.
People show their initials and agents a square mark. Rows fall under
**Today**, **Yesterday**, **Earlier this week**, **Last week** and
**Earlier**; click a day, or focus it with Tab and press Enter or Space, to
fold it. **Show 25 more** reads the next page.

The number beside **Unread** counts all unread notifications. The number
beside **Important only** counts the ones that also raise the badge.
Both counts cover all projects and senders.

The toolbar chooses **Unread** or **All**, **From** everyone, **People** or
**Agents**, **Important only**, and the kinds: **Mentions & assignments**,
**State changes**, **Comments** and **Decisions**, each with its unread
count. In a narrow window the kinds fold into one **Types** menu, which
stays open while you choose several. While the
navigator is hidden, the toolbar starts with the view menu. **Mark N read**
marks every unread notification the filters match, and its toast offers
**Undo**. If more arrived while it ran, the toast says how many; Undo leaves
those read. Undo puts the rows back in place while the filters are the same,
and otherwise the list is read again. **Reload**, or `r`, reads the inbox
again.

Click a row to see its issue or decision in the inspector and mark it
read. In **Unread** the row stays until you change the filters or reload,
so the list does not move under you. Changing the filters clears the
selection. Double-click it, press Enter or choose
**Open** to open the issue beside the Inbox, or the decision in Decisions.
Command-click (Ctrl-click elsewhere), Shift-click, the check box on a row,
or `x` choose several; the inspector then shows how many, how many are
unread, who sent them and which they are. Mark read and Mark unread sit in
the inspector's footer and in a row's right-click menu. A right-click
selects the row without marking it read. For an issue, the
footer also offers **Unfollow** or **Follow**: unfollowing stops comments
and state changes, while mentions and assignments still reach you.

When a Subspace API notification links to a comment, the inspector
previews its text. Choose **Reply** to write a text reply in the same
thread. Press Command/Ctrl+Enter to post. Switching rows keeps your
draft in memory. If the app cannot confirm the post, check the thread
before discarding the draft. Use **All** to return to a read notification.

Choose **Open at comment**, press Enter or double-click to show the
comment on the issue or decision. Decisions opens a reply’s thread for
you. If the comment is too old or unavailable, you can still read the
issue or decision. **Back** returns to the Inbox.

While the Inbox shows, the command palette offers the same actions: mark
the selection read or unread, add a row to the selection, **Open**,
**Follow** or **Unfollow**, the filters and **Mark N read**. From the issue
lists, choose **Inbox** in the palette to open it.

The inbox is read again when you return to Issues, when you reload, after
you mark or follow something, when issues or decisions change elsewhere or
the connection comes back, and every few minutes while **Load and refresh
Spaces automatically** is on in Settings. The Issues tab's badge
keeps up even before you first open Issues, and follows a new sign-in.
Reading again keeps every page you loaded and your selection, and so does
coming back to the Inbox from another view.
Notifications are not added to app-wide Search.

## Toolbar and filters

The views, projects and initiatives are navigator rows; the rest sit in the
toolbar.

| Control | What it does |
| --- | --- |
| **My issues** | Issues you own or are assigned to. Its count shows your open issues. On trackers without a separate owner role, it shows your assignments. |
| **Active** | Issues in todo or in progress states. |
| **Backlog** | Backlog issues. |
| **All issues** | Issues across workflow states. |
| **Search issues** | Searches the current view after a short typing pause. If a filter hides a match, the list offers an action such as **Show all issues** or **Clear filters**. The action keeps your search. An exact identifier takes precedence over text matches. |
| Initiatives | Choose from your Subspace initiative memberships in the navigator, or the initiative picker while the navigator is hidden. One initiative is selected at a time, the same in Channels: the one you last chose, or your first. |
| Projects | Choose an active project in the current initiative in the navigator, or the project picker while the navigator is hidden. Once your initiatives are read, Issues lists the selected initiative's projects only; before then, or while they cannot be read or the API does not list them, it lists every project and **All projects**. |
| **Trackers** | Show only trackers in the current search. **Back to issues** restores the previous type filter. |
| **Owner or assignee** / **People** | My issues includes both roles for **Me**. In other views, select one or more assignees and owners. An issue must match one selection in each active role. Select a person again to remove them or clear a role with **All assignees** or **All owners**. Services without owners show **Assignee**. |
| **Priority** | Select priorities from **No priority** to **Low**, or clear with **Any priority**. |
| **Filters** | Filter by status, type or due date, include archived issues, or switch **Compact view** on or off. |
| **Saved** | Name or apply a combination of filters for this view and project. |
| **Show sub-issues** / **Hide sub-issues** | Show children beneath their parents. Each child keeps its own status. If its parent is outside the current view or in a folded group, the child stays in its own open group. Off by default. If hidden sub-issues are the only matches, the empty list offers **Show sub-issues**. While searching, Issues offers to show matching hidden sub-issues even if other results are visible. |
| **New issue…** | Opens the issue editor. It is the toolbar's main action. |

### Compact view and saved filters

Choose **Filters → Compact view** to hide empty groups and fit more rows.
The inspector opens when you select an issue if you have left it enabled
and there is room. Assignee, priority and the sub-issue switch move into
**Filters**. Choose **Compact view** again to restore the usual layout.

To reuse a combination, set the filters and open **Saved** or choose
**Saved issue filters…** in Commands. Type a name such as *Urgent trackers*
and choose **Save as**. To apply it later, choose the name in **Saved**.
To remove it, type the full name and choose **Remove**.

Names and filters stay on this computer, separate for each account,
organisation, initiative, project and view. Saving leaves out search text
and layout choices. Applying a combination keeps your current search.
If a status is no longer available, your current filters stay in place.

Type in a menu to find an option. Use arrows and Enter to choose it, or its
number while the search is empty. Priority and Filters remain open for more
choices. Escape, Tab or a click outside closes the menu and restores focus.
Toolbar filters stay in memory. Changing the view or project clears status
filters. My issues uses **Me**. Leaving it restores **All assignees**.

**Reload**, or `r`, reads the current list or issue again. Returning to the
board refreshes a list whose last read is more than a minute old.

Changes made elsewhere appear on their own in the issue list and the open
issue. The status bar shows **Live** once updates start.
It shows **Connecting…** while the Space opens the stream for the projects
you are viewing, **Reconnecting…** after an interruption, and
**Polling every 30 s** when the stream is unavailable. The Space reads the
open issue every 30 seconds until the stream is live.
Rows you loaded further down a list, sub-issues or relations are read again
and stay shown. Your scroll position and selection stay where they are.

If the issue you are editing changes elsewhere, the editor shows **Changed
elsewhere.** and **Reload**. Your draft is not touched until you choose
Reload, which takes the new version and keeps the fields you changed.

## Details

Double-click a row, press Enter, or choose **Open**. The issue opens in a
second tab beside the view's tab; choose the view's tab to return to the
list, or close the issue's tab to go back. Switching Spaces keeps the issue
tab open. The toolbar holds **Back**, the
path (the project, the parent tracker when there is one, then the issue's
identifier), **Edit issue…** and **More**. The issue page shows its title,
metadata and workflow. The workflow is a slim bar, one segment per state,
filled up to the current state, whose name is in strong text. Tracker progress comes from the server; **How tracker status
works** explains the calculation. The workflow ends in one slot: **Done**, or
**Cancelled** or **Duplicate** when the issue ended that way. Click the end slot's name,
or focus it and press Enter or Space, to choose the end state from the
project's completed, cancelled and duplicate states; **Edit issue…** changes
any state. A tracker's end slot follows its sub-issues and cannot be changed.
Narrow windows show the current state and its position instead.

Summary (where available), Description, Documents, Evidence, Images, Attachments,
Sub-issues, checklists, Pull requests and Activity form the reading column.
Properties, Relations and Record sit in the
inspector on the right; while the inspector is hidden, or the window is too
narrow for it, they follow Activity at the end of the reading column.
Properties show state, priority, owner, assignee, labels, due date, project,
milestone, parent, type and the number of evidence entries when supported.
Populated estimates and cycles also appear. The
owner is the person accountable for the issue. The assignee is the person or
agent doing the work. Click an editable property or its pencil to open the
field. Choosing a value from a picker saves it and briefly shows a checkmark.
Text and date fields have **Save** and **Cancel**. Right-click a value for the
text menu.
Click the arrow by a parent identifier to open that issue. Record shows the creator, lifecycle dates, archive
facts and update date. Imported dates are labelled **Originally created**,
**Originally started**, **Originally completed** or **Originally cancelled**
independently.

Open a parent, child or related issue from this page. **Show more** continues
Relations or Pull requests; **Show n more** continues Sub-issues when its total
is known. Each section keeps its rows on failure and offers **Retry**. Pull
requests show each repository, PR number and title beside a pull-request glyph.
The row action has the **Open in PRs** tooltip and accessible label. Click it or
focus it and press Enter to switch to PRs and open the detail panel. **Open on
GitHub** opens the browser. Both actions are also in the command palette,
named with the repository and PR number. If PRs is disabled or the URL is not
a supported pull request link, the primary action opens the browser and shows
a short notice. Older servers show **Pull requests are not available from
this server yet**. This does not stop the rest of the issue loading.

Blocked and archived notices reflect the server's flags. A partial list names
loaded blockers with **and others**. **More** contains **Copy identifier** and
**Reload**. Press `y` or Command/Ctrl+Period to copy the open issue identifier.
You can also right-click the identifier below the title and choose **Copy issue
number**. This copies the complete key, such as `SUB-31`.

The timeline starts on **Comments**. Choose **All** to include other activity.
**Show earlier comments** or **Show earlier activity** reveals earlier entries.
Replies appear beneath their root comment. Deleted comments show a tombstone.

Choose **Decisions** under **Activity** to read decisions linked to the issue.
**Show more** loads another page. On Subspace API, the most recently
logged decision appears first. The command palette offers **Show all issue
activity** while you read Decisions. This tab has no comment composer.
Open a decision here or from a
**Decision logged** entry in **All**. Both open the same side panel. Use
the panel's Back arrow to return after following a supersede link. In the
panel, Tab moves between its controls and scrolls each one into view, and
the arrow keys, Page Up, Page Down, Home and End scroll the decision.

Choose **Back** or press Escape to return to where you opened the issue. Its
label names the place, such as **Back to issues** or **Back to #discovery**.
An issue opened from the list returns to the selected list row, with your
filters as they were. An issue opened from an issue key in a Channels
conversation returns to that conversation, where you were reading. An issue
opened any other way, such as from search, the palette or a notification,
returns to the issues list. Issues you open
from the issue page, such as a parent or sub-issue, keep that first place, so
Back leaves the issues rather than stepping through them. If the place is gone,
for example a channel you left, Back shows the issues list. Escape closes a
text attachment viewer first, then the decision panel, then follows the issue's
Back destination. Use `j`
and `k` to move between issues. Right-click a list row to open it or copy
its title or identifier. Supported Markdown media references show images or file chips.

## Actions

### Create or edit an issue

Choose **New issue…** or press `c`. From loaded detail, choose **Edit issue…**
or press `e` to change several fields. A property pencil instead edits just that
value inline, keeping the issue page visible. Pencils show when the pointer is
over their row or section, or when you Tab to them. Selecting a picker option
saves that property. Click away or press Escape to dismiss a picker you
haven’t changed. For a text or date field, use the checkmark or
Command/Ctrl+Enter to save, or × to cancel. The Description pencil opens the
full editor.

Edit the description as formatted text in **Markdown**. Switch to **Source**
to edit the same draft with the Markdown characters visible and highlighted.
Formatted edits can normalise the document’s Markdown syntax. Use **Source**
when you want to keep its exact punctuation and spacing. Tab moves to the
next form control.

A new issue needs a **Summary**: one line of plain text, up to 300 characters,
which explains the problem the issue solves. The count below the field updates
as you type. Leading and trailing whitespace is removed. Most emoji count as
two characters toward the limit. **Create issue** stays disabled until the
required fields are valid.
The issue page starts with Summary, above Description. Older issues show
**No summary yet**. Use the Summary pencil to edit it inline, then save or cancel.
Once a summary is set, it can be changed but cannot be cleared.

Summaries need an API with the issue `summary` field; an older API rejects
unknown write fields.

Use the Project field in **Edit issue…** or the Project pencil to open a move.
Select another project and review the move. Confirmation lists the total and every new key and number.
Moving a tracker includes all its children. Cycle, milestone and estimate are
cleared; a separately moved child leaves its parent. History, files and old
issue links remain available. Review changed previews again before moving.
Assignees include people and agents. **Ready for agents** is available for
open, unassigned issues on supported connections. Clear the assignee and
set the flag in the same **Edit issue…** save when you need both changes.
Estimates follow the project scale.
Milestones come from the issue's project. Cycles offer current and upcoming
cycles in that project; choose **No milestone** or **No cycle** to clear a link.
Trackers derive their state from children, accept no direct estimate and cannot join a cycle; the
disabled controls explain this in their tooltips. Description mentions use
`@[label](member:<user-uuid>)`, as ordinary Markdown text.

Choose **Create issue** or **Save changes**. Enter in a single-line field or
Command/Ctrl+Enter saves. Escape closes a picker first, then offers **Keep editing**
or **Discard** for an edited draft. Quitting warns about unsaved work.

An archived project cannot accept a new issue; choose an active project. An
archived issue must be restored before you save. Your draft stays in the form.
If an issue changed, choose **Read latest issue**, then **Use latest version and
keep edits**. Review the combined draft and save explicitly. Offline or failed
saves keep your draft. An unclear save freezes it; **Check issue** reads the latest
issue before you re-apply an edit.

For an unclear creation, **Check issue** looks for a new issue created by you
in the chosen project with the exact title. An older issue with that title
does not count. A failed check keeps the draft frozen. If a complete check
finds several new matches, check the issue list; the draft stays frozen. If it
finds no new issue, **Create again** becomes available. Creating again may
create a duplicate. Subspace never retries an unclear creation automatically.

### Post a comment or reply

1. Open an issue and choose **Write a comment…** or **Comment** at the end of
   the discussion. The editor opens with Write, Preview and **Attach files…**.
2. Choose **Comment**. For a thread, choose **Reply**, enter text and submit.
3. Wait for the result. Drafts remain in memory while you browse issues.

To mention someone, type `@` and the start of their name. The list offers
the issue's project members, or the organisation's people and agents when
the project's members can't be read. Up and Down move through it, Enter or
Tab inserts the person, and Escape closes it. A mention shows as the
person's name. Decisions offers the same list in its comments.

If the result is unclear, the draft freezes. Choose **Check discussion** to
look for your matching comment. This reads the discussion and does not send
another comment. If no match is found, **Post again** becomes available.
Posting again may post the comment twice. Subspace never retries an unclear
post automatically.

**Discard** removes a draft. An unclear outcome first warns that the comment
may already be posted. Choose **Discard draft** to remove it or **Keep draft**
to retain it. Quitting warns about unsent or unconfirmed drafts.

### Documents and evidence

Open **Documents** to read an issue's Markdown documents and see their revisions.
**Evidence · N**, immediately below Documents, shows each entry's title, who
added it and when, and any pull request, commit, Markdown note and screenshots.
Open a screenshot and use Left and Right to page through that entry. Escape
returns to the thumbnail. Evidence screenshots appear in Evidence alone.
If you can edit the issue, choose **Add evidence** at the foot of the section.
Describe what the evidence shows and add a note or at least one screenshot.
Use **Choose screenshots…** to select several files, or paste a screenshot from
the clipboard. Each screenshot can be up to 10 MiB. You can also add a pull
request URL and a commit SHA.

Use **Edit** or **Remove…** on an entry you can change. To remove an individual
screenshot, use the action under its thumbnail. Failed, paused and read-only
uploads offer **Dismiss**. If you can still edit the entry, you can retry a
failed or paused upload. If too many
screenshots are waiting, retry or dismiss an upload to make room.

If someone edits the entry first, your draft stays open while the latest
version loads. Review your edits before saving again. If the server can no
longer accept changes, your draft stays open with **Cancel** available. If an
Add reply is lost, the desktop refreshes **Evidence** and locks the submitted
fields. After a lost reply or a server error, **Retry** sends the original Add
or screenshot upload again with the same request key. The service uses that
key to prevent duplicates.

Stay on the issue until the entry appears to send its staged screenshots.
Leaving while the entry is saving can leave the entry saved without those
screenshots. You can reopen it and add the screenshots there.

Choose **All** under Activity to see when evidence was added, edited or removed.

### Images and attachments

Images appear in descriptions, comments and the Images section. Open an image
to view it. Use Left and Right to move between images, Tab to move between
viewer controls, and Escape to close the viewer and return to its opener.
**Show in the description** or **Show in the comment** reveals an image whose source is already loaded.
More image metadata loads as you page. Previews load near the visible area;
a cleared preview loads again when you open it.

Choose **Attach files…** in a comment or reply, or paste an image from the
clipboard. You can also paste copied files. Images can be PNG, JPEG, GIF or WebP, up to 10 MiB and 4,096 pixels
per side. Files can also be PDF, DOCX, XLSX, PPTX, TXT or Markdown, up to 10 MB.
Each draft can hold eight attachments and 32 MiB. Submission waits until all
attachments are ready. Remove deletes an unposted attachment; a failed removal
stays visible so you can try Remove again. After a complete check finds no
matching upload, **Remove** drops the row and lets you post. A short notice
explains that an orphaned upload may still exist on the server.

If an upload result is unclear, choose **Check again**. The app checks for the
uploaded file without sending it again. Keep the row while the result is
unclear; a failed check does not mean the upload failed. If an upload was
refused, **Retry** sends it only when you choose that action. File chips show
the name, type and size. Attachment drafts stay in memory.

**Attachments** holds files uploaded to the issue. Choose **Add attachment** to upload a file,
select an image thumbnail to open it, or choose **Save** to download a copy.
An image listed under Attachments appears there once, and any inline links to
it still work.

An attachment used in an issue description, a comment or a document revision
shows why it is linked. Where the server supports recovery, **Remove** hides an
eligible attachment and keeps its contents. Choose **Undo** immediately or
expand **Removed attachments** on the issue and choose **Restore** later.
When an older Subspace API offers only permanent deletion, the action reads
**Delete permanently**.

Select a document reference such as `TST-DOC-2` in Issues, Decisions, or
Channels to open the current revision. Use `TST-DOC-2 revision 5` or
`TST-DOC-2/5` to open a specific revision.
The document tile shows the number, title and opening text. Hover over it
to read more or select it to open the reader.

Choose a text or Markdown file, in **Attachments** or where a description or
comment refers to it, to read it in a panel beside the issue. Markdown looks as
it does in descriptions: remote images stay links, and only web and email links
open, in your browser. Text files show in a monospace font. The panel shows the
file's name and size, and scrolls a long file. Drag the divider to resize the
panel, or focus it and use the left and right arrow keys. Double-click the
divider to restore the default width. This width is shared with PR details.
Choose **Close attachment** or press Escape to close it and return focus to
where it was. If a menu is open,
Escape closes the menu first. Files over 1 MiB (1,048,576 bytes) are too
large to show, and an empty file says so. If the file cannot be read, choose
**Retry**. Other files show their name, type and size only.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `j` / Down, `k` / Up | Move through list rows; `j` / `k` step between issues in detail. |
| Enter | Open the selected issue or notification, fold a group or read more rows. A click only selects an issue; a double click opens it. |
| Escape | Close a menu, then dismiss the text attachment viewer, then the decision panel, then follow the issue's Back destination. In the Inbox, clear the selection. |
| ↑ / ↓, Page Up / Page Down, Home / End | Scroll an open decision. |
| `1`–`4` | My issues, Active, Backlog, All issues. |
| `5` | Activity. |
| `i` | Inbox. |
| Shift+`j` / Shift+`k` | In the Inbox, add the next or previous notification to the selection. |
| `x` | In the Inbox, add the focused notification to the selection or take it out. |
| `u` | In the Inbox, mark the selected notifications read, or unread when they are all read. |
| `m` | Focus the detail timeline. |
| `y` / Command/Ctrl+Period | Copy the open issue identifier. |
| `c` / `e` | New issue / edit the loaded issue. |
| Command/Ctrl+Enter | Save the issue draft. |
| Shift+S | Show or hide sub-issues in the list. |
| `/` | Focus the issue search. Enter or Escape returns focus to the list. |
| `r` | Reload the current view. |
| `?` | Open this guide. |

Plain keys do not switch views while you type in an input.

## Settings

**Settings › Board › Issues** shows **Subspace API**, its API address and:

“Sign in under Settings › Account.”

The connection state is **Signed in as** your display name, **Sign-in
needed**, **Offline**, or an animated spinner while connecting. This page has no inputs.

## Troubleshooting

- **Sign-in required:** Sign in under **Settings > Account**, then reload Issues.
- **Not a member of any initiative yet:** Issues lists the projects of your
  initiatives, and you belong to none. Once an administrator adds you to one
  in Subspace, choose **Reload**.
- **Offline:** “Couldn't reach Subspace API. Try again.” Check the connection
  and reload.
- A failed list or detail read can offer **Copy details**, which copies the
  read type and HTTP status without response content or credentials.
- If a comment result is unclear, use **Check discussion** before **Post again**.

## Limits

This version creates and edits issues, displays images in an image viewer
and text or Markdown attachments in a panel, and posts comments and replies
with images and files. Archived issues and projects cannot accept edits or
comments. Choose an active project when
creating an issue. Pull requests require a server with the association route.
There is one built-in API connection.

App-wide Search can index fetched issues locally. The `issues_read`
MCP tool uses the signed-in desktop account. Disabling the board stops its
retained hub. Drafts do not survive quitting.

`SUBSPACE_API_URL`, or `api_url` in the connection file, points any build at
another API. Only debug builds read `SUBSPACE_API_ACCESS_JWT_FILE`, which pairs
a numeric-loopback API with a fixture token through the client's fixture seam;
release builds ignore it. The token is never stored or displayed.

The offline fixture (`scripts/subspace_api_test_server.py`) exercises every
route the board uses.
