# Fleet reply dispatch configuration

## Intent

Let operators keep reply dispatch enabled on a managed fleet when the
installer regenerates the gateway configuration.

## Specification

Save the opt-in in `fleet.json` and render it into the rear admiral's
Stargate configuration when issue dispatch is enabled. Require assignment
requests and a compatible Stargate revision. Fleet Audit is optional on
revisions that advertise `commentReplyOptionalAudit`.
Issue dispatch can be turned off while the reply preference is stored.

## Delivery

The installer checks the Stargate capability before applying the
configuration. Operators need a Subspace API version that records reply
audit events. Follow the [agent dispatch setup](../../../README.md#agent-dispatch).
No UI change.

## Tasks

- [x] Add an opt-in setup flag that survives upgrades.
- [x] Check the audit channel and selected Stargate version.
- [x] Test configuration validation, rendering and setup reruns.
