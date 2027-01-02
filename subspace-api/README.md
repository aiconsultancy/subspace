# Subspace API

Bun serves the v1 Subspace API. Effect HttpApi and Schema define the HTTP
contract. Drizzle uses Effect's PostgreSQL and SQLite drivers for data access
and migrations. PostgreSQL remains the default.

Each organisation starts with **Delivery Plan** in its document type catalogue.
Use its catalogue ID for general documents and project approval rules. Upgrades
preserve an existing type with the same name, including retired types. The
default adds no approval requirement and leaves document revisions unchanged.

## Start the local API

From this directory, run:

```sh
docker compose up --build --wait
curl --fail http://127.0.0.1:3000/health
```

PostgreSQL and the API bind to host loopback. The API applies the committed SQL
migrations before serving requests. The two Compose volumes persist the database,
uploaded files and the development signing key. The image includes the
[web app](#the-web-app), so `http://127.0.0.1:3000/` opens it with development
sign-in.

Use `http://127.0.0.1:3000/api` as the desktop API base and select the development
identity provider. The first development sign-in to each organisation creates an
administrator and grants that user membership of the example initiative. Its
IRC endpoint defaults to `127.0.0.1:6667`. IRC accounts, channel setup and SASL
credentials belong to the IRC service, unless it signs people in through this API
as [IRC sign-in](#irc-sign-in) describes.

Mint a development bearer token with either command. Both use the same issuer,
key and membership records.

```sh
TOKEN=$(docker compose exec -T api bun run auth:dev dev@example.com local)
curl --fail -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/v1/me/initiatives
```

```sh
TOKEN=$(curl --fail --silent http://127.0.0.1:3000/api/v1/auth/dev/token \
  -H 'Content-Type: application/json' -d '{"email":"dev@example.com","organisation":"local"}' \
  | jq -er .accessToken)
```

To add fictional demo data, run `docker compose exec -T api bun run seed:demo`.
It signs in as `developer@example.com` in organisation `local` through the
development endpoint and creates the fictional Fallow Reach rehearsal with
fleets, initiatives, projects, issues, decisions and attachments. Running it
again fills in missing fixtures.
`SEED_IRC_HOST`, `SEED_IRC_PLAIN_PORT` and `SEED_IRC_TLS_PORT` set the fleets'
IRC endpoints. From the repository root, `make stack-up` also adds IRC history and
primes the local GitHub webhook with a generated key for simulated deployment
and pull request events. The rehearsal timeline uses fixed offsets from Monday
at 00:00 UTC in the seed week. The root seed sets the creation timestamps
of new issues and comments and their creation events directly in the local
database. The four synthetic issue screenshots can be
regenerated with `python3 scripts/demo/generate-art.py` using Python 3.12 and
`rsvg-convert`.

The development endpoint accepts optional `email`, `name` and `organisation`
fields and returns `{accessToken,tokenType,expiresIn}`. Both `AUTH_PROVIDERS=dev`
and `ENABLE_DEV_AUTH=true` are required. The host process defaults to a loopback
listener. Local Compose opts in and publishes to loopback. Its
`DEV_CONTAINER_LOCAL_ONLY=true` setting allows the listener to bind inside the
container. Use that setting only with loopback port publishing and a trusted
container network. The default server provider outside Compose is WorkOS.

## Run one API instance on SQLite

Use SQLite for one API process on one host. Put the database on a persistent
local filesystem, not a network share. Use PostgreSQL if multiple API
processes share a database. This option starts a new database; it does not
transfer existing records from PostgreSQL. This folder's Compose stack and
the fleet installer use PostgreSQL. The repository's root local stack uses
SQLite unless you choose PostgreSQL.

SQLite delivers live updates only for writes made by the running API
process. Host administration commands and separate database clients do
not send updates to connected clients. A client that
[resumes its stream](#resuming-an-update-stream) hears of a change that such a
command made to its access, but not of other changes.

Set `DATABASE_BACKEND=sqlite` and `SQLITE_DATABASE_PATH` to an absolute file
path. Unset `DATABASE_URL` and `DATABASE_POOL_SIZE`; SQLite refuses either
setting. Use the same backend and path when starting the API, migrating it
and running host administration commands.

For a host-run API, create the parent directory owned by the account that
runs the API, with mode `0700`. With local storage, keep the blob directory
and any local signing key in the same directory as the database for backup.
The following assumes that Bun dependencies and an identity provider are
already configured:

```sh
install -d -m 0700 "$HOME/subspace-api-data"
export DATABASE_BACKEND=sqlite
export SQLITE_DATABASE_PATH="$HOME/subspace-api-data/subspace.sqlite"
export STORAGE_DRIVER=local
export STORAGE_PATH="$HOME/subspace-api-data/blobs"
export DEV_KEY_PATH="$HOME/subspace-api-data/dev-signing-key"
unset DATABASE_URL DATABASE_POOL_SIZE
bun run db:migrate
bun run start
```

`DEV_KEY_PATH` is used only when development sign-in is enabled. Do not
enable development sign-in on a public listener. The API does not create a
missing SQLite file on startup; `db:migrate` creates it with mode `0600`.
Keep the directory private because SQLite can put `-wal` and `-shm` files
next to the database. Stop the API before applying upgrades to its file.
The API refuses to start if the file has pending or unrecognised migrations.
The migration command also refuses to change an unrecognised history.
To roll back an upgrade, restore the backup taken before the upgrade.

### Run the image with a local volume

Build the image from this directory, with the [web app](#the-web-app) from
`../subspace-web` as the named build context `web`. Supply your identity
provider and other API settings in a private `api.env` file. Leave the
database settings out of that file for this example. Local blobs and the
development signing key, if enabled, use their default paths under
`/app/.data`.

```sh
docker build --build-arg WEB=build --build-context web=../subspace-web \
  -t subspace-api-local .
docker volume create subspace-api-data
docker run -d --name subspace-api \
  --env-file api.env \
  -e DATABASE_BACKEND=sqlite \
  -e SQLITE_DATABASE_PATH=/app/.data/subspace.sqlite \
  --mount type=volume,source=subspace-api-data,target=/app/.data \
  -p 127.0.0.1:3000:3000 subspace-api-local
```

The image applies SQLite migrations before serving traffic. When Docker
reports the container healthy, check `http://127.0.0.1:3000/health`. Reuse
the volume when replacing the container. Run the image's host commands
with the same volume and environment. Commands that require root must
still run as root; keep the data directory owned by the API's runtime account.

### Back up and restore a stopped instance

Stop the API and any host commands that can write to its database or blob
directory. Back up the whole data directory, not just the SQLite file. This
includes local blobs, any local signing key and any remaining SQLite sidecar
files. Store the archive and any separately mounted keys or configuration
in access-controlled storage. The archive contains private data.

For the named volume above, create a new archive in a private directory:

```sh
docker stop subspace-api
umask 077
docker run --rm --network none --user 0 --entrypoint tar \
  --mount type=volume,source=subspace-api-data,target=/app/.data,readonly \
  subspace-api-local -C /app/.data -cpf - . > subspace-api-backup.tar
```

Restore into a new, empty volume. Do not extract over the existing data.
Restore file ownership and modes as well as contents:

```sh
docker volume create subspace-api-restored
docker run --rm -i --network none --user 0 --entrypoint tar \
  --mount type=volume,source=subspace-api-restored,target=/app/.data \
  subspace-api-local -C /app/.data --numeric-owner -xpf - < subspace-api-backup.tar
```

Before anything serves the restored database, retire any service identities
it brings back: a backup taken while they were enabled restores them active,
with their keys (see [Enabling service identities, and rolling
back](#enabling-service-identities-and-rolling-back)). Run the switch
command on the restored volume, with the same settings, and check that
`status` then reports `"enabled": false, "active": 0, "activeKeys": 0`, or
`"available": false` for a backup from before service identities:

```sh
for command in disable status; do
  docker run --rm --network none --env-file api.env \
    -e DATABASE_BACKEND=sqlite \
    -e SQLITE_DATABASE_PATH=/app/.data/subspace.sqlite \
    --mount type=volume,source=subspace-api-restored,target=/app/.data \
    --entrypoint bun subspace-api-local run service-identities "$command"
done
```

Then start a replacement container with `subspace-api-restored`, the same
absolute database path and the original API settings. Check `/health`,
then sign in and read an existing issue and attachment. Keep the original
volume until those checks pass.

## Project detail

`GET /api/v1/projects/{reference}` and `subspace_get_project` take a project
key or UUID. The detail response includes the following fields.

- `openIssueCounts` counts unarchived issues, including trackers, by workflow
  state type. It always includes `triage`, `backlog`, `unstarted` and `started`,
  with zero for empty groups.
- `repositories` contains the same ordered items as the project repositories
  endpoint, including each repository’s effective fleet checkout setting.
- `latestUpdateId` and `latestUpdateAt` identify the first item in the project
  updates list and its creation time. Both are null before the first update.

The project list and write responses keep their summary format.

## Default project tracker

Creating a project also creates its **General updates** tracker in Backlog.
It uses the first issue number in the project. Find it with
`GET /api/v1/issues?project=KEY&type=tracker&q=General%20updates`. File new one-off
issues without a dedicated tracker as children by setting their `parentId` to
the tracker's ID or issue key. Keep its title so agents can find it. Its state follows
its children, so completing all the children can close the tracker until new work is filed.

## Recording work on behalf of crew

A captain or rear admiral can send `"relayedCrew": {"name": "Tern", "model": "example-model"}`
with a supported REST or MCP write. The officer stays the authenticated
actor. The name and model describe the contributor and give no permissions.
Omit the field for the officer's own work. Human callers and crew accounts
cannot relay someone else's work.

- To-dos retain the original `relayedCrew` and the latest
  `updatedRelayedCrew`. A direct edit clears the latest attribution only.
- Issue images, issue files and project attachments keep the uploader's
  attribution. Send both `relayedCrewName` and `relayedCrewModel` as form
  fields for multipart uploads. Use the object for MCP and JSON writes.
- Audit entries record the contributor for eligible changes to saved views,
  subscriptions, bulk inbox reads, milestones, project updates, cycle
  assignments and initiatives. Relayed initiative edits use the owner-change
  event when ownership changes and a separate update event otherwise.
  Direct edits retain their previous audit behaviour. Human-only operations
  remain human-only.

Run `bun run db:migrate` before starting the API. Existing uploads and
to-dos keep their original owners without inferring any crew names.

## Issue order

`GET /api/v1/issues?order=manual` uses each issue's `projectRank`. Add
`parent=APP-7` or a parent UUID to use `subIssueRank` among its children.
The two orders are independent. With `parent=none`, top-level issues keep
their project order. The issue UUID breaks ties across projects.

On create or PATCH, use `projectPosition` for the project list and
`subIssuePosition` for a child within its parent. Each accepts exactly one
of `{"at":"first"}`, `{"at":"last"}`, `{"before":"APP-8"}` or
`{"after":"APP-8"}`. A neighbour must be a different, visible issue in
the same list. Its UUID also works. Include the current issue `version` on
PATCH. For example, to move a child to the top of another parent's list
while keeping its project position, send the following body.

```json
{ "version": 3, "parentId": "APP-7", "subIssuePosition": { "at": "first" } }
```

New issues and issues joining another list go last unless positioned.
Detaching a child clears its sibling rank. Sibling moves require write
access to the parent as well as the child. If a 409 reports a stale version,
read the issue again. If it reports the list's position limit, stop retrying.
The server can renumber ranks when space runs out between neighbours.
Use issue keys or IDs for moves.

`order=priority` places urgent work first and unprioritised work last.
Within each priority, the earliest due date comes first, followed by
undated work. Older issues win remaining ties, then the UUID.

Apply `bun run db:migrate` before starting the new API. The migration
preserves the previous issue-number order. Restart manual and priority
pages from the beginning after upgrading. On later pages, keep the same
filters. Manual pagination follows the last issue's current rank while it
still matches and uses the saved rank if the issue leaves the list.

## Planning and activity reads

Use the same filters and sort on each page. The matching MCP list tools
accept the same new filters.

- `GET /api/v1/issue-cycles` accepts a positive `number` and
  `state=current|upcoming|closed` (`finished` also means closed). Without a
  state, cycles keep start-date order. Upcoming cycles use ascending
  numbers and the other states use descending numbers. Every page includes
  `total`, the number of cycles you can read that match the filters before
  applying the cursor or limit. The `subspace_list_cycles` tool returns the
  same total.
- For project milestones, `sort=order` keeps manual order. Use `sort=date`
  for ascending dates with undated work last. Supply `from` and `through`
  together as inclusive calendar dates in `YYYY-MM-DD` form. Totals and
  the next milestone still describe the whole project.
- Use `kind` on issue activity for an exact event such as `issue.created`.
  On issue relations, choose `blocks`, `blockedBy`, `relatedTo`,
  `duplicateOf` or `duplicatedBy` from the requested issue's perspective.
  Set `includeArchived=false` to omit archived targets.
- Use `q` on `/api/v1/labels` for a literal name search and on
  `/api/v1/users` for display name or email. Searches ignore case and
  respect existing visibility. Labels default to active. An explicit
  `state=active` or `state=archived` takes precedence over `includeArchived`.

`GET /api/v1/projects/{project}/milestones` includes the project-wide
`totalCount` and `doneCount` on each page, plus `today` and `timeZone` (UTC).
Progress counts `canceled` and `duplicate` separately from work remaining.

`GET /api/v1/users?kind=human` and `?kind=agent` filter the visible directory
before pagination. Continue with the same project, kind and decision-assignee
filters. Restart at the first page if a cursor from an earlier version is refused.
The initiative access roster contains humans only.

With `peopleByProjects` in `/me.features`, repeat `projectKeys` (up to 100) to
list, once each, everyone who can read any of those projects. A project you
cannot see adds nobody. Do not combine it with `project`.

An initiative owner or organisation administrator can use
`GET /api/v1/users?reviewInitiative=<uuid>` to find active people who can
edit documents in that initiative, including through inherited access. Use
the same initiative on subsequent pages. This search accepts `q` and
`kind=human` and runs separately from project, assignee and roster filters.

Issue activity pages include summaries for recorded actor, mention, issue,
label, project and decision references, filtered to the reader's access.
Issue creation and edits record the issue links and labels supplied by the
write. Activity separates added targets (`relatedIssueIds`) from targets
in removal requests (`removedIssueIds`). Clearing a duplicate without naming
a target records no issue ID. Earlier entries retain historical references.

Stale document edits return 409 with `currentRevision` and the existing
`currentVersion` alias. An archived document returns a 409 refusal.

## Global search

`GET /api/v1/search?q=<text>` searches the issues, decisions, projects and documents the
caller can list. `q` takes 1 to 200 characters after trimming. The optional
`types` parameter is a comma-separated selection of `issues`, `decisions`,
`projects` and `documents`. The per-type `limit` defaults to 6 and accepts 1 to 20.

A project key or UUID in `project` narrows issues, decisions and documents. An
unknown or inaccessible project gives empty results in those groups. Each group
contains `items` and `hasMore`, including groups left out of `types`.

- Issues match exact keys, former keys, UUIDs, titles and summaries. Exact
  matches lead, followed by most recent activity. Archived issues and issues
  in archived projects are excluded.
- Decisions match exact keys, key prefixes, titles and tags in any status.
  Exact matches lead, followed by newest first.
- Projects match keys and names. Exact keys lead, followed by name. Archived
  projects are excluded.
- Documents match the title or text of the current published revision, with
  title matches first and then most recent saves. The group excludes archived
  documents and documents authored on issues. With `project`, a document must
  have its home in that project or be linked to it. Each hit has an `id`,
  `title` and `snippet`, which is null when only the title matches. See
  [document list search](#documents-of-projects-and-initiatives) for the
  snippet format.

Issue and decision hits contain an ID, identifier, title and project key.
Issue hits include `type`, `stateName` and `stateType`. Decision hits include
`status`, `decidedOn` (YYYY-MM-DD) and [`answeredAt`](#decisions). Project hits
contain an ID, key, name and archive flag.

## Issue attachments and recent project documents

Projects can set `requireFrontendDesignApproval` and
`requiredHumanApprovalTypes` when creating or updating a project. The latter
accepts `spec`, `requirements`, `general` and active organisation document
type IDs. A custom type is assigned to an issue document on creation with
`documentTypeId` and `type: "general"`. Type IDs remain stable across a
rename or retirement. A project can also save its model `reviewRequirements`
in the same write as its details. Use the current project version on updates.

Project updates can include `humanApprovalApprovers`, a map from enabled
approval type keys to Subspace user UUIDs, for example
`{"design":"<user UUID>"}`. An absent key means any eligible human can
respond. Supplying the map replaces it, so `{}` selects any eligible human
for every rule. Omitting the map preserves selections for rules that stay
enabled. Disabling a rule clears its selection. The project needs its current
version, and moving it to another initiative requires clearing or replacing
its named selections.

Use `humanApprovalRules` for several named people. Project responses list the
supported modes in `humanApprovalRuleModes`. A client can check this list
before it offers a new rule that requires everyone to approve.

```json
{
  "requiredHumanApprovalTypes": ["design"],
  "humanApprovalApprovers": {},
  "humanApprovalRules": {
    "design": {
      "mode": "all",
      "approvers": ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]
    }
  }
}
```

Include the current project version and name when saving. An `any` rule needs
one of the selected people. An `all` rule needs each selected person to
approve the same revision. Each rule accepts one to 20 distinct reviewer IDs.
Use one named-approval setting per type. Omit the group map on edits to retain
the rules. To disable a type with a group, remove its rule in the same edit.
Send an empty map to clear all groups. The `design` type in
`requiredHumanApprovalTypes` applies to all Design documents, including on
trackers. The existing frontend Design switch still controls the legacy
frontend gate. When that switch is on, a design group can review frontend designs
without requiring Design documents on every issue.

Decision details expose `approvalProgress` with `mode`, `approvers`,
`approvedBy` and `ruleVersion`. Send the current decision version and
`approvalRuleVersion` to `PUT /api/v1/decisions/{reference}/status`. Clients
that omit the rule version are checked against the current rule. A partial
`all` vote keeps the decision proposed. Use Request changes to send feedback
and close the approval for that revision. If a selected reviewer in an
`all` group loses access, update the group before voting. Changing the
rule or moving the project starts a new round for pending decisions. An
answer using the previous rule version returns 409. Earlier votes remain
in decision history.

`GET /api/v1/projects/{reference}/human-approval-candidates` lists for the human project lead or an organisation admin the
initiative's eligible humans. A standalone project can choose active humans
with access to contribute to the project. In scoped mode that means organisation
administrators. The candidate list for an initiative can include owners, members
and stakeholders linked to active Subspace accounts. An initiative owner or administrator can set or clear a stakeholder's
`userId` through the stakeholder API. This link does not grant initiative
access. A named approver must still be eligible when they respond. This applies
to approving and requesting changes in Decisions. A named design approver answers
all typed design approvals in the project. Previously recorded decisions
retain their outcomes.

Pending document approvals expose `requiredApprovers` to callers who can read
the approval's source. A single named reviewer also appears in `requiredApprover`.
For a group, read `approvalProgress` on the decision list or detail to identify
the mode and previous votes. Route the exact revision to the people still
eligible to vote. Read the
initiative's members and stakeholders to identify eligible reviewers.

An agent publishing an in-scope document revision automatically opens a
linked Decision. A human accepts the exact revision with `approve-design`
or `approve-document`, or chooses `request-changes` with revision notes.
`GET /api/v1/issues/{reference}/human-approval-status` returns the current
revision's status and decision reference. The issue's detail includes the same
information as `humanApproval` when a requirement applies. An earlier
approval cannot satisfy a new revision. Approval permits starting or handing
off work and leaves the issue's status as it was.

For one published issue document, use
`GET /api/v1/documents/{reference}/revisions/{number}/human-approval-status`.
It compares that revision's visible decisions with the current project rule.
See [revision status and history](docs/decision-collaboration.md#current-approval-status-for-a-document-revision)
for how to distinguish a missing decision, an outdated approval and a type
that needs no approval.

Use `![Screenshot](subspace-media:<uuid>)` for an issue image in Markdown and
`[File](subspace-media:<uuid>)` to link an issue file or image. Save the lowercase attachment UUID
returned by the upload. Updated servers include the full tag as
`markdownReference` in the upload response. The tag is independent of the API
hostname and the file download URL. Clients resolve it using their backend's
authenticated
attachment API. A reference does not grant access to the issue or the file.

The Subspace API also accepts existing `nett-media:` references and relative
issue media URLs. References can be updated in place on the same deployment.
When moving to a different database, the attachment records and their bytes
must be available on the destination for those references to resolve.

Standalone issue attachments are listed at `GET /api/v1/issues/{reference}/attachments`.
Their `removal` field is `available`, `linked` or `archived`.
`POST /api/v1/issues/attachments/{id}/remove` removes an eligible file from the
active list and makes its download unavailable. The API retains its bytes
and identifier. Use `GET /api/v1/issues/{reference}/attachments/removed` to
list removed files, and `POST /api/v1/issues/{reference}/attachments/{id}/restore`
to restore one to the same issue. Restore returns whether it changed the file.
Use `DELETE /api/v1/issues/attachments/{id}` for permanent cleanup, such as
discarding an unposted comment attachment.

### Issue files and images over MCP

Use an issue key, an earlier key for the same issue or its UUID as `issue`.
`subspace_list_attachments` returns the issue's active files and images
together by default. Pass `kind: "file"` for files with removal status,
`"image"` for images with uploader details or `"removed"` for recoverable
files. Continue with `nextCursor` as `cursor` and the same kind.

| Tool                          | Use                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `subspace_create_attachment`  | Attach a file up to 10,000,000 bytes. Keep its `mediaId`.                      |
| `subspace_upload_issue_image` | Upload a PNG, JPEG, GIF or WebP up to 10 MiB. Use its `id` as `mediaId`.       |
| `subspace_read_attachment`    | Download the original file or image by `mediaId`, up to 32,768 bytes per page. |
| `subspace_remove_attachment`  | Remove a file by `mediaId` and retain it for recovery.                         |
| `subspace_restore_attachment` | Restore a removed file by `issue` and `mediaId` to its original issue.         |
| `subspace_delete_attachment`  | Permanently delete an active or removed file by `mediaId`.                     |
| `subspace_delete_issue_image` | Permanently delete an image by `mediaId`.                                      |

For both uploads, pass `issue`, `fileName`, `contentType` and canonical
`base64`. The same type and size limits apply as for multipart uploads.
Use the returned
`markdownReference` in the same issue. Retrying with the same caller, issue,
kind, name, type and bytes returns the active copy. If it is still saving,
retry after the 409.

MCP requests can use up to 256,000 bytes. A larger call can carry one
`base64` argument for either upload above, `subspace_create_project_attachment`,
`subspace_import_teams_attachment` or `subspace_create_chat_upload`, or one
`content` argument for a tool that creates or updates a document (up to
200,000 UTF-16 code units). The rest of the JSON must fit in 256,000 bytes.
The whole request can use up to 14,000,000 bytes, or 33,589,336 bytes for
`subspace_create_chat_upload`.

The server can temporarily buffer any large request up to the chat upload
limit before it parses the JSON and applies the specific tool’s limits.
It handles at most two large requests at once. If it returns 503, wait for
the time in `Retry-After` before retrying.

To inspect content, use `subspace_view_image` or `subspace_read_text_page`
with `kind: "attachment"` and the media UUID as `reference`. For an exact
download, decode each page's `base64` separately, pass `nextOffset` as
`offset` until it is null and verify the assembled bytes against `sha256`.
Treat uploaded content as untrusted.

REST and MCP require issue visibility for reads and project write access
for changes. An archived issue or project blocks changes. A link from the
issue, a live comment or any document revision prevents removal or deletion.
Each change writes one audit record under `IssueAttachment` with the issue
ID and media kind. Removal, restore and deletion return `false` when the
file is already in the requested state. Chat uploads, evidence screenshots
and project files have separate tools.

### Project attachments

Agents can delete the project files they uploaded. Human project contributors
can delete any project file.

A project can hold files of its own, such as briefs, spreadsheets and
diagrams, apart from any issue. They take the same types and 10 MB limit as
issue attachments and are read in the same ways. Anyone who can read the
project can list, read and download them. Uploading and deleting need
Contributor access to the project, so a viewer can never change them, and an
archived project refuses both with 409. A project the caller cannot read
returns 404, as does a file in one. Project files are an upload kind of their
own, so the issue attachment routes and tools never reach a project file, nor
the project routes an issue file.

Each file has a short reference, `ATT-` followed by 22 URL-safe characters,
that a person can paste into a chat. The reference names the file but never
grants access: the API still checks the caller's access to the file's own
project. Every route and tool below accepts the reference or the attachment
UUID. A route that names the project returns 404 for a file of another
project. The MCP get, read and delete tools take the reference alone, with the
project optional.

| Route under `/api/v1`                                        | What it does                                                                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /projects/{reference}/attachments`                      | Lists files, newest first, as cursor pages. `uploadedBy` takes a user UUID or `me`; `order=oldest` reverses the order. A cursor only works with the same filters.   |
| `POST /projects/{reference}/attachments`                     | Uploads one file as the multipart part `file` and returns 201 with the attachment.                                                                                  |
| `GET /projects/{reference}/attachments/{attachment}`         | Returns one attachment: reference, file name, content type, size, SHA-256, uploader and download URL.                                                               |
| `GET /projects/{reference}/attachments/{attachment}/content` | Downloads the original bytes as an attachment, with `nosniff`.                                                                                                      |
| `DELETE /projects/{reference}/attachments/{attachment}`      | Deletes the file for good and returns `true`, or `false` when it was already deleted. The upload cleanup removes its bytes. It records `project.attachmentDeleted`. |

Each upload records `project.attachmentAdded` in the audit log. MCP clients use
`subspace_list_project_attachments`, `subspace_get_project_attachment`,
`subspace_read_project_attachment` (a page of extracted text, or the image
itself), `subspace_create_project_attachment` (base64 content of a file of at most
10,000,000 bytes, with the same limit for files uploaded
through the route above; a retry of the same file by the same caller returns
the file already added) and
`subspace_delete_project_attachment`. See the
[project attachments change record](docs/changes/project-attachments/README.md).

Use `subspace_import_project_attachment` with `issue` and `attachment` (the
`ATT-…` reference or file UUID) to copy a project file onto an issue in the
same project. The caller needs Contributor access. The project and issue must
both be active. The tool returns the issue file's `mediaId` and
`markdownReference`. The two files can then be removed independently.
Retrying as the same caller with the same crew attribution reuses the ready
copy. A copy still being saved returns 409.

The project document routes below stay for installed desktop versions. New
clients use [the document routes](#documents-of-projects-and-initiatives),
which work on the same documents.

Use `q` on `GET /api/v1/projects/{project}/documents` or its `/candidates`
list to find a literal phrase in the current title. Keep the same search
when following a cursor. Start again without a cursor if the search changes.

`GET /api/v1/projects/{project}/documents/recent` returns the ten documents
linked to the project with the newest current revisions. Each summary includes
`lastEditedAt`, the timestamp of that revision. Adding a reference to a
project leaves the document's edit date intact.

To browse a linked project document’s history, use
`GET /api/v1/projects/{project}/documents/{documentId}/revisions`. The response
lists published revisions newest first, without their Markdown. Pass `limit`
and then `cursor` to page through the same project's linked document.

Append `/{number}` to read one published revision's title and Markdown.
`revisionNumber` identifies that snapshot. The document type, archive state,
`version` and `latestRevisionNumber` describe the document now. Both reads
include the revision timestamp and `authorUserId`. New revisions record the
publishing member. The creator is known for revision one of older documents.
Other historical revisions without a recorded author return `null`. The original
document URL reads the latest content. Removing the project link removes access
through these URLs.

### Private document drafts

Each editor has one private draft per document. Open the same draft from any
linked project where you can edit it. Use this base path with the project key or
UUID, the kind `issue` or `project`, and the document UUID.

```text
/api/v1/projects/{project}/document-drafts/{kind}/{documentId}
```

| Method | Path       | Action                                                                                         |
| ------ | ---------- | ---------------------------------------------------------------------------------------------- |
| `GET`  | Base path  | Read `latestRevision` and your `draft`, which is `null` until you save.                        |
| `PUT`  | Base path  | Save `baseRevision`, `title` and `content`. Include the current `token` when updating a draft. |
| `POST` | `/publish` | Send `{token}` to publish a changed title or body and clear the draft in one transaction.      |
| `POST` | `/discard` | Send `{token}` to clear the draft.                                                             |

When publishing a project document, include its current `version` as
`documentVersion` alongside the token. This optional check catches a move to
another home even when the published revision is unchanged. A mismatch
returns 409 and keeps the private draft. Review the new home before retrying.

A save returns the new draft token. The first save uses the current published
revision as its base. Later saves keep the draft's original base. Competing
edits with an older token and publication against an older base return 409.
Keep any local edits and reload the current document and draft before retrying.
To restore an older snapshot, copy its title and content into a new draft based
on the current revision, then publish. Publishing an unchanged draft clears it
without adding a revision.

Draft content can be empty. Drafts and published documents accept up to
200,000 UTF-16 code units, the same count as JavaScript string length.
A character outside the Basic Multilingual Plane counts as two units.
Saving trims the title. In a scoped organisation, a project document is visible
to readers of its home project or initiative. New documents take the creating
project as their home. A document without a home is visible to administrators
and to people who can read every recorded source project, if it has any.
Project links grant no access of their own.

Drafts require a current link and edit access on the active project used to
open the document. They also require edit access at the document's home, or
on every recorded source project if it has no home. A legacy document with no
known source cannot be edited.
An issue document needs an active issue in the host project and follows the
existing issue document edit permissions. Archived documents cannot be edited.
Drafts are hidden when the author loses edit access. They have no automatic
expiry. Issue publication uses the existing media, activity and approval rules. Earlier
published revisions and their evidence remain available through their existing
routes.

Run `bun run db:migrate` before starting the updated API. The migration assigns a
home to existing documents with exactly one source project in their organisation
and adds a stable UUID to each project revision. It fills in a missing first
revision author from the document's creator. Later revisions keep their recorded
attribution, including absent authors.

## Documents of projects and initiatives

A document has one home, a project or an initiative, which decides who can read
and change it. Projects and issues can link to it. `GET /api/v1/me` lists
`documents` in `features` when these routes are served, and `documentHomes`
when documents have a `home`. `documentIssueLinks` enables issue reference targets.
`documentComments` enables [comments and following](#document-comments-and-following).

| Route under `/api/v1`                                     | What it does                                                                                                                 |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /documents`                                          | Lists the documents you can read, newest save first.                                                                         |
| `POST /documents`                                         | Creates a document from `title`, `content`, an optional `documentTypeId`, and a `home`, `parentId` or `referenceContext`.    |
| `GET /documents/{id}`                                     | Reads a document with its Markdown.                                                                                          |
| `PUT /documents/{id}`                                     | Replaces `title` and `content`. Send the `version` you read. A missing `documentTypeId` keeps the type and `null` clears it. |
| `POST /documents/{id}/archive`, `/unarchive`              | Archives or unarchives. Takes no body, and repeating it changes nothing.                                                     |
| `GET /documents/{id}/revisions`                           | Lists revisions, newest first.                                                                                               |
| `GET /documents/{id}/revisions/{revisionId}`              | Reads one revision by its UUID or its number.                                                                                |
| `POST /documents/{id}/revisions/{revisionId}/restore`     | Copies an earlier title and text into a new revision. Send `version`.                                                        |
| `PUT /documents/{id}/home`                                | Moves a document. Send `home` and `version`.                                                                                 |
| `PUT /documents/{id}/parent`                              | Moves or reorders a page within its home. Send `version` and `parentId` (a UUID or `null`).                                  |
| `GET /documents/{id}/references`                          | Lists the projects and issues that link to a document and that you can open.                                                 |
| `GET /document-references/{kind}/{target}`                | Lists linked documents, with the target's `version` and `canChangeReferences`. `query` searches titles.                      |
| `GET /document-references/{kind}/{target}/candidates`     | Lists active documents to link. `group` is `available` or `attached`. Needs the right to change the target's links.          |
| `POST /document-references/{kind}/{target}/add`           | Links 1 to 50 `documentIds`. Send the target's `version`. `/remove` unlinks them.                                            |
| `GET`, `POST /document-types`, `PUT /document-types/{id}` | Lists, creates and edits document types. Writing needs an organisation admin.                                                |

Use `q` on `GET /documents` to search titles and the current published text.
Each row has a `snippet` with the first match in the text, about 60 characters
before it and 100 after it. The excerpt keeps the original Markdown marks,
collapses whitespace to single spaces and marks cut ends with an ellipsis
(`…`). The field is null without a query or when only the title matches. The
MCP tool `subspace_list_documents` returns it too.
`q` searches the same way on the lists of linked documents and of documents to
link, without a `snippet`. There it wins over `query`.

`home` is `{"kind": "project", "projectId": "…"}` or
`{"kind": "initiative", "initiativeId": "…"}`. `referenceContext` is
`{"target": {"kind": "project", "id": "…"}, "version": 7}` with the project's
version: it links the new document to that project, which also becomes the home
when neither `home` nor `parentId` is given. For `"kind": "issue"`, use the
issue's UUID and version, and supply the home directly or through `parentId`.
You need creation rights in the home and the right to edit the issue. Creating a document in a project, or moving it there,
also links it. That link can be removed later without changing the home. A move
keeps the existing links and gives the document the new home's readers.

With `documentNesting` in `/me.features`, list rows and documents include
`parentId` (null at the top) and `childCount` (active children). A document also
includes its ancestor `path`, from the top, with each ancestor's `id` and
`title`. Use `parentId=none` for top-level pages or a parent's UUID for its
children, with `sort=position` for sibling order. The default list stays flat.

On create, `parentId` supplies the home when `home` is omitted. On a parent
change, send an optional `position` with `before` or `after` a sibling UUID,
or `at` set to `first` or `last`. A new page or a page entering a sibling list
goes last by default. Changing the parent needs the same access as a save.
Pages can nest up to five levels and must share a project or initiative home.
Legacy pages without a home stay at the top and cannot take children.

Changing the home moves the whole subtree, including archived pages, and
makes the moved page top-level. Archiving a page with active children needs
`children=archive` to archive its subtree, or `children=moveUp` to put the
children in its place in order. Without a choice it returns 409. Unarchiving
restores just that page, under its parent if active or at the top otherwise.

With `documentTemplates` in `/me.features`, `GET /document-templates` lists
the templates you can read. Send `homeKind` and `homeId` to see the templates
for a new document in that project or initiative. Organisation templates
apply to both homes. Project templates apply only to their own project.
The list is paged by title, and `includeArchived=true` includes archived
templates you can manage. Rows and individual responses include `updatedAt`,
the UTC time of the last change to the template. A row leaves out the text
and says whether you can manage the template.

Read one with `GET /document-templates/{id}`. To create one, send `title`,
`content`, an optional `documentTypeId` and `home` to `POST /document-templates`.
Use `{"kind":"organisation"}` or `{"kind":"project","projectId":"…"}` for the
home. `PUT /document-templates/{id}` replaces the title and content and needs
the current `version`. Leave out the type to keep it or send null to clear
it. `POST /document-templates/{id}/archive` and `/unarchive` take no body
and can be repeated. Organisation admins manage organisation templates.
Human project leads and organisation admins can manage templates for an
active project they can edit.

Send `templateId` to `POST /documents` to copy a template's content and type
when those fields are omitted. Send the new document's title as usual.
Explicit content and type, including null, override the defaults. The
template must be active and apply to the resolved home, including when
the home comes from a parent page. A retired type cannot be newly
assigned. The copy has its own revisions and template changes never
affect it. MCP has `subspace_list_document_templates` and accepts
`templateId` in `subspace_create_project_document`.

With `documentFavourites` in `/me.features`, `GET /me/document-favourites`
returns a paged list in your order, using the same rows as `GET /documents`.
`PUT /me/document-favourites/{documentId}` adds a document at the end or
keeps it in place if already present. To place it explicitly, send
`position` with `before` or `after` a favourite's UUID, or `at` set to
`first` or `last`. `DELETE` on the same path removes it. Both writes return
204 and can be repeated. Archived documents stay in the list. A document
you lose access to is hidden and returns to its place if you regain access.

Reference targets are `project` and `issue`. The path accepts either the
target's key or its UUID and returns its UUID. Changing issue links requires
issue edit access and read access to each document. Linking does not grant
access to a document. A changed batch raises the target version once. An
unchanged batch keeps it.

`GET /documents` takes `q` (literal text in the current title or content),
`updatedBy`, `includeArchived`, `sort` (`updatedAt`, `title` or `position`), `direction`,
and `homeKind` with `homeId`. `totalCount` counts every match. Each row's
`usedIn` holds the first three visible backlinks, ordered by target kind and ID,
and its `nextCursor` continues on `GET /documents/{id}/references`. Linked
documents and candidates take `sort` and `direction` too. A cursor works only
with the filters and sort it came from.

| Action                           | Who may do it                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Save, restore                    | A contributor to the home. Without a home, a contributor to every source project.                                   |
| Create, archive, unarchive, move | The project's lead or the initiative's owner, or an organisation admin. Without a home, an organisation admin only. |
| Change a project's links         | The project's lead or an organisation admin, for documents they can read.                                           |
| Change an issue's links          | Anyone who can edit the issue, for documents they can read.                                                         |

A move needs the right in both homes. While a home is archived, changes to its
documents answer 409 and reading still works. With scoped initiative access, an
archived initiative also stops changes to the documents and links of its
projects. A link belongs to its project or issue, not to the document's home. It
can change while that project, or the issue and its project, is not archived. An
archived document can only be unarchived, moved or unlinked.
[Private drafts](#private-document-drafts) need a project that links to the
document, so save a document that only an initiative holds directly.

A save answers with `outcome`: `created`, `updated` or `unchanged`. `version`
rises with every change. `revisionNumber`, `lastSavedAt` and `lastSavedBy` change
only with the title or content. Line endings are stored as LF. A stale `version`
returns 409 with `currentVersion`. A 400 names the field in `errors` where it
can. A document that you can't read answers 404, as a missing one does.

`/documents/{reference}` also serves issue documents, by key or UUID, with their
own fields and requests. Only an issue document has a `reference` field. Their
revisions are addressed by number. New clients should use the routes in
[Issue documents](#issue-documents).

Agents reach the same documents through the
[MCP document tools](#project-and-issue-documents-over-mcp).

### Review before publication

When `/api/v1/me` lists `documentReviews`, a home manager can require review
for changes to titles and text. This starts off. New documents always publish
revision 1 immediately. Issue approval rules are independent.

1. Read `GET /api/v1/document-review-policies/{homeKind}/{homeId}` with
   `project` or `initiative` and the home's UUID. To change it, PUT the
   current `version` and a `mode` of `off`, `home-managers` or `named`.
   For `named`, include `reviewerIds` with the UUIDs of people who can edit
   documents there. Changing the policy retires pending requests and drafts.
2. Contributors can read `GET /api/v1/documents/{id}/review-requests`.
   To share work, POST to `/api/v1/documents/{id}/drafts` with the published
   document's `version`, the latest visible `draftNumber` (0 if none), and
   `title` and `content`. To propose a restore, send `restoreFromRevisionId`
   in place of the title and content. Saving a new draft replaces the open
   request. Personal drafts remain private. Sharing a draft follows the
   document unless you opted out. The published revision credits the author
   of the draft, and the notification names the person who approved it.
3. POST the new `draftNumber` to `/api/v1/documents/{id}/review-requests`.
   A reviewer other than the author or requester sends the same number
   and a `decision` to `/api/v1/documents/{id}/review-requests/verdicts`.
   Use `request-changes` with `feedback` and an optional `passage` containing
   a `quote` and enough text `before` and `after` to identify it in the draft.
   Use `approve` to publish that exact draft as the next revision.

The published revision stays available to readers throughout. The service
rechecks the current home, access, policy and document version at decision
time. On a conflict, read the document and review again before resubmitting.

### Markdown import and export

The `documentTransfer` feature adds `POST /api/v1/documents/imports` and
`GET /api/v1/documents/{id}/export`, plus `subspace_import_documents`
and `subspace_export_document` over MCP. See the [transfer guide](docs/document-transfer.md)
for importing a repository, resolving relative links and retrying an import.

### Document comments and following

People and agents can discuss a project or initiative document, or a passage in
it. These routes answer 404 for an issue document.

| Route under `/api/v1/documents/{id}`   | What it does                                                                                  |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /comments`                        | Lists root comments, oldest first, each with its `replyCount`. Takes `limit` and `cursor`.    |
| `POST /comments`                       | Comments with a Markdown `body` and an optional `passage`, or replies with `parentCommentId`. |
| `GET /comments/{commentId}`            | Reads one comment.                                                                            |
| `GET /comments/{commentId}/replies`    | Lists the replies to a root comment, oldest first.                                            |
| `PUT /comments/{commentId}`            | Edits your own comment. Send `body`.                                                          |
| `POST /comments/{commentId}/delete`    | Deletes a comment. Its replies stay, and the comment keeps its place with an empty `body`.    |
| `PUT /comments/{commentId}/resolution` | Resolves or reopens the thread of a root comment. Send `resolved`.                            |
| `PUT /subscription`                    | Follows or unfollows the document. Send `subscribed`. The document's `subscription` shows it. |

Everyone who can read a document can read its comments and follow it. Commenting
and resolving need contributor access to the home. Only the author can edit a
comment. A person with that access can also delete other people's comments, and
an agent only its own. While the document or its home is archived, comments can
be read but not changed. Edit, delete and resolve take the comment's `version`:
a stale one returns 409 with `currentVersion`, and without one the last write wins.

A `passage` ties a comment to text. Send the `revisionNumber`, the exact Markdown
as `quote` (at most 10,000 UTF-16 code units), and the text just `before` and `after`
it (at most 200 UTF-16 code units each) when the quote alone is not unique. The
API answers 404 for a revision that does not exist, and 400 unless they name one
place in it. The comment then keeps the quote and up to 200 characters on each
side, with LF line endings. Replies have no passage. Nothing changes a passage
later, so to show it in the current text, first replace CRLF and CR in the
content with LF, as older documents can still hold them. Then:

1. Search the content for `before + quote + after`. In the passage's own
   revision this always finds one place.
2. Otherwise search for `quote` alone, and use it if it occurs once.
3. Otherwise the passage is gone. Show the comment with its quote.

Creating, saving, restoring or commenting on a document follows it, unless you
chose to unfollow. Followers get a
[notification](docs/notifications.md) for each comment, reply and new revision
that someone else makes. A comment that mentions people in
`@[Alex](member:<uuid>)` form notifies them whether or not they follow the
document, if they can read it. Every update stream sends `documentChanged`
with `documentId`, `commentId`, `action` and `actorType` to callers who can read
the document, whichever projects the stream names. Reload the comments for
`comment.created`, `comment.edited`, `comment.deleted` and `comment.resolved`,
and the document for `revision.created`, where `commentId` is null.

## Issue documents

An issue holds its own documents, such as its specification. `GET /api/v1/me`
lists `issueDocuments` in `features` when these routes are served. Use them in a
new client.

| Route under `/api/v1/issues/{issue}/issue-documents` | What it does                                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET`                                                | Lists the issue's documents, newest first.                                                                            |
| `POST`                                               | Creates a document from `title`, `body` and `systemTypeId`, with an optional `customSubtypeId`, `subtype` and `note`. |
| `GET /{id}`                                          | Reads a document with its Markdown in `body`.                                                                         |
| `PUT /{id}`                                          | Makes one change. Send the `version` you read.                                                                        |
| `GET /{id}/revisions`                                | Lists revisions, newest first.                                                                                        |
| `GET /{id}/revisions/{revisionId}`                   | Reads one revision by its UUID.                                                                                       |
| `GET /{id}/reviews`                                  | Lists the document's model reviews, newest first, with `totalCount`. `revisionId` keeps those of one revision.        |

`{issue}` is the issue's key or UUID, and `{id}` is the document's UUID. A
document of another issue answers 404.

The list takes `q` (literal text in the current title or body), `systemTypeId`,
`customSubtypeId` and `includeArchived`. On the list routes, an unknown or
repeated parameter answers 400 on `query`, and a page holds 20 items unless
`limit` says otherwise. Reviews are still recorded with `POST /issues/{issue}/reviews`.

A `PUT` sends exactly one of these beside `version`:

- `title`, `body` or both, with an optional `note` for the revision. A missing one
  keeps its value.
- `archived`, as `true` or `false`.
- `systemTypeId` with `customSubtypeId`. A document keeps the type it was created
  with, so another type answers 400.

The answer has the `document` and an `outcome`, as for project documents. A stale
`version` returns 409 with `currentVersion`, even when the document, its issue or
its project is archived. A change to a document leaves the issue's own `version`
as it is, unless it clears the issue's `readyForAgents`.

Every document has one of four built-in types, which have the same `systemTypeId`
in every organisation. Compare `systemTypeKey`: `system:specification`,
`system:requirements`, `system:design` or `system:general`. An organisation's own
[document type](#documents-of-projects-and-initiatives) is a `customSubtypeId` of
a general document. `subtype` is free text and names no type.

The older routes, `/issues/{issue}/documents` and `/documents/{reference}`, remain
for existing clients and serve the same documents under the same rules. They
differ in these ways:

| Older routes                                | These routes                                                       |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `content`, `revision`                       | `body`, `revisionNumber`                                           |
| `type`, `documentTypeId`                    | `systemTypeId` and `systemTypeKey`, `customSubtypeId`              |
| `author`, who created the document          | `lastSavedBy`, who saved the current revision                      |
| A save sends `baseRevision`                 | A save sends `version`, which an archive also raises               |
| `/archive` and `/unarchive` take no version | `archived` in a `PUT` with `version`, so an old copy can't archive |
| A revision by its number                    | A revision by its UUID                                             |

A save through either family makes a copy from before it stale in the other.

## Issue evidence

Issue evidence shows that an issue's work was done right. Each entry has a
title that says what it shows, an optional Markdown note of up to 10,000
characters, an optional pull request URL and commit, and up to 12
screenshots. Anyone who can read the issue can read its evidence. Changing it
needs the same access as the issue's to-dos, and an archived issue or project
refuses every change with 409. An agent can change only the entries it added
and their screenshots. A person with write access can change any entry.

| Route under `/api/v1`                                                    | What it does                                                                                                                                                                |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /issues/{reference}/evidence`                                       | Lists live entries, newest first, each with its screenshots in upload order.                                                                                                |
| `POST /issues/{reference}/evidence`                                      | Adds an entry from `title`, with optional `note`, `pullRequestUrl` (starting with `https://`), `commitSha` (7 to 64 hexadecimal characters) and `relayedCrew`. Returns 201. |
| `PATCH /issues/{reference}/evidence/{evidenceId}`                        | Changes any of those fields. Send the entry's `version`. A stale version returns 409 with `currentVersion`, and `null` clears an optional field.                            |
| `POST /issues/{reference}/evidence/{evidenceId}/remove`                  | Removes the entry, given its `version`. The record stays for the audit trail, but neither it nor its screenshots are listed or served again.                                |
| `POST /issues/{reference}/evidence/{evidenceId}/images`                  | Adds one screenshot as the multipart part `file`, a PNG, JPEG, GIF or WebP image of at most 10 MiB. A thirteenth returns 409.                                               |
| `GET /issues/{reference}/evidence/{evidenceId}/images/{mediaId}`         | Serves a screenshot with the same headers and checks as an issue image. Each screenshot's `url` names this route.                                                           |
| `POST /issues/{reference}/evidence/{evidenceId}/images/{mediaId}/remove` | Removes one screenshot and returns the entry.                                                                                                                               |

For a reviewed replacement use `POST /api/v1/issues/{reference}/evidence/for-pr`.
Send the full title, note, PR URL, commit SHA and `removeMediaIds` array.
Use the list response’s `guardedActorId` as `expectedActorId` on saves
and uploads so a change of account invalidates the approval.
Set `expected` to null to create only when no live entry exists for that
PR. For an update, supply its `id`, `version` and `mediaRevision` in
`expected`. The API checks the entry under the issue lock and applies
the text and removals together. On conflict, read the entry again and
review the replacement. Upload new cards with both preconditions before
removing old ones.

Every change, screenshots included, records issue activity
(`evidence.added`, `evidence.edited` or `evidence.removed`, holding IDs
only), so the audit log and live issue updates follow. Evidence sends no inbox
notification. Moving an issue to another project carries its evidence with it.

The web app sends an `idempotencyKey` in the Add JSON body and as a multipart
field beside `file` for screenshots. Other API callers may omit either key.
Keys use 1 to 128 characters, starting with an ASCII letter or digit and
continuing with letters, digits,
`_`, `.`, `:` or `-`. Reuse the key if a reply is lost. Each caller has their
own keys within the organisation, and screenshot keys also belong to a
single entry. A replay returns the first result even if the request changed.
An Add key replays only on the issue it was first used for, named by UUID or
key; on another issue it returns 409 with the type `idempotency-key-reused`.
Omit a key rather than sending `null`.
It records no further activity or screenshot slot. The uploader can read the
key on their own screenshots to recognise an upload before its reply arrives.
Entries and upload replies carry the complete media collection and its
`mediaRevision`.

When `GET /api/v1/me` or `subspace_whoami` lists
`projectEvidenceMediaPrecondition` in `features`, pass the observed
`mediaRevision` as `expectedMediaRevision` if an entry edit or screenshot
upload depends on that collection. A mismatch returns 409 with
`currentMediaRevision`. Re-read the evidence before retrying.
On multipart uploads, send `expectedMediaRevision` and `version` as optional
decimal text fields beside `file`. A stale `version` returns 409 with
`currentVersion`. A keyed upload that already succeeded can replay with its
original `expectedMediaRevision` if any supplied `version` still matches.
With both fields omitted, uploads can proceed concurrently.

Evidence screenshots are not attachments. They are uploads of their own kind,
tied to their entry, and the two never mix:

- The images, attachments and removed attachments lists never include an
  evidence screenshot. Use the evidence routes or the
  [MCP evidence tools](#issue-and-project-evidence-tools) to work with screenshots.
- An evidence screenshot has no `subspace-media:` reference, so a
  description, comment or document cannot embed one.
- An evidence screenshot never counts towards frontend design approval. That
  still needs an issue image embedded in the design document.
- The evidence routes never list, serve or remove an attachment.

Removing a screenshot or its entry is final. The upload record stays, and the
upload cleanup deletes its bytes. See the
[issue evidence change record](docs/changes/issue-evidence/README.md).

### Project evidence

`GET /api/v1/me` includes `projectEvidence` in `features` when the
project evidence route is available.

`GET /api/v1/projects/{reference}/evidence` takes a project key or UUID.
Anyone who can read the project can read its evidence. The response includes
`summary`, the full list of matching `groups`, one page of issue `items`
and `nextCursor`. Use the same filters, including the same search text after
trimming, and the returned cursor to continue. A cursor whose group position
does not match the requested grouping returns 400. If the matching issues
or their pagination keys change, the API returns 409 with problem type
`urn:subspace:problem:stale-cursor`. Retry from the first page with the same
filters and omit the cursor.
`limit` defaults to 50 and accepts 1 to 200.

- `groupBy` defaults to `tracker`. Tracker groups follow their issue
  number, then identifier; milestone groups follow their project order, and the `none` group comes
  last for issues without a readable, non-archived tracker or a milestone,
  respectively.
  `groupBy=none` gives one `all` group, even for an empty project.
- `state` defaults to `all`. Use `completed` for completed issues or
  `open` for triage, backlog, unstarted and started issues.
- `addedBy` defaults to `anyone` and also accepts `people` and `agents`.
  `q` finds a case-insensitive literal substring in a live entry's title or
  note, or the issue's identifier or title. Both databases use the
  lowercase mapping from the bundled PostgreSQL image, even when the
  PostgreSQL server uses the `C` locale. Search preserves accents and
  treats `%` and `_` literally. Author and text filters must match the
  same entry when the text matches only the entry.

`issuesWithEvidence`, `entries` and each row's `evidenceCount` reflect
the filters. `issuesTotal` counts all non-archived issues in each group
within this project, counting only direct children for a tracker.
`completedWithoutEvidence` counts completed, non-archived work issues with
no live evidence, regardless of `addedBy` and `q`. It is zero for
`state=open`.

Issues follow group order, then the time of their newest matching live
entry, newest first, with issue UUID breaking ties. `latestEvidenceAt` and
the pagination cursor use that entry's time. Each item includes its state,
its readable, non-archived parent, its milestone, `groupKey`, `evidenceCount`
and up to six of its newest matching live entries in `evidence`. The preview
uses the same `IssueEvidence` entries as the issue's own list, including
`canEdit` and evidence screenshot URLs inside `media`. Reads record no activity.

`GET /api/v1/issues`, `GET /api/v1/issues/groups` and the MCP
`subspace_list_issues` and `subspace_group_issues` tools accept
`hasEvidence`. Set it to `true` for
issues with at least one live entry or `false` for issues without one. It
combines with the other issue filters, including `includeArchived`.
Issue search with `q` uses the same literal, case-insensitive comparison.
For example, `ÅNGSTRÖM` matches `Ångström` in issue lists and group counts.
`angstrom` does not match it.

## Frontend design approval

Projects can set `requireFrontendDesignApproval` in the project update. It
defaults to `false`. When enabled, work issues labelled `frontend`
(case-insensitive) need design approval before moving to a started state,
being offered to agents, or being claimed from that offer. A person can
correct the classification by removing the label.

1. Keep the issue unstarted while preparing the design. Upload the screenshots
   to the issue and embed them as image links in its current design document.
   If `stargate_serve` is available, you can publish an interactive preview under
   a revision-specific name and add its URL to the issue. The preview
   expires after seven days. The attached screenshots remain the evidence
   for approval.
2. Propose a design approval with `choices.designApproval` holding the
   `issueId`, `documentId` and `documentRevision`. Give its two options
   the IDs `approve-design` and `request-changes`. The API checks the target,
   links the issue and displays the document reference.
3. In Decisions a human approves the design or requests changes. Requesting
   changes requires notes. Subspace records them on the decision and wakes
   its recording captain through the decision outcome feed.
4. Start implementation only after approval. A new design revision needs its
   own approval. Record any project model reviews separately.

## External sign-in

Send the provider's **access token** in `Authorization: Bearer <token>`. The API
verifies the token and resolves an active local membership for its verified
provider, organisation and subject, or, when that account is
[linked](#linking-a-provider-account) to a member, that member.

### First sign-in

A person who signs in with a configured identity provider is a member from their
first request: nobody runs a command first. When the token is valid and no record
exists for its subject, the API registers the person if their provider is listed
in `AUTO_REGISTER`. In one transaction it creates the organisation's record if it
is missing and an active member with no initiative memberships, and it audits the
registration as `memberRegistered`. Concurrent first requests from one person
create one member, and every one of them succeeds.

- `AUTO_REGISTER` is a comma-separated list of providers, and registration is off
  unless it lists one: set `AUTO_REGISTER=entra` to turn it on. An empty value or
  `none` is off, and an unknown person then receives 403. `workos` is refused at
  start-up until WorkOS registration gains an organisation allow-list. Development
  sign-in registers its own members, as before, and is not listed.
- The token's claims fill in the profile, never the identity. The e-mail is the
  `email` claim when it has the form of an address, and nothing else. The display
  name is `name`, else the given and family names, else the e-mail, else
  `preferred_username`, which is a sign-in name rather than a mailbox. Entra puts
  `name` and `preferred_username` in v2 access tokens when the client asks for the
  `profile` scope. Add `email`, `given_name` and `family_name` as optional claims on
  the **access token** in the API's app registration, so that usernames come from
  the given and family names.
- Registration refuses a guest of the tenant unless `ENTRA_REGISTER_GUESTS=true`.
  Microsoft documents the optional `acct` claim as 0 for a member and 1 for a
  guest; when the token carries it, it decides. Without it, the API falls back to
  `idp`, which Microsoft documents as the same as the issuer unless the account is
  not in the issuer's tenant: a token whose `idp` is present and is not the
  tenant's own issuer is a guest's. Excluding guests reliably therefore needs
  `acct` as an optional claim on the access token, because a guest whose home
  tenant is this tenant cannot be told apart from a member without it. A guest
  whom the membership command has added signs in as usual. Linking a tenant's
  first account into another organisation needs `acct`
  ([Linking a provider account](#linking-a-provider-account)); sign-in does not.
- Registration admits every member of the tenant who can obtain an access token for
  the API. To limit it to chosen people or groups, turn on _Assignment required_
  for the enterprise applications in Entra and assign them.
- A token for another tenant, audience or client is refused with 401 and creates
  nothing. A deactivated person stays refused with 403: registration never
  reactivates anyone, and only the membership command below does.

`ENTRA_ADMIN_ROLE` names an app role defined on the API's app registration. When it
is set, an Entra token whose `roles` claim holds that value makes its holder an
administrator, and a token without it makes them a member, on every request. A
request never acts above its own token's role: if another sign-in records a
different role while it is in flight, it keeps the lower of the two. The
API records the token's role apart from the provisioned role that the membership
command's `--role` sets, writes it only when it changes and audits each change as
`memberRoleChanged`. While the setting is configured, the token's role is the
effective one for Entra members; when it is removed, the provisioned role applies
again, so the grants it made end with it. An agent record is never an
administrator, and the database refuses an agent a token role. The role comes only
with an Entra token, in both directions. A person who signs in from a
[paired device](#workstation-pairing) or through a
[linked account](#linking-a-provider-account) acts with their provisioned role,
and while the setting is configured never above the token role last recorded for
them:

- an administrator by `ENTRA_ADMIN_ROLE` alone is a member from a device or a
  linked account;
- a provisioned administrator whose token no longer carries the role is a member
  there too, from their next request, once an Entra sign-in has recorded the
  change.

A request is checked again under its organisation's lock before it changes
anything, with its role from the same source as when it signed in.

### Upgrading

Upgrading from a version without first sign-in changes nobody's access by itself:

- Registration stays off until you set `AUTO_REGISTER=entra`, and even then it
  refuses guests unless `ENTRA_REGISTER_GUESTS=true`.
- `bun run db:migrate`, which the image runs at start-up, gives every existing
  person a [username](#usernames). If the IRC server already has accounts, reserve
  them first, as [Turning it on for an existing server](#turning-it-on-for-an-existing-server)
  describes, so that the backfill hands none of them out.
- `ENTRA_ADMIN_ROLE` never changes the provisioned role, so removing it later
  returns everyone to the role the membership command gave them.
- IRC sign-in stays off until its settings are configured.
- [Agent tokens](#agent-key-credentials) stay off until `AGENT_TOKEN_AUDIENCE` is
  set, and no agent is enrolled until an administrator issues an enrolment token.

**PostgreSQL schema migration.** Supported deploys stop the old API before
the new API migrates. A single Kubernetes Deployment using `Recreate` stops
the old pods before starting the new ones; allow time for startup and rollout
(for example, 600 and 900 seconds respectively). The installer's managed
Compose stack replaces its one API container before the new image runs
`db:migrate` (`vm/fleet_setup.py` and `Dockerfile`). The installer’s external
PostgreSQL `--migrate` path stops the API service, verifies the container
and both API ports (including loopback), and refuses to migrate if it sees
any other client session in the target database. This is a pre-check,
not a fence against reconnects. All API instances on every host that can
access the database must stay stopped until the migration completes.
Start a single migrator before scaling out. Without `--require-idle`, a second migrator retries the
advisory lock only within its retry budget and exits with status 4 if the
first still owns the lock. With `--require-idle`, another client causes exit 6.
Retry after the first completes. A migration
that has already started its DDL can run beyond that budget.

With a limited migration role, PostgreSQL can hide the backend type of
sessions owned by other roles. The check then refuses role-owned sessions,
including workers such as `pg_cron`, but ignores hidden role-less processes.
If the database administrator wants the migrator to distinguish those
workers from clients, `pg_read_all_stats` grants the necessary visibility.
`pg_monitor` also includes that privilege but grants broader access. Neither
grant is needed to refuse an ordinary client session.

The migrator uses PostgreSQL's minimum positive lock wait of 1 ms for the
idle check and DDL. Admission (connection, idle check, advisory lock and
migration history) has a deadline separate from DDL execution. The first
admission has at most five seconds, or less if the retry setting is lower;
later admissions share the remaining retry window. If admission stalls, the
CLI closes its migration connection without starting DDL.

On a lock timeout during the service credential scope change, the migrator
can let PostgreSQL make an interruptible autovacuum yield on the public
`agent_credentials` table when it has no descendants. It
probes only that table in a separate short transaction, when it sees no other
clients and enough retry time remains. It never uses the longer wait for
DDL. PostgreSQL does not interrupt anti-wraparound
autovacuum for a lock waiter. A limited role that cannot see the worker's
backend type keeps the short wait. These waits do not limit how long an
acquired statement runs, nor guarantee that a concurrent writer cannot
become a deadlock victim. On a lock timeout it rolls back the transaction
and retries with capped, jittered backoff. The migration advisory lock is
also tried without waiting and retried
within the same window. `SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS` sets that window
from the first contention (integer 1–1800, default 300). On exhaustion the CLI
reports only PID, address and start time for possible relation lock holders
and for the holder of the migration advisory lock, from the same pool after
rollback. Let readers,
backups or vacuum finish and retry; do not broaden database permissions for
a lock timeout. If raising the window, size platform startup and rollout
deadlines for the longer budget and the migration's execution time.
Standalone Compose sets its health-check start period to this window plus
five minutes for migration execution and startup. The managed Compose
installer also derives its outer wait from the setting.

### The membership command

To grant access before a person's first request, to provision a member when
registration is off, or to revoke access, run the membership command with the
verified organisation and subject from a trusted IdP administrator:

```sh
bun run auth:member workos org_example user_example --name "Example Operator" --role admin
```

For WorkOS, use the organisation ID in `org_id` and the user ID in `sub`.
`WORKOS_CLIENT_ID` must be `client_` followed by letters and digits, the same
rule the desktop applies to `SUBSPACE_WORKOS_CLIENT_ID`. Verification uses the configured client's session JWKS, the exact issuer and
a five-second clock tolerance. Set `WORKOS_ISSUER` for a custom auth domain and
`WORKOS_AUDIENCE` if the deployment configures a token audience. An
optional `WORKOS_API_KEY` lets this provisioning command fetch a missing profile
name or email. For Entra, use the tenant UUID in `tid` and user object UUID in
`oid`. The access token must use the tenant's v2 issuer, identify the configured client
in `azp`, contain the delegated API scope and use the API application's client
UUID as its audience. Use `--deactivate` with the same organisation and subject
to revoke API access. The command refuses an account that is linked to a member,
and it adds no one to a provider organisation's own organisation while that
provider organisation's accounts are [linked](#linking-a-provider-account) into
another one; someone it saved there before can still be changed or deactivated.

### Usernames

Every person has a `username`, which is also their IRC account name. People and
agents share one namespace in each organisation, compared without regard to case:
an agent's username is its IRC nick (`ircNick`), and the database keeps the two in
step on every write. Names compare in ASCII lower case, as Ergo's `ascii` case
mapping does, whatever the database's locale: a unique index on the organisation
and `lower(username COLLATE "C")` guarantees that no two records share a name.

The API allocates a username when it registers a person, and the membership
command and development sign-in do the same for the people they add.
Development sign-in without a name takes the username from the e-mail.

1. The first name is `given_name`. Without one, it is the first word of `name`
   (`Quarrie, Tamsin` names the surname first), then the e-mail local part read as
   `first.last`, then `user`. The surname is `family_name`, else the rest of `name`
   or of the local part.
2. Names are folded to lower-case ASCII: diacritics are removed, letters such as
   `ß` and `ø` are spelt out, anything outside `a` to `z` and `0` to `9` is dropped,
   leading digits are dropped, and the result has at most 32 characters. Ergo
   accepts every such name as an account.
3. The first free name wins: the first name, then the first name with successive
   letters of the surname, then the first name with a number from 2. Tamsin Quarrie
   is `tamsin`, or `tamsinq` when `tamsin` is taken, then `tamsinqu` and so on, then
   `tamsin2`.
4. Reserved names are skipped: Ergo's services (`nickserv`, `chanserv`,
   `operserv`, `hostserv`, `histserv`, `botserv`, `memoserv` and `global`), `guest`
   and any name starting `guest-`, and the operator's names in
   `RESERVED_USERNAMES` and `RESERVED_USERNAMES_FILE`.

Allocations in an organisation are serialised with each other and with agent
registration changes, so people who register at the same moment with the same
first name receive different usernames. An agent cannot register an IRC nick that
is a person's username (409) or a reserved name (400). A username never changes by
itself.

A username that has been issued is never given to anyone else, because its IRC
account may still exist. When an agent's IRC nick changes or is cleared, or a
person's username is changed, a database trigger records the old name as retired.
Allocation skips retired names, an agent cannot register one (409), and the
database refuses one to any record but the one that held it, which may take it
back. Only the username command below can release one or hand it on.

`bun run db:migrate`, which the image runs at start-up, gives existing people
usernames by the same rule, oldest first within each organisation. It runs after
the migrations have committed, rather than in a SQL migration, because it needs the
reserved names. Each batch of up to 100 people is a short transaction that locks
its organisation's row before it touches any user, so the users table stays open
to other instances meanwhile, and a failed batch is retried. It only fills in
missing usernames, so running it again, or from several instances at once,
changes nothing. A person added without one, such as by an older API instance
during a rolling deployment, is given one on their next request, audited as
`usernameAllocated`.

`GET /api/v1/me`, every `Person` (assignees, authors and other credited people)
and `GET /api/v1/users` report `username`. It is null only for an agent without
an IRC nick.

A human organisation administrator can read and change the username of an
active person or agent on the main listener. Read
`GET /api/v1/users/{userId}/username` and send the returned `version` with
the new `username` to `PUT` at the same path. For example, send
`{"username":"harbour_2","version":3}`. The server checks the administrator
again in the transaction and audits the change. An agent's IRC nick changes
with the username. An identical spelling leaves the version unchanged.
A stale write returns 409 and `currentVersion`. Read again and review the
current name before retrying. Changes through the command also advance the
version. Sign in again to IRC to use the new account name.

The remote operation excludes service identities and refuses reserved names.
Only the local command can assign an operator-reserved name or release or
transfer a retired name.

To give a person a particular username, such as the name of an IRC account they
already own, or an agent a particular IRC nick, an administrator runs the username
command with the verified organisation and subject:

```sh
bun run auth:username entra 00000000-0000-0000-0000-000000000000 00000000-0000-0000-0000-000000000001 tamsin_q
```

It takes a letter, then letters, digits, `-` or `_`, at most 32 characters, for a
person or for an agent, whose username is its IRC nick. It may give an
operator's reserved name, but refuses Ergo's service and guest names and a name
another member or agent holds as a username, IRC nick or agent name (an agent has
one name; a record may be given its own name again). It refuses a name another
record has retired unless `--retired` is given, which releases that name to this
member or agent: so an agent that had to be registered again, because its account
subject changed, gets its old nick back once its old record has another name, and
two agents can swap nicks once one of them has given its nick up. A person's
allocated username, likewise, is never another agent's name or IRC nick; one issued
before such an agent existed stays as it is.
`bun run auth:username --release <provider> <organisation> <name>` releases a
retired name so that it may be allocated or given again. The previous name is
retired, and each change is audited as `usernameSet` or `usernameReleased` with
source `cli`. The database refuses to release a retired name by any other path.
Before turning on IRC sign-in for a server that already has accounts, follow
[Turning it on for an existing server](#turning-it-on-for-an-existing-server).

Local administrators can manage fleets, fleet assignments and initiative channel
configuration. Initiative membership is explicit. Users see active, explicitly
assigned initiatives in their desktop picker. All tenant resource queries are
scoped to the local organisation, and composite foreign keys prevent cross-tenant
links.

### Configuration

For PostgreSQL, start with the default pool of 10 connections per API
process. One connection receives updates for all streams on that process.
Keep the pool size times the number of API processes below the database's
connection limit and leave room for migrations, administration and other
clients. Increase the pool only if requests wait for a connection while
PostgreSQL still has capacity.

The PostgreSQL API pool limits each statement, including time spent waiting
for locks, to 30 seconds. PostgreSQL closes sessions idle in a transaction
for 60 seconds. Channel history retention, expired key token cleanup and
the writes of GitHub webhooks (pull requests, reviews and deployment statuses)
use a 10-minute statement limit. Host commands use their own connection
settings.
Migrations use their own connection and lock policy.

Database timeouts during bearer authentication and request handling return
HTTP 503, including SQLite writer contention. Use a fresh bearer token when
retrying a request signed with an agent or device key.

Use a direct PostgreSQL connection or a session pooler that forwards the
startup parameters. A transaction pooler can reject them and cannot keep the
session used by `LISTEN` for updates.

| Variable                                                                               | Meaning                                                                                                         |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `GITHUB_WEBHOOK_SECRET`                                                                | Optional signature secret for pull request and deployment status webhooks.                                      |
| `GITHUB_ORGANISATION_ID`                                                               | Internal organisation UUID. Required for GitHub App or webhook credentials.                                     |
| `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`                                          | Optional GitHub App used to reconcile mapped pull requests.                                                     |
| `GITHUB_APP_PRIVATE_KEY_FILE`, `GITHUB_APP_PRIVATE_KEY`                                | Private RSA PEM mounted as a file or supplied in the environment. Configure one key source.                     |
| `GITHUB_POLL_INTERVAL_SECONDS`                                                         | Poll interval, defaulting to 120 seconds.                                                                       |
| `SUBSPACE_API_REVISION`                                                                | Full lowercase commit SHA. Overrides the PostgreSQL API session label for rollout checks. Optional.             |
| `DATABASE_POOL_SIZE`                                                                   | PostgreSQL connections per API process. Defaults to 10, with one reserved for updates.                          |
| `SSE_MAX_STREAMS_PER_USER`, `SSE_MAX_STREAMS`                                          | Concurrent update streams per user and per process. Default to 16 and 256.                                      |
| `DATABASE_BACKEND`                                                                     | `postgres` by default. Use `sqlite` only for a single API process on one host.                                  |
| `DATABASE_URL`                                                                         | Required for PostgreSQL. Refused for SQLite.                                                                    |
| `SQLITE_DATABASE_PATH`                                                                 | Absolute persistent SQLite file path. Required for SQLite and refused for PostgreSQL.                           |
| `HOST`, `PORT`                                                                         | Server listener, defaulting to `127.0.0.1:3000` outside the container.                                          |
| `API_PORT`, `POSTGRES_PORT`, `POSTGRES_PASSWORD`                                       | Compose host ports and local PostgreSQL password.                                                               |
| `AUTH_PROVIDERS`                                                                       | Comma-separated `workos`, `entra`, `pairing` ([workstation pairing](#workstation-pairing)) or `dev`.            |
| `ENABLE_DEV_AUTH`                                                                      | Explicit development sign-in opt-in. Local Compose sets this to `true`.                                         |
| `WORKOS_CLIENT_ID`, `WORKOS_ISSUER`, `WORKOS_JWKS_URL`                                 | AuthKit client, issuer (default `https://api.workos.com/`) and optional JWKS override.                          |
| `WORKOS_AUDIENCE`                                                                      | Optional exact audience for AuthKit deployments that set an audience claim.                                     |
| `WORKOS_API_KEY`                                                                       | Optional profile lookup credential for the membership CLI.                                                      |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_AUDIENCE`, `ENTRA_SCOPE`                  | Entra tenant, authorised client, API audience and delegated scope (default `API.Access`).                       |
| `AUTO_REGISTER`                                                                        | Providers that register a person at [first sign-in](#first-sign-in), only `entra`. Off unless set.              |
| `ENTRA_REGISTER_GUESTS`                                                                | `true` lets first sign-in register guests of the tenant. Defaults to `false`.                                   |
| `ENTRA_ADMIN_ROLE`                                                                     | Optional Entra app role whose holders are administrators, checked on every request.                             |
| `RESERVED_USERNAMES`                                                                   | Comma-separated operator names that no person or agent may take as a [username](#usernames).                    |
| `RESERVED_USERNAMES_FILE`                                                              | File of further reserved names, such as the IRC server's existing accounts, by line, comma or space.            |
| `AGENT_PORT`, `AGENT_HOST`, `AGENT_ORGANISATION`                                       | Optional [agent listener](#the-agent-listener): port (off when unset), address and `<provider>:<organisation>`. |
| `AGENT_TOKEN_AUDIENCE`                                                                 | Public origin that [agent tokens](#agent-tokens) name in `aud`. Agent tokens are refused while unset.           |
| `DEVICE_TOKEN_AUDIENCE`                                                                | Origin that [device tokens](#device-tokens) name in `aud`. Defaults to `AGENT_TOKEN_AUDIENCE`.                  |
| `HEADSCALE_COORDINATOR_URL`, `HEADSCALE_ORGANISATION_ID`, `HEADSCALE_WORKSTATION_USER` | Optional [managed Headscale enrolment](../docs/headscale.md#invite-and-remove-devices-from-desktop) settings.   |
| `HEADSCALE_OPERATOR_USER`                                                              | Optional Headscale user for administrator devices on a managed coordinator.                                     |
| `HEADSCALE_API_KEY`, `HEADSCALE_API_KEY_FILE`                                          | Set one source for the operator's coordinator API key when managed enrolment is enabled.                        |
| `FLEET_MANAGEMENT_SESSION_SECRET`, `FLEET_MANAGEMENT_SESSION_SECRET_FILE`              | Set one source for the [fleet session signing secret](docs/fleet-access.md). Use at least 32 random bytes.      |
| `DEV_KEY_PATH`                                                                         | Private development signing key file, defaulting to `.data/dev-signing-key`.                                    |
| `DEV_CHANNELS`, `DEV_IRC_HOST`, `DEV_IRC_PORT`                                         | Channel text and IRC endpoint for newly created dev organisations.                                              |
| `STORAGE_DRIVER`, `STORAGE_PATH`                                                       | Defaults to `local` and `.data/blobs`. Use `s3` for a private S3-compatible bucket.                             |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`                                                | S3 bucket, optional custom endpoint and region.                                                                 |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_SESSION_TOKEN`                         | Credentials and optional session token supplied to Bun's S3 client.                                             |
| `IRC_CREDENTIAL_SECRET`, `IRC_CREDENTIAL_SECRET_FILE`                                  | Secret of at least 32 bytes that signs [IRC credentials](#irc-sign-in). Set one source; unset is off.           |
| `IRC_AUTH_HOOK_TOKEN`, `IRC_AUTH_HOOK_TOKEN_FILE`                                      | Bearer token of at least 32 printable bytes for Ergo's auth-script. Set one source.                             |
| `IRC_AUTH_ORGANISATION`                                                                | `<provider>:<organisation>` whose people the IRC server signs in, such as `entra:<tenant UUID>`.                |
| `IRC_AUTH_SERVERS`                                                                     | Comma-separated `host` or `host:port` of this IRC server, which credentials are bound to.                       |
| `IRC_HQ_SERVER`                                                                        | Managed HQ endpoint from `IRC_AUTH_SERVERS`, with TLS port 6697 by default. Requires the IRC auth hook.         |
| `WEB_DIR`                                                                              | Directory of the built [web app](#the-web-app), served at `/`. The image sets it; off when unset.               |
| `WEB_PUBLIC_ORIGIN`                                                                    | Browser app's HTTPS origin for Desktop pairing when it differs from the device token audience.                  |
| `WEB_WORKOS_API_HOSTNAME`                                                              | Custom AuthKit domain for the [web app](#sign-in-settings-for-the-web-app). Needs `workos`.                     |
| `WEB_ENTRA_SCOPE`                                                                      | Web app's Entra scope, by default `api://<ENTRA_AUDIENCE>/<ENTRA_SCOPE>`. Needs `entra`.                        |

Compose passes on only the settings that `compose.yaml` lists, from the
environment or `.env`; give any other setting above to the API in an override. A
`_FILE` setting names a path inside the container, so mount the file there with a
`compose.override.yaml` beside `compose.yaml`, which Compose reads automatically.
For example, to reserve the IRC server's existing accounts before the username
backfill runs at start-up:

```yaml
services:
  api:
    environment:
      RESERVED_USERNAMES_FILE: /run/config/reserved-usernames
    volumes:
      - ./reserved-usernames:/run/config/reserved-usernames:ro
```

Mount `IRC_CREDENTIAL_SECRET_FILE` and `IRC_AUTH_HOOK_TOKEN_FILE` the same way,
readable by the container's `bun` user.

The image defaults to `NODE_ENV=production`, which forbids development sign-in.
Local Compose defaults to `NODE_ENV=development`. Production deployments use TLS
for clients and the backing database and take credentials from runtime configuration.

Update streams return 429 at the configured limits and 503 while the listener
reconnects. Clients can retry with backoff. They refresh their data over REST unless
the stream [resumed](#resuming-an-update-stream).

### File storage

For S3-compatible storage, a client timeout cannot prove that the bucket has
stopped processing an accepted PUT. As a backstop, set a bucket lifecycle rule
to expire abandoned objects under the `<organisation ID>-` upload key prefix,
with a filter that excludes uploads you need to keep.

## The web app

The API serves the browser app built from [`subspace-web/`](../subspace-web/)
at `/`, on the same origin as the API, when `WEB_DIR` names its built
directory. Without `WEB_DIR` the API serves no app. With it, the API stops
at start if the directory does not hold `index.html`.

The image builds the app from the named build context `web`, the
`subspace-web` folder, with the pnpm version its `packageManager` names, and
sets `WEB_DIR=/app/web`, when the build argument `WEB` is `build`. Compose
sets it and supplies the context. With `docker build`, pass
`--build-arg WEB=build --build-context web=../subspace-web`. Without them the
image is the API alone (`WEB=none`, the default), which needs no `web`
context and serves no app. The build installs the app's packages from the
npm registry.

- Every API path wins: `/api/*`, `/health`, `/mcp` and `/openapi.json` keep
  the API's answers, including its 404s.
- A file in the directory is served from there. HTML, CSS, JavaScript, SVG,
  WebAssembly and JSON replies of 1 KB or more are sent with gzip when the
  client accepts it. Any other GET or HEAD path is an app route and receives
  `index.html`, except under `/assets/`, where a missing file is a plain 404.
- Files under `/assets/` are content-hashed and cached for a year
  (`public, max-age=31536000, immutable`). `index.html` and the unhashed
  public files, such as `favicon.svg`, are sent with `Cache-Control: no-cache`
  so a new build is picked up at the next load.
- Directories are never listed and no path leaves the directory.

### Sign-in settings for the web app

`GET /config.json` gives the browser what it needs before anyone signs in. The
main listener always serves it, with or without `WEB_DIR`, with
`Cache-Control: no-cache`. It is built from the settings above and holds no
secret:

```json
{
  "version": 1,
  "providers": [
    { "kind": "workos", "clientId": "client_EXAMPLE", "apiHostname": null },
    {
      "kind": "entra",
      "clientId": "00000000-0000-4000-8000-000000000001",
      "tenantId": "00000000-0000-4000-8000-000000000002",
      "scope": "api://00000000-0000-4000-8000-000000000003/API.Access"
    },
    { "kind": "dev" }
  ],
  "pairing": false
}
```

`providers` follows the order of `AUTH_PROVIDERS` and lists only the providers
that accept sign-in: WorkOS unless `WORKOS_SIGN_IN_ENABLED=false`, and `dev`
only where development sign-in is enabled. The Entra client is
`ENTRA_CLIENT_ID`, the client whose tokens the API accepts. `pairing` is true
when `AUTH_PROVIDERS` has `pairing`. Register `<origin>/auth/callback` as the
redirect URI with WorkOS and Entra (for Entra, on the single-page application
platform). It also serves MSAL's silent renewal: in MSAL's hidden frame the
page only hands Microsoft's answer back to the app, so no other redirect URI
is needed. Signing out returns to the same address; with WorkOS, also add it
to the sign-out redirects, which WorkOS keeps as a separate list. The
document is not part of the OpenAPI
contract: it describes this deployment, not the API, and a client ignores keys
it does not know.

### Security headers

The app's pages and files carry a Content Security Policy that allows only
the app's own origin, the fleets' IRC servers and the sign-in hosts that are on:
`https://api.workos.com` (or `WEB_WORKOS_API_HOSTNAME`) with WorkOS and
`https://login.microsoftonline.com` with Entra, in `connect-src` for token
requests and `frame-src` for silent renewal. Inline scripts are refused. They
also carry `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`,
`X-Frame-Options: SAMEORIGIN` with `frame-ancestors 'self'` (MSAL's silent
renewal frames the app's own redirect page), a `Permissions-Policy` that turns
off device features, and `Cross-Origin-Opener-Policy: same-origin-allow-popups`,
which keeps the link to a sign-in popup the app opens. The API's own answers
keep their headers.

`connect-src` names the origin of every registered fleet's `ircWebsocketUrl`,
before anyone signs in: `wss:` addresses, and `ws:` only on `localhost`,
`127.0.0.1` or `[::1]`. A new or changed address reaches the policy within a
minute, and a page that is already open needs a reload.

## IRC sign-in

The API can be the identity authority for an Ergo IRC server, so that a person
who signed in to the API also signs in to IRC with nothing set up by hand. The
desktop asks the API for a short-lived credential and gives it to Ergo with SASL
PLAIN. Ergo's auth-script asks the API whether it is good, and Ergo creates the
account on the first success. Ergo never talks to an identity provider, so this
works for every provider the API accepts. The two endpoints below are the
contract; another implementation of this API must match them exactly.

Both secrets, `IRC_CREDENTIAL_SECRET` and `IRC_AUTH_HOOK_TOKEN`, must be random
material, never a password someone chose, at least 32 bytes and different from each
other; the API refuses to start otherwise. Generate each separately, keep both in
the deployment's secret store or a mounted file, and give the hook token to the IRC
server only:

```sh
openssl rand -base64 48 > irc-credential-secret
openssl rand -base64 48 > irc-auth-hook-token
```

`IRC_AUTH_SERVERS` lists the hosts at which this deployment's IRC server is
reached, comma-separated, each optionally with a port, such as
`irc.example.com:6697,irc.internal.example`. Write an IPv6 address in brackets. A
credential is issued only for a listed server and works only on one, so a fleet
that names some other IRC server never receives a password that the real one
accepts. It is required whenever `IRC_CREDENTIAL_SECRET` is set.

### `POST /api/v1/me/irc-credential`

Any signed-in, active user, human or agent, with their bearer access token on the
main listener. The agent listener does not serve it, because anyone who reaches
that listener can act as any agent. The body names the IRC server the client is
about to connect to, as it will connect:

```json
{ "host": "irc.example.com", "port": 6697 }
```

```json
{ "account": "tamsin", "password": "sirc1.<opaque>", "expiresAt": "2026-11-23T21:10:00Z" }
```

- `account` is the user's [username](#usernames). For an agent it is its IRC nick.
- `password` is opaque to clients, at most 200 characters, valid for ten minutes
  and reusable until it expires. Clients fetch a new one at each connection and
  keep it in memory only.
- `expiresAt` is the expiry in UTC to the second.
- The response carries `Cache-Control: private, no-store`.
- `host` is a host name or IP address and `port` an integer from 1 to 65535. A
  missing or malformed body receives 400 with a problem document.
- The credential is issued only when `host`, compared in ASCII without regard to
  case, is in `IRC_AUTH_SERVERS`, with `port` too when the entry gives one.
  Otherwise the route answers 404 with the problem detail
  `No account sign-in for this server`, and issues nothing.
- The usual 401 and 403 apply to a missing, invalid or expired token and a
  deactivated member. The route also answers 404 when `IRC_CREDENTIAL_SECRET` is
  not set, and 409 for an agent without an IRC nick.

A credential issued to a member signed in through an identity provider is
`sirc1.` followed by the unpadded base64url encoding of 56 bytes:

1. the user's UUID as 16 bytes, in the order its hexadecimal digits are written;
2. the expiry as an unsigned 64-bit big-endian count of seconds since the Unix
   epoch;
3. an HMAC-SHA256, keyed by the UTF-8 bytes of `IRC_CREDENTIAL_SECRET`, over the
   ASCII text `sirc1.`, the 24 bytes of items 1 and 2, and the requested host in
   canonical form: ASCII letters in lower case and any IPv6 brackets removed.

A credential issued to a request signed with a key credential, a person's
[paired device](#workstation-pairing) or an agent's key, is bound to that key
credential: `sirc2.` followed by the unpadded base64url encoding of 72 bytes, 96
characters, which are items 1 and 2, then the key credential's UUID as 16 bytes, then
an HMAC-SHA256 as in item 3 over the ASCII text `sirc2.`, those 40 bytes and the
canonical host. Each prefix is signed, so neither form passes for the other.

The host is not in the credential. It is stateless: nothing is stored. A
credential is good while the current time is before its expiry, the expiry is no
more than 660 seconds ahead, and its signature matches one of the hosts in
`IRC_AUTH_SERVERS`. Each signature is compared in constant time.

### Organisation headquarters

The managed IRC server reads `GET /api/v1/irc/org-hq/roster` with its IRC hook
token. The response carries the configured HQ server, the organisation's multi-fleet state and the
IRC accounts eligible for the private room. It includes active administrators,
fleet rear admirals and people named as owners, members or stakeholders of
unarchived initiative branches.

Signed-in members can read `GET /api/v1/me/irc-headquarters`. The API returns
the managed address configured in `IRC_HQ_SERVER` for eligible members of the
hook's multi-fleet organisation, or a null server otherwise. Set it to the
shared server's configured hostname and TLS port from `IRC_AUTH_SERVERS`.
It defaults to port 6697 when the address has no port.

### `POST /api/v1/irc/authenticate`

Called only by Ergo's auth-script. It is not part of the OpenAPI document or the
MCP tools, it is not behind the bearer middleware, and the agent listener does
not serve it.

- The route answers 404 unless `IRC_AUTH_HOOK_TOKEN`, `IRC_AUTH_ORGANISATION`,
  `IRC_CREDENTIAL_SECRET` and `IRC_AUTH_SERVERS` are all set. The API refuses to
  start with only one of the first two, with them but without the credential secret,
  with the secret but without the servers, or with the same value for the hook
  token and the secret.
- It is authorised only by `Authorization: Bearer <IRC_AUTH_HOOK_TOKEN>`, compared
  in constant time. A missing or wrong token receives 401 with a problem document
  and `WWW-Authenticate: Bearer`, before the body is read.
- The body is Ergo's auth-script input as it is:
  `{ "accountName"?, "passphrase"?, "certfp"?, "peerCerts"?, "ip"? }`. Other
  properties, such as `oauth2` and `cookies`, are ignored, and so is a body over
  256 KiB.
- Once the token is accepted, the answer is always 200 with
  `{ "success": true, "accountName": "tamsin" }` or `{ "success": false }`, never a
  problem document, including for a malformed body or a database failure.

The rules, in order:

1. A `passphrase` that starts with `sirc1.` or `sirc2.` succeeds only if its signature is
   this deployment's for a host in `IRC_AUTH_SERVERS`, it has not expired, its user exists, is active, belongs to the
   organisation in `IRC_AUTH_ORGANISATION` and has a username, and the
   `accountName`, ignoring an `@` and anything after it and compared without
   regard to case, is that username. A `sirc2.` passphrase also needs its key
   credential to be unrevoked, to belong to that user in that organisation and to
   have the scope `irc`, on every sign-in. The answer names the canonical username,
   which for an agent is its nick as registered.
2. A `certfp` with no passphrase succeeds only if, compared as hexadecimal
   without regard to case, it is the fingerprint of an active
   [agent key credential](#agent-key-credentials) with scope `irc`, of an active
   agent with an IRC nick, in the organisation in `IRC_AUTH_ORGANISATION`. The
   answer names the agent's nick as registered. The `accountName` is not compared:
   the certificate decides the account.
3. Anything else answers `success: false`, so Ergo falls back to its own
   accounts: the break-glass operator and any hand-made accounts.

The API never logs a passphrase or the hook token. It logs each decision at debug
level with its reason and, for a correctly signed credential, the user ID. It
does not write audit events for these decisions, because Ergo calls the hook for
every SASL attempt, so their number has no bound.

### Turning it on for an existing server

An IRC server that already has accounts must not hand one of them to whoever the
API later gives the same username. Before the hook answers for it:

1. List the server's accounts that belong to no registered agent: the operator's
   and any made by hand.
2. Reserve them all. Write the names to a file, one per line, and name it in
   `RESERVED_USERNAMES_FILE`, then restart the API. Under Compose, mount the file
   into the container as [Configuration](#configuration) shows. Do this before upgrading to a
   version that allocates usernames or turning on registration, so that neither
   the username backfill nor a first sign-in hands one of them out.
3. Give each account a person owns to that person with the username command,
   `bun run auth:username <provider> <organisation> <subject> <account>`. The
   person must already be a member: add them with the membership command, or let
   them sign in once while the hook is still off.
4. Only then turn on the hook: set `IRC_AUTH_HOOK_TOKEN`, `IRC_AUTH_ORGANISATION`
   and `IRC_AUTH_SERVERS`, restart the API and enable the IRC server's
   auth-script.

A reserved name that nobody holds stays with its local account, because the hook
never names it and Ergo falls back to its own accounts.

## GitHub App and webhooks

Use a GitHub App with pull request read access on the repositories this API
should observe. Configure the App and installation IDs and supply its RSA
private key, preferably as a read-only file readable by the API user. Each
API instance periodically obtains an installation token and reconciles recent
pull requests with a durable checkpoint per mapped repository. The integration
status endpoint at `GET /api/v1/integrations/github/status` reports poll times,
counts and errors for the caller's organisation. [GitHub App authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)

Set `GITHUB_WEBHOOK_SECRET` and configure GitHub to send `pull_request`,
`pull_request_review` and `deployment_status` events to
`POST /api/v1/integrations/github/webhook`. Set
`GITHUB_ORGANISATION_ID` to the internal UUID of the one organisation served by
this integration. Signed events and polling are scoped to that organisation.
Its administrators map repositories with `PUT /api/v1/projects/{reference}/repositories`
using the current project version and an array of `owner/name` strings. The endpoint also offers
single-repository add and remove operations. With an App configured, repository
writes check the installation's accessible repository list, and signed deliveries
must carry its installation ID. With webhook-only configuration, the trusted
sender supplies events for the single configured organisation. Unconfigured
stacks still support project repository links and reverse lookup.

Pull request cards need `pull_request_review` events to show review state.
Their `review` is null until a review event arrives.

Observed pull requests link issues in mapped projects. Closing references in
titles and bodies on newly observed merges move eligible issues to the first
completed workflow state. Mentions, historical merges and archived or terminal
issues retain their existing state. Issue link and state changes refresh the
desktop through `GET /api/v1/updates?project=KEY`. The desktop separately polls
its favourite repositories to send merge and deployment notices to captains on
IRC. The API records signed deployment statuses, which project members can read
at `GET /api/v1/projects/{reference}/deployment-statuses`. GitHub's deployment
status events contain the environment, commit and state. [GitHub deployment statuses](https://docs.github.com/en/rest/deployments/statuses)

The API's polling App is a service identity. The fleet installer provisions
individual agent Apps for Git and GitHub actions.

## Decision questions

A proposal can carry `choices` with two to ten options and a
`recommendedOptionId`. Each option has a stable `id`, a `label` and an
optional description. A captain opens a chat answer window by setting
`chatAnswerWindowMinutes` when creating or updating their proposal. An
authenticated person resolves the current version through Channels, Decisions,
the Slack relay or MCP, as described below. An acceptance includes the ID of
the selected option. Rejecting leaves the selection empty. An expired chat
answer leaves the decision proposed and still available to resolve in
Decisions. The usual decision-outcome feed notifies the captain who recorded
it. The outcome includes the selected option and whether answer notes are
available.

In Decisions, a human can add `answerNotes` with either an accepted or
rejected outcome. Use `notes: "required"` on an option that needs a comment
when selected. The API trims the comment and saves at most 2,000 UTF-16 code
units of plain text with the outcome and its revision. A fleet agent that
may not withdraw the decision reads the comment as `null`, and the answer
evidence's `evidenceReference` and `evidenceExcerpt` as `null` too, since
they can quote it. The Slack controls
still require Decisions for options that require a comment. A document changes
request carries its required feedback in `revisionNotes`.

A person can also answer through MCP with their own login, wherever they
could answer in Decisions, including a proposal with options. Rank rules,
assignment, versions, chat answer windows, required notes and document
approver rules are unchanged. There are two ways:

- **In the decision card.** Hosts that render [MCP Apps](#mcp-apps) show a
  decision from `subspace_show` as a card with the options and the
  recommendation. The person answers there, with a comment where the option
  needs one, and the card asks for no evidence. The card answers through its
  own tool, `subspace_answer_decision`, which the API offers only to hosts
  that declared MCP Apps. Such a host can still let its model call it, and
  the server cannot tell a card answer from such a call, so the record says
  the answer came through the card's tool, as the host reported it. The
  tracker skills forbid agents from calling that tool.
- **Through their local agent.** A person's local agent answers only when
  the person asks it to, with `subspace_set_decision_status`. It sends the
  current `version`, for a design or document approval under a reviewer
  rule the `approvalProgress.ruleVersion` it read as `approvalRuleVersion`
  (a changed rule receives 409), any `answerNotes` and an `onBehalf` object with
  `agentModel`, the model and version (at most 100 characters). An answer
  from a person's agent without `onBehalf.agentModel` receives 400. The
  evidence is optional: `evidenceKind` (one of the decision evidence kinds,
  or `agentConversation`), `evidenceReference` (at most 2,000 characters) and
  `evidenceExcerpt` (the person's words, quoted, at most 4,000 characters).
  The [tracker skills](../agent-skills/README.md) tell agents when they may.

The server derives the answer channel from the route: `decisions` (web app,
desktop and REST), `slack` (the relay), `irc` (an answer with an IRC
`chatAnswerSource`), `mcpApp` (the card's tool, as the host reported it)
or `mcpAgent` (`subspace_set_decision_status`). The channel follows from the
endpoint or tool called, so a client cannot claim `slack`, `mcpApp` or
`mcpAgent` through another route. Through REST it picks `irc` or `decisions`
by citing an IRC message in `chatAnswerSource` or not, both under the
person's own login. A host offered the card's tool can let its model call it.
The channel, agent model and evidence are saved with the outcome, its
revision and the audit event, and every decision returns them as
`answerProvenance`, which is `null` until it is answered. So the record
shows who answered, through which channel and on what evidence, and a model
that answers outside its remit can be identified. The evidence reference and
excerpt can repeat the person's private comment, so MCP's general decision
reads leave them out, as they leave out the comment, and keep the channel,
agent model and evidence kind. Audit events never return them to any reader,
over REST or MCP, as they never hold the comment. Fleet agents keep their
rules: an agent with a rank still cannot answer a decision that needs a
person or a proposal with options, cannot send `onBehalf`, and an answer it
may give records its registered model.

An agent proposing a decision on an issue links it in `issueIds`. Supply
`primaryIssueId` when linking several issues on creation or in a versioned
edit that sets the primary issue. To select an existing link, send the primary
issue without replacing the link list. When an edit supplies `issueIds`, it
replaces the links visible to the editor and retains any links outside the
editor's access. If the primary issue moves to another project, an authorised
editor can select a different one. The proposal is assigned to the primary
issue's human owner. Standalone proposals can be open. The
current assignee, primary issue owner, project lead or administrator can send
`assigneeId` and the current `version` to `PUT /decisions/{id}`; a null ID
opens it to eligible people. Supply the current version when answering an
open or assigned proposal. Older plain human proposals still accept answers
without a version. Configured document approvers use their existing project rules. List and count decisions with `assignedToMe=true`
to find proposals assigned to the caller.

A fleet officer can withdraw a pending proposal they recorded, and an
administrator can withdraw a pending proposal. Use the status route with
`status: "withdrawn"`, `withdrawalReason` and the current version, or
`subspace_withdraw_decision`. Withdrawn proposals keep their history, leave
the proposed count and cannot be answered through an old link. Withdrawal
does not send design changes or a rejection outcome. General MCP decision
reads omit comments and the answer evidence's reference and excerpt, which
can quote them. The recording officer can read a comment and the full answer
provenance through `subspace_get_recorded_decision_response`.

Slack answering is optional. Set `SLACK_DECISION_RELAY` as a server-side
secret containing a JSON object with `secret` (a random string of at least 32
characters), `organisationId`, `workspace` (the Slack team ID), `people`
(Slack user ID to Subspace member UUID) and `captains` (Slack bot user ID to
Subspace captain UUID). Give the matching secret to the trusted Stargate
gateway only. The relay checks the workspace and both mappings before reading
or resolving a chat proposal belonging to that captain. Ordinary signed-in
requests cannot send Slack answers through the status endpoint. The gateway
must authenticate Slack interactions and keep the relay secret out of agent
processes. On a version conflict it rereads the proposal before showing new
controls.

## Teams project files

See [Project files in Teams](docs/teams-project-files.md) to enable the
optional group chat tab, package it and import a file into an issue.

### Import a Teams message attachment

For a verified Teams message attachment, the enrolled rear admiral can use
[`subspace_import_teams_attachment`](docs/teams-project-files.md#import-a-verified-teams-message-attachment)
with a signed proof from the project chat relay. Files and images can be up
to 10,000,000 bytes. Only `base64` can exceed the 256,000-byte request budget.
The whole request must fit in 14,000,000 bytes.

## Project chat permissions

Run `bun run db:migrate` before starting the updated API on either store.
The main listener supports two independent controls.

- Human organisation administrators can `GET` and `PUT`
  `/api/v1/projects/{projectId}/chat-topics/{userId}`. Use UUIDs. PUT the
  project version from GET and the complete list, for example
  `{"version":4,"topics":["design"]}`. Send up to 64 lower-case slugs of at
  most 64 characters. An empty list revokes all topics for that member on
  this project. Changes advance the project version and write an audit entry.
  Reload on 409. Topic grants survive loss of membership but have no effect
  without current read access. Remove them separately to retire expertise.
- A trusted relay can `POST`
  `/api/v1/integrations/project-chat/routes/{id}/operations/authorise`.
  Enquiries require project read access. Advice also requires a topic listed
  on the route and a matching grant. Orders require project write access. Archived
  projects and archived initiative branches refuse chat. A grant never adds
  membership or confers execution, voting or approval rights.

The relay is off by default. Supply `PROJECT_CHAT_RELAY` as server-side JSON
with a random `secret` (32–512 characters), a P-256 SPKI PEM `publicKey`,
`organisationId` and a `routes` array (use `[]` to start without any routes).
Each route binds UUIDs
`id`, `generation` and `projectId` to an `appId`, `tenantId` (Slack workspace
or Teams tenant), `conversationId`, `conversationKind` (`im`, `personal` or
`groupChat`) and `people`, a map from verified provider actor IDs to human
member UUIDs. Set `adviceTopic` for one topic or `"adviceTopics":["design","support"]`
for a list of 1–64 unique topic slugs. Omit both to disable advice. The two
settings are mutually exclusive. Each question selects one listed topic and
each answer uses the topic saved with that question. Revoking a grant blocks
pending answers for that topic. Verify these identities
before enrolment. Keep the bearer secret and signing key out of agents' reach.

### Manage project chat routes

Apply the database migration and upgrade all API instances with the same
relay configuration before managing routes. Leave `PROJECT_CHAT_RELAY` unset
to disable the integration, including administration. The relay secret,
public key and organisation stay in server configuration.

Sign in as a human administrator of that organisation. Use the normal API
bearer token for these requests. A relay credential cannot manage routes.

- `GET /api/v1/project-chat/routes` lists the active bindings and generations.
  Treat the result as private because it contains provider and member IDs.
- `POST /api/v1/project-chat/routes` takes one complete route without `id`
  or `generation`. The API assigns both and returns the route. Each app,
  tenant and conversation combination must be unique. Map 1–256 active
  people with current project read access. For operations, set up the
  officer and fleet first. Account links are still checked at use.
- `PUT /api/v1/project-chat/routes/{id}` takes `previousGeneration` from the
  current route and `route` with the same fields as POST. Even an unchanged
  binding receives a new generation. Set `route` to `null` to disable it.
  Reload on 409. Each change records a `ProjectChatRoute` audit event.

The first successful change saves the entire route list in the database.
After that, edit routes through the API. Changes to the environment's
`routes` array no longer apply, even when every route is disabled. Until
that first change, operators can still update the array with fresh
generations and restart every API instance.

Changes apply immediately to all API instances sharing the database,
including pending operations, questions and Teams attachment proofs. Update
the gateway with the returned ID, generation and binding before resuming
traffic. Old proofs fail. Before rolling back to a configuration-only
release, disable the relay or replace the bootstrap list with the current
bindings to avoid restoring retired routes.

If stored bindings fail validation, the API refuses relay requests. An
administrator listing or editing routes receives HTTP 500. Stop the API
instances and back up the database. Have the database operator repair
the affected organisation's `project_chat_routes.routes` array or set it
to `[]` to disable all routes. Keep the row in place. Deleting it would
reactivate the bootstrap list. Restart the API, verify the list as an
administrator and rotate any restored routes before reconnecting the relay.

Point the gateway at `/api/v1/integrations/project-chat` over HTTPS. Send the
secret as a bearer token. The request has a base64 `payload` and a base64
`signature` over its decoded bytes (ES256, IEEE P1363). The UTF-8 JSON payload
uses audience `subspace:project-chat:v1`, purpose `authorise`, `routeId`,
the generation, app, tenant and conversation fields above, `actorId`,
`requestId`, `observedAt` (Unix seconds within one minute), `sourceAt`
(Unix milliseconds, up to five minutes old or 30 seconds ahead), `action`
(`enquiry`, `advice` or `order`) and `input` (`{"topic":"design"}` for advice,
otherwise `null`).

A successful check returns `{"outcome":"allowed","project":"NAV","canWrite":false}`
for a viewer on NAV. The signed `requestId` identifies the message. A caller
with both the bearer credential and a signed envelope can repeat the check
within 60 seconds of `observedAt` while the source event is still fresh.
Every repeat reads current permissions, including revocations.
Never cache a positive result. An action service must still verify the actor
and run its own permission checks at the point of use.

### Read project status in a shared Teams chat

To let an enrolled Teams group chat read a project snapshot, set
`"sharedReads": true` on that API route, rotate its generation and
update the gateway. Only a `groupChat` route can enable this option. Existing
routes continue to support permission checks without sharing project data.
On the gateway, use the same generation and conversation, set
`conversationKind` to `groupChat`, and enable `permissions: {}` and
`conversational: true` for a supported backend. Use a dedicated signing key.
Only enable this route if its gateway and model can receive the project
name, issue counts and the latest project update.

Send a signed POST to `/api/v1/integrations/project-chat/routes/{id}/operations/{purpose}`
with the same credentials, route binding and time limits as above. Set both
`purpose` and `action` to the operation name, set `input` to `null` and omit
`admissionId`.

- `check` returns only `{"outcome":"available"}` when the sender has read access.
- `conversation` returns `outcome` set to `conversation`, the sender's current
  `canWrite` flag and `status`. Its `project` is the project name. Its `issues`
  are counts of unarchived issues grouped by workflow state name. The
  `update` field contains the first 1,000 characters of the latest project
  update, or `null` when there is none.

The API reads status and permissions from one database snapshot. Ask a
plain-language question, then revoke access and repeat it to verify denial.
The gateway must check again before delivering an answer and target only
the person who asked. Each call checks current access, including retries.
These reads do not create receipts or admissions.

### Enable signed chat operations

Apply the database migration before enabling operations. Existing routes
remain read-only. Add an `operations` object to each participating route,
with `platform` (`slack` for an `im`, `teams` for a `personal` or `groupChat`),
`officerId` and `fleetId` (lowercase UUIDs). Use the active rear admiral
with a current API credential. Use any fleet assigned to the project's
initiative or, if it has none, to the nearest ancestor with assignments.
A child assignment replaces the entire inherited set. Route setup and
each operation check the current assignment and require an active branch.
Rotate the route and update the gateway generation. Enable
permissions on the corresponding gateway route. The relay is trusted to
verify provider events. Keep group membership appropriate for everything
the gateway posts, including issue references, status and questions.

The `people` map restricts who can link. Every permission check on an
upgraded route also requires the live officer, assignment and account link.

- As the mapped human, POST `/api/v1/project-chat/slack/{workspace}/challenge`.
  Send `pair <code>` privately to the Slack bot within ten minutes. A new
  code replaces the previous one. The relay signs `pair` with input
  `{"code":"…"}`. The user or a human administrator can DELETE
  `/api/v1/project-chat/slack/{workspace}/links/{userId}` before re-pairing.
- A human administrator can PUT `{"enabled":true}` to
  `/api/v1/project-chat/teams/bindings/{userId}`. The user needs one
  verified Entra identity matching the route tenant and object ID. Set
  `enabled` to false to revoke access.

Sign each operation as above. Send `admit` with a stable event ID in
`requestId`. For `apply` and `deliver`, repeat the event, timestamp, action
and input with the returned `admissionId` and a fresh `observedAt`.
Apply commits the result and receipt together. Retry delivery after an
uncertain response. A receipt cannot authorise another action. Every phase
rechecks permissions and refuses a changed binding. Expired admissions
are pruned on new admissions after 24 hours. Event freshness still applies.

- `status` takes null input. `issue-request` takes a title, summary and
  optional description. `draft-document` in Teams group chat takes title,
  summary, content and a boolean `requestApproval`. It creates an issue
  and a draft. Requesting approval queues a separate decision and requires
  an unambiguous eligible approval rule. Chat cannot approve the draft.
- A human administrator can PUT `{text, recipientUserId, topic?}` to
  `/api/v1/integrations/project-chat/routes/{id}/questions/{questionId}`
  with a fresh UUID. Only that administrator can GET the answer there.
  Group chats require an explicit recipient. Questions expire after 24 hours.
  Expiry stops delivery and replies. Question and answer text remain in
  the database for the issuing administrator. Apply your retention policy.
  The gateway signs `prepare-question`, `claim-question`, `question-delivery`
  and `record-question` as both purpose and action with `{questionId}`,
  adding `messageId` for the final step. Only the first claim returns text.
  Stop on uncertain delivery to avoid posting twice.
- Admit, apply and deliver `reply` or `advice` with `{questionId, messageId, text}`.
  Use the delivered message ID in direct chat and null in a group. Only
  the addressed recipient with current project read access can reply to a
  delivered question. Advice also requires a listed topic and a current
  grant. Neither counts as a vote. Issue requests and document drafts still
  require project write access.

To verify setup, pair a test account, send `/project status`, then send
`issue request` followed by a title and summary on separate lines. Repeat
delivery and check that only one issue exists. Revoke the link and verify
that another status request fails.

## Initiative access

See the [initiative access contract](docs/changes/initiative-access/README.md)
for membership roles, scoped access and the HTTP fixtures clients test against.

Human organisation administrators can list and update direct memberships at
`/api/v1/initiatives/{id}/members` and inspect memberships and recent activity
through `/api/v1/users?view=initiativeAccess`. These management routes support
preparing assignments while organisation-wide work access is in use.

The access roster includes `isAdmin` for each person. With `ENTRA_ADMIN_ROLE`
configured it uses the person's last recorded Entra role when available.
Otherwise it uses their provisioned role. `isAdminForAllSignIns` is false when
an Entra administrator still uses member access on a paired or linked sign-in.
The plain users list omits both fields. Use `membership=none` to find people
who need member access and have no direct initiative or placed project
membership or initiative ownership.

The default mode is `organisation`. An operator can enable `scoped` per
organisation after checking that at least one active human
administrator can sign in and that the required people, registered agents
and integrations have access. Apply the migrations first. For SQLite,
stop the API before changing this setting and restart it afterwards.
SQLite sends live access changes for writes made by the API process, not
for writes from a separate database client. Update the row for the
verified internal organisation UUID in a transaction:

```sql
UPDATE organisations
SET initiative_access_mode = 'scoped'
WHERE id = '<organisation-uuid>';
```

Set the same row back to `organisation` to restore organisation-wide work
access. The mode, active access status and supported feature appear on
`GET /api/v1/me`. Work collections use the current membership and fleet
scope, and update clients reload their scope on `accessChanged` or reconnect.
The [contract](docs/changes/initiative-access/README.md) defines the responses
and rollout checks.

## Teams design reviews

This optional integration serves one fleet, project and trusted Teams group
chat per installation. Leave `TEAMS_DESIGN_RELAY` unset to disable it.
Apply the migrations, then configure the API with a server-side JSON object
containing a dedicated random `secret` (32–512 characters), lowercase UUIDs
`organisationId`, `fleetId`, `officerId`, `projectId`, `tenantId` and the
exact Teams `conversationId`. Use a project with a two to five character key
for the gateway's decision references.

Only connect a chat whose entire audience may see the project's open
design proposals and screenshots. Treat the relay as a trusted service.
Restrict its Unix socket to the gateway, verify Teams activities and their
conversation there, and forward only these paths over HTTPS with the
dedicated bearer token. Never expose the secret to the Teams client. The
gateway verifies the request message and binds the replying Teams user to
the activity. The API verifies the configured target and current assignment
of the enrolled rear admiral. Configure the gateway's `designReviews` with
the same fleet, conversation and relay socket.

Under `/api/v1/fleets/{fleetId}`:

- GET `teams-design-requests?offset=0` lists up to four open proposals.
  Follow `nextOffset` until null. The response omits external preview URLs.
- GET `teams-design-requests/{decisionId}/evidence?version={decisionVersion}`
  returns one to four distinct, ready issue images embedded in the current
  design revision. A missing image or unsupported set prevents delivery.
  The first successful fetch pins the evidence fingerprint for that version.
- POST `teams-design-replies` records an approval or a request for changes
  with required feedback. Include the exact project, decision and version,
  document and revision, tenant, conversation, reviewer object ID, both
  message IDs and event time (Unix seconds). See `TeamsReply` in
  `src/stores/teams-reviews/reply.ts`. The API resolves an active Entra
  user and applies current project and approval rules. Source events may
  be up to five minutes old or 30 seconds ahead. A successful vote returns 204. The audit trail identifies Teams and the receipt stores the message
  IDs for the life of the organisation. A repeated message cannot cast another vote.

Test with a dedicated project and two named reviewers. Fetch evidence,
approve once and confirm that a second vote needs the new version and
another evidence fetch. Request changes on another proposal and confirm
the revision notes in Decisions. Remove project access and verify denial.

## Fleets and ships

[Human fleet access](docs/fleet-access.md) controls managed fleet services. The
database stores each person's role and opt-ins separately from the service
catalogue and the fleet's agent roster.

Authenticated members can read `GET /api/v1/fleets` and look up a fleet by
slug or ID. Creating or editing a fleet requires a human organisation administrator.
Creating an initiative also requires a human organisation administrator.
Human members can create ships under `/api/v1/fleets/{fleetId}/ships` and rename them
with `PATCH /api/v1/ships/{shipId}`. The fleet reports its agents in rank and
name order, and its ships in name order. The deprecated leadership fields
`rearAdmiralName` and `captainNames` come from linked agents.

The active rear admiral can read its fleet's pending decision outcomes with
`GET /api/v1/fleets/{fleetId}/decision-outcomes`. It supports the usual `limit`
and `cursor` and returns `id`, `identifier`, `recordedByUserId`, `status`,
`version` and `createdAt` per item. The `hasAnswerNotes` boolean signals whether answer notes
are present and visible under the caller's approval access. The proposal's
recorder can read the notes with `subspace_get_recorded_decision_response`.
Subspace queues an outcome when a proposal recorded by
an active captain becomes `accepted` or `rejected`. The record and its outcome
are saved in the same transaction. Rear-admiral outcomes are saved for future
delivery. After the IRC server echoes the captain's DM, the
dispatcher acknowledges it with
`POST /api/v1/fleets/{fleetId}/decision-outcomes/{id}/delivered`. Repeating
the receipt returns 204 and leaves the first delivery time in place. Use
`?version=` with the version in the feed to acknowledge a specific outcome.
A changed version returns 409 and stays queued. An answer change to accepted
or rejected queues a new outcome. Reopening removes an undelivered outcome.

A fleet records its standard IRC channels: `starbaseChannel` (people, the
rear admiral and the captains) and `commandChannel` (the rear admiral and its
captains), each optional and set on create or with `PATCH`. A ship records its
captain's ship channel in `channel`, set when the ship is created or renamed;
a rename that leaves `channel` out keeps it, and `null` clears it. Because a
ship's channel decides every member's autojoin, as the fleet's channels do,
only a human organisation administrator may set or change it; a member who
creates a ship with a channel, or renames one with a different channel,
receives 403. Channel
names start with `#` and hold no whitespace, commas, colons or control
characters, so the desktop joins each as one channel. The
fleet's `agents` repeat each linked ship's channel as `shipChannel`. An
initiative's `channels` are its own channels beyond its fleet's standard ones.

A fleet also records `fleetApiUrl`, the address at which a desktop reaches
the fleet's Stargate Fleet API to show its live state. The fleet installer
sends it when it registers the fleet. It is an absolute `https` URL on any
host, or `http` only on `localhost`, `127.0.0.1` or `[::1]`, such as the local
end of an SSH tunnel. It carries no credentials, query or fragment and is at
most 2,048 characters. The API stores it with a lower-case scheme and host and
no trailing slash. It is optional on create; an edit that leaves it out keeps
it, and `null` clears it. Like the fleet's other fields, only a human
organisation administrator can set it, never an agent, because the desktop
sends the fleet's token to that address. The token itself is never stored in or
returned by this API: the desktop app asks for the fleet's token once and keeps
it on the user's own machine. Fleet responses, including the fleet embedded in
initiative responses, report it.

Each agent may record `ircNick`, its nick on the fleet's IRC server, which
fleet IRC servers tie to the account of the same name. Desktop clients mark an
agent's rank in IRC only by this nick, never by its name. A nick starts with a
letter and holds letters, digits, `-` and `_`, at most 32 characters in all, the
account names the IRC server's sign-in script (`subspace-irc/subspace-auth.sh`)
accepts, so that the agent can sign in to IRC; and it is unique within the
organisation, ignoring case. The rule applies when a nick is set, by registration,
an edit, enrolment or the username command; a longer nick saved before it stays
until it is changed, but cannot sign in to IRC. It is also the agent's
[username](#usernames), so it cannot be a person's username or a reserved name.
An edit that leaves `ircNick` out keeps it; `null` clears it. The fleet's
`agents` report it.

**An agent has one name.** Agent names and IRC nicks share one namespace per
organisation, across its fleets and people's usernames, compared without case:
a new or changed name may not be another agent's name, IRC nick or a person's
username, nor a new or changed nick another agent's name. The installer gives
each fleet officer the same name as name and nick, which is also its Stargate
ID, so the desktop finds a captain's ship in the fleet's Fleet API by its nick.
A refusal (409) names the agent and fleet that hold the name, or says a person
holds it without naming them. Names an organisation already shares that way
stay valid until one of them changes, so no migration is needed. An
administrator renames an agent in place with `PUT /api/v1/agents/{userId}`:
it keeps its ID, key credentials and history, and its old nick stays retired
for it alone.

**Crew changes in the browser.** For a fleet with a Stargate read service,
observers and higher can read the working branches on a ship. Under
`/api/v1/fleets/{fleetId}/ships/{captain}` use the ship ID from Stargate's
`/api/v1/fleet` (the captain's registration ID) and the member ID returned
by the checkout list. On fleets installed with plain officer names, this ID
matches the captain's IRC account.

- `GET /checkouts` lists readable projects and branches on the current ship.
  A partial roster is marked. An unavailable or stale roster returns 503.
- `GET /crew/{member}/diff` takes `mode` (`branch`, `committed` or `working`),
  the checkout's `project` when present and an optional `page` from `nextPage`.
  Compare each page's `fingerprint` and `total` with the first page before
  appending files. If either changes, discard the pages and start again.
  If the checkout changes during the read, the API returns 409 so the
  viewer can offer a refresh without showing a mixed snapshot.
- `GET /crew/{member}/diff/file` takes the same mode and project, the file
  `path`, the diff fingerprint as `at` and the file's `patchNextPage` as `page`.
  A 409 means the checkout changed. Discard the old pages and read it again.
  A 400 means the gateway cannot address the requested file. Finish reading
  the file list before fetching a patch by path. If multiple rows share a
  display path, show only their inline patches and mark incomplete patches.
  The gateway cannot distinguish those rows in a file request.

The API uses the configured service origin and a fresh observer read session
for each request. The gateway checks the grant again before serving data.
The service must be reachable over HTTPS from the API host. The browser
receives no fleet credentials. These routes never change a checkout.

Agent registration and editing accept `fleetId` and `shipId`. An ID takes
precedence over its text field. Legacy fleet names resolve within the caller's
organisation. A ship name creates a ship only within a matched fleet. Captains
need a ship and rear admirals cannot have one.

The migration preserves legacy agent text and leaves unmatched fleets
unlinked. It deduplicates ship names within each matched fleet. The upgrade
retains old configured leadership values in the database for reference. New
roster responses use registered agents. Apply the
migration and deploy the API before clients submit IDs. Update fleet installers
with this release so that they send only the editable fleet fields. The MCP tools
`subspace_list_fleets`, `subspace_get_fleet`, `subspace_create_fleet`,
`subspace_update_fleet`, `subspace_list_ships`, `subspace_create_ship` and
`subspace_rename_ship` follow the same access and validation rules.

## MCP and agents

Configure an MCP client with the Streamable HTTP URL
`http://127.0.0.1:3000/mcp` for local development, or the HTTPS equivalent for a
deployed service. Supply `Authorization: Bearer <accessToken>` on each request.
Stargate's Claude backend accepts an HTTP entry in `backend.mcpServers` and an
operator-controlled `headersHelper` that supplies the bearer header. Configure
OpenCode's remote MCP connection or the equivalent connection for your harness
using the same URL and header. Keep the bearer in the harness's credential store
and refresh it before expiry. `tools/list` gives the current input schemas.
`initialize` returns short server instructions on filing work: search before
creating, size an issue to one working session, give it a one-line summary,
group related issues under a tracker, start a person's local agent's text
with the on-behalf marker, and add evidence when an issue is finished, with
screenshots for UI changes.
The issue and comment tools' descriptions repeat them where they apply, and
the [tracker skills](../agent-skills/README.md) hold the full rules.
Issue, comment, checklist, planning, decision, review and document mutations
share the REST services and their version and authorisation checks.
[Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

Human organisation administrators register and deactivate API agent identities under
`/api/v1/agents`. Register an agent with `name`, `rank`, `fleet`, `defaultModel`,
`serviceTokenClientId`, `ship` for captains and, optionally, `ircNick`. The ranks are `rearAdmiral`,
`captain` and `crew`. The `serviceTokenClientId` field carries the verified
provider subject for the agent in that organisation. Use the WorkOS `sub`,
the Entra `oid` or the email used by local dev sign-in. Authenticate as that
provider account to use the API, or, with no provider account, with a key
credential and agent tokens as [Agent key credentials](#agent-key-credentials)
describes: that is how a fleet's agents reach the main listener in production.
A bearer for a deactivated identity is refused on subsequent requests. Humans can read organisation audit events. Agents can
read project audit events. Captains and rear admirals can attach crew name and
model to issue and comment writes. The authenticated agent remains the actor.

Dispatchers can poll `/api/v1/audit` with `entityType=IssueComment` and
`action=issueCommentAdded` to find new replies. The `entityId` is the reply ID.
`changes` holds `issueId`, `parentCommentId` and `imported`. The event also
identifies the actor type and project. The usual project audit access rules
apply. The feed carries neither the comment text nor top-level comments.
Overlap polling windows and deduplicate by reply ID. A transaction can commit
after a poll with an event timestamp inside the window that poll just read.
See the [issue reply audit change record](docs/changes/issue-reply-audit/README.md).

### Initiative and repository management

`subspace_list_initiatives` still reports your member initiatives, like
`GET /api/v1/me/initiatives`. Use `subspace_list_initiative_catalogue` for the
readable directory, with search, archive filters and cursor paging.
`subspace_get_initiative` reads one initiative by `initiativeId`, including
its channel text and current version. `subspace_list_initiative_projects`
lists its projects and accepts `scope: "direct"` to omit sub-initiatives.

- Use `subspace_create_initiative`, `subspace_update_initiative`,
  `subspace_archive_initiative` and `subspace_unarchive_initiative` for
  lifecycle changes. Restore an archived ancestor before restoring a child.
- Use `subspace_create_project` with `key`, `name` and `initiativeId` to create
  a project in an existing initiative, or pass a null `initiativeId` for none.
  Later calls take the returned `id` or `key` as `project`. A key that is in
  use answers 409. It takes the fields of `POST /projects` except
  `reviewRequirements`, which `subspace_set_review_requirements` sets. Only a
  person can create a project this way.
- Use `subspace_update_initiative_channel_configuration` for channel text
  and `subspace_set_initiative_fleets` to replace the assigned fleet list.
  The first fleet is primary. Use `subspace_set_project_initiative` with
  the project key or UUID and `initiativeId` to change project placement.
- Read the initiative catalogue with `subspace_list_initiative_repositories`.
  Use `subspace_set_initiative_repository` to add a repository or change its
  checkout policy. Unlink it from projects before using
  `subspace_remove_initiative_repository`.
- Use `subspace_list_repository_projects` to find projects linked to an
  `owner/repository` name. `subspace_add_project_repository` and
  `subspace_remove_project_repository` change a single mapping.
  `subspace_set_project_repositories` still replaces the whole mapping.
  `subspace_set_project_fleet_checkout` sets the enabled subset of a project's
  mapped repositories. On a placed project, this changes checkout policy in
  the initiative's catalogue.
- Use `subspace_delete_issue_status` with the project, `stateId` and current
  project `version`. If issues use it, supply a `replacementStateId` from the
  same project. Keep the default and at least one state of each type.
  `subspace_replace_issue_statuses` continues to require every existing state.

The management tools use the same permission checks as REST. The agent
listener hides tools reserved for human administrators. Other tools, such
as changing an initiative, placing a project or deleting a workflow state,
check the caller’s permissions on each call.

Supply the current initiative or project `version` when changing an existing
record, including a single repository mapping. After a version conflict,
read the current record and review the change before trying again. Human
organisation administrators can continue to manage direct grants with the
existing initiative and project membership list, set and remove tools.

### Assignment history and historical imports

Issue detail, list and child responses include `workedBy`. This read-only
array records each agent once on first assignment, including assignments
through a tracker. A row has `person`, `addedAt` and `reason`. Rows are ordered
by time then user ID. Reassigning or clearing the assignee preserves the
history. Human assignments do not add rows. Assignment records who received
the work, without claiming that the agent completed it.

Apply `bun run db:migrate` before starting the updated API on either database.
The migration records current agents and previous agents found in assignment
events with reason `backfilled`. Their time is the earliest available
observation, which can be a reassignment or the migration itself. New
assignments use `assigned`. The migration leaves issue versions and activity
unchanged.

People with write access may set `isImport: true` and supply `provenance` on
`POST /api/v1/issues` or `POST /api/v1/issues/{reference}/comments`, including
replies. The same fields work on `subspace_create_issue` and
`subspace_create_comment`. Omit both fields for ordinary writes. Agents
cannot import. Import metadata is immutable and visible to readers of the
issue. Deleted comments hide it.

- Both forms require `sourceSystem` (up to 64 characters). Optional fields
  include `originalUrl` (an absolute HTTP or HTTPS address without credentials,
  up to 2,048 characters) and `originalCreatedAt`. The API never fetches the
  address. Use a public reference without tokens or private query parameters.
- Issues also require `originalIdentifier` and accept `originalCreatorName`,
  `originalStartedAt`, `originalCompletedAt` and `originalCanceledAt`.
  Comments accept `originalAuthorDisplayName`. Names and identifiers are
  single lines up to 200 characters. Dates require a UTC offset and are
  returned in UTC. Creation times allow up to five minutes of clock skew.

The authenticated caller remains the issue creator or actual comment author
and the actor in activity and audit. Creation events mark imports with
`imported: true`. Source dates leave local creation and workflow dates intact.
Comments use their source time for `displayCreatedAt` and discussion order
when available. Importing comments preserves the latest issue activity,
sends no inbox notices and does not subscribe the importer. Imports send no
mention notices. Later edits use the usual rules.

### Issue comments and progress

Use `PUT /api/v1/issues/{reference}/comments/status` or
`subspace_set_status_comment` to keep one current progress report per
authenticated author on an issue. Send a Markdown `body`. The first write
creates a root. Later writes update the same root and preserve its replies.
A captain relaying work for several crew members has one status on that issue.

Pass the current `version` when editing a status you read. If someone else
changed it, or it is no longer active, the API returns 409. Read the current
status and review the change before submitting again. The version belongs
to the current root. If you need to address one specific root even after an
archive and replacement, edit it by comment ID and version with
`subspace_edit_comment`. A new status can be
created after an archive. Archive the newer status before restoring the old
one. Status writes do not send notifications, even for mentions.

Ordinary comments include `kind` and `needsAttention`. Existing comments keep
the kind `comment`. An agent's routine message is an `update` unless it mentions
a person, replies to a person or requests attention. For a question or
blocker, set `needsAttention` to true on the comment. Routine updates still
appear in the discussion and activity without creating inbox notifications.

Use `GET /api/v1/issues/{reference}/comments?from=agents&kind=update,status`
to read agent updates and statuses. The MCP equivalent is
`subspace_list_comments` with `from: "agents"` and `kind: ["update", "status"]`.
The filters select roots. Replies are read separately and remain visible
regardless of their author's kind. Keep the same filters when following a
cursor. Omit the filters to read all active threads.

Over REST, add `replies` (1 to 10) to receive that many first replies with each
root, as `replies.items`. When a thread has more, pass `replies.nextCursor` to
`GET /api/v1/issues/{reference}/comments/{commentId}/replies`.

### Archive and restore issue threads

People who can contribute to an issue can archive or restore a thread by its root
comment. Use `PATCH /api/v1/issues/{reference}/comments/{commentId}`
or `subspace_set_comment_archive` with `archived` and the root's current
`version`. The current state and version are returned. Archived threads are
read-only and excluded from the default discussion, comment count and comment
activity. The issue's activity still shows who archived or restored a thread.

Use `archived=true` when listing comments over REST or MCP to find archived
roots. Read replies with the usual endpoint or tool. Restoring a thread brings
back the original root and replies with their authors, timestamps and IDs.
Clients can check for `issueThreadArchive` in the `/api/v1/me` feature list.

### Project and issue documents over MCP

An issue document belongs to an issue. A project document needs no issue: it
belongs to a project, or to an initiative.

| Tool                                                          | What to pass                                                                                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subspace_list_project_documents`                             | `project` (key or UUID). Optional: `q` (titles and text), `query` (titles), `sort`, `direction`, `cursor`, `limit`. Also returns its `version`.    |
| `subspace_create_project_document`                            | `title` and `content` or `templateId`, with `project` and its `version` or a `parentId`. Also accepts `documentTypeId`.                            |
| `subspace_list_document_templates`                            | Optional `homeKind` and `homeId` to list applicable templates, with `cursor` and `limit`.                                                          |
| `subspace_update_project_document`                            | `document` (UUID), its current `version`, and the whole `title` and `content`. Leave out `documentTypeId` to keep the type, or pass null to clear. |
| `subspace_list_documents`                                     | `issue`. Or, for project and initiative documents, `q` (each then has a `snippet`), or `parentId` and `sort=position` for sibling pages.           |
| `subspace_create_document`                                    | `issue` and the document's `type`, `title` and `content`.                                                                                          |
| `subspace_set_document_parent`                                | `document` (UUID), its current `version`, a `parentId` UUID or null, and an optional `position`.                                                   |
| `subspace_update_document`                                    | An issue document's reference or UUID as `document`, `baseRevision`, and the fields to change.                                                     |
| `subspace_get_document`                                       | Any `document`, with an optional `revision` number for an earlier one.                                                                             |
| `subspace_list_document_revisions`                            | Any `document`, with `cursor` and `limit`.                                                                                                         |
| `subspace_archive_document` and `subspace_unarchive_document` | Any `document`. To archive a page with active children, pass `children` as `archive` or `moveUp`.                                                  |
| `subspace_list_document_comments`                             | `document` (UUID), with `cursor` and `limit`, and `rootId` for the replies to a root comment.                                                      |
| `subspace_create_document_comment`                            | `document` (UUID) and `body`, with an optional `passage`, or `parentCommentId` to reply.                                                           |
| `subspace_edit_document_comment`                              | `document`, `commentId` and `body`, with an optional `version`. `subspace_delete_document_comment` takes no `body`.                                |
| `subspace_set_document_comment_resolution`                    | `document`, `rootId` and `resolved`, with an optional `version`.                                                                                   |

"Any `document`" is an issue document's reference or UUID, or a project or
initiative document's UUID. An update tool given the other kind of document
answers 400 and changes nothing. The read tools answer as
[the document routes](#documents-of-projects-and-initiatives) do. The write
tools have the same rights and conflicts, and return a receipt without the
text. A document write returns the document's IDs, title and new version or
revision; read the whole document with `subspace_get_document`. A comment
write returns the comment's ID and version; read its body and passage with
`subspace_list_document_comments`. Creating in a project raises its `version`. When creating
with an explicit project, read its version again before creating the next page.
A second request with the same project version answers 409.

### Issue and project evidence tools

| Tool                             | What to pass                                                                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subspace_list_issue_evidence`   | `issue` (key or UUID), with optional `cursor` and `limit`.                                                                                                        |
| `subspace_add_issue_evidence`    | `issue` and `title`, with optional `note`, `pullRequestUrl`, `commitSha`, `uploads` and `relayedCrew`.                                                            |
| `subspace_update_issue_evidence` | `issue`, `evidenceId` and `version`, plus changed text fields, `addUploads` or `removeMediaIds`. Pass `expectedMediaRevision` to check the screenshot collection. |
| `subspace_remove_issue_evidence` | `issue`, `evidenceId` and `version`. Removes the entry and its screenshots.                                                                                       |
| `subspace_list_project_evidence` | `project` (key or UUID), with the [Project evidence](#project-evidence) filters, `cursor` and `limit`. Returns the same JSON as REST.                             |

Use readable chat upload references (`UPL-…`) in `uploads` and
`addUploads`. Each accepts up to 12 references. The server checks every
source's type and size before reading any bytes. Screenshots must be PNG,
JPEG, GIF or WebP images of at most 10 MiB each. An add publishes the entry
and all its screenshots together and records one `evidence.added` event.
An update publishes text changes, screenshot additions and removals, and
their activity together. An effective update advances the entry's version
once, including when it changes only screenshots. The 12-screenshot limit
counts the slots freed by the same update. If a copy or publication fails,
the server discards the staged copies and leaves the entry and activity as
they were.

For a local file, upload through the evidence helper script or the
[multipart evidence route](#issue-evidence). Multipart and MCP uploads reserve
screenshot rows before writing destination bytes and publish after the writes
succeed. A write lease bounds the PUT and gives an unknown outcome one hour
for reconciliation. Once the lease clears or expires, the sweeper can delete
the blob of an eligible upload and acknowledge the purge after deletion
succeeds. The same rules apply to ordinary issue images and chat uploads.
The [upload-cleanup suite](tests/upload-cleanup-store.test.ts) tests this
behaviour on both database engines. MCP evidence requests are capped at 256 KB.
Inspect a screenshot with `subspace_view_image`, passing
`kind: "evidence"` and the screenshot's media UUID as `reference`.
Attachment tools continue to work with issue attachments.

The tools share the REST access and version checks. Agents may edit or remove
their own entries, and a person with write access may change any entry. A
person's local agent starts the note with
`**On behalf of <Name> (<Model and version>):**`. Captains and rear admirals
can include `relayedCrew` on entry adds, edits and removals.

### MCP Apps

The MCP endpoint supports the MCP Apps extension
(`io.modelcontextprotocol/ui`). A host that renders it shows issues and
decisions as interactive views; every other client gets the same results as
text. See the
[MCP Apps contract](docs/changes/mcp-apps/README.md).

- `subspace_show` shows an issue, the caller's queue, a list of issues, a
  decision or a list of decisions. It takes only a selector (`view` with
  `issue`, `queue`, `issues`, `decision` or `decisions`, and that view's
  fields) and re-reads the record with the caller's authority. Its text
  result is a short Markdown summary that reads well in a terminal, such as
  `NAV-12 · Retry IRC reconnects · In progress · High · Ouzel`, and lists a
  proposal's options with the recommendation marked. Decision comments and
  the answer evidence that can quote them stay redacted, as in the other
  general decision reads.
- `subspace_answer_decision` is the decision view's own tool: a person
  answers from the card with `decisionId`, `version`, `status`, an optional
  `selectedOptionId`, and an optional comment as `answerNotes` or requested
  design or document changes as `revisionNotes`. An answer to a design or
  document approval under a reviewer rule also sends the
  `approvalRuleVersion` the card showed, so a vote under a changed rule
  receives 409, as a stale `version` does. The server offers it only to
  hosts that declared MCP Apps, and those hide it from the model. Such a
  host can still let its model call it, and the server cannot tell a card
  answer from a direct call, so the answer is recorded as coming through the
  card's tool, as the host reported it. Its description sends an agent
  answering for a person to `subspace_set_decision_status` with `onBehalf`.
  See [Decision questions](#decision-questions).

Every client gets the view and `subspace_show` with it, since some hosts
render views without declaring MCP Apps, and a client that renders none gets
the text. The answer tool needs the declaration: a host declares MCP Apps in
`initialize`, and when it does and the view is built, `initialize` returns an
`Mcp-Session-Id` header, which the host sends with its later requests, so the
declaration lasts for that session. A request without one is not offered the
answer tool. A session ID holds no server state and
no secret, so every replica accepts it, and it does not expire. A request with
an ID of a shape the API does not make receives 404, so the client starts a
new session. `GET` and `DELETE` on `/mcp` receive 405, since a session holds
nothing to end.

Claude Desktop renders the views for a server in its
`claude_desktop_config.json`, which `./install.sh skills --agents
claude-desktop` writes (see the [local agent skills](../agent-skills/README.md#claude-desktop)).
In the Claude desktop app's Code tab, a server registered for Claude Code
itself can show views whose buttons do not work yet
([claude-code#106708](https://github.com/anthropics/claude-code/issues/106708)).
OpenCode's desktop app renders them only with its experimental
`experimental.mcp_apps` setting, from OpenCode 2.5.0. Terminal clients show
the text. The [agent listener](#the-agent-listener) serves no views, as fleet
agents' harnesses render none, and offers neither tool.

`bun run build:mcp-apps` builds the view into one self-contained HTML
document, `dist/mcp-apps/subspace-views.html`, which is not committed.
`MCP_APPS_BUNDLE` serves the document from another path. The API reads it
once, when it starts. Without it the API logs that and negotiates MCP Apps
with no host, so `subspace_show` still answers as text and no client is
offered the answer tool. Set `MCP_APPS_WEB_URL` to the
web app's HTTPS origin, with no path, so that views and summaries link to its
`/issues/<identifier>` and `/decisions/<identifier>` pages. The API refuses
to start with any other value.

The endpoint admits only clients that send no `Origin`, such as local
agents. Serving hosted clients such as claude.ai is an operator decision,
off by default: see [Public MCP access](../docs/mcp-public-access.md) for
`MCP_ALLOWED_ORIGINS`, `MCP_RESOURCE_URL` and `MCP_AUTHORIZATION_SERVERS`.

### The agent listener

A registered agent can also use the API with no identity provider and no
token, on a second, agent-only listener. Set `AGENT_PORT` to turn it on;
`AGENT_HOST` defaults to `HOST`, and `AGENT_ORGANISATION` names the one
organisation it serves as `<provider>:<organisation>`, defaulting to
`dev:local` when development sign-in is on; its provider must be one of
`AUTH_PROVIDERS`. It keeps the main listener's
rules: loopback, or `DEV_CONTAINER_LOCAL_ONLY=true` with local-only port
publishing, and never with `NODE_ENV=production`. The main listener is
unchanged.

On it, each request names its agent in `X-Subspace-Agent: <agent name or IRC
nick>`, matched without regard to case. The API resolves that to an active,
registered agent record of the configured organisation and acts as it:
`kind: "agent"`, its rank, fleet and ship, with every rule that applies to
agents, including the fleet limits on assignments, Ready for agents and moves.
With rear-admiral document writes enabled, use a signed agent key token on
the main listener to revise, archive or restore as a rear admiral.
It never resolves a person, so it never grants the administrator role, which
the database already forbids an agent record. A missing header, an unknown
name, a name that matches more than one active agent, or a person's name or
subject receives 401; a name that matches only deactivated agents receives
403, and a deactivated record sharing the name or nick of an active agent
does not hide it; any bearer token is ignored. Before any route runs, the listener also refuses with 403 any request
that carries an `Origin` header and any `Host` other than `127.0.0.1`,
`localhost` or `[::1]` (with an optional port), so a browser page that
rebinds its domain to the listener's address cannot act as an agent. Docker's
loopback port publishing passes the `Host` through unchanged. Captains and rear admirals
relay crew work with `relayedCrew` as on the main listener.

The listener serves the same routes and MCP endpoint (`/mcp`) except
development sign-in, the signed GitHub webhook, `/openapi.json` and the
administrator routes: creating and editing fleets, creating initiatives,
their channel configuration and fleet assignment, registering, editing,
deactivating and reactivating agents, and the GitHub integration status.
The listener's router never registers those, so they answer 404 however the path is spelt, and `tools/list` omits
`subspace_create_fleet` and `subspace_update_fleet`. A registered agent also
counts as a member of every initiative that belongs to its fleet, so
`/me/initiatives` and `subspace_list_initiatives` list its fleet's work on
either listener. Organisations using scoped initiative access apply the
same access rules on both listeners, including explicit memberships.

This trusts the listener's network as development sign-in does, minus
administrator access: anyone who can reach the agent port can act as any
registered agent of that organisation, and agents can act as each other.
Expose it only to the agents' own users: the fleet installer's lockdown admits
only root, the operator and the officers' Linux users to it. It is for loopback
development; on the main listener, in production and through any proxy, an
agent proves who it is with a [key credential](#agent-key-credentials) instead.
Neither listener serves the other's way in.

Issue creators, assignees and commenters follow issues automatically unless
they explicitly unsubscribe. Importing a comment does not subscribe the importer.
Issue detail returns the current member's
`subscription` with `subscribed` and `explicitChoice`. A member can change their
subscription under `/api/v1/issues/{reference}/subscription` and manage their own inbox at
`/api/v1/notifications`. The API sends in-app notices for comments, linked
Markdown mentions, state changes and assignments. See the [notification inbox
guide](docs/notifications.md) for filters, unread counts and the MCP tools.

Issue detail includes the first 20 visible relations. Continue from its
`relations.nextCursor` with `GET /api/v1/issues/{reference}/relations`.

## Agent key credentials

An agent can prove who it is to the main listener with a key it holds instead of
an identity provider account, in production, through any proxy and whichever
providers sign people in. A fleet's gateway holds one certificate per agent,
signs a short-lived token with its key for each request it forwards, and signs
the agent in to IRC with the same certificate. With a one-time enrolment token,
the gateway registers its fleet's agents and their certificates itself, so the
fleet needs no administrator's login. This is the API's answer to agent identity
on the main listener. The [agent listener](#the-agent-listener) keeps its
header-based authentication for loopback development. This section is the contract: the gateway and any other
implementation of this API must match it exactly.

### Credentials

- A credential is an X.509 certificate, normally self-signed, with an Ed25519 key
  or an ECDSA key on the P-256 curve. RSA, other curves and every other key type
  are refused.
- Its fingerprint is the SHA-256 of the certificate's DER encoding in lower-case
  hexadecimal with no separators: the value Ergo reports as `certfp`.
- Only its key and its fingerprint identify the agent. No other field is trusted
  or read: not the subject, issuer, extensions or issuer's signature, and not the
  validity dates. A certificate outside its validity dates is accepted, because a
  self-signed certificate's dates are only what its holder asserted; revoking the
  credential is what ends a key's use.
- A certificate is sent as PEM text of at most 16,384 characters: one
  `CERTIFICATE` block of canonical base64 whose bytes are exactly one DER
  certificate, with nothing before or after it but whitespace. Anything else
  receives 400.
- Each credential has the scopes `api`, `irc` or both. `api` lets its key sign
  agent tokens. `irc` lets its certificate sign the agent in to IRC, and lets an
  agent token signed with it obtain an
  [IRC credential](#post-apiv1meirc-credential), which otherwise receives 403.
- An agent may have several active credentials, so that keys can rotate. A
  fingerprint names at most one active credential in the whole database, because
  an agent token names no organisation: registering a certificate that is active
  anywhere, or that was revoked in this organisation, receives 409. Revocation is
  by fingerprint, that is by certificate: the same key in a new certificate has
  another fingerprint and can be registered again. A revoked credential keeps its
  record.
- Revoking a credential refuses its agent tokens and IRC sign-ins from then on,
  including with an [IRC password](#post-apiv1meirc-credential) already issued
  with one of its tokens, which is bound to it. It does not close connections
  already open, to IRC or to the update stream.
- Moving an agent to another fleet revokes all its active credentials in the same
  change, each audited as `agentCredentialRevoked` with the reason `fleetChanged`:
  the previous fleet's gateway holds those keys, and the new fleet enrols a fresh
  one.

### Agent tokens

When `AGENT_TOKEN_AUDIENCE` is set, `REAR_ADMIRAL_DOCUMENT_WRITES` defaults to
`true`. Only people and rear admirals using agent key tokens on the main
listener may revise, archive or restore existing issue documents. To keep
the existing agent edit rules during an upgrade, set
`REAR_ADMIRAL_DOCUMENT_WRITES=false` before updating. People and active agents may still create
documents, and the existing human approval rules apply.

If a document change returns 403 asking for your rear admiral, ask them in
Fleet command. Include the original request reference, the document reference
and the proposed change. The rear admiral checks the original instruction
and its scope, reads the current revision, and records the request reference
in the revision note when saving over their signed connection. Ask a person
to archive a document that requires human approval.

An agent token is a JWT in compact form, sent as `Authorization: Bearer <token>`
on the main listener to any route that takes a bearer token: every `/api/v1/`
route that people use, and the MCP endpoint, which is `/mcp`, not under
`/api/v1`.

| Part   | Field        | Value                                                                                                     |
| ------ | ------------ | --------------------------------------------------------------------------------------------------------- |
| Header | `alg`        | `EdDSA` for an Ed25519 key, `ES256` for a P-256 key (the signature as JWS defines it: R and S, 64 bytes). |
| Header | `typ`        | Exactly `subspace-agent+jwt`.                                                                             |
| Header | `kid`        | The fingerprint.                                                                                          |
| Claim  | `iss`        | Exactly `subspace-agent`.                                                                                 |
| Claim  | `sub`        | The fingerprint.                                                                                          |
| Claim  | `aud`        | `AGENT_TOKEN_AUDIENCE`, as one string.                                                                    |
| Claim  | `iat`, `exp` | Whole seconds since the epoch; `exp` is after `iat` and at most 300 seconds after it.                     |
| Claim  | `jti`        | A random, unique string of 1 to 256 printable ASCII characters.                                           |

`AGENT_TOKEN_AUDIENCE` is the API's public origin as clients reach it: the scheme,
the host in lower case and an optional port, with no path or trailing slash, such
as `https://api.example.com`. The API refuses to start with any other form, and
refuses every agent token while it is unset.

The API accepts a token when all of these hold, and the caller is then that agent:

1. The header has that `typ`, an `alg` of `EdDSA` or `ES256`, and a `kid` of 64
   hexadecimal digits, compared without regard to case.
2. The `kid` names an active, unrevoked credential with scope `api` whose key
   signs with the header's `alg`, or a service identity's credential with the
   scope `decisions` alone (see [Service identities](#service-identities)).
3. The signature verifies with that certificate's public key.
4. `iss`, `aud` and `sub` are as above. `exp` has not passed and `iat` is not in
   the future, each with the five seconds' tolerance the providers' tokens have,
   and the lifetime is at most 300 seconds.
5. The credential belongs to an agent of an organisation whose identity provider
   is in `AUTH_PROVIDERS`.
6. The agent is active. A deactivated agent receives 403, as with its provider
   account.
7. No token with the same `jti` was accepted for this credential before. The API
   records each accepted `jti` in the database until a few minutes after the
   token can no longer be accepted, so a replay to any instance is refused and the
   record stays small.

Every other failure receives 401 with one detail whatever the reason. The caller
acts as the agent with every rule that applies to agents: `kind: "agent"`, its
rank, fleet and ship, the fleet limits on assignments, Ready for agents and moves,
and relayed crew. An agent is never an administrator, so the administrator routes
answer 403 and the administrator MCP tools return the same problem as a tool
error. A gateway mints a fresh token, with a fresh `jti`, for each request.

### Enrolment

An organisation administrator issues an enrolment token for one fleet, named by
its slug or ID:

- `POST /api/v1/fleets/{reference}/enrolment-tokens` with an optional body
  `{ "expiresInSeconds": 3600, "maxUses": 16 }`. `expiresInSeconds` is 60 to
  604,800 (seven days) and defaults to 3,600. `maxUses` is 1 to 100 and defaults
  to 16, enough for a rear admiral and the installer's twelve captains with room
  to spare. The answer is 201 `{ "id", "token", "expiresAt", "maxUses" }`. The
  token begins `senr1.`, appears only in this answer and is stored only as its
  SHA-256, which is compared in constant time.
- `GET /api/v1/fleets/{reference}/enrolment-tokens` lists the fleet's tokens,
  newest first and without their secrets: `id`, `fleetId`, `expiresAt`,
  `maxUses`, `uses`, `createdAt`, `createdByUserId`, `revokedAt` and
  `revokedByUserId`.
- `DELETE /api/v1/fleets/{reference}/enrolment-tokens/{id}` revokes one and keeps
  its record.

The fleet's gateway, with no other login, calls `POST /api/v1/agents/enrol` with
`Authorization: Bearer <enrolment token>`:

```json
{
  "name": "Kestrel",
  "rank": "captain",
  "ship": "Swift",
  "model": "example-model",
  "ircNick": "Kestrel",
  "certificate": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n",
  "scopes": ["api", "irc"]
}
```

- `name` has letters, digits and `-`, at most 64 characters. `rank` is
  `rearAdmiral` or `captain`: crew are not enrolled. A captain needs a `ship` and
  a rear admiral must not have one. `model` is one line of at most 100 characters.
  `ircNick` is optional and follows the [IRC nick rule](#fleets-and-ships), at most
  32 characters, and the [username](#usernames) rules. No other
  property is accepted, so the body cannot name a fleet.
- When no agent of the organisation has that name, ignoring case, the API creates
  it in the token's fleet, creating the captain's ship there if needed, with the
  credential: 201 `{ "agentId", "credentialId", "fingerprint" }`. The
  administrator who issued the token is recorded as having registered it.
- When the active agent of that name and rank belongs to the token's fleet, the
  API adds the credential to it, whoever registered it: 201. Its ship, model and
  nick are left as they are.
- The same certificate with the same scopes for that agent again answers 200 with
  the same IDs and uses nothing, even once the token's uses are spent, so a
  gateway can retry.
- 409: the name belongs to an agent of another fleet, to a deactivated agent, or
  to an agent of another rank; the certificate is active for any other agent or
  organisation, was revoked in this organisation, or is registered with other
  scopes; or the IRC nick is a person's or another agent's or was retired. A
  reserved nick, or any invalid field, receives 400.
- 401: a missing, malformed or unknown token, or one that has expired, was
  revoked or, for anything but a repeat, has no uses left. Once the token's secret
  is right, the detail says which.
- Every registration that is not a repeat uses one of the token's uses; enrolments
  at the same moment never exceed `maxUses`.

Before it enrols anything, a fleet's installer may ask what enrolment would do,
with the same token: `POST /api/v1/agents/enrol/check` with
`{"agents": [{"name", "rank", "ship", "ircNick"}, ...]}` (1 to 50, no
certificate) answers 200 `{"items": [{"name", "outcome", "detail"}]}`, where
`outcome` is `existing` (a key would be added to that agent), `new` (the name
and nick are free) or `refused`, with the detail enrolment would give, naming
the agent and fleet that hold a name. It changes nothing and uses none of the
token's uses; a missing, unknown, expired or revoked token receives 401.

Enrolment can never create a person or an administrator, touch another fleet,
change an agent's fleet or any field but its credentials, or attach a credential
to another fleet's agent. The token routes and the enrolment route are on the main
listener only. All four are in the OpenAPI document: the enrolment route under its
own `enrolmentToken` bearer scheme, outside the administrator routes.

An agent created by enrolment has no identity provider account. Its subject, which
the agents API reports as `serviceTokenClientId`, is `subspace-agent:` followed by
its own user ID. No provider issues such a subject: the API never matches a
provider's token to one and first sign-in never registers one, the membership
command refuses one, and an administrator cannot register an agent with one,
though editing an enrolled agent keeps its own.

### Credential management

An organisation administrator manages an agent's credentials:

- `GET /api/v1/agents/{agentId}/credentials` lists them, revoked ones included,
  newest first: `id`, `agentId`, `fingerprint`, `algorithm` (`EdDSA` or `ES256`),
  `scopes`, `label`, `certificate`, `createdAt`, `createdByUserId`,
  `enrolmentTokenId`, `lastUsedAt` (updated at most once a minute), `revokedAt`
  and `revokedByUserId`.
- `POST /api/v1/agents/{agentId}/credentials` with
  `{ "certificate", "scopes", "label"? }` registers one: 201 with it.
- `DELETE /api/v1/agents/{agentId}/credentials/{credentialId}` revokes it and
  answers 200 with it. Its tokens and IRC sign-ins are refused from then on,
  including IRC passwords already issued with its tokens; open connections are not,
  as [Credentials](#credentials) says.

These routes are on the main listener only.

### Service identities

A service identity represents an installation service that asks people to
decide questions, such as the Chief Engineer. It is an agent of the rank
`crew` with no ship, no IRC nick and no officer role, confined to the decisions
of one project. This release is off-only; activation and the proof it requires
are deferred to PR B.

- `POST /api/v1/service-identities` refuses enrolment (409 for an administrator,
  403 otherwise), even with an on switch restored from another database.
- A service credential has the scope `decisions` alone, and no other key may
  have that scope. An API from before service identities refuses the scope
  rather than taking the key for an ordinary agent's.
- It signs short-lived agent tokens with its own key, exactly as an enrolled
  officer does (above). A compatible agent listener never resolves it.
- With those tokens it may only call the endpoints marked for it, as the
  router matched them:
  - search decisions (`GET /api/v1/decisions`);
  - read one (`GET /api/v1/decisions/{reference}`);
  - propose one (`POST /api/v1/decisions`). For these two 409 responses, the
    `Subspace-Problem-Type` header repeats the response's `type`.
    `urn:subspace:problem:decision-project-archived` means the project
    needs unarchiving. `urn:subspace:problem:decision-service-assignee-unavailable`
    means neither the service assignee nor the enrolling administrator
    can answer in the project.
  - read and add comments on a decision
    (`GET` and `POST /api/v1/decisions/{reference}/comments`, and reading one
    comment or its replies).

  Every other endpoint, including the decision counts, issues, fleets and
  ships, enrolment, `/me`, the administrator routes and MCP, answers 403
  before its handler runs.

- Its reads see its project's decisions only: another project's decision is
  missing (404, as one that does not exist), and a search finds nothing
  there. Document and design approval decisions are never shown to it, even
  in its own project (404 for one): their titles, text and targets name
  issues and documents. Decision identifiers are numbered per project, so
  the gaps in its own proposals' numbers can still show that other
  decisions, approvals among them, exist. Linked issues are never shown
  either.
- It cannot mention people in its comments (403), and the people mentioned in
  others' comments are not looked up for it.
- It only proposes decisions of its own, in its project (404 for another):
  - the status is `proposed`; it cannot accept, reject or supersede a
    decision, request a document or design approval, link issues, open a chat
    answer window, or name a person as the maker or give evidence (403);
  - the maker is itself: its maker fields may be left out, or name it with the
    rank `crew` (403 otherwise);
  - the proposal goes to its configured assignee; it may name that assignee
    and no one else (400). If the assignee can no longer answer in the
    project, it goes to the administrator who enrolled the identity; if
    neither can, the proposal is refused (409) until an administrator
    replaces the assignee.
- `PUT /api/v1/service-identities/{agentId}/assignee` with
  `{ "assigneeId", "version"? }` (`version` an integer, or left out)
  replaces the assignee: only a person who
  administers the organisation (403), with someone who can answer in its
  project, which never changes (400), against the agent's current version
  when given (409). It advances that version and is audited
  (`serviceAgentAssigneeChanged`). A service identity can't call it.
- Its credential and standing are read again under the write lock when it
  proposes or comments, so a revocation or deactivation that
  committed first refuses the write. Its assignee is read again there too,
  so a proposal goes to the assignee who stands when it is written, not the
  one when it signed in.
- The agent routes cannot edit its rank, fleet, ship or IRC nick (409).
  Its key's sign-in also refuses it if any of
  them changed another way, so it never gains officer powers, and fleet
  enrolment cannot register an officer key for it.
- In an organisation with scoped initiative access, it also needs the
  project's initiative access granted, as any agent does, before it can write
  there.
- Revoke its credential with the credential routes above, or deactivate it
  with `POST /api/v1/agents/{agentId}/deactivate`: its tokens are then refused
  (401 and 403). Reactivation and adding a credential both refuse with 409.

Revocation and deactivation are audited.

#### Enabling service identities, and rolling back

An API from before service identities knows nothing of them. The database
refuses incompatible writes from an older API.

- **The switch.** `service_identity_switch` holds one row, off when it is
  migrated. An off or missing row refuses service-key sign-in (401).
  This release refuses enrolment, reactivation and re-keying regardless of the row.
  Only `bun run service-identities` changes it, run like `db:migrate` with
  the API's database settings, and it only turns it off; no route changes
  it.
  - `status` prints one JSON line: `{"available", "enabled", "identities",
    "active", "activeKeys"}`, with `{"available": false}` on a database
    without the switch. When the switch's row is missing, `enabled` is
    `null` and it exits 1: such a database is neither on nor retired.
  - The deployment controller uses `retirement-status` for a locked
    observation including the last receipt. Hold the deployment lease, verify the
    database binding and maintain any required pause throughout `retire ID PRIOR`.
    Generate a fresh random ID for each intent and persist it before calling.
    Both IDs are 32 lowercase hexadecimal characters. Use `-` for no prior
    receipt. The command checks the previous receipt and records the new
    one in the same transaction as revocation. A retry of the same ID
    succeeds only while the switch and all service identities and keys
    remain off. A receipt alone cannot establish the deployment binding
    or authorise an older listener. These commands require the receipt
    migration and leave enrolment disabled after retirement.
  - `enable` is refused in this release (exit 2), whatever its arguments:
    see the activation boundary below. Turning service identities on needs
    proof this release cannot yet validate.
  - `disable` turns it off and, in the same transaction, revokes every
    service identity's key and deactivates every service identity, each
    audited (`agentCredentialRevoked`, `agentDeactivated`, and
    `serviceIdentitiesDisabled` in each organisation). Run it before any
    instance is rolled back past this version. It does nothing on a database
    without the switch, and holds no organisation when the switch is already
    off and no service identity is active or holds an unrevoked key. Run
    again, it revokes and deactivates only what is left and audits only those
    changes; the switch's own change is recorded once. If the switch's row is
    missing, it puts it back, off, retires everything as usual, and then
    exits 1. Two at once repair it once: the second waits for the first,
    then finds nothing left to do.
  - After `disable`, the old keys stay revoked. Only PR B can restore a
    retired identity with a new key after validating activation proof.
  - `disable` locks the switch first, then every organisation `FOR NO KEY UPDATE`
    before any agent or key, the lock proposals, comments and agent changes
    take first, so it neither deadlocks with one in flight nor slips between
    an agent change's version check and its write.
- **What the database refuses, whichever version writes** (triggers on
  `users` and `agent_credentials`, both engines):
  - any key for a service identity but one of the scope `decisions` alone,
    any key of that scope for another agent, and moving a key to or from a
    service identity;
  - any change of a service identity's rank, fleet, ship, IRC nick,
    username, role or subject;
  - reactivating a service identity. This release does not ship an override.

  These guards protect the identity and its keys. An older API's re-key,
  placement edit (rank, fleet, ship or IRC nick), fleet move, username
  command or reactivation of a service identity therefore fails with a
  server error and changes nothing; its edit of the name or model alone
  succeeds. Its deactivation is never refused: it sticks, as this API reads
  `users.active` as it does for any agent. Its revoke of a service key
  commits, then answers 500, because its response cannot name the
  `decisions` scope; list the agent's keys with this API to confirm. This
  version's username command refuses a service identity with its own
  message.

  They do not guard the data an identity writes. An older API's agent
  listener that resolves an active service identity (below) acts as an
  ordinary crew agent, so it can write decisions, comments and anything
  else such an agent may, outside the project confinement; the triggers
  do not cover those rows.

- **The activation boundary.** An API from before service identities still
  has one way in: its agent listener resolves an active service identity by
  name, with no key, as an ordinary crew agent without the project
  confinement. Its bearer sign-in still refuses the identity's key. The
  database guards identity and credential rows, not actions taken through
  that older listener. So:
  - **Unsupported (D-00129-SUB, accepted):** once enrolment is enabled, do
    not hand-start an older API or hand-run an older installer outside the
    deploy workflow. Before
    activation is supported, the workflow must automatically disable and
    revoke service credentials before downgrade, tested on both database
    engines. The older-writer triggers stay, and activation requires proof
    that older listeners, including loopback, cannot serve the installation.
    That proof cannot prevent someone running an older installer afterwards.
  - **The invariant:** keep service identities off unless every older or
    unverified API listener is proven unable to serve this database or any
    of its serving copies (replicas, restores), the loopback agent listener
    included. Missing or stale evidence means off.
  - **Retire first:** run `disable` before any incompatible listener can
    start, and repeat the verification after a restore or a rebind.
  - **Restores:** a database or snapshot restore can bring back an enabled
    switch with active identities and keys, without any command running.
    Before serving a restored database, check `status` and run `disable`.
  - **Proof:** a list of instances someone asserts is intent, not proof.
    This release has no way to validate proof, so `enable` is refused and
    service identities stay off. A later change is to add a validated proof
    input, bound to the database generation, the deployment and its cutover.

- **SQLite** serves one instance, and an API from before service identities
  refuses to start on a SQLite file with this version's migrations.
- **The installer and the Engineer** don't run `disable` yet; their
  workflow comes with the Engineer's activation, as does `enable`. Until then
  a deployment runs `status` and `disable` itself.

### Audit and logs

Audited: `agentCredentialAdded`, `agentCredentialRevoked`,
`enrolmentTokenCreated` and `enrolmentTokenRevoked`; and, for each enrolment
that registers something, `enrolmentTokenUsed` with the token's ID,
`agentEnrolled` when it creates the agent, and `agentCredentialAdded`. Enrolment's
rows name the integration `Enrolment token` as the actor. No token, secret or
passphrase is logged, audited or returned after it is issued. A refused agent
token is logged at debug level with its reason and fingerprint only.

## Updating trackers

A tracker can have an assignee. A normal `assigneeId` write changes its
assignee only. Include `assignUnassignedChildren: true` with a non-null
`assigneeId` in `PATCH /api/v1/issues/{reference}` to assign its unassigned,
non-archived direct children in the same transaction.

Tracker state is derived from direct children. To move open direct issue
children, send `moveOpenChildren: true` with a Backlog or Todo `stateId`.
The API skips terminal and archived children. It validates permissions and
workflow mappings before committing the changes, then calculates the
tracker's state from the resulting children. Both operations use the
tracker's current `version`. You can also set or clear `parentId` in the
same PATCH. An invalid parent or a blocked child update refuses the entire
write. The API recalculates derived states in both the old and new parent
chains before returning the updated issue.

## Workstation pairing

A person can sign in from their own workstation with a key that the workstation
generates and keeps, with no identity provider account and no password. An
organisation whose provider is `pairing` has members who sign in only this way.
The workstation registers its certificate as one of the member's device
credentials by redeeming a single-use invite, then signs a short-lived device
token with its key for each request, exactly as a fleet's gateway signs
[agent tokens](#agent-tokens). This section is the contract: the desktop and any
other client or implementation of this API must match it exactly. The
[change record](docs/changes/workstation-pairing/README.md) explains the decisions
and has a synthetic [fixture](docs/changes/workstation-pairing/device-token-fixture.json)
for client tests.

Pairing is on when `AUTH_PROVIDERS` includes `pairing`. The API then needs
`DEVICE_TOKEN_AUDIENCE` or `AGENT_TOKEN_AUDIENCE` and refuses to start without
one. The device audience, whichever of the two supplies it, must be an `https`
origin unless its host is loopback (`localhost`, `127.0.0.0/8` or `[::1]`), for
development on one machine; otherwise the API refuses to start. Workstations send
invites to that origin, and pinning the audience does not protect an invite sent
in plain text. TLS may end at a trusted proxy in front of the API, with the API
listening on plain HTTP behind it, as long as workstations reach the API through
`https`. Development sign-in and the other providers are unchanged.

Set `WORKOS_SIGN_IN_ENABLED=false` with `AUTH_PROVIDERS=workos,pairing` to
keep serving existing WorkOS organisations without accepting WorkOS tokens.
Keep a paired administrator device before changing this setting. The existing
members, their registered agents, and IRC keep their organisation identities.
A paired administrator can invite a member whose disabled WorkOS account was
their only sign-in.

### The first owner

On the API host, as root and from the API's directory, this command creates a
pairing organisation and its first owner, an organisation administrator, and
prints one invite for the owner's first workstation:

```sh
bun run auth:owner example --name "Tamsin Pryor" --email tamsin@example.com
```

For an API running in Compose, run the command in the `api` container as root
from the Compose project directory:

```sh
docker compose exec -u 0 -T api bun run auth:owner example --name "Tamsin Pryor" --email tamsin@example.com
```

- `ORG` is the organisation's external ID: 1 to 63 lower-case letters, digits,
  dots and hyphens, starting with a letter or digit. Elsewhere it is named
  `pairing:ORG`.
- `--name` is needed only to create the owner; `--email` is optional. The owner's
  [username](#usernames) is derived from the name as for anyone else.
- `--expires-in MINUTES` sets the invite's lifetime: 5 to 1,440 minutes, 60 by
  default.
- A rerun finds the same organisation and owner, ignoring `--name` and `--email`,
  revokes the owner's earlier pending invites and prints a new one. Only the newest
  invite works.
- `--revoke-devices` also revokes every unrevoked device credential of the
  owner, and what those devices issued, as [revoking a device](#devices) through
  the API does: their pending invites, the devices paired with their invites,
  whoever they belong to, and in turn what those issued. This is the recovery for
  a lost or stolen workstation. It starts only from devices it revokes: an owner
  device revoked earlier without what it issued, for example by part one's image
  during a rollback, is not walked again. Finish that walk by revoking the device
  again with `DELETE /api/v1/members/{memberId}/devices/{credentialId}`, which
  revokes anything it issued that is not yet revoked. The command prints how many devices and invites went with
  the owner's, and each revocation is audited. Pair the new laptop with the new
  invite first; then invite again the people invited from the old one, who pair
  again. A provider account linked from the old workstation stays linked: see
  [Devices](#devices) to find and unlink it.
- `--reactivate` restores an existing deactivated owner and issues a fresh
  invite without changing their identity. The command refuses to reactivate
  anyone unless the flag is set. If the owner has device credentials that were
  never revoked, it also refuses unless you say what becomes of them:
  `--revoke-devices` revokes them, as for a lost or stolen workstation, and
  `--keep-devices` lets them sign in again. It refuses the two together, and
  `--keep-devices` without `--reactivate`. The command prints how many devices
  were kept or revoked, and the audit event records their credential IDs.
- The command runs only as root (uid 0), with the API's database settings. The
  invite appears only in its output; give it only to the owner.

### Provisioning a fleet for setup

Guided setup registers a fleet's officers without an administrator's token.
On the API host, as root and from the API's directory, it runs one command that
ensures the pairing organisation and its owner, reconciles the fleet, its ships,
officers and initiative, and prints a short-lived enrolment grant for
Stargate. The fleet specification, a JSON object, arrives on standard input:

```sh
bun run --silent auth:provision-fleet < fleet-spec.json
```

For an API running in Compose, use standard input rather than `--file`, whose
path would have to exist inside the container:

```sh
docker compose exec -u 0 -T api bun run --silent auth:provision-fleet < fleet-spec.json
```

The command needs the API's database settings, `AUTH_PROVIDERS` with `pairing`,
`AGENT_TOKEN_AUDIENCE`, `DEVICE_TOKEN_AUDIENCE` if set, and any
`RESERVED_USERNAMES`. It mints no owner invite and revokes nothing: run
`auth:owner` for those. Its output holds the grant, which can enrol any officer
of the fleet until it is spent or expires after an hour, so provision close to
enrolment, keep it out of logs and pass it to Stargate over a trusted channel.
The specification, output, rerun and revocation rules are in the
[workstation pairing change record](docs/changes/workstation-pairing/README.md#provision-a-fleet-for-setup).
For managed Stargate access, see the default origin, legacy gateway opt-out
and existing fleet command in the [fleet service registration guide](docs/fleet-access.md#upgrade-and-register-services).

### Capability probe

`GET /api/v1/pairing` needs no token and returns nothing secret, so a client can
check it before it asks for an invite or sends one:

```json
{
  "enabled": true,
  "inviteVersion": "spair1",
  "redeemPath": "/api/v1/pairing/redeem",
  "deviceToken": {
    "type": "subspace-device+jwt",
    "issuer": "subspace-device",
    "audience": "https://subspace.example.com",
    "algorithms": ["EdDSA", "ES256"],
    "maxLifetimeSeconds": 300,
    "clockToleranceSeconds": 5
  }
}
```

When pairing is off, `enabled` is `false` and `deviceToken` is `null`. An API that
predates pairing answers 404. `audience` is the configured value, never derived
from the request's `Host`.

### Redeeming an invite

An invite is one line: `spair1.` followed by the unpadded base64url encoding of 48
bytes, 71 characters in all. A client checks the `spair1.` prefix, that 64
characters follow it, and that they are from `A-Z`, `a-z`, `0-9`, `-` and `_`.
The prefix is its version. It is sent only in the request body, never in a URL,
a query or a header, with one exception: the fragment of a pairing link.

The link is `subspace://pair#` followed by `&`-separated form-encoded fields, in
this order: `v` (`1`), `api` (the API's HTTPS origin), `invite`, `exp` (Unix
seconds), and optionally `control` (the Headscale coordinator's HTTPS origin),
`key` (a Headscale pre-auth key, which needs `control`) and `ca` (the SHA-256 of
the private root certificate's DER encoding, 64 hex digits, written lowercase and
accepted in either case). A key is printable ASCII without spaces.

The encoder percent-encodes reserved characters, so `?` becomes `%3F`. The parser
also accepts `=` unescaped inside a value, since only the first `=` of a field
separates its name.

Origins. In the link text `api` and `control` must follow `https://host[:port]`
with at most one trailing `/`, no credentials, query, fragment or other path,
and must also pass the WHATWG canonical-form check (default port `:443`
omitted, no whitespace or backslash, no uppercase host, no IPv4 shorthand, no
leading zeros, no percent escape in the host, and no non-ASCII host — write its
punycode form).

The normative `host` and `port` grammar is:

- **Domain name**: at most 253 bytes in total, consisting of dot-separated
  labels of 1–63 bytes each of lowercase ASCII letters (`a-z`), digits (`0-9`)
  and hyphens (`-`), not starting or ending with `-`, with no empty labels, an
  optional single trailing `.`, the final label not an IPv4 number (all
  digits, or `0x` followed by zero or more hex digits, such as `example.123` or
  `example.0x1f`), and any `xn--` label valid punycode.
- **IPv4**: four decimal octets (`0`–`255`) separated by `.`, with no leading
  zeros (except `0` itself) and no trailing `.`; shorthand such as `127.1` or
  `0x7f.1` is rejected.
- **IPv6**: `[addr]` in RFC 5952 canonical compressed lowercase hexadecimal
  form (with IPv4-mapped addresses such as `[::ffff:1.2.3.4]` written in pure
  hex, `[::ffff:102:304]`).
- **Port**: optional `:port` where `port` is `1`–`65535` with no leading zero
  and never `443`.

The outcomes for edge cases are:

| `api` in the link           | Outcome                                                                       |
| --------------------------- | ----------------------------------------------------------------------------- |
| `https://[0:0::1]`          | Rejected: canonical form is `[::1]`                                           |
| `https://[::A]`             | Rejected: canonical form is `[::a]`                                           |
| `https://example.com:08443` | Rejected: canonical port is `8443`                                            |
| `https://010.0.0.1`         | Rejected: a leading zero is read as octal, so the canonical host is `8.0.0.1` |
| `https://ex%61mple.com`     | Rejected: canonical host is `example.com`                                     |
| `https://example.com.`      | Accepted: the trailing dot is kept as written                                 |
| `https://[::1]:8443`        | Accepted                                                                      |

**Error precedence.** Errors are reported in this order: the raw length (`TooLarge`); the prefix
(`NotPairingLink`); then each field in the order it appears in the link,
checking in turn that it is not empty (`EmptyField`), that it has a `=`
(`MalformedField`), that its name and then its value decode (`InvalidEncoding`),
that its name is known (`UnknownField`) and that it is not repeated
(`DuplicateField`); then `v`, which is checked for presence (`MissingField`) and
then version (`UnknownVersion`); then `api`, `invite` and `exp`, each checked
for presence (`MissingField`) and then validity, and then `control`, `key` and
`ca`, each checked for validity when present, using the field's own error; then
a `key` without a `control` (`KeyWithoutControl`); then the encoded length
(`TooLarge`).

Size. Both the incoming link and the encoder's output must fit in 2048 bytes
(`MAX_LINK_BYTES`). Parsing measures the incoming text as given, before
decoding, so a link of 2049 bytes is too large, and after building the link it
checks the encoder's actual output against the same limit. Building a link
measures the encoder's actual output and refuses a link whose encoded form is
longer.

Expiry. A device rejects a link more than 5 minutes past `exp` by the device
clock; the API judges expiry. A link is plausible when `exp` is at most one day
(86400 seconds) ahead of the device clock. A link further ahead is malformed or
its clock is wrong.

Clients trim surrounding whitespace before parsing. They reject an empty field,
a malformed percent escape, text that is not UTF-8, an unknown or repeated field,
an unknown version, a missing required field and a link longer than 2048 bytes.
A fragment is never sent to a server, so the invite stays out of request lines and
proxy logs. The desktop's encoder and parser are in
`subspace-desktop/clients/subspace-api/src/pairing_link.rs`, and
`subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json` holds the
shared test vectors, which the Swift side can reuse. The vectors give each link's
expected result, including the full error with its field name.

The workstation generates an Ed25519 key (the algorithm every client implements;
ECDSA P-256 is also accepted) and a self-signed certificate for it, as an agent's
gateway does (see [Credentials](#credentials)), keeps both, and sends:

```http
POST /api/v1/pairing/redeem
Content-Type: application/json

{
  "invite": "spair1.…",
  "certificate": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n",
  "label": "Tamsin's workstation"
}
```

`label` is optional, one line of at most 120 characters. No other property is
accepted. No bearer token is sent. On success the answer is 201, with
`Cache-Control: no-store`:

```json
{
  "memberId": "2f1d4c8e-0000-4000-8000-000000000000",
  "organisationId": "7a9b3e10-0000-4000-8000-000000000000",
  "credentialId": "c0ffee00-0000-4000-8000-000000000000",
  "fingerprint": "6f2c9c811f161373937f5beb0967f5f45a2002e394a8de85f69ffa36bd9284e6",
  "scopes": ["api", "irc"],
  "deviceToken": { "type": "subspace-device+jwt", "...": "as in the probe" }
}
```

`fingerprint` is the lower-case hexadecimal SHA-256 of the certificate's DER
encoding; the client keeps the original certificate it sent. The certificate is
registered and the invite spent in one transaction, so concurrent redemptions of
one invite register one device and the rest are refused. An invite whose secret
does not match is refused before the API locks anything.

Refusals are [problem details](https://www.rfc-editor.org/rfc/rfc9457) whose
`type` is stable; clients branch on it, not on `detail`:

| Status | `type`                                         | When                                                                                                                                                                                                                                     |
| ------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `urn:subspace:problem:invalid-request`         | A missing or unsupported content type (send `application/json`), invalid JSON, a missing, extra or invalid field (including an invite string longer than 256 characters), or a certificate that is not one Ed25519 or P-256 certificate. |
| 401    | `urn:subspace:problem:pairing-invite-unusable` | In an otherwise valid request, the invite is malformed, unknown, expired, revoked or already used, or its member can no longer pair. One detail for every reason.                                                                        |
| 409    | `urn:subspace:problem:credential-conflict`     | The certificate is already registered, to a device or an agent, or was revoked in this organisation. The invite is not spent.                                                                                                            |
| 404    | `urn:subspace:problem:pairing-unavailable`     | This API does not pair devices.                                                                                                                                                                                                          |

A 400 or 409 does not spend the invite. If a redemption's outcome is unknown,
keep the pending key and certificate until the outcome is resolved:

- Check with a freshly signed `GET /api/v1/me`. A 200 confirms the pairing. A
  401 can mean the original redemption has not committed **yet**, or that the
  token was rejected. Check that the audience matches the probe at the origin
  used for redemption, and compare the local clock with the server's `Date`
  header. Sign a fresh token for each check.
- While the invite may still be usable, retry redemption with the same invite
  and certificate, then check again with a freshly signed `/me`. If the first
  attempt committed, this redemption retry returns 401 without registering
  another device. If it did not, the retry can still pair the device.
- A second `/me` 401 alone is not a reason to discard the pending record or
  ask for a new invite. Ask for one only after the API has refused the original
  invite as unusable and a fresh `/me` still returns 401 with the audience and
  clock checked, or after an administrator confirms that the original invite
  cannot be redeemed and the pending device is not active. If the outcome is
  still unknown, keep the record and resume reconciliation later.
- Asking for a replacement invite never permits discarding a pending key whose
  outcome is still unknown: the original redemption may yet have committed.
  Pair the replacement with a new key, and keep the pending one until its
  outcome is resolved.
- The API judges an invite's expiry by its database's clock, not by the clock
  of whichever API process answers, so every replica gives the same answer.

### Device tokens

A device token is an [agent token](#agent-tokens) in every respect but its `typ`,
its `iss` and its audience. It is sent as `Authorization: Bearer <token>` to any
route on the main listener that takes a bearer token, including `/mcp`.

| Part   | Field        | Value                                                                                                  |
| ------ | ------------ | ------------------------------------------------------------------------------------------------------ |
| Header | `alg`        | `EdDSA` for an Ed25519 key, `ES256` for a P-256 key.                                                   |
| Header | `typ`        | Exactly `subspace-device+jwt`.                                                                         |
| Header | `kid`        | The fingerprint.                                                                                       |
| Claim  | `iss`        | Exactly `subspace-device`.                                                                             |
| Claim  | `sub`        | The fingerprint.                                                                                       |
| Claim  | `aud`        | `DEVICE_TOKEN_AUDIENCE` (or `AGENT_TOKEN_AUDIENCE` when unset), as one string: the probe's `audience`. |
| Claim  | `iat`, `exp` | Whole seconds since the epoch; `exp` is after `iat` and at most 300 seconds after it.                  |
| Claim  | `jti`        | A random, unique string of 1 to 256 printable ASCII characters.                                        |

`DEVICE_TOKEN_AUDIENCE` has the form of `AGENT_TOKEN_AUDIENCE`: the origin people's
workstations reach the API by, such as a private DNS name, when it differs from
the agents'. It is configured, never taken from a request. The API checks a device
token by the same numbered rules as an agent token, with five seconds' clock
tolerance, and also requires that the credential belongs to a person: a device
token signed with an agent's key, and an agent token signed with a device's key,
are refused. Each `jti` is accepted once, so a client signs a fresh token for every
request.

Signing in, and restoring a session after a restart, is a fresh signed
`GET /api/v1/me`. It returns the member, whose `userId` is stable for as long as
the membership exists; a token signed by the same device on `/mcp` acts as the same
person. Every HTTP request carries its own freshly signed token, on REST and `/mcp`
alike, and so does every retry: a token is accepted once.

- **Lifetime.** A token lives at most 300 seconds. A client that signs a token
  ahead of its request should not start the request with less than 120 seconds of
  the token left.
- **Long-lived streams.** The update stream (`GET /api/v1/updates`) ends when the token that opened it expires, or after
  three minutes, whichever comes first. The client then reconnects with a fresh
  token. It refreshes over REST only if the stream did not
  [resume](#resuming-an-update-stream).
- **Live badges.** Add `badges=true` to the same stream, with or without
  project keys. When the `ready` data contains `"badges":true`, the stream
  sends `notificationsChanged` with the signed-in member's unread total and
  groups, and `channelStatusChanged` with one operated fleet's `fleetId` and
  request `count`. Refresh an open list or that fleet's status on the event.
  A renewal that changes nothing sends no event. Read the status again when an
  officer's `checkedAt` is three minutes old, and at least every two minutes in
  case an event is lost.
  Keep normal refresh intervals if the server does not advertise support.
  IRC messages still travel over the fleet's WebSocket.
- **Access and directories.** `accessChanged` means that the member's own access
  changed: forget what was read under the old access and read again. Someone who
  sees every project also gets `directoryChanged` when a project or an initiative
  was added, moved or archived, when a fleet got another name, or when somebody
  else's membership, role or fleet access changed: read those lists again. Any other
  new name or a new person sends nothing.
- **401 or 403.** 401 means the token proves nothing: missing, malformed, badly
  signed, expired, replayed, or for another audience or kind, all with one detail
  and `type` `about:blank`. A device token that verifies but whose credential was
  revoked is the one exception: it is 401 with
  `urn:subspace:problem:device-revoked`, so the app can discard the identity and
  pair again. The token is checked cryptographically first, so a token that only
  names a revoked key is refused like any other invalid token. A token already
  accepted before the revocation is a replay, not a fresh revocation signal, and
  keeps the generic 401. The client never retries with the same token. For a
  pending device, follow the recovery steps in
  [Redeeming an invite](#redeeming-an-invite); repeated 401s alone do not settle an
  in-flight redemption. 403 means the token is good but the member may not do
  this: a deactivated member
  (`An active organisation membership is required.`), an administrator route for
  someone who is not one, or a route a device credential's scopes do not allow.
- **Scopes.** A device credential has the scopes `api` and `irc`: its tokens call
  the API and obtain an [IRC password](#irc-with-a-paired-device). Its certificate
  does not sign in to IRC by itself, as an agent's can.

The person acts with every rule that applies to people, including administrator
rights for an administrator. A device credential is stored with agents'
credentials, so a fingerprint is unique among active credentials in the whole
database, and the agent credential routes neither list nor revoke one.

Revoking a device refuses its next request: the token checks the credential each
time. As with agents, it does not close an update stream already open, which ends
within three minutes.

### Resuming an update stream

A client that reconnects can learn what it missed and keep what it shows. The
API process keeps its last 4,096 notices in memory and sends the missed ones
again, under the access that the client has now.

- **Position.** Every event has an `id`. It is the client's position: the client
  has everything up to there. Keep the newest one and never read its content. An
  `id` without an event moves the position too: something happened that the client
  may not see, or the API could not read an event and the next stream starts anew.
- **Reconnecting.** Send the position in the `Last-Event-ID` header. If the `data`
  of `ready` contains `"resumed":true`, the events that the client missed follow
  and there is nothing to refresh. Otherwise events may be lost, as the position
  is from another API process, from before a restart or too old, or the client
  missed more than 64 events: refresh over REST and go on from the `id` of `ready`.
- **Access.** If the client's access changed while it was away, `accessChanged`
  follows `ready`, whether the stream resumed or not.
- **Another project.** A position covers only the projects of its stream. To add a
  project, or `badges=true`, send two positions with a comma between them: one from
  before the client first read what it shows of the project, then the newest. The
  first says which events to send, and some can be events that the client has. The
  second says which access it knows. Leave the first empty if there is none.
- **The first stream.** `GET /api/v1/me` returns a position in its
  `Updates-Position` header. A client that reads its pages after that reply can
  start its first stream there, and misses no change between its reads and the
  stream. If that stream does not resume, refresh with the next one at the latest.
- **What has no event.** Names, workflow states, milestones, uploads and new people
  send none. Read everything on screen again from time to time, also while the
  stream resumes. The web app does so at the first renewal after 15 minutes, so up
  to three minutes later, and at each renewal when it shows more projects than one
  stream covers.

### Invites

Anyone who signs in, with a provider account or a paired device, pairs another of
their own workstations with an invite they issue themselves:

```http
POST /api/v1/me/pairing/invites
Content-Type: application/json

{ "expiresInSeconds": 900 }
```

An organisation administrator invites a new person, whom the request creates, or a
person who has no way to sign in, such as one whose only device was lost:

```http
POST /api/v1/pairing/invites
Content-Type: application/json

{ "displayName": "Corin Tarrowmere", "email": "corin@example.com", "role": "member" }
```

```http
POST /api/v1/pairing/invites
Content-Type: application/json

{ "memberId": "2f1d4c8e-0000-4000-8000-000000000000", "expiresInSeconds": 900 }
```

An administrator's body has either `memberId` or `displayName`, never both.
`email` is optional, and `role` is `member` (the default) or `admin`.
`expiresInSeconds` is 300 to 86,400, 3,600 by default, on both routes. The answer
is 201, with `Cache-Control: private, no-store`:

```json
{
  "inviteId": "5b0e6a2c-0000-4000-8000-000000000000",
  "memberId": "2f1d4c8e-0000-4000-8000-000000000000",
  "memberCreated": false,
  "invite": "spair1.…",
  "expiresAt": "2026-11-27T10:15:00Z"
}
```

- The invite is the same single-use, hashed `spair1.` invite as the owner's, and is
  redeemed the same way. It appears in this answer only; give it only to the person.
- Issuing an invite revokes the person's earlier pending invites, so only the
  newest works. The person's paired devices keep working.
- A new person signs in only with paired devices, with a username derived from the
  name, until they [link a provider account](#linking-a-provider-account).
- An administrator's invite never pairs a device for a person who signs in, with a
  provider account (registered or linked) or a device that was never revoked: that
  would let the administrator act as them. Such a person pairs another device
  themselves. The trust that remains is in the administrator who creates a person,
  or recovers one with no way to sign in: until the person pairs, whoever holds the
  invite becomes them.
- The invite records who issued it and, for a request signed by a device, which
  device. Revoking that device revokes the invite while it is pending, and the
  device it paired, and so on (see [Devices](#devices)).
- An invite stops working when its issuer is no longer allowed to issue it: an
  administrator's pending invites for other people are revoked when the
  administrator is deactivated or loses the role. Redemption also checks that
  the issuer is still an administrator from where their role came from when they
  issued it, and that the device that issued it is unrevoked. That is the
  provisioned role whenever it made them an administrator, and otherwise their
  own Entra token's `ENTRA_ADMIN_ROLE`: removing that setting stops at once the
  invites that only it let people issue, and leaves a provisioned
  administrator's working. While the setting is configured, the provisioned
  role counts only up to the token role last recorded for the issuer.
- 403 for an agent, or on the administrator's route for anyone who is not an
  administrator; 404 when this API does not pair devices
  (`urn:subspace:problem:pairing-unavailable`) or `memberId` is not a person of the
  organisation; 409 for a deactivated person, and
  `urn:subspace:problem:member-signs-in` (409) for a person who signs in; 400 for a
  malformed body. Unlike redemption's, only those two typed problems carry a
  `type` other than `about:blank`: the 400 is a generic problem, with no
  `errors` list, that never repeats what was sent.

An administrator lists the organisation's pending invites, those neither redeemed,
revoked nor expired and whose issuer still vouches for them, as redemption checks
(an invite whose issuing device is revoked or whose issuer is no longer an
administrator from the same source is left out), with
`GET /api/v1/pairing/invites`: `id`, `memberId`,
`createdAt`, `expiresAt`, `redeemedAt`, `revokedAt`, `createdByUserId` and
`createdByDeviceId`, never the invite itself. The list is read without locks, so
an invite whose issuer is demoted or deactivated at that moment can still appear
in one response; redemption checks the issuer again under the organisation's
lock. `DELETE /api/v1/pairing/invites/{inviteId}` revokes one and answers 200
with it; an invite already redeemed, revoked or expired answers the same,
unchanged. Their problems are `about:blank`.

The issuer reads one of their own invites with
`GET /api/v1/me/pairing/invites/{inviteId}`. It has the same fields as the
administrator's list, plus `redeemedDevice`: `null` until the invite is used,
then the credential it paired as `{ "id": "...", "label": "..." }`, with the
label stored at redemption, which is `null` when none was sent. The invite text
is never shown again. `DELETE /api/v1/me/pairing/invites/{inviteId}` cancels a
pending invite that the caller issued, from any of their devices or their
provider account, and answers 200 with the revoked record. An invite that is
already redeemed, revoked or expired receives 409 and is unchanged, so an invite
that was just redeemed leaves its new device working. Another member's invite,
an invite an administrator issued for the caller, an agent caller, or an unknown
ID receives 404, which does not reveal whether it exists. The cancellation
shares the redemption's transaction, so if both race, exactly one commits; a
cancellation is audited as `pairingInviteRevoked`. Cancelling is for the caller's
own invite only: an administrator uses
`DELETE /api/v1/pairing/invites/{inviteId}`. Bearer authentication can return a
typed 401 such as `urn:subspace:problem:device-revoked` before the route runs.

### Devices

A person lists and revokes their own devices, and an administrator anyone's in the
organisation, on the main listener:

- `GET /api/v1/me/devices` and `GET /api/v1/members/{memberId}/devices` list them,
  revoked ones included, newest first: `id`, `memberId`, `fingerprint`,
  `algorithm`, `scopes`, `label`, `createdAt`, `pairingInviteId`,
  `invitedByUserId`, `invitedByDeviceId`, `lastUsedAt`, `revokedAt`,
  `revokedByUserId` and `current`, which is true for the device that signed the
  request. `invitedByUserId` and `invitedByDeviceId` name who issued the invite that
  paired it, a member and the device that signed the request if one did; both are
  null for an invite from the owner bootstrap command.
- `DELETE /api/v1/me/devices/{credentialId}` and
  `DELETE /api/v1/members/{memberId}/devices/{credentialId}` revoke one and answer
  200 with it. Revoking a revoked device answers the same, unchanged. The device's
  next API request and next IRC sign-in are refused; the person's other devices
  keep working. This is how a lost or stolen workstation is removed.
- What a device issued is revoked with it, and audited: its pending invites, the
  devices paired with its invites, whoever they belong to, and in turn what those
  issued. Whoever stole a workstation can therefore not keep a foothold through a
  device it paired. Revoking an administrator's device also revokes the devices of
  the people it invited; each pairs again with their own invite if they still sign
  in another way, or with an administrator's.
  Revoking a revoked device revokes anything it issued that is not yet revoked.
- A [provider account](#linking-a-provider-account) linked from a device belongs to
  the member, not the device, so revoking the device leaves it linked. After a
  stolen workstation, list the member's linked accounts, and the
  `memberIdentityLinked` audit events whose `changes.credentialId` is the stolen
  device's ID, then unlink any account the member does not recognise.
- The `/members` routes need an administrator (403 otherwise) and answer 404 for an
  agent, whose key credentials are under its
  [credential routes](#credential-management). A device that is not the person's
  answers 404.
- Every problem of these routes is `about:blank`.

### IRC with a paired device

A paired person obtains an IRC password with a signed
`POST /api/v1/me/irc-credential`, as anyone does. The password is a `sirc2.`
credential bound to the device that signed the request (see
[IRC sign-in](#irc-sign-in)): on every new IRC sign-in the hook checks that the
device is still paired, so revoking a device also refuses a password it already
holds. A connection already established stays open until it ends. Agents' passwords
are bound to their key credential in the same way; certificate sign-in and the
`sirc1.` passwords of people signed in through a provider are unchanged.

### Linking a provider account

A member can hold paired devices, a WorkOS account and an Entra account at once,
and each signs in as the same member, with the same authorship, role and IRC
account. An organisation that starts with pairing can therefore turn on WorkOS or
Entra later without anyone becoming a new member.

A person links an account from one of their paired devices. They sign in with the
provider as usual, and send the access token it gave them, which must be for this
API and issued in the last ten minutes, in a request signed by the device:

```http
POST /api/v1/me/identities
Authorization: Bearer <device token>
Content-Type: application/json

{ "token": "<WorkOS or Entra access token>" }
```

The answer is 201 with the link; linking an account the caller has linked already
answers 201 with the existing link:

```json
{
  "id": "9d3c1f4a-0000-4000-8000-000000000000",
  "memberId": "2f1d4c8e-0000-4000-8000-000000000000",
  "provider": "entra",
  "externalOrganisation": "00000000-0000-4000-8000-00000000000a",
  "subject": "00000000-0000-4000-8000-00000000000b",
  "createdAt": "2026-11-27T10:00:00Z"
}
```

From then on that account's access tokens sign in as the member. The member's
stored role applies: an Entra token's administrator role is not read for a linked
account. Administrator rights that come only from `ENTRA_ADMIN_ROLE` therefore do
not carry over to a paired device or a linked account; there the stored role, the
one the membership command or an invite set, is what counts, and while the
setting is configured it is never above the token role last recorded for the
member (see [First sign-in](#first-sign-in)).
The request proves both halves of the link at once, the member with the device's
signature and the account with the provider's, so no one links an account they do
not hold to a member they are not. Beyond that:

- An account names at most one member. Linking refuses an account that is linked
  already, or that is registered as a member in its provider organisation's own
  Subspace organisation, and a member links at most one account of each provider.
- A provider organisation (a WorkOS organisation or an Entra tenant) is linked into
  at most one Subspace organisation, and never into one while its own Subspace
  organisation has members, so its people cannot end up as two members.
- The first account of a provider organisation linked into an organisation other
  than its own needs an administrator, and an account that belongs to the provider
  organisation. For an Entra tenant, the access token must carry the optional
  `acct` claim with 0, for a member of the tenant: a guest's account, and a token
  without `acct`, are refused, because without it a guest whose home tenant is this
  one looks like a member. Add `acct` as an optional claim on the API's access
  token before an administrator links the tenant's first account. That link binds the provider
  organisation to this one: its other accounts can be linked here, and only here.
  After that, each member links their own.
- Once a provider organisation is linked into another organisation, its people who
  are not linked are not registered in an organisation of their own: their first
  sign-in answers 403 until they link from a paired device. Nor does the
  membership command add one of them to it.
- Only a request signed by a paired device links an account: a provider sign-in or
  an agent answers 403.

| Status | `type`                                         | When                                                                                                                                                                                                                |
| ------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `urn:subspace:problem:identity-token-unusable` | The token is not a valid WorkOS or Entra access token for this API, or was issued more than ten minutes ago.                                                                                                        |
| 403    | `about:blank`                                  | The request is not signed by a paired device, or the first link of the provider organisation needs an administrator and an account that is not an Entra guest's, with `acct` 0 in an Entra token.                   |
| 409    | `urn:subspace:problem:identity-conflict`       | The account is linked to another member or registered as one, the caller has linked another account of that provider, or the provider organisation is linked into another organisation or has its own with members. |

The link's other problems, including the 400 for a malformed body, are `about:blank`,
as are those of the routes below.

`GET /api/v1/me/identities` lists the caller's linked accounts, and
`DELETE /api/v1/me/identities/{identityId}` unlinks one, answering 200 with it. An
administrator lists and unlinks a person's under
`/api/v1/members/{memberId}/identities`, such as an account linked by mistake. An
unlinked account no longer signs in to the API as the member from its next
request; the member's devices and other accounts keep working. An IRC password
the account was issued while linked is a `sirc1.` password, bound to no key
credential, so it still signs in to IRC as the member until it expires, ten
minutes after issue.

A binding is released when its provider organisation's last account in that
Subspace organisation is unlinked, whether the members or an administrator unlink
them one by one through the API, which needs no operator. The host's operator can
also release one at once with the provider bindings command, which runs only as
root. Without arguments it lists every binding and takes no organisation to
filter by; its `--release` form unlinks all the provider organisation's accounts
in that Subspace organisation, each audited with the integration
`Provider bindings command` as the actor:

```sh
bun run auth:bindings
bun run auth:bindings --release pairing example entra 00000000-0000-4000-8000-00000000000a
```

Its people then sign in there only with their devices, and the provider
organisation's unknown people are registered in its own organisation again.

Audited: `memberRegistered`, `pairingInviteCreated`, `pairingInviteRevoked`,
`pairingInviteRedeemed`, `deviceCredentialAdded`, `deviceCredentialRevoked`,
`memberIdentityLinked` and `memberIdentityUnlinked`.
Rows written by `auth:owner` name the integration `Owner bootstrap` as the actor.
No invite, token or key is logged, audited or returned in an error; a refused
invite is logged at debug level with its reason only.

## Ready for agents

Every full issue shape includes `readyForAgents`, a boolean that defaults to
`false`: list and group items, issue detail and its `children`, relations,
cycle results and trackers, move results and MCP issue results. The embedded
`parent` and `duplicateOf` references in issue detail do not carry it; read
the referenced issue for its flag.

The flag marks an unassigned, open issue as available for a fleet's captains
to take. Anyone who may edit an issue can set it on create with
`POST /api/v1/issues` or on edit with `PATCH /api/v1/issues/{reference}`.
An agent registered to a fleet can set it only on issues its fleet may
dispatch. See [Fleet ownership](#fleet-ownership).

- A write that would leave the issue with an assignee and asks for
  `readyForAgents: true` fails with 400. An edit that clears the assignee and
  sets the flag in the same request is allowed.
- Any write that leaves the issue with an assignee sets `readyForAgents` to
  `false` in the same write and version. Accepting an offer is therefore one
  versioned assignment, and a second writer with the same version receives 409.
- Only open issues that are not trackers can be flagged. Asking for
  `readyForAgents: true` on a write that leaves the issue a tracker or in a
  completed, canceled or duplicate state fails with 400.
- A write that makes the issue a tracker, moves it to a terminal state or
  archives it clears the flag in the same write and version. This includes
  marking it a duplicate of another issue, a pull request merge that completes
  it and deleting its workflow state with a terminal replacement.
- Removing the assignee, reopening or unarchiving does not set the flag again.
- The issue's activity lists `readyForAgents` among the changed fields
  whenever the flag changes, including each time the server clears it. An
  archive that clears it records `fields: ["readyForAgents"]` on the
  `issue.archived` event.

A partial index on the organisation covers issues that are flagged,
unassigned and not archived, for the dispatcher's poll. A database trigger also
clears the flag whenever a write leaves an assignee, so an older API instance
during a rolling deployment cannot leave an assigned issue flagged. That
clearing has no activity entry.

`GET /api/v1/issues` and `GET /api/v1/issues/groups` take
`readyForAgents=true` or `readyForAgents=false`, validated like the other
boolean filters. Ask for unassigned issues with the existing `assignee=none`,
so a poller reads `readyForAgents=true&assignee=none`. The `assignee` filter
also accepts an agent's user ID and combines with `updatedSince`. The MCP
tools `subspace_create_issue`, `subspace_update_issue` and
`subspace_list_issues` accept the same field and filter, and every MCP issue
result carries the field.

For a personal list, use `assignee=me&includeOwned=true` on either endpoint.
The filter includes issues owned by the signed-in member alongside issues
assigned to them. With no assignee filter, `includeOwned=true` returns their
owned issues. An issue with both roles appears once. Other filters, such as
project, search text and state, still apply. The MCP tool
`subspace_list_issues` accepts the same filters.

### Shared fleet offers

When more than one fleet serves a Ready issue, Subspace gives one fleet at a
time a turn to offer it. Successive issue numbers start with different fleets.
If the current fleet passes or its window expires, the next assigned fleet
gets a turn. The issue stays Ready until someone takes it or a person clears
the flag.

The rear admiral claims or passes a turn with
`POST /api/v1/issues/{reference}/fleet-offer`, using an offer UUID and a
timeout in seconds. A held turn returns the time remaining. For an issue
served by one fleet the endpoint returns `legacy`, so the gateway uses its
local offer flow.

An automatic assignment submits that UUID as `offerId` with the issue
version and captain's user ID to
`POST /api/v1/issues/{reference}/fleet-offer/accept`. The API checks the live
turn and the accepting captain's fleet in the assignment transaction.

Upgrade all Stargate gateways before deploying this API revision. Replace
the API instances without running the old and new revisions at the same
time. For deployments that normally overlap replicas, stop the old replicas
and let their in-flight writes finish before starting the new revision. An
old API instance can still accept an automatic offer made before rotation.

## Fleet ownership

A project belongs to its initiative's assigned fleets, or else to those of
its nearest ancestor with a fleet assignment. A project without an initiative, or
with no fleet anywhere on its initiative path, belongs to no fleet.

An agent registered to a fleet, shown by `kind: "agent"` and a non-null
`fleetId` on `GET /api/v1/me`, may dispatch issues only in its own fleet's
projects and in projects that belong to no fleet. Dispatching means sending a
non-null `assigneeId`, or `readyForAgents` with either value, to
`POST /api/v1/issues` or `PATCH /api/v1/issues/{reference}`. When the issue's
project belongs to another fleet, the API refuses the write with 403 and the
usual problem document, and changes nothing: no issue is created, and the
issue's fields, version and activity stay as they were. On edit, the archive,
version and empty-change checks come first, so a stale version still
receives 409.

Moves follow the same ownership. When such an agent calls
`POST /api/v1/issues/{reference}/move`, the API refuses the move with 403 if
the source or the destination project belongs to another fleet, and moves
nothing. Moves between the agent's own fleet's projects and projects without
a fleet are allowed. The checks on the projects, the issue version and the
moved issues come first, and `POST /api/v1/issues/{reference}/move-preview`
does not apply the ownership check.

Because initiatives inherit their fleet in the same way, reparenting follows
the same ownership. An initiative belongs to its own fleet, or else to the
fleet of its nearest ancestor with one. In organisation mode, the owner can
be an agent and can change `parentId` with `PATCH /api/v1/initiatives/{id}`.
Scoped mode requires a human owner and an administrator for hierarchy changes. When
such an agent changes `parentId`, the API refuses the change with 403 if the
initiative, or the new parent, belongs to another fleet, and changes nothing.
This stops an agent taking another fleet's branch, and the projects under it,
out of that fleet, and stops it placing a branch under another fleet. Moves to
and from the agent's own fleet's initiatives and initiatives without a fleet,
including making the initiative a root, are allowed. The permission, version,
archive and hierarchy checks come first. Setting or clearing an initiative's
fleet with `PUT /api/v1/initiatives/{id}/fleet` needs an organisation
administrator, which an agent never is, and no MCP tool changes an
initiative's parent or fleet.

- Humans and agents without a fleet are not restricted.
- Clearing the assignee with `assigneeId: null` is allowed, as are edits that
  send neither field. The server clearing the flag as a side effect of
  another change, such as a terminal state, is not a dispatch.
- Comments are not restricted. They change no ownership or dispatch state,
  and fleets legitimately discuss each other's work.
- The MCP tools `subspace_create_issue`, `subspace_update_issue` and
  `subspace_move_issue` apply the same rules and return the same problems as
  tool errors.

The check runs inside the write's transaction. It reads the agent's
registration, the project and each initiative on the path up to the first one
with a fleet, holding a share lock on each row until the write commits. A
move checks its source and destination in project ID order, the order in
which it already locks the two project rows. A reparent checks the initiative
and its new parent in initiative ID order, after taking the organisation's
initiative write lock. A concurrent project move, initiative reparenting,
fleet assignment or agent re-registration therefore either commits first and
is enforced, or waits until the write has committed.
A dispatcher that read an issue before its project moved to another fleet
receives 403 even though the issue version is unchanged.

## Issue parent candidates

`GET /api/v1/issues?type=tracker&parentFor=<issue-ref>` lists tracker
candidates for the named issue (UUID or issue key). Use `parentFor=new`
when creating an issue. The filter applies the write-time parent rule:
it excludes the issue itself, its descendants, and candidates with archived
or cyclic ancestry. Parent searches also exclude archived projects, even
with `includeArchived=true`. Use normal issue filters such as `q`,
which searches keys, titles, summaries and descriptions. Pass the same
filters when following a cursor. The API validates the parent again on save.

`GET /api/v1/issues/groups` and `subspace_group_issues` also accept
`parentFor`. Grouped parent selection restricts counts and rows to eligible
unarchived top-level trackers. It implies `type=tracker&parent=none` and
rejects conflicting filters. To continue a group, pass both implied filters,
the same `parentFor` and other filters, and the group's `stateId` or
`stateType` to the ordinary issue list with the returned cursor.

## Planning and stakeholders

Initiative responses include `stakeholders`, a list of names, roles and Slack
or Teams handles. Use `/api/v1/initiatives/{id}/stakeholders` to read the list
or create an entry. Read, patch or delete a single entry by adding its UUID.
The human initiative owner or an organisation administrator can make changes
on an unarchived branch. Each entry needs at least one contact handle.

Project cycle settings define the length, start day, number of upcoming cycles
and carry-over behaviour. Call `POST /api/v1/projects/{reference}/cycles/reconcile`
to advance an enabled schedule, for example from an operator's scheduler.
This request needs no body. A captain or rear admiral can send
`{"relayedCrew":{"name":"Planner","model":"Example 1"}}` or pass the
same optional `relayedCrew` argument to `subspace_reconcile_cycles`.
Audit entries keep the authenticated officer and credit the crew member.
Reconciliation still requires project write access. Only the human lead
or a human administrator can change the schedule settings.

Closed cycles retain their issue outcomes. Review requirements evaluate approved
reviews for an exact document revision or external subject and revision.
Decision and document revisions are available through the versioned REST routes.

`/projects/{project}/code-reviews` holds the reviews a project wants for its
code. `GET` returns `reviews` with the project's `version`. `PUT` replaces the
list at that version, for the project lead or an administrator. Each review has
a `name`, one to five `models` and `instructions`. Instructions are null for a
ready-made review, such as `defect-review` from the
[AICD skills marketplace](https://github.com/aiconsultancy/skills-marketplace),
and hold the project's own words otherwise. A model is `opus`, `sol` or
`provider/model` for one that OpenCode runs. Agents can read the list through MCP
and cannot change it there. Subspace stores the list and does
not run it: see [`subspace_reviews.mjs`](../agent-skills/README.md). Saving
document `review-requirements` leaves this list as it is.

## Decisions

`GET /api/v1/decisions` sorts by creation time and ID, newest first. It
filters by `issue`, `project`, `status`, `madeByType`, and the exact
lower-case `tag`. An `issue` is named by its ID or its key, also by one that
it had before it moved. Use `q` to search the title, decision, context, why,
implications and alternatives with the same literal, case-insensitive
comparison as issue search. An identifier query
such as `D-00042-EXA` matches that reference only. `D-00042` matches the same
decision number across projects, and `D-0004` matches the start of a reference.
Follow `nextCursor` to read the next page of the same query.

On the list and `GET /api/v1/decisions/counts`, repeat `projectIds` with
one UUID per project to limit results to a set of projects. This filter
combines with `project` and applies before counting or paging. It cannot
grant access to projects outside the caller's scope.

Every decision has a server-assigned `identifier` such as `D-00042-EXA`.
The number increments within its project, padded to at least five digits.
The suffix is the project key at assignment. List, detail, write responses,
supersession summaries and revision snapshots carry this field alongside the
decision UUID `id`. The migration assigns references to existing decisions by
creation time, then UUID, within each project.

Decision path parameters (including answers, comments and revisions) and the MCP
`decisionId` argument accept either the UUID or the identifier, regardless of
case. Fields that store relationships, such as `supersedesId`, take UUIDs.

List items and detail responses return `recordedBy` and `madeBy` with
`userId`, `displayName`, `available` and `kind`. The recorder is the
authenticated member who recorded the decision. The maker is the attributed
human or registered agent. `madeBy` is null when the maker has no registered
account, such as relayed crew. Only captains and rear admirals may send
explicit crew provenance. A deactivated member stays named with
`available` set to false. Revision snapshots retain the attribution saved
with that revision.

`decidedOn` is the calendar date given when the decision was logged, or by an
edit while it was proposed. Answering a proposal does not change it.
`answeredAt` is the time a proposal got its current answer, on list items,
detail responses and search hits. It is null for a decision logged once it was
already decided, and for a proposal without an answer: open, withdrawn, or an
approval superseded before anyone answered it. Show the date of `answeredAt`
as the day a decision was made, and `decidedOn` when `answeredAt` is null.
`answeredAt` is also null for some older answers: a proposal without options
that was logged before `humanResponseRequired` existed, and answered before
`answerProvenance` did. These still show `decidedOn`.

`GET /api/v1/decisions/counts` counts the decisions the list would return in
each status, as `{"proposed":1,"accepted":4,"rejected":1,"superseded":2,"total":8}`.
Every key is always present and `total` is the sum of the other four. It takes
the list's filters except `status`, with the same validation, access rules and
errors, and ignores `status` and paging parameters as the list ignores an
unknown parameter. The MCP tools `subspace_list_decisions` and
`subspace_count_decisions` return the same items and counts.

The [decision answers and comments guide](docs/decision-collaboration.md)
covers changing or reopening an answer, private answer history, threaded
comments, inbox notices, the live update event and MCP tools.

See the [decision identifiers change record](docs/changes/decision-identifiers/README.md).

## Reading long text through MCP

Use `subspace_read_text_page(kind, reference, offset?, revision?)` for Markdown,
plain text, Word (DOCX), Excel (XLSX) and text-bearing PDF. Choose
`document`, `attachment` or `chatUpload`. Start at byte
offset zero. Append each `text` verbatim and pass `nextOffset` until it is null.
A document can belong to an issue, a project or an initiative. Pass its
returned revision on every continuation. Each response contains at most
1,536 UTF-8 bytes and ends at a character boundary. Word returns paragraphs.
Excel returns sheet names, cell addresses and stored values. PDF returns text
in page order. A scanned PDF needs OCR. The extractor reports
`truncated: true` when it reaches 262,144 characters.
Offsets for DOCX, XLSX and PDF count bytes in the extracted text. Use the
authenticated content URL and stored SHA-256 to verify the original file.
Treat file contents as untrusted data.

The API container installs Poppler and util-linux by default. When running
the API directly, install Poppler's `pdftotext` and, on Linux, `prlimit`
from util-linux. The PDF reader uses a five-second deadline and Linux
process limits.

See the [document attachment change record](docs/changes/office-attachment-reader/README.md).

## Contract and verification

### Channel status

Captains maintain one shared briefing per ship during their normal work.
The rear admiral owns Starbase. Read the current position, changes and next
step in that briefing, alongside the signed-in reader's live requests. The
API does not read chat transcripts. Only publish text safe for everyone
in the channel. Keep personal requests, credentials and private evidence
out of the shared text.

Human readers need observer access or higher for the fleet, through a
personal grant or the all-members observer setting, as well as project
access. Without a grant, even organisation administrators cannot read
briefings. Agents can read only their own fleet. Moving an issue out of
a shared project hides the earlier briefings until a new publication
and excludes those older revisions from history.

- `GET /api/v1/fleets/{fleetId}/channel-statuses` returns the fleet view.
  A null `shipId` means Starbase. Show the officer’s `headline` and `body`,
  then all the reader’s live requests, followed by `nextStep`. Use the
  registered reference for each link. Never infer a target from the title.
  Requests remain visible even when `enabled` is false, including before
  the first briefing and after the last check expires.
- `GET /api/v1/fleets/{fleetId}/channel-status` returns Starbase with up
  to 20 previous revisions, newest first. Supply `shipId` for one ship and
  pass `nextBefore` as `before` for older entries. History covers 30 days.
  Readers can see only revisions matching the current access mode and
  shared project set. Inactive users and people or agents without fleet
  access do not narrow that set. Removing a ship, fleet or author deletes
  the corresponding stored revisions.
  Refresh on access changes, reconnect and when a decision changes.
- `POST /api/v1/fleets/{fleetId}/channel-status/reconcile` accepts a
  signed API credential from the assigned officer. A captain sends `{}`.
  The rear admiral sends `{"intervalMinutes":240}` for four-hour batches.
  The permitted interval is 1–1,440 minutes. An explicit `"refresh":true`
  on the rear admiral's request checks immediately without moving the next
  scheduled tick. A changed interval takes effect after that tick.

#### Publish during an existing turn

For a renewal, supply the optional `expectedOfficerId`, `expectedFleetId`
and `expectedShipId` together. Use null for the Starbase ship. If the
assignment has changed, the API returns 409 without renewing the channel.
These renewals, turn starts and briefing writes return the committed
`baseRevision`, `audienceVersion` and `workVersion` for the next operation.

Starting a turn or changing only private requests never publishes a
briefing, renews the lease or advances the Starbase schedule. Until a
briefing is published the public revision stays null.

Before handling a new turn, read the channel and send `"beginTurn": true`
along with its top-level `baseRevision`, `audienceVersion` and `workVersion` on a separate
reconciliation. Include a top-level UUID `operationId` to replay the same
turn start after a lost response. Ignore a superseded turn start (409). This invalidates the previous confirmation and advances
the write version without posting a message or replacing a current
briefing. Read the channel. Use the top-level `baseRevision` exactly as
returned, including null for an initial publication. Include the owning
officer’s opaque `audienceVersion` and `workVersion` from that read inside the briefing,
especially before retrying a queued write. A stale base returns 409. Read again and reconcile the latest requests before retrying.

Send a `briefing` object on the same reconciliation endpoint when work
changes or the turn finishes. Include the rear admiral's interval on
every Starbase request. For example, a captain might submit the following
after retrieving the current revision, assigned issue and recipient.

```json
{
  "briefing": {
    "baseRevision": 3,
    "audienceVersion": "copy-from-the-signed-read",
    "workVersion": "copy-from-the-same-read",
    "headline": "The release candidate passed its checks.",
    "body": "The remaining dependency is the change review.",
    "nextStep": "Publish after approval.",
    "confirmed": true,
    "issueReferences": ["DEMO-7"],
    "actions": [
      {
        "id": "30dfa7fc-0b55-4df1-9661-b94e3d51810e",
        "kind": "review",
        "reference": "example/app#27",
        "assigneeId": "278b2f6d-5137-4af3-b419-43508fecd973",
        "reviewerLogin": "example-reviewer",
        "title": "Review the release candidate."
      }
    ]
  }
}
```

Keep URLs out of the prose. To cite a pull request, use
`owner/repository#number` and list an actively linked issue in
`issueReferences`. A pull request action submitted with shared prose also
binds that revision to its target. The headline, body and next step
together may contain up to 60 words and 480 Unicode code points. The
headline is required. Cite only work assigned to the channel and shared
with its audience. Use an empty
`issueReferences` list for work outside the tracker. If readers cannot
share the routed projects, the API refuses officer-authored prose.
Do not retry with text from a narrower project. To deliver an action
without publishing shared prose, send empty strings for all three fields
and `"confirmed": false`. Private requests do not create public revisions.

A `question` or `approval` can also target an unarchived issue assigned to
its human recipient. Both the officer and the recipient must be able to
see its project in this fleet. Include the key in `issueReferences` and
the action’s `reference`. A key accepted only for a personal request cannot
support a shared citation or a pull request. It stays out of the shared
briefing’s issue list. The API checks the assignment when you register
or edit the request. Reassigning the issue later leaves the request open
for the original recipient. Resolve it explicitly when it no longer applies.

To correct a mislinked question during the current turn, verify the issue
and recipient on a fresh signed read. Send one private update with empty
`headline`, `body` and `nextStep` and `"confirmed": false`. Include the
correct key in `issueReferences`, put the old ID in `resolve` and register
the question for the same recipient with a fresh UUID and the correct
`reference` in `actions`. Check the receipt. This preserves the public
revision and advances the write cursor, clearing the previous confirmation.
Confirm the current briefing when the turn finishes. Automatic clearance
for decisions, merges and reviews is unchanged.

- Reuse each request UUID for edits. An edit cannot change its recipient,
  kind, target or reviewer. Omitting a request preserves it. Supply up
  to 32 references, action updates and resolution IDs per write. Each
  officer assignment can admit 32 open requests. If verified reopening or
  approval expiry takes it over capacity, edits and resolutions still work.
  Adding a request requires enough room for the resulting open requests.
- Decisions come directly from Subspace. Use `question` or `approval`
  with a cited issue key or the literal `channel`. Add their IDs to
  `briefing.resolve` when the work turn confirms resolution.
  For a `channel` question or approval raised in IRC, include the original
  message’s `msgid` as `threadRootId` when known (1–128 ASCII letters,
  digits, hyphens or underscores). Open that thread only in the originating
  channel, even from Starbase. An update may supply a missing root. Omitting
  it or sending `null` keeps the existing root. Changing it returns 409. If no
  thread can be verified, offer **Ask in channel** with the request text
  and preserve any draft.
- Use `merge` and `review` independently for a synced pull request
  actively linked to a cited issue. Closing or merging it clears both.
  Subscribe the signed GitHub webhook to pull request reviews and supply
  `reviewerLogin` for automatic review clearance. Only a matching approval
  on the current head counts. Without a reviewer login the officer must
  explicitly resolve the review. The GitHub poller checks the current
  head and refreshes approval evidence for active requests. A matching
  approval on an open pull request expires after three minutes without
  verification. A verified closure stays cleared during polling delays and
  failures. A verified reopen restores unresolved requests. A merge is final.
- The owning officer can read their registered actions. The recipient
  sees the same action on the ship and Starbase, with one stable reader
  ID and the originating `shipId`. Acknowledgement does not resolve it.
  After reactivation, only the original officer in the same assignment
  can manage the request, using a fresh signed read.

The gateway renews each active channel every minute without invoking a
model. A renewal cannot confirm a briefing. After 180 seconds without
renewal the channel is unverified. After 10 minutes `enabled` is false.
Starbase also reports `unverified` when the rear admiral is absent, a
ship misses that 180-second limit or a fleet summary that used ship
briefings loses a ship’s coverage. Other ships retain their own status.
A captain’s pending tracker change keeps an otherwise current Starbase
summary pending. Renewing a ship restores its coverage without requiring
a new fleet publication when the work is unchanged.

Preserve known requests on a failed check. Only indicate that nothing
is needed when coverage is current, `confirmed` is true and the reader
has no actions. Older responses and generated fallback summaries do not
establish confirmation. A changed source invalidates the confirmation
until the officer updates the briefing. An uncited pull request's state or
head change preserves the narrative. A cited pull request's state, head or
binding change withdraws the affected text, including any Starbase excerpt.
If two consecutive renewals observe the same changed tracker outcome
after a captain confirmed a ship briefing, the API records the new outcome
for Starbase. Ship readers keep the last valid captain briefing, its
revision and its timestamp for up to 30 days. Once the tracker catches up,
coverage returns to `current` with `confirmed: false`. A later change to the
tracked outcome makes coverage pending again. A PR timestamp alone does not.
Failed verification and expired coverage still take precedence. A private
write or turn start prevents automatic replacement until the captain
confirms again. The new outcome can feed
Starbase, but it never confirms that a reader has nothing to do. Existing
requests keep their IDs. An unchanged outcome creates no new revision.

The scheduled Starbase roll-up uses the shared ship briefings available at
its cut-off. The most recent unseen ship update supplies the headline and
next step. Ties use ship ID. The previous lead stays first if no new
updates arrive. A delayed check also uses the last known workflow state
and blocker status for an issue affected by a later edit. Each publication
retains observations for up to 128 issues, prioritising open work and
then recent closures. Only currently shared issues
with the same ship and reference can use those observations. When earlier
evidence is missing, the check leaves the affected issue out. If that
leaves no reliable work, the briefing reports unavailable. The next
scheduled check can include the change. Explicit refreshes and officer
edits use live work.

When a ship update supersedes an admiral’s note, readers
see a generated briefing. The earlier note appears as historical context
only if it fits in full. The admiral can still edit the original note.

A generated Starbase briefing links to the authorised fleet channel list
through `detailsHref`. If the
headlines and lead next step exceed 60 words, 480 characters or 128 source
bindings, Starbase drops whole entries and marks the result `condensed`.
If the lead and omission notice cannot fit, Starbase uses checked tracker
facts, with `detailsHref` pointing to the reader’s paginated issue list and
`shipDetailsHref` to the fleet channels. If those facts also exceed the
budget, a neutral message links to the channels. Follow these relative
API links with the reader’s usual credentials.

Condensation does not indicate an outage or confirm an officer’s review.
When a source is withdrawn, a pending view can still show surviving ship
headlines from that batch. It leaves the next step blank. If the lead ship
replaces its briefing, the previous outcome can remain visible, but its
instruction disappears until Starbase refreshes. An update from another
ship leaves the current lead’s instruction in place. Reading the briefing
never advances the schedule or publishes newer updates.

If a contributing ship has missed its check-in or its briefing no longer
matches the work, the scheduled check stays due. The next renewal can
include a repaired briefing for that ship. Other ships keep the original
cut-off. Once repairs are complete, checks resume on the original schedule.
A later scheduled boundary covers any remaining missed checks.

Starbase records a baseline on its first publication. Later briefings can
report completed, cancelled, duplicate and reopened issues from any ship.
Moving directly between closed states reports only the new outcome.
A reopening requires a return to an open state.
Each outcome stays pending until the whole line fits within the shared
briefing and its source limits. When an outcome is deferred, Starbase
shows “More updates in Issues.” and links to both Issues and ship channels.
If the headline and notice cannot fit together, a short summary replaces
the ship text for that briefing. A close and
reopen between checks appears together. A renewal does not repeat an
outcome that the fleet has already seen. When a source is withdrawn,
the temporary recovery view shows only surviving ship headlines. It
does not copy potentially withdrawn outcomes or change the saved record.

Requests bypass the schedule. The recipient retains access
to unresolved requests during a vacancy. A replacement officer does not
inherit the previous officer's personal requests. Historical text is
withheld on source or audience revocation. An hourly cleanup replaces
history older than 30 days with content-free revision markers.

Apply both the matching schema migration and the API update before
enabling the officer workflow. Roll back by disabling the workflow
first. Keep the additive migration in place and use a compatible reader
until pending actions have been reconciled.

### Initiative daily updates

See the [change record](docs/changes/initiative-daily-updates/README.md).

Use `GET /api/v1/fleets/{fleetId}/initiative-daily-update-activity` from the fleet's signed Rear Admiral
connection. Supply inclusive `from` and exclusive `through` timestamps no more than 26 hours apart.
Follow `nextAfter` as `after` even when a page has no active initiatives. An initiative inherits the
nearest set of fleet assignments and takes activity from its direct, unarchived projects, including work by any fleet. The evidence includes
issues, decisions and synced pull requests. A shared repository can contribute through tracked work
attributed to the initiative's own projects. A project with no initiative does not make its
repository shared for this purpose. A synced pull-request update counts in the window
when the integration first observes it. Later updates do not erase the recorded title or state.

Publish with `PUT /api/v1/initiatives/{id}/daily-updates/{reportDate}` and the same
`from` and `through` used for discovery, plus the scheduler's IANA `timeZone`.
The date must match the end of the window in that time zone.
The API assembles the Markdown from current, attributable activity and derives its author
from the verified Rear Admiral credential. Any assigned fleet can publish the shared briefing.
Later requests for the same initiative and date return the saved row with its original author.
An empty window returns 204 and creates no briefing. Discovery and new publication return a retryable 503 while the window is open.
Retry after `through` has passed on the API server. Initiative readers can use
`GET /api/v1/initiatives/{id}/daily-updates` with inclusive `from` and `through` dates.
Pass the returned `nextBefore` as `before` to page to older updates.

Fresh databases apply one schema baseline plus any later migrations. For a
database with legacy history, `bun run db:migrate` applies its remaining legacy
migrations and records the baseline in the same migration transaction. Keep a
backup of the existing database before upgrading. `bun run db:migrate --check`
reports pending migrations without applying them.

The issue document storage upgrade moves issue documents and their revisions
into the shared document tables. Stop every API instance using the database
and take a backup. Run `bun run db:migrate` with the new release against that
database, then start the new API instances. PostgreSQL takes exclusive locks
on the affected tables. SQLite holds the write lock while it rebuilds its
tables. The previous API release cannot use the upgraded schema. To roll
back to that release, restore the pre-upgrade backup before starting it.

See [OpenAPI](openapi.json) for versioned routes, request shapes, status codes and
responses. The running server serves its enabled contract at `/openapi.json`.
Initiatives own the GitHub repository list and the checkout setting for each
repository. Administrators read and edit the list at
`/api/v1/initiatives/{id}/repositories` using the current initiative version.
Projects select repositories through their existing repository links, which
also drive PR tracking. Several projects may link the same repository.

Set an initiative's fleet assignments with `PUT /api/v1/initiatives/{id}/fleets`,
supplying `fleetIds` and the current `version`. The first ID is the primary
fleet for features that need one recipient. With an empty list the initiative
inherits the nearest ancestor's assignments. The singular `fleet` and `fleetId`
fields continue to describe the direct primary assignment.

A signed rear admiral reads the distinct enabled repositories for its fleet at
`GET /api/v1/fleet-checkouts`. The list includes active branches assigned to
that fleet, directly or through inheritance. Any of a fleet's agents, on a
signed connection, posts events for its own fleet to
`POST /api/v1/fleet-activity`, and each event records that agent as its
reporter. Organisation administrators and agents of that
fleet can read the paginated log at `GET /api/v1/fleets/{fleetId}/activity`, with
optional `kind`, `outcome` and `subject` filters. Events use a client-supplied
UUID so the same report can be sent again without adding a duplicate. An ID
that another agent of the fleet already used is refused with 409.

A fleet's officers find every repository their fleet works on at
`GET /api/v1/fleets/{reference}/repositories`, by fleet ID or slug, or with the
MCP tool `subspace_list_fleet_repositories`. A repository counts when one of
the fleet's initiatives lists it or one of their unarchived projects links it.
An initiative is the fleet's when the fleet is in its nearest nonempty set of
fleet assignments, and archived initiatives and everything below them are left
out. Each repository comes once, in name order, with those initiatives and
projects. The list ignores the checkout setting. The fleet's agents and
organisation administrators can read it.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
TEST_API_URL=http://127.0.0.1:3000 TEST_DATABASE_URL=postgresql://subspace:subspace-local@127.0.0.1:5432/subspace bun test
bun run openapi
```

The repository's pre-push hook runs type checking, lint and `bun test` on API
code changes. Install the API dependencies before pushing code.

The HTTP tests create synthetic organisations on a disposable loopback API.
Set `TEST_API_URL` to that API's main listener. The agent listener tests also
need `TEST_AGENT_API_URL` and `TEST_AGENT_ORGANISATION`, the development
organisation slug named in `AGENT_ORGANISATION`. Run `tests/api.test.ts`,
`tests/parity.test.ts` and `tests/agent-listener.test.ts` against either
backend. SQLite startup and store tests also run without an external API or
PostgreSQL server. The PostgreSQL migration test creates an isolated database
on the server named in `TEST_DATABASE_URL`.
To exercise cancellation of a real autovacuum worker, run
`tests/service-identity-upgrade.test.ts` with `TEST_MIGRATION_AUTOVACUUM=1`
against a disposable PostgreSQL started with `autovacuum_naptime=1s` and
`deadlock_timeout=100ms`. Also set `log_line_prefix='%p '` and `lc_messages=C`,
and point `TEST_MIGRATION_AUTOVACUUM_LOG` at its server log. The fixture
checks cancellation of the observed worker and changes only its own database.
The sign-in, username, IRC, agent key, enrolment, pairing and device tests need only
`TEST_DATABASE_URL`: each creates an isolated database there and runs the API
in-process, trusting a fictional Entra tenant whose keys only the test holds. The
agent key tests generate their own Ed25519 and P-256 certificates and mint agent
tokens as a gateway would, and the pairing tests pair devices and sign device tokens
as a workstation would. The device tests also trust a fictional WorkOS environment,
to link its accounts.
The fleet ownership race test holds a row lock in the API's own database while
an agent writes. The parent-cycle HTTP test changes that database directly: it
temporarily sets `parent_id` on a synthetic issue, then clears it. Both tests
need `TEST_API_URL` and a loopback `TEST_DATABASE_URL` without connection
options, pointing to the same disposable test database, as in the example
above. The parent-cycle test needs permission to update the `issues` table
and is skipped without `TEST_DATABASE_URL`.

For signed pull request and deployment tests, sign in first as
`admin@example.com` to a dedicated dev organisation. Start the API with that
organisation's internal UUID in `GITHUB_ORGANISATION_ID` and a local
`GITHUB_WEBHOOK_SECRET`. Set `TEST_GITHUB_ORGANISATION` to its dev sign-in slug
and `TEST_GITHUB_WEBHOOK_SECRET` to the same secret when running the suite.
The SSE load test defaults to the Compose limits. For a smaller fixture set
`DATABASE_POOL_SIZE=4`, `SSE_MAX_STREAMS_PER_USER=6` and `SSE_MAX_STREAMS=8`
in Compose and pass the matching `TEST_` variables to the test runner.

For host development, export `DATABASE_URL` for the published PostgreSQL port,
set `AUTH_PROVIDERS=dev` and `ENABLE_DEV_AUTH=true`, then run
`bun run db:migrate` followed by `bun run dev`. After a schema change, use
`bun run db:generate` and commit the SQL and snapshot.

`bun scripts/migrate.ts --check` compares the selected database's migration
history with its committed migrations and does not change the database. It
exits 0 when all known migrations are applied, 3 when any is pending and 1
when it cannot read the history. For SQLite, a missing file exits 1 without
creating it; a readable empty file with pending migrations exits 3.
Unrecognised migrations are reported without changing the check's exit code.
The fleet installer uses the PostgreSQL check
for a [PostgreSQL it did not create](../subspace-installer/README.md#an-existing-postgresql),
where it also mints development tokens with `DEV_TOKEN_EXISTING_ONLY=true`:
`auth:dev` then refuses, with exit code 4, a person or development
organisation that is not already in the database, unless the database has no
organisation at all.

Drizzle ORM and Drizzle Kit are pinned together at `1.0.0-rc.5` for the Effect
PostgreSQL adapter and its migration format. Upgrade both together once a
stable release supports the adapter. Before switching, verify the existing
migration journal and snapshots, apply the full history to a fresh database,
upgrade a database created with the previous pin, and rerun the Compose suite.

## Mapping an earlier database

The TypeScript service owns a new schema. A historical import can map the
earlier database in this order.

1. Establish organisations and map verified identity subjects to users and
   agent registrations. Preserve UUIDs where possible and retain a key map for
   any changed identifiers.
2. Import fleets, initiatives, memberships, projects, workflow states, labels,
   milestones and cycles before issues. Preserve issue identifiers, aliases,
   counters and versions, and defer parent and relation links until their
   targets exist.
3. Map comments and threads, document and decision revisions, review targets,
   subscriptions and notifications. Map historical actor IDs, timestamps and
   audit data with the identity map. Migrate media metadata and file bytes
   together and verify each digest.
4. Import repository mappings, observed pull requests, link outcomes and cycle
   results. Treat imported merges as historical observations. Validate
   tenant-scoped foreign keys, counts, references and representative API reads
   before selecting the imported database.

Suppress live notifications during the import and use an isolated target for
verification. File storage supports local disk and private S3-compatible storage.

## Looking up references

Call `POST /api/v1/resolve` or `subspace_resolve` with `references` to look up
1–50 references at once, each up to 160 characters. The result echoes each
input in order, including duplicates.

- A `chatUpload` card with status `available` includes upload metadata without
  the file bytes. An `expired` or `missing` card has a null `upload`.
- A pull request reference uses `owner/name#number`, with case-insensitive
  repository matching. A `pullRequest` card is `available` when the caller
  can see an issue with an active link to that pull request under the same
  access rules as the issue's pull request list. The card includes the
  repository, number, GitHub URL, title, author login, state, draft flag,
  head and base branches, review, GitHub update time and last observed time.
  The review uses each reviewer's latest verdict. Any request for changes
  gives `changesRequested`. Otherwise an approval of the current head gives
  `approved`. In other cases the review is null. A `missing` card has a
  null `pullRequest`.

- An `issue` card answers an issue key such as `PLAT-12`, or an earlier key of a
  moved issue. It has the current key, type, title, summary, state, archive and
  last activity times, parent, assignee and owner, and a tracker's progress. It
  also has the priority, due date, `readyForAgents`, `pullRequestSummary` and
  `lastActivity` of the issue's own endpoint. A person on it has a user ID, and
  an agent its rank.
- A `decision` card answers an identifier such as `D-00042-PLAT`, or a UUID. It
  has the identifier, title, status, version, date and maker, and the design
  revision that the decision approves when the caller can read that document. A
  client that holds the decision reads it again when the version differs, and
  from time to time as well: who may see it and the records that it links to can
  change without a new version.
- A `document` card answers a reference such as `PLAT-DOC-4`. It has the
  reference, title, type and latest revision number.
- These three cards are `available` when the record's own endpoint would answer
  the caller, archived records included. A `missing` card has a null `issue`,
  `decision` or `document`. `GET /api/v1/me` lists `referenceCards` in
  `features` when they are served.

Any other text gives a `missing` `chatUpload` card. Inaccessible references have
the same status as unknown references.

## Images and files in IRC

Use `subspace_read_chat_upload` with a visible `UPL-…` reference to read a
shared file as the signed-in member or officer. It returns text for a small
text file, or up to 32 KiB of bytes as base64. Pass the returned `nextOffset`
to continue, or get the original file from its authenticated content URL.
The upload must be ready, unexpired and in the caller's organisation.
For a complete paged download, compare the assembled bytes with the returned
SHA-256.

To inspect an issue image or chat upload, use `subspace_view_image` with
`kind: "attachment"` and its media UUID, or `kind: "chatUpload"` and its UPL
reference. Inspect the returned image with a vision-capable model. Use
`subspace_read_text_page` for text, Markdown and supported documents.

To attach an existing chat upload to an issue, call
`subspace_attach_chat_upload(issue, reference)`. The caller needs access to
the upload and permission to add files to the target issue. The tool returns
the attachment's media UUID and copies the original bytes, up to 10 MB.
For a file on disk, use the [issue upload tools](#issue-files-and-images-over-mcp)
or the authenticated multipart route.

When asked to attach an issue file to a conversation, call
`subspace_share_attachment(mediaId, uploadId)`. Use a fresh UUID and reuse it
on retry. Include the exact returned UPL reference in the intended IRC reply.
Desktop shows the file card there. The upload is readable by active members
of the organisation for 30 days. For a new file, use `subspace_create_chat_upload`
or the authenticated chat upload HTTP endpoint. Both accept up to 25,000,000
bytes before base64 encoding.
Chat accepts common UTF-8 web and source files such as HTML, CSS, SVG and JSON
as plain text, preserving their filenames, and accepts PPTX presentations.

For a freshly rendered diagram or a local document, stage the requested file
as `/tmp/subspace-share-overview.png` (replace `overview.png` with the
file name). Call the `subspace_files` server's `upload_file` with that
file name and a fresh upload UUID. Use the returned UPL reference in the
reply. The tool reads the staged file in the officer's own service. It also
works for files larger than the model's text limit. The chat copy survives
deletion of its source. For visual inspection, use a preview up to 3.75 MB
and 4096 pixels per edge.
The hosted signing proxy accepts staged files up to 6 MB, and the local agent listener accepts up to 25 MB.
