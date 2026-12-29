# Fleets that were never set up

The first development sign-in to a new tracker makes a fleet called "Local
fleet". Where nobody uses it, it stood in every list of fleets, with channels
that nobody can open. The web app now leaves out a fleet that has nothing: no
officers, no ships, no channels, and no address for web chat, the Fleet API,
AgentsView or its machine. It goes by what the fleet has, never by its name, and
the record stays in the tracker.

| Page                                    | A fleet that was never set up                                                     |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| **Channels** and **Comms**              | Not shown. Someone who operates no other fleet reads "No channels yet".           |
| **Needs you**                           | Its requests are left out; it cannot have any.                                    |
| **Admin > Initiatives**                 | Offered only where it is already assigned, so that it can be taken away.          |
| A person's access panel                 | Not listed.                                                                       |
| **Fleet access** and **Fleet activity** | Not in the list of fleets. The page's address with the fleet's ID still opens it. |

A role that someone has on such a fleet is kept. It opens nothing while the
fleet has nothing, and shows again once the fleet is set up. Until then it can be
read and changed on **Fleet access**, at the address with the fleet's ID.

A new fleet that waits for its officers is not hidden: the installer registers
it with its channels. One that is registered by hand with only the fields that
the API requires shows once it has any of the parts above.

## Checks

`src/integrations/fleets/shown-fleets.test.ts` covers the rule, one part at a
time. The tests of Channels, the initiative's fleets, the person's panel and Fleet
access each cover their row of the table.

## Evidence

All captures come from mock mode with sample data, with a "Local fleet" added
for the capture only: the shared sample data has no fleet that is not set up.

| Screen                               | Twilight Two                            | Subspace Channel Light                   |
| ------------------------------------ | --------------------------------------- | ---------------------------------------- |
| Channels                             | [Card](evidence/card-channels-dark.png) | [Card](evidence/card-channels-light.png) |
| Channels, when no fleet is set up    | [Card](evidence/card-none-dark.png)     | [Card](evidence/card-none-light.png)     |
| The fleets assigned to an initiative | [Card](evidence/card-assigned-dark.png) | [Card](evidence/card-assigned-light.png) |
