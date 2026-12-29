# Find crew changes from a ship

## Intent

Someone reading a ship conversation should be able to review the branch
a crew member is working on without opening the inspector first.

## Behaviour

When a ship has one readable checkout, **View diff** goes straight to
the [existing viewer](../crew-diff-view/README.md). With several checkouts,
**Crew diffs** lists each member, project and branch in a consistent order.
The overflow menu keeps these choices available in narrow windows. Back
returns to the channel.

The toolbar follows the current roster, the fleet's crew diff capability
and the registered viewer. A missing or stale ship detail contributes
no entries. A menu choice is checked against the current fleet and checkout
when invoked. When the inline control disappears or its choices change,
focus returns to Channels if the control or its menu had focus. A checkout
change closes the toolbar overflow and returns focus to its button when
the menu had focus.

## Delivery

Channels reuses its live ship feed and the inspector's navigation contract.
There is no new background call, credential, service setting or migration.
The [board checklist](tasks.md) covers the integration.

## Verification

The roster tests check the destination IDs and the return conversation,
including a detached default checkout, and check that a branch or repository
change retires an old choice. The toolbar tests check focus after a menu
replacement or a narrow layout moves the choices into overflow, and check
that updating an open overflow cancels a pointer press on the old choice.
The Twilight Two [fixture comparison](evidence/toolbar.png) shows where
the control sits alongside Find. The [checkout menu](evidence/menu.png)
shows both branches for a crew member working on two projects.
Selecting the first project opens [its diff](evidence/diff.png) with Back to the channel.
