# Organisation headquarters in Channels

The managed shared IRC server registers a private `#org-hq` when an
organisation adds its second fleet. The registered room survives upgrades
and changes to the fleet list. It admits the fleets' rear admirals and
organisation administrators. The server's `--hq-all-operators` option also
admits the locally provisioned human operators.

The managed server refreshes API administrator grants every five minutes.
An effective change briefly restarts Ergo so a demoted administrator loses
HQ access while their ordinary IRC account remains usable.

Channels shows the room under a separate **HQ** heading. A configured HQ
autojoin persists through initiative switches. The Fleet selector appears
when the user has at least two distinct fleets to choose from.

The installer and IRC tests exercise roster reconciliation, verified API
accounts, and access for invited accounts. Desktop tests exercise the HQ
group, autojoin and the single-fleet navigator.

## Desktop captures

[Before](evidence/single-fleet-before.png), the Fleet selector appeared
even on an account with one fleet.

![The Channels navigator with HQ and only the initiative selector](evidence/channels-hq.png)
