# Human access to fleet services

A grant identifies a person by their internal Subspace user ID. Only active
humans in the fleet's organisation can use a grant. A fleet may also opt in to
observer access for all current and future active humans in its organisation.

| Fleet role          | Access                                                                      |
| ------------------- | --------------------------------------------------------------------------- |
| Observer            | Read registered Stargate and AgentsView services through the fleet gateway. |
| Admiral             | Observer access and eligibility for individual service permissions.         |
| Fleet administrator | Admiral access and management of other people's grants.                     |

Admirals and fleet administrators can receive separate opt-ins for OfficerCode,
native OpenCode desktop pairing and provider management. Each requires an active
paired workstation. Enabling OfficerCode in the service catalogue makes it
available to the fleet. Only people with the `officerCode` grant can use its
session endpoint.

Apply the database migration before starting the updated API. It sets
`officerCode` to true for existing admirals and fleet administrators to preserve
their access. New grants default to false. Review migrated grants in Fleet
access and turn off OfficerCode for anyone who does not need it.

Active human organisation administrators inherit fleet administrator access to
every fleet in their organisation, including channel status and registered service
reads. No personal grant is written. Losing administrator status leaves only
the access their existing grants provide. The individual opt-ins above still
require an explicit grant. A manager
cannot grant themselves a higher role or additional opt-ins, including granting
all-members observer access when they would gain observer access themselves.

`GET /api/v1/me/fleets` returns the signed-in person's fleets in their
organisation, sorted by name and ID. Each entry in `items` contains `id`,
`name`, the effective `role`, and `canMessage`. Only a personal admiral
or fleet administrator grant sets `canMessage` to true. Fleets where the
person has no role are omitted. Agents receive an empty list. An update stream
sends `accessChanged` when the person gets a fleet, such as a new one, loses one
or has other rights there. A new name sends `directoryChanged`, and only to people
who see every project. Clients should then read the list again.

## Managed IRC

A compatible gateway can use fleet grants instead of a standalone account
list. Use the main listener over a trusted connection and a fresh
[agent token](../README.md#agent-tokens) with the `api` scope. The caller must
be the active rear admiral for this fleet or a captain on one of its ships.
The API checks the officer’s assignment and signing credential again in the
same database snapshot as the grants.

`GET /api/v1/fleets/{fleetId}/irc-grants?nonce={uuid}` takes the fleet UUID
and a fresh random UUID for each read. A successful response contains
`fleetId`, `officerId`, `shipId` (null for the rear admiral), `nonce`,
`server` (host, port and TLS flag) and `accounts`. Each entry contains an
IRC account name, a stable Subspace subject ID, authority and role.

- A `human` needs a personal `admiral` or `fleetAdmin` grant for that fleet.
  Neither observer access nor organisation administration admits a sender.
- An `agent` must hold an unambiguous `captain` or `rearAdmiral` placement
  and a live API key. Officers cannot give human approval.
- Inactive users, unassigned officers and accounts without a usable username
  are excluded. The response includes the calling officer.

Read for each admission and repeat the check before acting on queued work.
Verify the nonce, fleet, officer, ship and registered IRC server against
local configuration. Match the server-authenticated account tag using ASCII
case folding. Reject missing, stale or mismatched results and never fall
back to a local list. A roster permits fleet contact only. Project access,
action permissions, channel wake rules and officer capabilities still apply.

The [installer](../../subspace-installer/README.md#managed-irc-permissions)
continues to require compatible external services for managed IRC.

## Upgrade and register services

1. Back up the configured database and save the current API and gateway configuration. Apply the API migrations with `bun run db:migrate` using the API's configured
   database. The API image applies migrations at startup. Both database engines
   support the same grants and catalogue.
2. Keep pairing in `AUTH_PROVIDERS` for workstation use. Browser read sessions can use an API with human sign-in alone. Configure
   `FLEET_MANAGEMENT_SESSION_SECRET` or its `_FILE` form with a secret of at
   least 32 bytes. Keep this secret on the API host.
3. Register the trusted services and set explicit human grants. Existing fleets
   start without grants. Organisation administrators can grant access to
   another active person to start recovery. For a single-owner fleet, use the
   separate one-time host import below. The old fleet and roster environment
   allowlists no longer control access. Register services before
   switching clients and gateways to the new flow. Users obtain fresh sessions
   or pairing links after the switch.

For an existing fleet, run the following command as root on the API host
against its database. It accepts a complete service catalogue JSON object on
standard input or with `--file PATH` using a private root-owned regular file.

```sh
bun run --silent auth:provision-fleet --services-for "$fleet_id" --file /run/subspace/fleet-services.json
```

For example, the catalogue can contain these fields.

```json
{
  "stargate": "https://stargate.example.com",
  "agentsview": "https://agentsview.example.com",
  "officerCode": true,
  "providers": true,
  "openCodeRoster": [
    {
      "id": "officer-code-vireo",
      "name": "Vireo",
      "origin": "https://vireo.example.com",
      "crew": ["Navigator"]
    }
  ]
}
```

An explicit catalogue replaces the previous configuration. Omit a service to
disable it, or submit an empty object to disable every service. The origins
must be canonical HTTPS origins. The OpenCode roster requires OfficerCode and
uses distinct service IDs and HTTPS origins. Crew names describe the service
roster and have no effect on access.

To add only the Stargate read service to an existing fleet, run the following
command as root on the API host. The registered origin must serve the
[managed Stargate read route](../../docs/headscale.md#fleet-service-access)
and be reachable from the API host.

```sh
bun run --silent auth:provision-fleet --stargate-for "$fleet_id" <<'JSON'
{"stargate":"https://stargate.example.com"}
JSON
```

For the installer-managed Compose API, run this from a root shell on the
API host with the same fleet UUID and origin.

```sh
docker compose --project-name subspace-api --project-directory /opt/subspace/api \
  --env-file /root/fleet/api.env -f /opt/subspace/api/compose.yaml \
  -f /root/fleet/api.override.yaml exec -u 0 -T api \
  bun run --silent auth:provision-fleet --stargate-for "$fleet_id" <<'JSON'
{"stargate":"https://stargate.example.com"}
JSON
```

The command takes a canonical, non-loopback HTTPS origin. It reports
`registered: true` when it adds the origin and `registered: false` when the
same origin is already registered. A different registered origin is refused.
It preserves the other services, human grants and OpenCode pairings.

The existing first-time `auth:provision-fleet` JSON specification also accepts
an optional `fleetAccess` object. Its `services` field has the catalogue
shape above. Its optional `bootstrapOwner`, `allMembersObserver`, and
`grants` fields explicitly initialise human access when the fleet record is
first created. The owner and personal grants use `role`, `pairing`,
`officerCode` and `providers`. Personal grants also require a `subject` with the internal user
UUID. Omitted opt-ins default to false. A provisioning rerun can update an
explicit catalogue and preserves the current human grants.

When `fleetAccess.services` is omitted, the root provisioning command uses an
explicit `fleet.fleetApiUrl` that is a canonical, non-loopback HTTPS origin as
the default Stargate read origin only if there is no service catalogue yet.
An existing catalogue always wins, even when it omits Stargate. To continue using a desktop-only or legacy gateway,
include `fleetAccess.services` with the services you intend to publish and
omit `stargate`. An HTTP address, a URL with a path, or an address already
stored on a fleet record does not become a managed read origin by default.

For an existing fleet that has never had human grants, root can initialise
access by internal fleet ID. This is separate from service registration. The
command accepts the same file or standard input mechanism.

```sh
bun run --silent auth:provision-fleet --bootstrap-access-for "$fleet_id" --file /run/subspace/fleet-grants.json
```

Supply a JSON object with `grants` and optionally `allMembersObserver`.
For a single owner, use that person's internal ID from `GET /api/v1/me`.

```json
{
  "grants": [
    {
      "subject": "11111111-1111-4111-8111-111111111111",
      "role": "fleetAdmin",
      "pairing": true,
      "officerCode": true,
      "providers": false
    }
  ]
}
```

The import and its audit entries commit together. Once human access has been
set by provisioning, this import, or the API, the host import is unavailable.
Revoking every grant does not reset that history. Service registration alone
does not consume the import.

### Rollback

Coordinate the API, web and fleet gateway versions. Stop traffic and all
database writers, then back up the upgraded database. Older releases use the
legacy allowlists. Check those allowlists against the intended access before
reopening the gateways. Keep the legacy native OpenCode pairing roster
disabled during rollback so existing workstation credentials cannot become
usable under the older policy. Clients obtain fresh sessions and pairing links
when access is restored.

#### SQLite rollback without reverting data

Use this procedure only to return to the exact previous API release, with
`20261214183248_fleet_operator_access` as the most recent migration in the
database. The previous API checks the migration ledger and can use the database
with the three new, unused tables present. Keeping those tables preserves fleet
grants and the service catalogue, as well as work written after the upgrade.

With the API and every other writer stopped, use the configured absolute
`SQLITE_DATABASE_PATH`. Take a SQLite backup first, then run this transaction
against the stopped database. The guard fails without committing if the
migration is absent, a later migration exists, or the receipt was already saved.

```sh
sqlite3 -bail "$SQLITE_DATABASE_PATH" <<'SQL'
BEGIN IMMEDIATE;
CREATE TABLE __fleet_access_rollback_receipt AS
SELECT id, hash, created_at, name, applied_at
FROM __drizzle_migrations
WHERE name = '20261214183248_fleet_operator_access'
  AND id = (SELECT max(id) FROM __drizzle_migrations);
CREATE TEMP TABLE fleet_access_rollback_guard (rows_found INTEGER CHECK (rows_found = 1));
INSERT INTO fleet_access_rollback_guard
SELECT count(*) FROM __fleet_access_rollback_receipt;
DELETE FROM __drizzle_migrations
WHERE id IN (SELECT id FROM __fleet_access_rollback_receipt);
COMMIT;
SQL
```

With the previous API release, run `bun scripts/migrate.ts --check` against
this database before serving traffic. Check that it reports no missing or
unrecognised migrations. Use the same previous release throughout
the rollback. Keep the saved receipt and leave the new tables in place.

Before re-upgrading, stop the writers and back up the database again. Restore
the exact receipt before starting this or a later release. The guard checks
that the saved receipt is the right migration and that no newer receipt is
already present. The transaction inserts the receipt with all its original
metadata and removes the temporary backup table.

```sh
sqlite3 -bail "$SQLITE_DATABASE_PATH" <<'SQL'
BEGIN IMMEDIATE;
CREATE TEMP TABLE fleet_access_rollback_guard (rows_found INTEGER CHECK (rows_found = 1));
INSERT INTO fleet_access_rollback_guard
SELECT count(*) FROM __fleet_access_rollback_receipt AS saved
WHERE saved.name = '20261214183248_fleet_operator_access'
  AND saved.id > (SELECT max(id) FROM __drizzle_migrations);
INSERT INTO __drizzle_migrations (id, hash, created_at, name, applied_at)
SELECT id, hash, created_at, name, applied_at FROM __fleet_access_rollback_receipt;
DROP TABLE __fleet_access_rollback_receipt;
COMMIT;
SQL
```

Run `bun scripts/migrate.ts --check` with this release and confirm the ledger
has no unrecognised migrations before reopening the gateways. On a later release, apply any pending migrations after restoring
the receipt. Review the saved grants against the current member list.

## API behaviour

- `GET /api/v1/fleets/{fleetId}/access` returns the caller's effective grant,
  the fleet service catalogue's availability and the current version. Managers
  also receive the managed grants and a list of eligible people.
- `PUT /api/v1/fleets/{fleetId}/access/{subject}` requires the current version,
  a role or null to remove it, `pairing` and `providers`. Send `officerCode` to
  set or revoke that permission. Omitting it preserves an existing opt-in while
  the person remains an admiral or fleet administrator. Demotion to observer or
  removal clears it. The subject is a person ID or `all`. A stale version
  returns `409` with `currentVersion`.
- `POST /api/v1/fleets/{fleetId}/service-read-session` accepts
  `{"service":"stargate"}` or `{"service":"agentsview"}`. The fleet gateway
  checks the returned session at `GET .../service-read-session/check/{service}`
  using the bearer session and the registered
  `X-Subspace-Service-Origin` for that gateway. Sessions expire after five
  minutes and are scoped to one fleet, service and origin. A workstation-issued
  session also ends if that workstation credential is revoked. For inherited
  reads the gateway rechecks administrator status on every request.
- Provider management and OfficerCode retain their session endpoints and
  response fields. Each check requires a current grant and an active paired device.
  Native OpenCode pairing checks the grant, device and roster at issue,
  redemption and gateway use. The person who created a pairing can revoke it.
  Revoking that person's pairing opt-in deletes their outstanding links and
  credentials for the fleet. A full replacement that changes the service
  catalogue invalidates existing pairings. Adding the Stargate read origin
  with `--stargate-for` preserves them.

Grant and catalogue changes are audited and use the same transaction as the
change. Gateway checks deny access when the database cannot confirm a session.

## Remember a crew member

A catalogue may supply `crewIds` alongside `crew` on each officer. Supply
one canonical member ID per name in the same order, for example
`"crew": ["Navigator"], "crewIds": ["navigator"]`. Keep IDs stable when
renaming members. Each ID uses up to 32 lowercase letters, digits, hyphens
or underscores, starting with a letter or digit. Older catalogues continue
to show the roster without a preference control.

An operator with pairing enabled can send
`PUT /api/v1/fleets/{fleetId}/opencode-pairings/preference` from their
paired device with this body.

```json
{ "preferred": { "officerId": "officer-code-vireo", "crewId": "navigator" } }
```

Send `{"preferred":null}` to clear the selection. The response and the
pairing offer include the full roster and an optional `preferred` field.
A member missing from the current roster is omitted. The preference
belongs to the operator across their paired devices and disappears when
their grant is deleted. It never changes access, routing or authorisation.
