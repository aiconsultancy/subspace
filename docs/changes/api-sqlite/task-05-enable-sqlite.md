---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port remaining stores and enable SQLite

**Covers:** REQ-01 through REQ-05.

Split the remaining operations into disjoint identity and credentials,
fleet and agent, project and planning, issue and collaboration, decision and
document, and media and integration lanes once the representative store
passes. Give each lane its own store contracts, backend implementations and
real storage tests. Integrate the CLI and image only when every enabled
route and admin workflow works. Keep PostgreSQL the default; verify both
backends and the volume and restore drill before documenting the option.

## Enablement

One validated database setting drives both listeners, HTTP and MCP
handlers, background jobs and host commands. SQLite startup refuses a
missing file before either listener binds. The SQLite write paths and
the update hub share a process-local publisher. PostgreSQL keeps its
pool, migration tree and `LISTEN` path.

## Integration checks

Work out from the service boundaries in `src/api.ts`, not from the
generated route document alone. The agent listener reuses the main
handlers but supplies its own directory and authentication. MCP calls
the domain operations directly. Both need the same selected backend as
HTTP. In particular:

- **Sign-in and fleet administration.** Check first sign-in and
  development bootstrap, role changes and username history, fleet and
  officer writes, enrolment and device pairing, provider links, and
  management session validation. Verify the main listener and the
  agent directory use the same selected database. Exercise Ergo's
  authentication hook separately; it sits outside OpenAPI.
- **Tracker.** Check initiative hierarchy and stakeholders, project
  writes, workflow and cycles, milestone removal, issue list and
  detail, moves, relations and comments. Exercise decisions,
  documents, approvals and reviews, including writes that span two
  domains. Check attachment metadata together with the actual blob.
- **Live and background work.** Wire the SQLite change source to the
  shared update hub and keep PostgreSQL `LISTEN`. Verify token and
  upload cleanup, GitHub polling and webhooks, Slack decision actions,
  and optional Headscale reconciliation. A disabled integration
  must stay disabled on either engine.
- **Host commands and packaging.** Exercise `auth:member`, `auth:owner`,
  `auth:bindings`, `auth:provision-fleet`, `auth:username`, `auth:dev`
  and `db:migrate` under the same backend selection. The Dockerfile
  currently copies only `drizzle/`. Include the SQLite baseline, then
  verify health, restart, backup and restore with a database on a
  dedicated local volume. The default PostgreSQL demo stack stays
  unchanged.

## Integration order

1. Complete the native ports, including the agents, enrolment and
   provisioning chain. Keep the PostgreSQL listener and commands as
   they are until the SQLite paths are in place.
2. Select one validated configuration and open one scoped database
   per API process. Keep both listeners on that database and share
   one SQLite publisher with their update hub. Select the same
   backend for each host command.
3. Check HTTP, MCP, both listeners and the IRC hook on each engine.
   Include the jobs that do not go through those servers. Generate
   OpenAPI and verify it against the baseline.
4. Run the packaged restart and stopped-instance restore drill on
   a local volume before documenting the SQLite option.

## Evidence on the original base

- The full run against the pinned PostgreSQL 17.12 Alpine image passed
  1,951 tests across 133 files without failures or skips. It also ran
  the SQLite store and in-process API tests. Pinned type checking and
  lint passed.
- SQLite passed 92 live HTTP and MCP scenarios. Two PostgreSQL-only
  fixtures were skipped. Both listeners received committed updates
  from either listener, and the final SQLite integrity and foreign-key
  checks passed.
- SQLite HTTP tests covered Entra auto-registration, WorkOS membership
  and refusal, the Ergo hook, owner pairing, agent enrolment, key sign-in
  and replay refusal. Host command tests exercised missing, pending,
  migrated and conflicting database settings.
- The built image retained a saved issue, attachment and signing
  key after container replacement. A stopped-volume backup restored
  those records into a separate named volume.
- Generated OpenAPI matched `25a46e88` byte for byte. The PostgreSQL
  schema and migrations stayed unchanged, and the SQLite baseline
  regenerated without changes.

## Verification against current main

The comparison base is `222db6e5ff8815b2744f35a7aa1328eb4d8e9ef0`.
It includes scoped initiative access, membership administration, named
document approvers and decision answer notes.

- Generated OpenAPI matched the base byte for byte. The PostgreSQL
  schema and migrations are unchanged. Drizzle reported no pending
  SQLite schema changes.
- The SQLite API passed 94 live HTTP and MCP tests across both
  listeners. One PostgreSQL-only test was skipped. SQLite's
  `integrity_check` and `foreign_key_check` both passed afterwards.
- The packaged API kept a saved issue, its attachment and the
  development signing key across container replacement. Restoring
  the stopped instance to a new volume recovered all three.
- SQLite lifecycle, schema, startup and access publication passed 102
  tests. A waiting account could subscribe without work access, then
  received a live update after an administrator granted membership.
- Startup and migration refuse a file with unrecognised migrations.
  A test verified that the migration command leaves the ledger intact,
  even when there is also a pending migration. `db:migrate --check`
  still reports the unrecognised migration and exits `0` if none is
  pending.
- On both engines, a contributor superseded a decision with links and
  an approval outside their initiative. An administrator could still
  read the full revision. The contributor's view hid the restricted
  issue and approval.
