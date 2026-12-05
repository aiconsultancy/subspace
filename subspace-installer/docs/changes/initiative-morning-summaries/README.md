# Initiative morning summaries

## Intent

Let a managed fleet publish daily initiative briefings through the rear
admiral's enrolled connection.

## Specification

Accept an initiative morning summary and its IANA time zone in the fleet
configuration. Render it into Stargate's existing agent dispatch section
with the rear admiral's signing socket. Fleets sharing an initiative use the
same time zone.

## Delivery

The setting is optional and is preserved during guided upgrades. It uses the
existing API and signing socket. See
[Agent dispatch](../../../README.md#agent-dispatch) for the fleet setting.

## Tasks

- [x] Validate initiative mode, IANA time zone and signed enrollment.
- [x] Render the initiative schedule into the managed gateway configuration.
- [x] Test that the generated gateway uses its enrolled identity.
