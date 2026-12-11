# Issue owners, files and comments in Subspace Web

## Intent

Three gaps in how people manage issues in the web app: the issue lists
could not be narrowed to one owner, files could be viewed on an issue but
not added or removed, and an issue's comments mixed people and agents with
no way to read only the people.

## Spec

- **Owner filter.** The Filters panel on project issues and My issues has
  an Owner choice beside Assignee: Anyone, Owned by me, No owner, or a
  person. It uses the API's `owner` list filter (`me`, `none` or a user
  id), counts towards the Filters badge and is cleared by Clear filters.
  The I own tab of My issues does not offer it, as it already filters by
  owner.
- **Adding files.** People who may edit the issue see Add files in the
  Attachments panel, even before it has any files. They can pick several
  files, drop them on the panel or paste a screenshot (a paste into a text
  field stays in the field). Each file shows its progress; a file the API
  would refuse (type, size up to 10,000,000 bytes, or name) says why
  before it is sent, and a refusal from the API shows the API's words.
  Both stay until dismissed. The panel reads the issue's files again when
  one lands. A pasted screenshot is named `screenshot-<date>-<time>.png`.
- **Removing files.** Each file has Remove for the same people. The toast
  offers Undo, and Show removed files lists removed files to restore,
  through the API's recoverable remove and restore routes.
- **Comments.** The comments of an issue open on People, with All and
  Agents beside it and a count on each. A thread shows when any of its
  comments is by that kind of author, so replies keep their context.

## Delivery

- Owner filter: `src/pages/issues/query.ts` (`owner` filter and which
  filters a list offers), `FiltersPanel.tsx`, `IssueListSection.tsx`, and
  `useHumans` in `src/integrations/people/queries.ts` for the people
  offered. No API change.
- Files: the attachment rules in `src/lib/files/attachment-rules.ts`, a
  form upload with progress in `src/lib/api/form-upload.ts` (offered by
  the API client as `upload`), calls and mutations in
  `src/integrations/issues/`, and the panel's parts in
  `src/pages/issues/components/detail/` (drop zone, upload list, removed
  files, file tiles with Remove, and one hook each for uploads, pasting,
  dropping and removal). The mock API takes, removes and restores files
  as the API does.
- Comments: `src/pages/issues/components/conversation/comment-filter.ts`
  and `CommentThreads.tsx`.

## Verification

Captures of the mock API, before and after:

- Owner filter: [before](issues-filters-before.png),
  [after, Owned by me](issues-filters-after.png).
- Files on an issue: [before](issue-files-before.png),
  [after, with Remove and Add files](issue-files-after.png).
- An issue with no files: [before, no panel](issue-no-files-before.png),
  [after, Add files](issue-no-files-after.png).
- [A file being added and a refused file](issue-files-adding-after.png).
- Comments: [before](issue-comments-before.png),
  [after, People first](issue-comments-after.png).

Unit and component tests cover the owner query and counts, the owner
choice on both pages, the attachment rules, the form upload, the mock's
file routes, adding (progress, refusals, drop, paste), removing with Undo
and restoring, and the comment filter. Browser tests filter by owner, add
and remove files, and switch the comment filter.

## Not done

- The issue lists have no board view, so there is no list or board choice
  to remember. A board is a feature of its own.
- Search stays plain text: the API searches keys, titles, summaries and
  descriptions, not people. Owner is a filter instead, and rows already
  show each issue's owner.
