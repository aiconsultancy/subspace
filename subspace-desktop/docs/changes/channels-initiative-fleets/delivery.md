# Delivery

The Channels regression cases exercise two fleet servers, two fleets on
one server, switching to an initiative with a shared fleet, a folded
fleet's mention indicator, and the space between Initiative and Comms.

The isolated Desktop build connected to two separate loopback Ergo servers
with empty configured auto-join lists. Selecting Fallow Reach automatically
joined Aurora's Starbase, command and Lark on Aurora's server and Borealis's
Starbase on Borealis's server. The servers' channel lists confirmed the route
for each fleet.

The [fixture capture](evidence/channels.png) shows the initiative selector,
the spacing above the Comms row and both connected fleets. The [clean main capture](evidence/channels-before.png) shows the two separate
selectors on a shared server. The [review card](evidence/channels-review.png)
compares the picker and Comms spacing with the two-server capture.

A held channel outside the selected initiative remains reachable under its
network through reconnects. A temporary fleet lookup failure keeps the last
fleet record for the same verified account and organisation while the app
retries. A secondary fleet without recorded channels leaves its server's
configured auto-joins in place.

The README's Channels, thread and tracker-command screenshots use the
[shared-fleet capture data](../../capture.md#fleet-fixture). The local stack
demo seed also assigns Aurora and Borealis to Navigation console. Two
consecutive runs on an isolated SQLite API returned the same assignments
and initiative versions.
