# Issue evidence

## Intent

Let people and agents show that an issue's work was done right: a short
entry saying what it shows, with an optional note, pull request, commit and
screenshots. Evidence screenshots are a class of their own and never mix
with issue attachments.

## Specification

An issue holds evidence entries. Each has a one-line title of up to 200
characters, an optional Markdown note of up to 10,000, an optional pull
request URL that starts with `https://` and names a host, and an optional
commit of 7 to 64 hexadecimal characters, stored in lower case. An entry holds up to 12 PNG, JPEG, GIF or WebP screenshots of
at most 10 MiB each. The README's Issue evidence section lists the routes.

- Anyone who can read the issue reads its evidence. A read runs in one
  snapshot on both engines, so the access check and the entries it guards see
  the issue in the same project even while it moves. Writes need the to-do
  checks: project write access, and 409 while the issue or its project is
  archived. An agent changes only the entries it added and their screenshots
  (403 otherwise). A person with write access changes any.
- An entry carries a version. Edits and removal send it, and a stale one
  returns 409 with the current version. Screenshot uploads take no version,
  so several run at once, and adding or removing a screenshot leaves the
  entry's version as it was.
- Every write records issue activity and touches the issue:
  `evidence.added`, `evidence.edited` and `evidence.removed`, with IDs only.
  A screenshot added to or removed from an existing entry records
  `evidence.edited` with `addedMediaId` or `removedMediaId`. The audit action is the activity kind and the live event
  is `issueUpdated`, from the existing triggers and their SQLite mirror. The
  inbox ignores these kinds. Camel-case audit names, as to-dos have, would
  need a migration that replaces the PostgreSQL audit trigger function, so
  the kinds stay as they are.
- Adding or removing a screenshot leaves the entry's `version` and
  `updatedAt` as they were: the screenshot's own activity records the
  change, and editing the entry's text never waits on an upload.
- `relayedCrew` is accepted when adding, editing and removing an entry. The
  entry keeps the crew member who added it, and the activity records each
  change's. The screenshot routes take a multipart file or no body, so they carry no
  crew.
- Removing an entry keeps its row, marked removed with who removed it, for
  the audit trail. The entry and its screenshots are no longer listed or
  served.

## Keeping screenshots apart from attachments

Evidence screenshots are rows in `uploads` with the new kind `evidence` and
a new `evidence_id`. This reuses the reserve, blob write, content checks and
byte serving that issue images use, so no second storage path was needed.

- `upload_ownership` requires every evidence upload to name an issue, and
  every served screenshot to name an entry. Pending and discarded new-entry
  reservations can omit the entry. Evidence uploads have no client ID or
  expiry, and other kinds never name an evidence entry.
- A composite foreign key from `(organisation_id, issue_id, evidence_id)` to
  the entry makes the screenshot's issue its entry's issue.
- Every read of `uploads` was checked. Two leaked before this change and now
  read only `image` and `file`: the `all` filter behind
  `subspace_list_attachments`, and the Markdown resolver that checks the
  media a description, comment or document embeds. The other reads already
  named their kinds: the image, file and removed lists, the attachment bytes,
  view, share and text routes, remove, restore and delete, and frontend
  design approval.
- Evidence reads ask for `evidence` alone, so they never return an
  attachment.

A removed screenshot, and every screenshot of a removed entry, takes the
upload state `deleted`. Evidence has no restore, so the upload cleanup
deletes the bytes and the row stays. A failed upload discards its pending
row at once. A pending row left by a process that stopped mid-upload holds
one of the 12 places until the cleanup deletes it, an hour or more later.

## Differences from the issue

The issue left these open. Each keeps what people see and do as the issue
describes.

- Screenshot bytes are served at
  `GET /api/v1/issues/{reference}/evidence/{evidenceId}/images/{mediaId}`.
  A screenshot's `url` names the issue by UUID, so it survives a move that
  changes the issue's identifier.
- The removal routes are `POST .../remove`, as for to-dos and attachments,
  and removing a screenshot returns the entry.

## Delivery

Evidence and to-dos share one issue-scope store module
(`src/stores/issue-scope/`): the issue, project and profile reads, the issue
locks, the archive check and the activity record that every record on an
issue uses. Issue files and evidence screenshots share one checked upload
and reserved file save in `src/media.ts`.

New tables and columns arrive in a migration folder for each engine. The
SQLite migration rebuilds `uploads`, which no other table references. The
regenerated web API types are 1,044,870 bytes, under the 1,048,576-byte
limit. The demo seed adds an entry with a screenshot to each Fallow Reach
project's first issue from its existing fixture.

## Verification

- `tests/issue-evidence-store.test.ts` runs one scenario set on SQLite and
  PostgreSQL: activity, audit, live events and no inbox notice; paging;
  stale versions; archived issues and projects; rollback of an entry and of
  a screenshot's publication; another organisation; agent ownership and
  relayed crew; serving, removal and the per-entry route; a non-image file;
  parallel uploads against the 12-screenshot limit; a move to another
  project; and the separation both ways.
- `tests/sqlite-schema.test.ts` checks the ownership rule and the entry
  foreign key. `tests/api.test.ts` covers the routes, validation and
  multipart upload over HTTP.

## Tasks

- [x] Tables, checks and indexes on PostgreSQL and SQLite.
- [x] Entry and screenshot routes with activity, audit and live events.
- [x] Close the two attachment reads that could return an evidence
      screenshot.
- [x] Store, schema and HTTP tests on both engines.
- [x] OpenAPI and web API types, README, demo seed.

## SUB-139 project evidence

The Project evidence page needs the filtered project counts, the group
directory and a page of issue summaries with recent evidence in one read.
`GET /api/v1/projects/{reference}/evidence` accepts a project key or UUID
and uses the project read check. The reply contains `summary`, `groups`,
`items` and `nextCursor`. The
[Project evidence API guide](../../../README.md#project-evidence) describes
the query values, ordering and counts.

### Contract choices

- Group keys are tracker or milestone UUIDs, `none` for issues without a
  matching parent tracker or milestone, and `all` for an ungrouped request.
  Groups identify their tracker with `id`, `identifier` and `title`, or
  their milestone with `id` and `name`, following their existing API
  fields. Named groups are returned when they contain a matching issue.
  Tracker groups follow the tracker's issue number, then its identifier,
  so `EVC-9` comes before `EVC-10`.
  A tracker's total counts its direct children in the requested project,
  keeping the denominator in the same scope as the page.
- Each issue's entry count, `latestEvidenceAt` and six-entry preview use the
  same matching live entries. If `q` matches the issue, every live entry
  that matches the author filter is eligible.
- The missing-evidence count follows `state` and includes work issues
  whose live entry count is zero. Searching titles or notes or choosing an
  author kind cannot change that gap count.
- A non-archived parent may belong to another project or be an ordinary
  issue. A caller with access sees the parent, and a readable tracker can
  be a group. Unreadable and archived parents are omitted from the row and
  its tracker group.

The shared SQL calculates counts and pages in the project read snapshot.
The cursor carries the group sort key and the full database timestamp of
the newest matching entry, with the issue UUID as the tie-break. A window
query fetches the latest six matching live entries for all selected issues.
Screenshot and profile reads are batched and build the existing
`IssueEvidence` DTOs. The existing project, entry and upload indexes support
the reads.

The REST issue list and group list and MCP `subspace_list_issues` and
`subspace_group_issues` share the `hasEvidence` filter. It checks for a live entry on the issue in the
caller's organisation.

### Verification

`tests/project-evidence.test.ts` runs the same REST and MCP scenarios on
migrated SQLite and PostgreSQL databases. It covers group and summary
counts, state and author filters, literal search alone and with an author
filter, cursor ordering and precision across tracker and milestone groups,
forged cursors, tracker order by issue number, the six-entry preview, viewer and tenant scope, visible and
hidden parent links, media separation and unchanged activity. The issue
list tests exercise both Boolean values on REST and MCP and verify the
advertised MCP schema.

The evidence suite passed nine scenarios on each engine. The web
conventions passed with the regenerated declaration at 1,050,476 bytes,
within the 2 MiB limit for the generated types.

## SUB-140 MCP evidence tools

- `subspace_list_issue_evidence` lists an issue's live entries and screenshots.
- `subspace_add_issue_evidence` records an entry and can copy readable
  `UPL-…` references into screenshots. It publishes the entry and screenshots
  together with one `evidence.added` activity event.
- `subspace_update_issue_evidence` uses the entry's version to edit its text,
  add screenshots from `addUploads` and remove screenshots by
  `removeMediaIds`. The edit, its screenshot changes and their activity
  take effect together and advance the version once for any effective edit.
  An unkeyed retry with the old version returns 409. Screenshot activity
  carries the command's `relayedCrew` when supplied.
- `subspace_remove_issue_evidence` uses the entry's version to remove it
  and its screenshots.
- `subspace_list_project_evidence` returns the REST project evidence response,
  with the same filters and cursor.

Both write tools accept at most 12 upload references per request and check
all source metadata before reading blobs. The entry's 12-screenshot limit
includes pending reservations and allows slots freed in the same update.
Reservations for a new entry belong to the issue until publication attaches
them to the entry. The multipart route uses the same reservation, write and
publication steps for its single screenshot. A failed write leaves no visible
changes. A write lease sets a two-minute deadline for the PUT. An unknown
PUT outcome has a one-hour reconciliation window. Once the lease clears or
expires, the sweeper can claim an eligible row, delete its blob and
acknowledge the purge after deletion succeeds. If the lease extends past the
claim's cutoff during deletion, the row stays unpurged so a later sweep can
remove a late PUT once the extended lease expires. Discarding an unpublished
chat upload releases its client UUID so the caller can retry. Evidence
screenshots and chat-to-issue attachment copies finish after a disconnect.
Ordinary uploads can be interrupted before publication once their current
write has settled.
Screenshot replacements touch the issue once and retain each activity event.

`subspace_view_image` accepts `kind: "evidence"` and a screenshot media UUID.
Attachment tools continue to handle attachments. The MCP instructions ask an
agent to record evidence when it finishes an issue and to include screenshots
for UI changes. See the [MCP tool guide](../../../README.md#issue-and-project-evidence-tools).

### Verification

`tests/mcp-evidence-tools.test.ts` exercises both database engines. It checks
tool discovery, write and version rules, human and fleet permissions, crew
attribution, copying without changing the source upload, evidence and
attachment separation, copy failure without activity or leftover blobs,
stale screenshot-only edits, no-op edits, count and metadata checks
before blob I/O, one issue touch alongside all activity for a full screenshot
replacement, and project read parity. `tests/upload-cleanup-store.test.ts`
checks lease handling, reconciliation of late writes, retry after a failed blob
deletion and reuse of a chat UUID after a failed discard on both engines.

## Search, pagination and live-entry lookups

- Issue list and group search, Project evidence search, and decision list and
  count search now use the same case rules on each side of the comparison.
  Both engines build the search term with `sqliteComparisonKey()`, using
  the bundled PostgreSQL image's lowercase mapping. PostgreSQL folds ASCII
  with `lower()` under `COLLATE "C"` and applies `translate()` to non-ASCII
  variants of letters in the search term. SQLite uses a literal glob for
  evidence title and note fields, which have no stored comparison keys.
- Project evidence cursors check the group tuple against the requested
  grouping. A tracker label includes the issue number used to sort the group.
  Milestones have an empty label, and the `none` and `all` groups use their
  respective fixed positions and empty labels. The cursor scope uses the
  trimmed search text, preserving characters whose search meaning depends on
  the database's case conversion. A cursor from before the change with a
  search term previously altered by JavaScript case conversion needs a fresh
  first page.
- `issue_evidence_live_issue_created_idx` indexes live rows by organisation,
  issue, creation time and ID. Both engines have an `EXPLAIN` regression that
  checks the absence predicate and the Project evidence page query with 2,000
  removed entries and a small set of live entries.
- The SQLite and PostgreSQL suites check exact search with `İZMİR` and `ΟΣ`,
  literal wildcard characters, malformed cursor group tuples, MCP issue
  grouping with both `hasEvidence` values, and one-row pages across `ORD-2`
  and `ORD-11`.
- Both engines also check the newest matching timestamp and preview, and
  verify that adding a person's entry leaves agents-only pages and their
  continuations stable. Cursors issued before the ordering change may carry
  a non-matching entry's timestamp. Start from the first page when resuming
  an author- or text-filtered list across the change.

## Retrying writes

The web app includes an idempotency key with every evidence Add and
screenshot upload. The field is optional for API callers, including MCP.
In MCP, reuse the add key when copying screenshots into a new entry. An
update with `addUploads` can carry a key for the screenshot batch and
replays the entry without applying the edit again.
A repeat by the same caller returns the first result and
leaves its fields alone. The entry's key is scoped to the caller and
organisation. A screenshot's key is also scoped to its evidence entry and
appears on the uploader's own screenshot DTO, so a live read can identify
the published upload even if its response is delayed.

Both engines check keys under the evidence write lock and enforce uniqueness
with partial indexes. An in-flight screenshot replay returns a typed 409
(`upload-in-progress`). The caller can retry the same key after publication,
failure or expiry of the pending reservation. A replay of a removed entry
or screenshot returns a typed 410 (`evidence-removed`). A replay of a live
screenshot uses the original slot, including when the entry is full.

Screenshot publication and successful replays return the screenshot and the
entry's complete media collection at its current `mediaRevision`. Screenshot
removal returns the remaining collection at the next revision.

The shared store tests exercise concurrent requests, repeated and changed
payloads, different callers and entries, activity counts, media separation
and replays at the screenshot limit. HTTP tests send both kinds of keys and
check the original response and invalid-key errors.

### Screenshot revision checks

The `projectEvidenceMediaPrecondition` feature, advertised by `/api/v1/me`
and `subspace_whoami`, lets a client send `expectedMediaRevision` with a
REST or MCP entry edit. The write checks the entry's `version` first and
its `mediaRevision` second. A stale media revision returns 409 with
`currentMediaRevision` and leaves the entry and activity unchanged.

A multipart screenshot upload accepts optional decimal fields `version`
and `expectedMediaRevision`. Uploads and MCP edits that copy screenshots
check preconditions both when reserving slots and when publishing. If
another write wins during the upload, the server discards the staged
copies. A completed keyed replay still returns the saved result after that
request advances the media revision. If a multipart replay supplies
`version`, it must match.

### Follow-ups (SUB-163)

- An Add resolves and checks the requested issue before it looks for a
  replay. A key that already added an entry to another issue returns a typed
  409 (`idempotency-key-reused`) and writes nothing; the issue's UUID and its
  key replay alike.
- A keyed screenshot upload looks for the caller's replay on the entry first,
  whatever has happened to the entry since. With no replay, one fresh path
  needs a live entry the caller may change, so a retry on another author's
  removed entry gets the same typed 404 as a request without a key, not a 403.
- Every screenshot transition is one store operation that also advances
  `mediaRevision` and returns the entry with its ready screenshots: publishing
  and removing screenshots together (a single upload, an Add with screenshots,
  an MCP edit, a removal) and removing an entry, which advances the revision
  by the ready screenshots it held.
- Every way an upload ends (a failed or expired write, the cleanup and a
  removal) uses one transition in `stores/uploads/query.ts`: a published
  upload keeps its client ID and key, and a pending one releases them.
- The Add body's and the multipart upload's `idempotencyKey` are optional
  keys: omit them or send a string. OpenAPI no longer allows `null`.
