# Delivery

The Channels regression cases exercise two fleet servers, two fleets on
one server, switching to an initiative with a shared fleet, a folded
fleet's mention indicator, and the space between Initiative and Comms.

The isolated Desktop build connected to two separate loopback Ergo servers
with empty configured auto-join lists. Selecting Fallow Reach automatically
joined Aurora's Starbase, command and Lyra on Aurora's server and Borealis's
Starbase on Borealis's server. The servers' channel lists confirmed the route
for each fleet.

The [fixture capture](evidence/channels.png) shows the initiative selector,
the spacing above the Comms row and both connected fleets. The [clean main capture](evidence/channels-before.png) shows the two separate
selectors. The [review card](evidence/channels-review.png) compares them.

The README's Channels, thread and tracker-command screenshots use the
[shared-fleet capture data](../../capture.md#fleet-fixture). The local stack
demo seed also assigns Aurora and Borealis to Navigation console. Two
consecutive runs on an isolated SQLite API returned the same assignments
and initiative versions.
