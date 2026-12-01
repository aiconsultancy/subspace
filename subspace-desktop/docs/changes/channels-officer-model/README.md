# Officer model and reasoning in Channels

## Intent

Show the captain's configured model and reasoning level at the top of
the Ship inspector.

## Behaviour

The Ship card shows the model beside the captain's rank. The reasoning
level has its own row alongside the other facts. Each appears when the
Fleet API provides it.

For managed OpenCode officers, the fleet installer supplies a model profile
to Stargate versions that recognise the field. The profile supplies display
metadata for models already configured in the harness.

## Board checklist

- The Ship tab reads these facts from the fleet snapshot and renders them
  with the shared workspace fact rows.
- The fixture covers gateways with and without model and reasoning values.

## Verification

- The Channels inspector tests cover the added fact and the older payload
  without model metadata.
- The installer tests cover compatible and older Stargate configurations.
- The isolated macOS fixture renders the configured model and reasoning.
  [Before](../channels-officer-activity/evidence/ship-after.png) ·
  [After](evidence/captain-model-and-reasoning.png)
