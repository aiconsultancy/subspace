# Issue owners, files and comments in Subspace Web

## Intent

Three gaps in how people manage issues in the web app: the issue lists
could not be narrowed to one owner, files could be viewed on an issue but
not added or removed (nor attached to a new issue), and an issue's
comments mixed people and agents with no way to read only the people.

## Spec

- **Owner filter.** The Filters panel on project issues and My issues has
  an Owner choice beside Assignee: Anyone, Owned by me, No owner, or a
  person. It uses the API's `owner` list filter (`me`, `none` or a user
  id), counts towards the Filters badge and is cleared by Clear filters.
  The I own tab of My issues does not offer it, as it already filters by
  owner. The people offered are those of the project (project issues) or
  of every project the person reads that is not archived (My issues), so
  a member of a project alone sees its people too. A person chosen stays
  offered when the project changes, though they are not among its people,
  so the select shows the filter that still applies. A filter a list does
  not offer is not sent and does not count.
- **Adding files.** People who may edit the issue see Add files in the
  Attachments panel, even before it has any files. They can pick several
  files, drop them on the panel or paste a screenshot (a paste into a text
  field stays in the field). Each file shows its progress; a file the API
  would refuse (type, size up to 10,000,000 bytes, or name) says why
  before it is sent, and a refusal from the API shows the API's words.
  A refusal from the API stays until dismissed; a file the rules refuse
  says why until it is dismissed or the person leaves the issue, since it
  was never sent. A file that failed for want of an answer
  (a network failure, a server error, the API briefly unavailable, or an
  unexpected answer) also offers Retry; one the API refused, such as a
  damaged image, offers only Dismiss. Files keep sending, and show their
  progress, while the person moves about the issue's page and back, until
  the page is reloaded or the person signs out; a change to anyone's
  access keeps them.
  The panel reads the issue's files again when one lands. A pasted
  screenshot is named `screenshot-<date>-<time>.png`.
- **Files on a new issue.** The New issue form has the same Add files:
  pick several, drop them on the form or paste a screenshot outside its
  fields. Each is checked against the same rules as it is chosen, a
  refused one says why, and any can be removed before creating. The file
  buttons do not send the form, and from Create issue the files are locked
  until the issue exists, or free again with the draft kept if creating
  fails. The API takes files only for an existing issue, so the issue is
  created first and its files are then sent to it; they show their
  progress on the new issue's page, where a failed one says why and, as
  above, offers Retry where a second try may work. The issue is created
  whatever becomes of its files. A form with files chosen asks before it
  is discarded.
- **Removing files.** A file has Remove for the same people. The toast
  offers Undo, and Show removed files lists removed files to restore,
  through the API's recoverable remove and restore routes. A file linked
  from the issue's description, a comment or a document cannot be removed
  (the API refuses it); it says so in place of Remove.
- **Comments.** The comments of an issue open on People, with All and
  Agents beside it and a count on each, shown with zero counts when there
  are no comments. A thread shows when any of its comments is by that kind
  of author, so replies keep their context. A reply or edit being written
  keeps its text across a change of filter, and a new comment the filter
  would hide switches the filter to one that shows it. Each draft belongs
  to its reply or edit, so a write that completes clears only its own.

## Delivery

- Owner filter: `src/pages/issues/query.ts` (`owner` filter, and
  `applicableFilters`, computed once per page, for the filters a list
  offers; both query builders take the applied filters), `FiltersPanel.tsx`,
  `IssueListSection.tsx`, `components/list/use-owner-filter-options.ts`
  (which keeps the chosen person offered), and `useProjectPeople` in
  `src/integrations/people/queries.ts`. With scoped access it asks for the
  people of each project, as the organisation-wide list leaves out
  project-only members' colleagues; with organisation-wide access the API
  ignores the project, so it asks once. No API change.
- Files: the attachment rules in `src/lib/files/attachment-rules.ts`
  (`checkAttachment` gives the type to send, or why not). Uploads go
  through the typed API client with a per-request `fetch` that reports
  progress (`src/lib/api/progress-fetch.ts`); the call is in
  `src/integrations/issues/api.ts`, and the store of files being sent to
  each issue, with the retry rule, in `src/integrations/issues/uploads.ts`.
  A failed entry keeps the API's error, which the list words. The store
  is forgotten with the services' session resets (`src/app/services.ts`),
  which run when a session ends or another account signs in, not on an
  access change. The parts the panel and the New issue form share are in
  `src/pages/issues/components/files/`: the drop zone, the upload list,
  the drop and paste hooks, and the list entries (chosen, refused, being
  sent or failed). The New issue form's files are `NewIssueFiles.tsx` and
  `use-pending-issue-files.ts`; the editor's drawer, footer and discard
  question are `editor/EditorDrawerFrame.tsx`. The panel's own parts
  (removed files, file tiles with Remove or why not, removal) stay in
  `components/detail/`, with the removal rule in `issue-files.ts`;
  `FileTiles` takes tiles of a file and what shows under it. The mock API
  takes, removes and restores files as the API does, refusing to remove
  a file the description or a comment's text links to.
- Comments: `src/pages/issues/components/conversation/comment-filter.ts`
  (filter state, owned by the activity panel), `use-conversation.ts`
  (reply and edit drafts) and `CommentThreads.tsx`.
- `ToggleTabs` moved to `src/components/patterns/`.

## Verification

Captures of the mock API, before and after:

- Owner filter: [before](issues-filters-before.png),
  [after, Owned by me](issues-filters-after.png).
- Files on an issue: [before](issue-files-before.png),
  [after, with Remove, why a linked file stays, and Add files](issue-files-after.png).
- An issue with no files: [before, no panel](issue-no-files-before.png),
  [after, Add files](issue-no-files-after.png).
- [A file being added and a refused file](issue-files-adding-after.png).
- Comments: [before](issue-comments-before.png),
  [after, People first](issue-comments-after.png). These show the
  comments oldest first with the box at the bottom; they now open newest
  first, with an order switch, as the
  [comment order change](../comment-order/README.md) describes.
- The New issue form: [before](new-issue-before.png),
  [after, with files chosen and a refused one](new-issue-after.png).

Unit and component tests cover the owner query and counts, the owner
choice on both pages (with a member of a project alone), the attachment
rules, the progress upload, the mock's file routes, adding (progress,
refusals, drop, paste, Retry), why a linked file stays, removing with
Undo and restoring, the comment filter (reply and edit drafts across a
switch, a reply landing while another comment is edited, a post the
filter would hide, no comments), the owner kept across a project switch,
which people lists are read in each access mode, uploads kept across an
access change and forgotten at sign-out, and files on a new issue
(created with files, a refused file, removing a chosen file, file
buttons that do not send the form, files locked while creating, a file
failing after the issue is created, paste, the discard question).
Browser tests filter by owner, add and remove files, create an issue
with a file picked through Add files, and switch the comment filter.

## Not done

- The issue lists have no board view, so there is no list or board choice
  to remember. A board is a feature of its own.
- Search stays plain text: the API searches keys, titles, summaries and
  descriptions, not people. Owner is a filter instead, and rows already
  show each issue's owner.
- Files cannot be staged before an issue exists: the API takes them only
  for an existing issue. A new issue's files are sent after it is created,
  and files being sent are kept until the page is reloaded or the person
  signs out.
- Images embedded in descriptions and comments are not listed in the
  Attachments panel; the API lists files only.
