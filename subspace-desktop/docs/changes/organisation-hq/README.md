# Organisation headquarters in Channels

[Intent](intent.md) · [Specification](spec.md) · [Delivery](delivery.md) · [Tasks](tasks.md)

The managed shared IRC server registers a private `#org-hq` when
the organisation has two or more fleets, even if those fleets use different
servers. The room stays registered when the fleet list changes.

Fleet bundles admit their rear admirals. The nominated server's API roster
also includes active organisation administrators, rear admirals and people
named as owners, members or stakeholders of unarchived initiative branches.
Local human accounts follow the server's administrator and operator settings.
The shared server rechecks the API every five minutes and applies changes
to the room's grants.

Channels puts **HQ** directly below **Comms**. Signed-in accounts discover
the shared server and join the room there. Saved HQ joins also survive
initiative switches. Below HQ, the navigator shows the initiative's
collapsible fleet sections, private conversations in **People**, and
**Other channels** for joined extra channels. The navigator's **+** menu
opens a server console or joins a channel on the chosen network.

## Channels navigator

![HQ and the two fleets in Channels](evidence/channels-navigator-review.png)

[Before](evidence/channels-navigator-before.png) · [After](evidence/channels-navigator-hq.png) ·
[Channel and server menu](evidence/channels-navigator-menu.png)

## Original HQ captures

[Before](evidence/single-fleet-before.png), the Fleet selector appeared
even on an account with one fleet.

![The Channels navigator with HQ and only the initiative selector](evidence/channels-hq.png)
