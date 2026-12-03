---
from: intent.md
status: approved
created: "2026-12-02"
approval:
  by: "Project owner (session user)"
  date: "2026-12-02"
---

# Specification: SQLite as a Subspace API database option

## Scope and notation

SQLite is an opt-in database for one `subspace-api` instance on one host,
using a persistent file on a local filesystem. PostgreSQL remains the
default. The requirements below describe observable behaviour without
prescribing the implementation.

## Requirements

### REQ-01: Select a database explicitly

An operator who supplies the existing PostgreSQL configuration can start,
migrate and administer the API without new settings or a data conversion.
An operator who explicitly selects SQLite and supplies a database file path
can do the same without a PostgreSQL service. With no explicit selection, the
existing PostgreSQL configuration is still required. Conflicting backend
settings fail validation before either database is opened. An unavailable
database fails the operation that needs it, without falling back to the other
backend or writing to a different database.

### REQ-02: Initialise, check and upgrade SQLite

The operator can initialise an empty SQLite database with `db:migrate` and
apply subsequent SQLite migrations to an existing file. Running the same
migrations again does not duplicate data or reapply completed migrations. An
interrupted migration does not leave partial changes marked as applied.
`db:migrate --check` neither creates nor modifies the database file. It
preserves the existing exit codes: `0` when all known migrations are applied,
`3` when a readable database lacks a migration, and `1` when the check cannot
run, including when the selected file does not exist. The existing PostgreSQL
migration files and applied history are not rewritten.

### REQ-03: Preserve the API and operator contracts

With the same non-database settings and request history, both backends accept
the same HTTP and MCP operations. They preserve permissions, response
statuses and shapes, endpoint-specific problem types, filtering and sort
rules. Clients treat cursors as opaque. Ties need not produce the same order
between databases that generated different IDs, but continuing through a
fixed result set must neither repeat nor omit a record.

The database choice does not change enabled routes, including the agent
listener and IRC auth hook. The first sign-in and the existing API
administration commands preserve their provider-specific outcomes and
permissions. Clients need no backend-specific settings or authentication
flow.

### REQ-04: Preserve integrity under concurrent requests

Both backends preserve organisation boundaries, references and uniqueness.
Each endpoint continues to reject or omit records outside the caller's
access as it does today. Concurrent writes against the same version allow
one winner and return a conflict with the current version to the rest.
Replays of an issue idempotency key return the saved issue without creating
another one. Concurrent pairing or enrolment cannot consume more uses than
the credential permits.

Audit, inbox and decision outcome records remain tied to the mutation that
produces them. Rolling back that mutation rolls back its related records,
not unrelated authentication or audit work. Live issue updates preserve
their event format, project filtering, connection limits and expiry.
Subscribers receive change notifications only after the change commits.

### REQ-05: Retain and recover SQLite data

Committed records survive API process restarts and container replacement when
the database is on the persistent volume. The API image includes what it
needs to initialise and run a SQLite-backed instance. The API documentation
shows how to restrict access to the database, sidecar files and backups. It
includes a backup and restore procedure for a stopped instance with local blob
storage, covering the database, its referenced blobs and any local signing
keys used by the instance. Operators who need a shared database for multiple
API instances use PostgreSQL.

## Acceptance examples

| Requirement | Pass condition |
| --- | --- |
| REQ-01 | Start the existing PostgreSQL configuration unchanged. Start SQLite with no PostgreSQL service configured or reachable. Supply conflicting settings and confirm neither database opens or changes. Remove the PostgreSQL settings without selecting SQLite and confirm no SQLite file is created. |
| REQ-02 | Check a missing file and an existing uninitialised database, then migrate, check and rerun. Verify the exit codes, no writes during checks, and that committed data stays unchanged on rerun. Interrupt a migration and verify its next run does not skip an incomplete migration. Replay and check the unmodified PostgreSQL history with the existing upgrade tests. |
| REQ-03 | Run the same scenarios on clean databases, comparing statuses and shapes rather than generated IDs and timestamps. Probe both listeners and the IRC hook, including absent routes and unauthorised calls. Exercise provider bootstrap and sign-in. Compare case-insensitive search and verify a full cursor traversal with tied timestamps returns each record once. |
| REQ-04 | Race writes using the same version, idempotency key and credential. Check responses and resulting records, including a foreign organisation's denied write. Exercise issue audit entries, mention notifications and the decision outcome feed. Observe issue updates after commit, then force a rollback after recording activity and verify no event or related record survives. |
| REQ-05 | Run the API image with a new local volume. Write an issue and attach a file, recreate the API container with that volume and read both back. Follow the documented backup and restore procedure into a separate instance and read both back there. |

## Exclusions

- No PostgreSQL-to-SQLite or SQLite-to-PostgreSQL data transfer.
- No shared SQLite database across API processes, hosts or replicas.
- No changes to the fleet installer, the default PostgreSQL Compose stack,
  or the IRC service's own storage.

## Baseline verification notes

The existing PostgreSQL HTTP run had 442 passes, 4 GitHub fixture skips and
one failure. The agent-listener test fixture creates an initiative without the
required `ownerId`. The tracked OpenAPI document also omits the existing
officer-code session route. Neither issue is a SQLite regression. Compare
runtime route behaviour and generated contracts rather than using the
checked-in OpenAPI file as the sole source of truth.
