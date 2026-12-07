# Assigned fleets in AgentsView, CLIProxyAPI and Channels

## Intent

Open an assigned fleet's session browser or management panel even when a
different fleet is primary for the current initiative.
See each assigned fleet as its own group in Channels.

## Specification

- Each Space offers the current initiative's assigned fleets that expose its
  service. The primary fleet is the default when it offers the service.
- Changing fleet in one Space leaves the initiative and the other Space
  alone. A selection is kept in memory for the current account and initiative
  and is used only while that fleet remains available.
- AgentsView uses the chosen fleet's address and existing address-bound key
  or Headscale access. Its settings open for that same address. CLIProxyAPI
  opens a new page with a session for the chosen fleet and panel origin.
- Manual AgentsView connections remain available where the initiative
  supplies no AgentsView service. Previews and OfficerCode keep following the
  primary fleet.
- Channels groups assigned fleets on their own IRC servers, including when
  a fleet has no channel rows yet. Listed channels can be joined from the
  group. The initiative's own channels and autojoin stay on its primary fleet.

## Delivery

Both Spaces use the same native fleet picker, with choices from the
initiative catalogue and each service's existing address configuration. The
picker does not change membership or grant network or management access.

## Checks

Tests cover which fleets appear in each picker, the primary default and
fallback after a fleet is removed, and the secondary fleet's Channel group
and ownership. The isolated macOS app switched from Aurora to Borealis in
both web Spaces and joined Borealis's Starbase through a local IRC fixture
while the initiative stayed on Fallow Reach. The web fixtures used fictional
addresses and did not exercise live services. See the
[board checklist](tasks.md).

![AgentsView fleet picker before and after](evidence/agentsview-review.png)

[Before capture](evidence/agentsview-before.png) ·
[After capture](evidence/agentsview-picker.png)

![CLIProxyAPI fleet selection before and after](evidence/cliproxy-review.png)

[Before capture](evidence/cliproxy-before.png) ·
[After capture](evidence/cliproxy-switched.png)

![Channels navigator before and after](evidence/channels-review.png)

[Before capture](evidence/channels-before.png) ·
[After capture](evidence/channels-secondary-joined.png)
