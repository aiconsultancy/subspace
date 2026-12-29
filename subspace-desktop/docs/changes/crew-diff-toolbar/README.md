# Find crew changes from a ship

## Intent

Someone reading a ship conversation should be able to review the branch
a crew member is working on without opening the inspector first.

## Behaviour

When a ship has one readable checkout, **View diff** goes straight to
the [existing viewer](../crew-diff-view/README.md). With several checkouts,
**Crew diffs** lists each member, project and branch. The working crew
come first. The command palette offers the same choices, and the overflow
menu keeps them available in narrow windows. Back returns to the channel.

The toolbar follows the current roster, the fleet's crew diff capability
and the registered viewer. A missing or stale ship detail contributes
no entries. A menu choice is checked again when invoked. Display labels
can be shortened without changing which checkout opens.

## Delivery

Channels reuses its live ship feed and the inspector's navigation contract.
There is no new background call, credential, service setting or migration.
The [board checklist](tasks.md) covers the integration.

## Verification

The roster test exercises a named project and a detached default checkout
alongside an unprovisioned context, an unreadable repository and a retained
ship detail. It checks the destination IDs and the return conversation.
The Twilight Two [fixture comparison](evidence/toolbar.png) shows where
the control sits alongside Find. The [checkout menu](evidence/menu.png)
shows both branches for a crew member working on two projects.
Selecting the first project opens [its diff](evidence/diff.png) with Back to the channel.
