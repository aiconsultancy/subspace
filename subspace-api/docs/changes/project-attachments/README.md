# Project attachments

## Intent

A project can keep files that belong to the whole project rather than to one
issue, and the people and agents working on it can find and read them. A
person can hand a file to an agent by pasting its short reference into a chat.

## Specification

Project attachments reuse the issue attachment pipeline: the same file types,
10 MB limit, content checks against the file's name and type, storage,
download headers and text extraction for Markdown, plain text, Word, Excel and
PDF. A project's file is an upload of its own kind, `project`, owned by a
project instead of an issue. Issue routes and tools read only issue kinds, so
they never reach a project file, and project routes never reach an issue
file.

Access follows the project. Anyone who can read the project can list, read and
download its files. Uploading and deleting need Contributor access to the
project; viewers are refused with 403, a project the caller cannot read
returns 404, and an archived project refuses changes with 409. Fleet agents
have the access their fleet's initiatives give them, like any other project
write, and may delete only files they uploaded.

Each attachment has a short reference: `ATT-` followed by the 16 bytes of its
UUID in unpadded base64url, 22 characters in all. It is stable, URL-safe and
unique, and as hard to guess as the UUID. The routes and MCP tools accept the
reference or the UUID. A file is found by its ID first and then authorised by
its own project, so the reference never grants access. The MCP get, read and
delete tools need only the reference; when a project is named, by a route or
a tool, it must own the file or the file is not found.

The MCP tool `subspace_import_project_attachment` copies a project file to
an active issue in that project. It checks read access to the project file,
checks issue write access and verifies the bytes against the original size
and SHA-256. Reservation and publication both check the source is ready and
still belongs to the issue's project. The copy records the importing member
and optional relayed crew. Its issue audit entry identifies the source file.
The original file retains its uploader and deletion policy.

The list is newest first by default, with `order=oldest` to reverse it, and
`uploadedBy` filters by a user UUID or `me`. A cursor is bound to the filters
it was issued with.

The upload route and `subspace_create_project_attachment` accept files up to
10,000,000 bytes. The MCP upload request has room for base64 encoding and
JSON. The [issue upload tools](../../../README.md#issue-files-and-images-over-mcp)
also accept large requests. Other tools keep the 256,000-byte request limit.

An agent's upload through MCP that repeats the same name, type and bytes
returns the file it already added, so a retry after a lost response makes no
copy. While the first copy is still saving, the retry answers 409 and can be
tried again shortly. Uploads from the web app make a new file each time, as
issue uploads do.

Deleting is permanent: the record is marked deleted and the upload cleanup
removes the bytes. Uploads and deletions record `project.attachmentAdded` and
`project.attachmentDeleted` audit entries.

The web app shows a project's files on its overview, newest first, with the
issue file viewer, uploader and date, a Copy reference action, and Add files
and Delete according to the caller's access. Relative project attachment links
in Markdown open in the authenticated viewer.

Embedding a project attachment in a project document with `subspace-media:`
is not part of this change.

## Delivery

Both stores gain the `project` upload kind and a nullable `project_id` on
uploads, with its index, foreign key and ownership check, through the
PostgreSQL and SQLite migrations. Existing
uploads are unchanged. The MCP tools appear for every client of an updated
server.

## Verification

The API tests run on PostgreSQL and SQLite and cover the access matrix for
administrators, contributors, viewers, fleet agents, other fleets' agents and
other organisations; reads by UUID and by reference; uploader filters, order
and cursors; refused types, contents and sizes; deletion and its audit
entries; archived projects; the MCP tools, with and without a project named;
and that issue and project routes never reach each other's files. The existing issue attachment tests pass
unchanged. The web tests cover the panel for editors and viewers, adding,
copying a reference, deleting and a failed load.
