# Human access to fleet services

A grant identifies a person by their internal Subspace user ID. Only active
humans in the fleet's organisation can use a grant. A fleet may also opt in to
observer access for all current and future active humans in its organisation.

| Fleet role          | Access                                                                      |
| ------------------- | --------------------------------------------------------------------------- |
| Observer            | Read registered Stargate and AgentsView services through the fleet gateway. |
| Admiral             | Observer access and OfficerCode from an active paired workstation.          |
| Fleet administrator | Admiral access and management of other people's grants.                     |

Admirals and fleet administrators can receive separate opt-ins for native
OpenCode desktop pairing and provider management. Both require an active paired
workstation. Organisation administrators can inspect and recover fleet access.
Their organisation role gives them no access to the fleet services. A manager
cannot grant themselves a higher role or additional opt-ins, including granting
all-members observer access when they would gain observer access themselves.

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

The existing first-time `auth:provision-fleet` JSON specification also accepts
an optional `fleetAccess` object. Its `services` field has the catalogue
shape above. Its optional `bootstrapOwner`, `allMembersObserver`, and
`grants` fields explicitly initialise human access when the fleet record is
first created. The owner and personal grants use `role`, `pairing` and
`providers`. Personal grants also require a `subject` with the internal user
UUID. Omitted opt-ins default to false. A provisioning rerun can update an
explicit catalogue and preserves the current human grants.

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

Coordinate the API, web and fleet gateway versions. Back up the upgraded
database and record its current grants before restoring the previous release.
Older releases use the legacy allowlists and may grant access differently. Keep
the service gateways closed until the previous configuration has been checked
against the intended access. Restore the pre-upgrade database backup if the
previous API cannot open the migrated database. For SQLite the previous API
rejects unknown migrations. Restoring a backup drops later writes, so plan for
those writes before restoring. Clients obtain fresh sessions and pairing links
against the restored release.

## API behaviour

- `GET /api/v1/fleets/{fleetId}/access` returns the caller's effective grant,
  the fleet service catalogue's availability and the current version. Managers
  also receive the managed grants and a list of eligible people.
- `PUT /api/v1/fleets/{fleetId}/access/{subject}` requires the current version,
  a role or null to remove it, and both opt-ins. The subject is a person ID
  or `all`. A stale version returns `409` with `currentVersion`.
- `POST /api/v1/fleets/{fleetId}/service-read-session` accepts
  `{"service":"stargate"}` or `{"service":"agentsview"}`. The fleet gateway
  checks the returned session at `GET .../service-read-session/check/{service}`
  using the bearer session and the registered
  `X-Subspace-Service-Origin` for that gateway. Sessions expire after five
  minutes and are scoped to one fleet, service and origin. A workstation-issued
  session also ends if that workstation credential is revoked.
- Provider management and OfficerCode retain their session endpoints and
  response fields. Each check requires a current grant and an active paired device.
  Native OpenCode pairing checks the grant, device and roster at issue,
  redemption and gateway use. The person who created a pairing can revoke it.
  Revoking that person's pairing opt-in deletes their outstanding links and
  credentials for the fleet. A catalogue change invalidates existing pairings.

Grant and catalogue changes are audited and use the same transaction as the
change. Gateway checks deny access when the database cannot confirm a session.
