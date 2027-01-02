# Subspace web

The browser client for the Subspace tracker: issues, projects, documents,
decisions, people and access. The Subspace API serves the built app from the
same origin, so a deployment needs no separate web server.

Built with React 19, TanStack Router and Query, Tailwind CSS 4 and
shadcn/ui, bundled by Vite.

## Documents

In the main menu, choose **Documents** to read a project's own documents and
the documents on its issues. The project's documents are
[a tree of pages](docs/changes/nested-documents/README.md), up to five levels
deep. Use the arrow beside a page to show its child pages. A search lists the
matches from every level.

Project leads and administrators choose **New document**, or **New child page**
in a page's menu or under its text. It can start blank or from a
[template](docs/changes/document-templates/README.md) of the project or the
organisation, and opens ready to write. Anyone
who can edit the project's work can put a page under another one with
**Move under…**, or change its order with **Move up** and **Move down**. The
pages below it move too. **Archive…** asks what should happen to them. Archived
documents are listed under **Other documents**, with those that belong to
another project or initiative. To bring one back, choose **Unarchive** at the
end of its row, or at the top when you read it. Pages below it stay archived
until you unarchive them too.

The star on a document's row, or at the top of the document, keeps it under
[**Favourites**](docs/changes/document-templates/README.md#favourites) in the
main menu. Only you see your favourites. Drag one to move it, or use
**Move up** and **Move down** in its menu.

Open a document to read it, then use Back to
return to the same project, tab, search and page. Document links open the
revision listed in the result. Use **Revisions** to compare earlier versions
and return to the latest. For a project's document they are under
**Details**. Human approval history belongs to the revision
you are reading. Check the [current approval rule](docs/changes/approval-status/README.md)
separately from the history. See the [revision reader](docs/changes/document-revision-reader/README.md)
for examples.

A document's ID alone also opens it, at `/documents/<ID>`. A project's or an
initiative's document opens in a project. If you can open no project that has
it, you can read its latest revision there but not edit it. See
[documents by ID](docs/changes/document-links/README.md).

Searching **Project documents** looks in the title and the text of every
document linked to the project that you can read, including one that belongs
to another project or to an initiative. **Details**, beside the document,
names its home project or initiative and lists the projects and issues that
[link to it](docs/changes/linked-documents/README.md).

When a project or initiative requires [document review](docs/changes/document-reviews/README.md),
choose **New shared draft** or share a copy from your private editor.
**Compare draft** shows proposed changes above the published revision.
Home managers can set the review policy in **Details**.

Select text in a project's or an initiative's document and choose **Comment**
to [comment on that passage](docs/changes/document-comments/README.md), or use
**Add a comment** for the whole document. Threads are in **Comments**, beside
the text. **Follow** in **Details** sends new comments and revisions to your
inbox.

Use [**Previous page**](docs/changes/catalogue-navigation/README.md) to
step back through pages you visited in this tab for the same project,
document type and search. If you open a shared page or reload the browser,
use **First page** to start again.

Choose **Edit document** to write a private draft in Markdown or formatted
text. The [document limit](docs/changes/document-capacity/README.md) is
200,000 characters of Markdown, including formatting. **Resume draft**
reopens it. Only **Publish revision** updates the
published document. To reuse an earlier revision, choose **Restore as
draft**. See [private document drafts](docs/changes/document-editor/README.md)
for autosave, discard and conflict recovery.

Under **Project documents**, use **Files** to preview the project's files
or add them if you can edit the project.
See the [document catalogue change record](docs/changes/document-catalogue/README.md).

## On a phone

The bar at the bottom of the screen has **My issues**, **Inbox**,
**Decisions**, **Search** and **Menu**, which opens the main menu. Inbox shows
how many notifications are unread, and Decisions how many proposed decisions
are assigned to you, with a button on the page that shows just those. See
[the bottom bar on phones](docs/changes/bottom-bar/README.md).

The properties of an issue or a decision are one line near the top there: tap
**Properties** to see and change them. Swipe the board from column to column.
See [easier pages on a phone](docs/changes/phone-comfort/README.md).

## Inbox

**Inbox** in the main menu shows the total unread count. **Unread** is the
default view. Switch to **All** to see read notifications as well. Several about
one issue, decision or document share a row: **2 earlier** shows the others, and
**Mark 3 read** marks them all. Filter by
people, agents, important notifications or one or more notification types.
The address keeps these filters so you can return to the same view.
Shared links can mix individual types and groups. For example,
`/inbox?types=mentions,decisions` shows mentions, assignments, decision
comments and decision answers. The `comments` and `states` groups select
issue comments and state changes respectively. The unread count and
**Mark matching as read** use the same selection.

[Clear filters](docs/changes/inbox-navigation/README.md) keeps the current
tab and leaves your saved **Important** preference unchanged.

Opening a notification marks it read and takes you to the linked record.
The page focuses the linked comment when available. Use **Mark read** or
**Mark unread** on a row to change its state. **Mark matching as read** applies
the filters to every matching unread notification, including further pages.
The action shows the count and [asks for confirmation](docs/changes/inbox-read-confirmation/README.md)
when more than 50 notifications match.
Use [**Show more**](docs/changes/inbox-pagination/README.md) to load the
next page. If the button has focus when the final page loads, focus moves
to the first new title. Screen readers announce the active filters and
the number of notifications shown. Select several notifications to
mark them read or unread together. See [Inbox triage](docs/changes/inbox-triage/README.md)
for selecting across pages, retrying failed updates and saving the Important filter.

## Channels

**Channels** shows the status of each ship and Starbase in the fleets you
command or administer, with a count of the requests that need you. **Comms**
lists those requests together, with the messages that mention you or answer
you. Pull requests written as `owner/name#12` or as a GitHub address show as
tiles, here and in issues, comments and documents.
See [Channels with Status](docs/changes/web-channels/README.md).

**Messages** is a channel's chat. Press Enter to send and Shift+Enter for a new
line; on a touch screen, press **Send**. Type `@` to address an officer.
**Reply** opens a message's thread beside the channel, or over it on a narrow
screen. A message you have not sent yet stays while you move between pages.
What you read here is read in the desktop app too. A fleet needs
[a web chat address](docs/changes/channel-messages/README.md#turn-it-on-for-a-fleet)
first; until then its messages open in the desktop app.

## Issue properties

Open a property with its pencil or focus the pencil and press F2.
Selections save automatically. Choose **No owner** to remove the owner
and keep the assignee. **Labels** stays open while you tick or untick
labels. Choose **Close** or press Escape when you finish.

After typing a due date, press Enter or leave the field to save.
Choosing a day in the calendar saves it when the browser reports a
confirmed choice. Otherwise press Enter or leave the field.
**Clear** removes the date immediately. Escape cancels an unsaved edit.
Changing an issue to a tracker asks you to save if it would remove the
parent or estimate.

If a save fails, the editor keeps your latest choice. Check any changes
made by someone else, then choose **Save** or **Discard**. If the property
becomes read-only, the editor closes and drops queued changes.
See the [property editor change record](docs/changes/property-autosave/README.md).

## Attachment uploads

Issue and project attachments share two upload slots in this tab. Extra files
wait in [the queue](docs/changes/attachment-queue/README.md) in selection order.
Choose **Cancel** to remove a waiting file or stop an active transfer.
Cancelling cannot remove a file the server has already saved.
If the file has arrived, use its delete action.

Uploads, including evidence images, continue as you move between pages.
If you reload or close the tab during an upload, your browser may ask you
to stay. Stay until the transfer finishes.
Reloading or closing the tab clears the upload queue.

## Linked documents

**Documents** on an issue lists the project and initiative documents linked
to it. If you can edit the issue, choose **Link documents**, search by title
or text, tick up to 50 documents and link them together. **Unlink** removes
a link and leaves the document as it is. Linking does not share a document:
people who cannot read it do not see it on the issue. See
[linked documents](docs/changes/linked-documents/README.md).

## Issue evidence

On an issue, use **Add evidence** between To-dos and Attachments to record
a note or screenshots. You can include a linked pull request or paste an
HTTPS URL and enter a commit. Choose, drop or paste PNG, JPEG, GIF or WebP
screenshots. Each entry holds up to 12 screenshots of up to 10 MiB each.

If you leave an issue with unsent notes or staged screenshots, choose
**Keep editing** to stay or **Leave** to [resume the draft](docs/changes/evidence-drafts/README.md)
when you return in this tab. Reloading the tab clears unsent drafts.

If saving or uploading times out, returns a server error or loses its reply,
choose **Retry**. The browser sends the same attempt, and the API returns the
existing result if it already saved the entry or screenshot.

Open a screenshot tile and use the viewer to move through that entry’s
screenshots. An editor can confirm permanent removal of one screenshot
or an entry and all of its screenshots. See the
[issue evidence change record](docs/changes/issue-evidence/README.md).

## Issue attachments

An issue without files has no Attachments panel. **Add files** is then in the
[Add row](docs/changes/issue-add-row/README.md), above Activity. Files dropped
where nothing takes them are [refused](docs/changes/dropped-files/README.md).

If [attachments fail to load](docs/changes/attachment-retry/README.md), choose
**Retry** in the Attachments panel. The files you last saw stay visible if
a refresh fails. You can retry even if you have read-only access.

## Design screenshots

On an issue, **Design screenshots** opens the most recently updated active
design. Choose a design and revision to see the issue images embedded in
that round, in document order. Select a thumbnail to open the viewer, or
follow the revision link to read the design. Other files stay in **Attachments**.

A design approval always shows the exact document revision named by the
decision. If someone posts a later design in a different document, both
the issue and the decision link to it. Approving the earlier design can
unblock frontend work. That approval covers only the named revision.
A warning also identifies a revised or archived target, or missing screenshots.

Other decisions show the gallery for their linked primary issue, when it
has designs. See the [gallery](docs/changes/screenshot-rounds/README.md)
and [approval warning](docs/changes/design-context/README.md) examples.

## Initiative settings

Use [**Manage initiatives**](docs/changes/initiatives/README.md) to browse the
hierarchy. Administrators can use **New initiative** to choose a name, owner
and optional parent. Open an initiative and choose **Initiative settings**.
Administrators can edit its details, parent and channels, and can open its
fleet and repository settings. In organisation access mode, the initiative
owner can also edit its details and parent, archive it and restore it. Find archived initiatives under
**Projects** to restore them. See the [initiative settings change record](docs/changes/initiative-settings/README.md).

In **Initiative settings**, [repository usage](docs/changes/repository-usage/README.md)
checks each visible project, including archived projects, for links.
The server also blocks removal if a project outside your view uses the repository.
Unlink it from those projects before confirming removal from the catalogue.

## Account menu

The dark mode switch, live status and **Sign out** are in the account menu,
at the top right. If live updates fail, the account button is marked until
they are back. See the [change record](docs/changes/account-menu/README.md).

## Administration

**Admin** in the main menu opens four tabs: **People**, **Initiatives**,
**Fleets** and **Organisation**, which holds the document types and the
organisation's [document templates](docs/changes/document-templates/README.md). Without
being an administrator you see only **Fleets**. See the
[change record](docs/changes/admin-entry/README.md).

## Fleet access

In **Admin → Fleets**, choose **Change** to edit or remove a grant in its
row, or **Add** someone who has none. Admirals and fleet administrators can
also be allowed [OfficerCode](docs/changes/officer-code-grant/README.md),
pairing and provider management. See the [change record](docs/changes/fleet-grants-table/README.md).

To set one person's initiative, project and fleet roles together, choose
**Change** beside them in **Admin → People**. See the
[change record](docs/changes/person-fleet-access/README.md).

Choose **All members** explicitly for an organisation-wide Observer grant.
If another administrator changes access while you edit, [review your draft](docs/changes/fleet-grant-review/README.md)
before saving or removing a grant.

## Fleet activity

Administrators open **Fleet activity** beside **Fleet access** under
**Admin → Fleets**. It starts with the failures: choose **All outcomes** to
[see the rest](docs/changes/fleet-page/README.md). [Shared activity links](docs/changes/fleet-activity-links/README.md) accept
`subject` as an alias for `repository`. Choose **Load older activity** to
move focus to the first event on the next page.

## Project access

In **People**, administrators can filter by project to see direct and inherited roles.
Choose **Change** to edit a direct role or check what will remain after removal.
See [Inspect project access in People](docs/changes/project-access/README.md).
A role you choose there or in **Initiatives** is [confirmed in its row](docs/changes/role-changes-confirmed/README.md)
before it is saved.

[Shared administration links](docs/changes/admin-links/README.md) open initiative
settings, document types or a project’s member list.

## Projects

A project's pages share one row of [tabs](docs/changes/project-hub/README.md):
**Overview**, **Issues**, **Decisions**, **Documents**, **Evidence** and
**Settings**. The overview also lists the project's open decisions.

## Project settings

Open a project and choose **Settings** for its details, issue
workflow and estimates. Use the
[section links and access summary](docs/changes/settings-context/README.md)
to share a panel or open the project roster.

[Shared settings paths](docs/changes/settings-paths/README.md)
such as `/projects/PLAT/settings/documents` open the matching section.

To restore an archived project, open **Projects**,
choose **Archived projects**, then select its name. See
[project settings](docs/changes/project-settings/README.md) for permissions
and how to handle concurrent edits.

Link up to 50 [GitHub repositories](docs/changes/repository-choices/README.md)
to a project. If the lists fail to load, choose **Retry** to keep your draft.

Use **Issue cycles** to set the start day, length, number of upcoming cycles
and how to handle unfinished issues. See [cycle settings](docs/changes/cycle-settings/README.md).

Administrators manage the organisation’s document types in
**Admin → Organisation**. Everyone else can read them in **Projects**, under
**Document types**.
Use **Document approvals** in the project settings to manage human approval
and model review requirements. See [Document types and approvals](docs/changes/document-policy/README.md).

Use **Reviews** to choose the reviews of a project's code, ready-made or in your
own words. See [Project reviews](docs/changes/project-reviews/README.md).

Use **Document templates** to add, edit and archive what a new document in the
project can start from. Project leads and administrators can change them. See
[Document templates](docs/changes/document-templates/README.md).

## Project evidence

In the main menu, **Work** lists **Inbox**, **Channels** if you command or
administer a fleet, **My issues**, **Issues**, **Trackers**, **Decisions**,
**Projects**, **Documents** and **Project evidence**. Your favourite documents
and your initiatives follow it. You can also open
**Project evidence** from the **Evidence** tab on a project.

The Issues and Project evidence pickers remember the same project in this
browser. Filter evidence by state, author or search, and group by tracker
or milestone. Choose **Newest first** to see a single list. Open a row to
go to its issue or a tile to view that issue’s evidence screenshots.
When grouped by tracker, choose [**Tracker evidence**](docs/changes/tracker-evidence/README.md)
to open the tracker’s Evidence section. The group heading folds the child
issues independently. The link stays available when the group is closed.

When completed issues still need evidence, follow the summary link to
**Done** in Issues. The **No evidence** chip narrows the list to those
issues. See the [Project evidence change record](docs/changes/project-evidence/README.md).

## Requirements

[mise](https://mise.jdx.dev). It installs the pinned Node (26.5.0) and pnpm
(11.29.0) from `mise.toml`.

```sh
mise install
mise run deps
```

## Running

Against a local API:

```sh
make stack-up        # from the repository root: API and database
mise run dev         # http://localhost:5173
```

Vite proxies `/api`, `/health` and `/config.json` to the API on
`http://127.0.0.1:3000`.

Without an API, in mock mode:

```sh
mise run dev:mock
```

Mock mode serves the API from the browser with MSW and
[sample data](docs/sample-data.md). Mock code is only in mock builds; the
production build is checked for it. The address takes mock-only parameters:

| Parameter               | Effect                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `?as=<persona>`         | Sign in at once as `admin`, `contributor`, `viewer` or `waiting` (in no initiative).       |
| `?api=<mode>`           | Imitate the API: `accessContract` (scoped access, the default) or `organisation`.          |
| `?auth=<mode>`          | Offer sign-in by `dev` (the default), `pairing` alone, or `both`.                          |
| `?latency=<ms>`         | Delay every response (default 120).                                                        |
| `?fail=<status>:<path>` | Fail the next request under `path` with 403, 409, 422, 500, 503, or `0` (network failure). |
| `?now=real`             | Use the real time, not the sample data's.                                                  |

The persona and modes last for the browser tab; the account menu and the
sign-in page also switch them. With `?auth=pairing`, `?as=` pairs the
browser instead of using development sign-in. To pair by hand in mock
mode, paste the sample invite, which works once per tab:
`spair1.EXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEx`.

The sample data is written around 3 December 2026, 17:45 UTC, so in mock
mode the app's clock starts there on every load and runs on. Dates, overdue
marks and "today" then look the same on any day (`src/mocks/clock.ts`).

### The public demo

The demo is mock mode for visitors, as a static site. It needs no server of
its own, can sit in a folder of another site, and saves nothing:

```sh
SUBSPACE_DEMO_BASE=/subspace/demo/ pnpm build:demo   # writes dist-demo/
SUBSPACE_DEMO_BASE=/subspace/demo/ pnpm check:demo   # builds and checks it
SUBSPACE_DEMO_BASE=/subspace/demo/ node scripts/serve-demo.ts --port 4173
```

- **Folder.** `SUBSPACE_DEMO_BASE` is where the site serves it, `/` when it is
  not set. Copy `dist-demo/` there. The host must answer the pages' addresses
  with the demo's `index.html`: `route-prefixes.json` lists their first
  segments, such as `issues`, from the app's own route tree. A page's address
  then opens that page.
- **API.** The app's requests for `/api/`, `/config.json` and `/health` are
  answered in the page by the mock handlers, without a service worker. They
  never reach the host.
- **Chat.** The fleets' IRC servers are played in the page too, with the sample
  messages: `src/mocks/in-page-chat.ts` answers the app's WebSockets.
- **Read-only.** Every request that is not a read is refused with one
  sentence, which the page shows where it shows any refusal.
  `src/mocks/read-only.ts` decides, before any handler, and lists the few
  reads that use `POST`. A new endpoint is refused without a change there. The
  chat refuses messages and reactions with the same sentence.
- **Visitors.** Any address signs in as Ada Kim, an administrator. The account
  menu can switch to a contributor or a viewer. The mock parameters above do
  nothing, except `?now=real`.
- **Search engines and installing.** The page asks not to be indexed, and has
  no web manifest.
- **Host headers.** The demo works under the policy the API serves the app
  with (`subspace-api/src/web.ts`). Diagrams render in a frame of the same
  site, so `X-Frame-Options` must be `SAMEORIGIN` or absent, not `DENY`.

### The mock API over HTTP

```sh
node scripts/serve-mock-api.ts --port 3000 [--read-only]
```

This serves the same sample data over HTTP, on this machine only, for clients
other than the web app. Any request with `Authorization: Bearer mock-admin` is
Ada Kim's; `POST /api/v1/auth/dev/token` hands that token out. Writes last
until the server stops, and with `--read-only` they are refused as in the
demo. `--port 0` takes any free port, and the line it prints gives the
address. `--fleet-irc-port` puts the Example fleet's channels on an IRC
server on this machine, and `--fleet-api-url` says where its Stargate Fleet
API is. The desktop's `make capture` starts this server for
`CAPTURE_SAMPLE_DATA=1`.

The self-hosted fonts are Inter and JetBrains Mono under the SIL Open Font
License; the licences are in `public/licenses/`. Basic Latin loads
with the app (`src/styles/fonts.css`), and extended Latin, Vietnamese, Greek
and Cyrillic once the app has started (`src/styles/all-fonts.css`). Other
scripts show in the device's own fonts.

## Signing in

The API's `/config.json` lists the ways to sign in: WorkOS, Microsoft
Entra ID, development sign-in, and workstation pairing when it says
`pairing: true`. Each provider's code loads only when it is used.

**WorkOS and Microsoft Entra ID** send the browser back to
`<origin>/auth/callback`; register that address as the redirect URI (with
Entra, on the single-page application platform). MSAL renews Entra tokens
silently in a hidden frame that comes back to the same address. There the
page only hands Microsoft's answer to the app through MSAL's redirect bridge
(`@azure/msal-browser/redirect-bridge`) and does not start the app, so no
other address needs registering. If that renewal fails (the refresh token
has expired and Microsoft wants the person), the app asks them to sign in
again. Signing out comes back to `/auth/callback` too, which sends a
signed-out visitor to the sign-in page: Entra accepts it as a registered
redirect URI, while WorkOS keeps a separate list of sign-out redirects, so
add `<origin>/auth/callback` there as well.

Signing out in one tab signs out every tab of this browser: the tab tells
the others over a `BroadcastChannel` (a `localStorage` key where there is
none). They end their sessions and forget what they keep for them, in
memory and in storage, without contacting the provider: the development
token, MSAL's cache, AuthKit's refresh token and organisation, and the
paired key while it is still theirs. A reload cannot bring the session
back, and a tab still starting up ends signed out. Signing out removes only
the paired key it signed in with, so a key another tab paired meanwhile
stays. A paired tab also checks, whenever it is shown or focused
again, that the browser still stores its key. Without a custom AuthKit
domain, WorkOS keeps its refresh token in `localStorage`, shared by every
tab, so each tab checks that every token it gets is still for the person it
signed in as; a token for someone else signs the tab out.

**Workstation pairing** signs in with a key that belongs to this browser.
In Subspace Desktop, open **Settings › Headscale › Browser sign-in** and choose
**Pair default browser** to open and sign in to the web app. Use **Copy browser
invite** to pair another browser from its sign-in page. The invite works once,
and Desktop shows when it was used.
Someone signed in elsewhere creates a one-time invite (account menu, Pair
another device), or an administrator issues one. On the sign-in page,
Pair this browser takes the invite and an optional name. The browser then:

1. makes a non-extractable WebCrypto key pair: Ed25519, or ECDSA P-256
   where the browser has no Ed25519, and only an algorithm the API lists
   at `GET /api/v1/pairing`;
2. builds a self-signed X.509 certificate for it, whose SHA-256
   fingerprint identifies the device;
3. redeems the invite with the certificate at `POST /api/v1/pairing/redeem`;
4. signs a short device token (a JWT with a fresh `jti`) for every API
   request, since the API accepts each token once.

What is stored, and where:

| Where                                               | What                                                                                                                                                                                                                             |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IndexedDB `subspace-pairing`, store `devices`       | The key pair as `CryptoKey` objects (the private key cannot be read out), the certificate, fingerprint, credential, member and organisation IDs, the name, and the token profile. A pending key keeps the invite's SHA-256 only. |
| `localStorage` `subspace.pairing.inviteIssuedUntil` | When the last invite created in this browser expires; never the invite.                                                                                                                                                          |

Invites and tokens never appear in addresses or logs, and the invite field
is never filled from the address. Clearing the site's data forgets the key;
the browser must then be paired again.

Signing out forgets the key, and first revokes this browser's device unless
that would revoke more than this browser: for an administrator, while an
invite created here may still be unused, or when another device was paired
with this browser's invite. Remove such a device from Pair another device
on another browser. If the API refuses this browser's token, the app
probes again and signs a fresh `/me`. Only when that is refused too (the
device was removed, or its person can no longer sign in) is the key
forgotten, and the sign-in page says so. If the API has stopped pairing or
now expects another token audience, the key is kept and the sign-in page
says that pairing has changed; with no answer, the key is kept too.

## Installing

Install the app from the browser: on iPhone or iPad with **Add to Home
Screen** in Safari's share sheet, on a Mac with **File > Add to Dock** in
Safari, or with **Install** in the menu of Chrome or Edge. It is the same
website, so keep the connection the website needs, such as Tailscale, turned
on. On iPhone and iPad, pair inside the installed app, because its storage is
separate from Safari's.

## Global search

Select **Search** in the top bar (on a phone, in the bottom bar), press Cmd+K
or Ctrl+K, or press `/` when focus is outside an editor. The palette searches
issues, documents, decisions and projects you can read. Filter by type or
project, or type the full key to open an issue, document or decision. Use the
arrow keys to select a result, Enter to open it, and Escape to return to the
page.

Issue results show the issue type and workflow state. Decisions show their
status and date. Documents match by title or by their latest published text,
and show the text around the match. Older servers return just the title and
key, and no documents. **Go to** lists **Needs you** and the pages under
**Work** and **Admin**: type **Inbox** in the **All** tab to jump to your
notifications.

**Actions**, below the pages, has **New issue**, which opens over the page you
are on, and **Give access** for administrators. Start typing an action's name
and it comes first, so that Enter runs it. New issue starts in the project you
chose in search, else in that of a full key you typed, else in that of the
page you are on, else in the first project you can edit. See
[actions in search](docs/changes/search-reach/README.md).

With no search text, the palette offers pages, actions and up to five recent
records from the current signed-in page session. Access changes, sign-out and
reloading the app clear recent records. The palette appears when the signed-in
API supports global search.

## Project issues: list or board

A project's issues show as a list grouped by state or as a board with a
column per state; **List | Board** in the toolbar switches. The choice is
saved in this browser under `localStorage` `subspace.issues.layout`
(`list` or `board`; the list until one is chosen). A link can carry
`layout=list` or `layout=board` to open one for that visit without
changing the saved choice. On the board, people who may edit the project
move a card to another state by dragging it or with its **Move to…** menu.
Resting the pointer on a card or row, or focusing it from the keyboard,
shows a preview of the issue. My issues is always a list. Details:
[the change record](docs/changes/issue-board/README.md).

The [issue preview](docs/changes/preview-facts/README.md) uses the same
estimate scale and agent ranks as the issue’s **Properties** panel.

After following issue links, choose **Issues** or **Trackers** in the
breadcrumb to [return to your filtered list or board](docs/changes/issue-return-view/README.md).
The tab also remembers the [last issue view for each project](docs/changes/project-issue-views/README.md).
Use **Issues** to return to it after opening a link from elsewhere. If the
trail leads to **Trackers** or another project, choose **Issue board** or
**Issue list** beside the project name. Reloading, signing out or changing
access clears the trails and filters held in memory. Open tabs follow
changes to the saved List or Board choice unless the address sets a layout.

The project picker on **Issues** and **My issues** remembers the last choice in
this browser. A project in the address takes precedence. Choose **All projects**
to group the list by state type across workflows. The board and manually
ordered backlog are available for one project at a time.

If you sign in with direct Contributor access and no initiative membership,
Subspace opens your last accessible project or your only active project.
If you can choose between several projects, select one to save it as your
default. **All projects** opens [Needs you](docs/changes/needs-you/README.md),
the page other people see at sign-in: what waits for you. See the
[contributor landing change record](docs/changes/contributor-landing/README.md).

Open **Filters** to select several assignees or owners. Assignee includes
people, agents, **Assigned to me** and **Unassigned**. Owner offers people,
**Owned by me** and **No owner**. Issues match any selection in each
filter and must match both filters when both are set. Share the Issues
address to open the same filters. Older links with one assignee or owner
still work. The **Owner** filter in My issues also accepts several
selections on **Assigned to me** and **Following**.

## Trackers

Choose **Trackers** to see tracker issues in the selected project or across
all readable projects. A project's tracker board shows the tracker cards
by state. The list can also show their sub-issues. Use the chevron beside
a tracker to expand or collapse its sub-issues without changing your
**Show sub-issues** preference. Filters keep the parent in the list when
a sub-issue matches, with just the matching sub-issues under it.

Use **New tracker** to create a tracker in a project where you can edit.
Project, view and filter choices in the address are restored when you
return with the browser's Back button.

If the timeline, decisions or trackers fail to load on a project overview,
choose **Retry milestones**, **Retry decisions** or **Retry trackers**. Only
that section reloads. See the [overview example](docs/changes/overview-retry/README.md).

## Issue relations

The issue page groups links by relation kind and loads the first two
pages automatically when available. Choose **Load more relations**
to continue. If a page fails, choose **Retry loading relations**. See [issue relations](docs/changes/issue-relations/README.md).

## Issue and decision comments

**All** opens the discussion with routine agent updates grouped together.
Expand an update summary to read the individual posts. **People** and
**Agents** narrow the discussion. In the **Active** view, the filters and their
counts apply only to discussion threads. [Current status](docs/changes/current-status/README.md)
stays visible with reply and attention counts. See
[status threads and routine updates](docs/changes/conversation-updates/README.md).

Choose **Newest first** or **Oldest first** to order threads. Replies
always run oldest first. The browser remembers the order in
`localStorage` under `subspace.comments.order`. The comment box goes
above the threads for newest first and below for oldest first. See
[comment order](docs/changes/comment-order/README.md).

To move a conversation out of **Active**, choose **Archive thread** on
its first comment. In **Archived**, use **Restore thread** to bring it
back with its replies and resolution status. See
[archiving issue conversations](docs/changes/archive-conversations/README.md).

For long archives, choose **Load more archived threads** or **Load more replies**.
See [browsing longer conversations](docs/changes/conversation-pages/README.md).

## Decision outcomes

Open a decision to see its **Outcome**, including the selected option or
custom answer and any comment. **Answer changes** shows each change, newest
first, with the original and new answers, who made the change, when and why.
This section stays visible if someone reopens the decision. **History**
lists the revisions separately. Each change shows the option labels saved
at the time. The app leaves out any withheld answers or comments.
See the [decision outcomes change record](docs/changes/decision-outcomes/README.md).

## Answering decisions

The [Decisions list](docs/changes/decision-responders/README.md) shows who
can respond to each proposal. It names required approvers or the assignee
and marks unassigned proposals as **Open to eligible people**. Your access
still determines whether you can answer.

On a proposal with choices, choose an option or select **Custom answer** and
write your alternative. The comment is separate. Approval decisions use the
project’s reviewer rules and never offer a custom answer.

If permitted, use **Change answer** to replace an answer, or **Reopen decision**
to ask again. Both require a reason. Reopen an approval to collect fresh
reviewer votes. If someone else changed the answer, check their version
before submitting again.

In **Decisions**, choose a person under **Assignee** to filter both the rows
and the status counts. **Assigned to me** replaces the named filter.
If an assignee list fails to load, the filter keeps your selection and the
names already available. Choose **Retry assignees** to reload just the lists
that failed.
See the [decision editing change record](docs/changes/decision-editing/README.md).

Shared decision links can use `assignee=me`, a user UUID or `assignee=all`.
They include every status unless the link specifies one. The usual
`assignedToMe` and `assigneeId` parameters take precedence. Opening
`/decisions` still shows proposals first.

## Decision discussion

Open a decision to read its comments and expand replies. The browser
remembers one comment order across issue and decision discussions. Newest
first puts the comment box above the threads. Oldest first puts it below.
Replies stay in conversation order.

## Checks

```sh
mise run format      # fix formatting and the fixable lint rules
mise run check       # lint, conventions, type check, tests, builds
mise run e2e         # Playwright
```

`mise tasks ls` lists every task. [docs/development.md](docs/development.md)
explains the tooling and the lint rules; [AGENTS.md](AGENTS.md) has the rules
for writing code here.

## Building

```sh
pnpm install --frozen-lockfile
pnpm build
```

The output is `dist/`: `index.html`, hashed files under `dist/assets/`, and
the files from `public/`. Lazy chunks use just their content hash as the
filename to keep the entry’s preload list within its size budget. The
separate Teams tab retains its own build settings. Runtime settings come
from the API's `/config.json`. The build needs no environment variables.

After an API change, regenerate the API types from
`../subspace-api/openapi.json`:

```sh
mise run api-types
```
