# Initiative access contract

This is the target contract for the Subspace API and compatible clients. Clients
can pin the commit containing this document and the
[HTTP fixtures](http-fixtures.json). API support is advertised only when the
corresponding behaviour is implemented.

## Rollout and discovery

The server selects the mode per organisation. The default `organisation` mode
keeps the existing access rules and initiative discovery behaviour. Membership
roles can be prepared in this mode. In `scoped` mode, initiatives and their
projects are visible only to people and agents with access.

`GET /api/v1/me` keeps its existing fields, including `isAdmin`, and adds:

| Field                  | Values                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `features`             | Array of strings including `initiativeMembershipRoles` when this contract is served. |
| `initiativeAccessMode` | `organisation` or `scoped`.                                                          |
| `accessStatus`         | `available` or `waitingForInitiative`.                                               |
| `role`                 | Effective organisation role, `member` or `admin`.                                    |
| `roleSource`           | `token`, `lowerOfBoth` or `provisioned`, using the API's verified sign-in policy.    |

The Entra app role is evaluated through the existing configured provider. An
admin grant on a direct Entra sign-in does not elevate a separate paired or
linked sign-in. Agent identities have `role: "member"` and `isAdmin: false`.

An active person with no access in scoped mode can sign in. `/me` returns 200
with `accessStatus: "waitingForInitiative"`. `/me/initiatives` returns an empty
`items` array. Sign-in, device and account operations retain their existing
rules. Work collections, including `GET /initiatives`, return a 403 problem
for a caller with no initiative scope, with type
`urn:subspace:problem:initiative-access-required`. A missing or unreadable
specific record returns the same 404 with `type: "about:blank"`. A write to a visible record by a caller
who lacks write authority returns 403. Clients branch on the status and the
registered problem type.

## Effective access in scoped mode

- An active organisation member can have one direct `viewer` or `contributor`
  assignment per initiative. Resolve the closest applicable assignment,
  starting at the initiative itself. A direct Viewer on a child narrows a
  Contributor grant inherited from a parent.
- An initiative's existing `ownerId` gives its active human owner the effective
  `owner` role on that initiative and Contributor access inherited by its
  descendants. At each level, an owner grant takes precedence over a membership on that
  same initiative. An assignment at a closer level still wins over an
  inherited owner grant. Child initiatives have their own owner.
  Owner is a computed role. Store the owner only in `ownerId`.
- Human organisation admins retain organisation-wide access. A fleet agent
  gets Contributor access to the initiatives owned by its fleet, using the
  nearest fleet assignment in the hierarchy. An applicable explicit membership
  can give access outside the fleet or narrow work access within it. Existing
  fleet checks on assignment and moves still apply. A local tool using a person's
  own login has that person's read access. Writes still follow the channel's
  existing authority rules. A registered agent identity has no organisation
  admin or human approval authority. A fleetless agent needs explicit scope
  when scoped mode is enabled.
- Projects with no initiative and work reachable only through those projects
  are admin-only. Service operations can have explicit scope under their own
  authenticated integration rules. A project lead or issue assignee gains
  no initiative membership from the assignment.
- Apply access before paging, counting, grouping or expanding links. An
  accessible child of a hidden ancestor can appear in discovery with the
  hidden ancestor omitted from its returned path. An unreadable parent,
  project, relation or source supplies no ID, name or aggregate through an
  otherwise readable record. Keep existing archive rules within the visible
  subset.

Viewers can read work, follow readable issues and manage their own notification
state. Contributors and initiative owners can also edit issues, comments,
checklists, issue document revisions, project updates and milestones. Changing
project settings requires contributor-level access and the existing lead or
admin authority for that project. A human admin manages initiative setup,
membership, owner transfer, project creation, archival and initiative
placement, label and document-type catalogues, fleets and the agent registry.
Initiative ownership alone gives no setup permission in scoped mode.

Writing a decision requires contributor-level access on its project. Answering
a human decision or approving a document additionally requires a human and
the existing decision or approval authority. Decision reads add
`canAnswer: boolean` for the caller. It uses the same action check as writes,
including the decision state and review target. Chat acceptance also checks
the current decision version, trusted chat identity and live answer window.
Every entry point applies the check, including the chat relay.

## Project memberships

The `projectMembershipRoles` feature adds Viewer and Contributor assignments for humans on placed
projects. A direct project membership overrides the initiative-derived work role, including the
Contributor access an initiative owner normally has on a project.
Deleting the membership restores inherited access. A user with project-only access can
find the project and its work with independent visibility checks for the initiative,
its channels, and sibling projects. Unplaced projects require an administrator. Project grants
stay with the project when it moves. Admins can read and remove saved grants on archived or
unplaced projects. Placing an unplaced project makes its remaining direct roles effective again.

Project list and detail responses include `access`. Use `canEditWork`,
`canManageSettings`, and `canManageMembers` to offer actions. The API checks every action.
`source` is `direct`, `inherited`, `fleet`, `organisationAdmin`, or `organisation`.
The initiative ID and source are returned only when the caller can read the referenced
initiative.

Human organisation administrators can prepare project grants in organisation mode.
In scoped mode the API enforces the project grants and sends `accessChanged` on effective
scope changes, including role changes. The administration people view includes
`projectMemberships`, and accounts with a valid direct project grant are excluded from
`membership=none`.

| Method | Path                                                | Purpose                                                                   |
| ------ | --------------------------------------------------- | ------------------------------------------------------------------------- |
| GET    | `/projects/{id}/members`                            | Read the direct roster with `version`, `items` and `nextCursor`.          |
| PUT    | `/projects/{id}/members/{userId}`                   | Set `role` to `viewer` or `contributor` and supply the current `version`. |
| DELETE | `/projects/{id}/members/{userId}?version=<version>` | Remove the direct role.                                                   |

The paths are relative to `/api/v1`. MCP exposes `subspace_list_project_members`,
`subspace_set_project_member` and `subspace_remove_project_member` with the same checks.
A stale write returns 409. Each change advances the project version once and makes an
audit entry in the membership transaction.

## Read and write shapes

All paths below start with `/api/v1`. Existing identifiers, paging and
response envelopes stay in place.

Initiative rows from `GET /initiatives`, `GET /initiatives/{id}` and
`GET /me/initiatives` add `access`:

```json
{
  "role": "viewer",
  "source": "inherited",
  "fromInitiativeId": "00000000-0000-4000-8000-000000000001",
  "canEditWork": false,
  "canManageSettings": false,
  "canManageMembers": false,
  "canTransferOwnership": false
}
```

`role` is `viewer`, `contributor`, `owner` or null. `source` is `direct`,
`inherited`, `owner`, `fleet`, `organisationAdmin` or `organisation`.
`fromInitiativeId` names the readable initiative that supplied a direct,
inherited, owner or fleet grant, or is null for an organisation-level grant
or where the source initiative is unreadable. The permission booleans describe
the caller on this record under the active mode, including archive restrictions.
Clients use the booleans to offer actions. The server checks authorisation
again when the action is submitted.

| Method and path                                       | Request                                                  | Success                                                                                                          |
| ----------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /initiatives/{id}/members`                       | Admin, normal `limit` and `cursor`                       | 200 `{ ownerId, version, items, nextCursor }`. Each item has `userId`, `displayName` and the direct `role`.      |
| `PUT /initiatives/{id}/members/{userId}`              | Admin, `{ "role": "viewer", "version": 7 }`              | 200 `{ initiativeId, version, member }`. Adds or replaces the person's direct role.                              |
| `DELETE /initiatives/{id}/members/{userId}?version=8` | Admin, current initiative version                        | 200 `{ initiativeId, version, member: null }`. Removes only the direct assignment.                               |
| `PATCH /initiatives/{id}`                             | Existing versioned `{ "ownerId": "uuid", "version": 9 }` | 200 existing initiative detail with updated owner. Scoped mode requires a human organisation admin for transfer. |

Member writes validate active same-organisation identities and accept only
`viewer` and `contributor`. Inactive existing members can be removed. Ownership
transfer requires an active human in the organisation. Removing a membership
cannot remove ownership. Roster paging keeps a deterministic order by
`userId`, with a cursor bound to the initiative and its version.

Each actual change advances the initiative version once and records its audit
event in the same transaction. A stale version returns 409 and
`currentVersion`, including for a no-op. An exact no-op at the current version
returns the current version and produces no audit or access-change event.
Archived initiatives and initiatives under archived ancestors are read-only.

Backfill existing direct membership rows as Contributors. The old
`channelConfiguration.memberUserIds`, `addMemberUserIds`, `removeMemberUserIds`
and `memberUserIds` response remain supported. An old add creates a Contributor
when there is no direct membership. An existing Viewer keeps their role.
Removal acts on direct membership, including when an inherited grant then
applies. These writes use the same version, audit and access invalidation rules.

### Organisation people view

`GET /users?view=initiativeAccess&membership=none` is the admin people view.
Omit `membership` for all active humans. It keeps the paged `items` and
`nextCursor` envelope. Each person keeps the existing `id` and adds:

- `initiativeMemberships` is an array of direct `{ initiativeId, role }`
  assignments, with `role` equal to `viewer` or `contributor`.
- `ownedInitiativeIds` lists initiatives the person owns.
- `lastActiveAt` is a UTC timestamp or null. Record a successful authenticated
  API request at most once per person in any five-minute interval. It is an
  observation of API use, including background requests.

`membership=none` selects people with neither direct assignments nor owned
initiatives. The ordinary users route keeps its existing public-to-members
projection in organisation mode. In scoped mode, ordinary users can pass
`project={key-or-uuid}` to limit their work picker to candidates within the
project's scope. Without a project filter, the picker in scoped mode includes
only candidates with a shared visible initiative, plus the caller. A supplied
project must be readable by the caller before the server selects candidates.
Unknown and unreadable projects return the same 404. The ordinary
view omits the admin membership and activity fields. Writes validate assignee
access independently.

### MCP and audit names

The MCP tools `subspace_list_initiative_members`,
`subspace_set_initiative_member` and `subspace_remove_initiative_member` use the
same schema, versions, checks and outcomes as the three roster routes.
List takes `initiativeId`, `limit` and `cursor`. Set takes `initiativeId`,
`userId`, `role` and `version`. Remove takes `initiativeId`, `userId` and
`version`. These tools require a human admin.

Audit uses `initiative.memberAdded`, `initiative.memberRoleChanged`,
`initiative.memberRemoved` and `initiative.ownerChanged`. Each records the
initiative, affected user, old and new role or owner, acting identity and
committed version. Legacy membership changes use the same events.

## Integration fixtures

The [HTTP fixtures](http-fixtures.json) use a fresh seeded organisation for each
case. The seed contains active human members, an initiative tree and a proposed
decision. The caller selects its own authenticated test session. Configure the seed
without an Entra app-role mapping and authenticate with the members' provisioned
roles.
`bodyIncludes` matches the specified response fields recursively and permits
other fields. Arrays match in length and order. A case can override `mode`
or supply `initiativeOverrides` keyed by initiative ID. Override fields replace
the seed's corresponding fields before the request. Run any `followUp` request
against the same database snapshot after the first request commits.

## Streams and integrations

Scope REST, MCP, search, counts, notifications, decision and review reads,
media downloads and live issue updates through the same initiative rules.
Document or file references preserve the access rules of both the content and
the referencing work. Check access again on download. A project document's home
project or initiative controls who can read it. New documents keep the creating
project as their home when links change. Documents without a home require read
access to every recorded source project. In scoped mode, documents without
recorded provenance remain available to administrators. New chat copies of issue
files retain their issue scope. Chat
uploads that predate source tracking remain administrator-only in scoped mode
until they expire.

The existing update stream can carry this control event:

```text
event: accessChanged
data: null
```

A client reloads its identity, accessible initiatives and work and discards
data it can no longer read. In scoped mode a client can open the stream with
zero requested projects for access notifications alone, including while it
waits for access. Send `accessChanged` to an affected caller when effective
access is gained or lost, including on an access-only stream. On revocation, discard buffered events for lost projects
and stop future delivery before sending the control event. If the server
cannot confirm current access, close the stream so the client reconnects
and reloads. A client must also reload its scope on reconnect.

Integration identities that make ordinary authenticated API calls can receive
initiative memberships. Signed webhook and IRC authentication operations
keep their existing credentials and purpose-specific authorisation. A
webhook can use its verified repository binding and must check the mapped
target before changing scoped records. The IRC hook verifies sign-in and
does not authorise tracker reads. Verify each integration and assign scope to
fleetless agents before enabling scoped mode.

The Ready for agents queue and Stargate offers use their existing contract.
A separate release can introduce project-owner approval and tracker dispatch.
