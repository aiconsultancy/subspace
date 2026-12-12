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
  A screenshot added or removed is `evidence.edited` with `addedMediaId` or
  `removedMediaId`. The audit action is the activity kind and the live event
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

- `upload_ownership` requires an evidence upload to name an issue and an
  entry, with no client ID or expiry, and every other kind to name no entry.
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
