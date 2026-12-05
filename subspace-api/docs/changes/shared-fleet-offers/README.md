# Shared fleet offers

## Intent

Let the fleets on a shared initiative take turns offering unassigned Ready
issues to their captains.

## Specification

Subspace chooses the first fleet from the issue number and records the
current turn. Its rear admiral can pass the turn when its captains cannot
take the issue. Another fleet can pick up an expired turn, including when
the first fleet is offline. The accepting captain must be in the fleet
holding the active turn. People can still assign issues directly.

See [Shared fleet offers](../../../README.md#shared-fleet-offers) for the API
contract.

## Delivery

The PostgreSQL and SQLite migrations add a nullable offer state to issues.
Existing issue data requires no backfill. Upgrade the Stargate gateways to
the compatible release before switching the API to this revision. Drain
and stop the old API replicas before serving requests with the new release.

## Tasks

- [x] Give each shared Ready issue one valid offer turn.
- [x] Rotate on pass or timeout and reject stale acceptance.
- [x] Verify signed issue offers on PostgreSQL and SQLite.
