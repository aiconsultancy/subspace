# Channels with Status

**Channels** in the main menu shows what each ship and Starbase is doing and
what it needs from you. It shows the fleets where your role is Admiral or
Fleet administrator, which includes every fleet for an organisation
administrator. Without such a role there is no menu entry, and the address
says that you can't see the page. When your role changes, the open page
follows without a reload.

- The count beside **Channels** is the number of requests that need you. A
  request that shows on both a ship and Starbase counts once. It refreshes
  every minute, every 15 seconds on the page itself, and as soon as an issue
  or a decision changes.
- **Comms** lists every request, urgent ones first, then the longest waiting.
- **Status** leads with the [current briefing](../briefing-first/README.md)
  and shows all open requests under **Waiting on you**.
  **Status history** shows earlier briefings.
- When a refresh fails, the last status stays for ten minutes and is marked
  as unverified.
- **Messages** came later: see [Messages in Channels](../channel-messages/README.md).

## Pull request tiles

A pull request written as `owner/name#12`, or as its address on GitHub, now
shows as a tile wherever issue, decision and document keys do. The tile opens
GitHub in a new tab, and its card shows the title, state, branches, review
and last update. A pull request that Subspace does not know stays as written:
plain text, or the ordinary link. An address that goes further, such as to a
comment, and a link with its own text stay ordinary links too. Tiles are read
again every minute while the page is visible.

## Evidence

All captures come from mock mode with sample data.

| Screen                                 | Twilight Two                                                                                      | Subspace Channel Light                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| A ship's Status, 1440 px               | [Card](evidence/card-status-1440-dark.png) · [Capture](evidence/status-1440-dark.png)             | [Card](evidence/card-status-1440-light.png) · [Capture](evidence/status-1440-light.png)             |
| 1100 px                                | [Card](evidence/card-status-1100-dark.png) · [Capture](evidence/status-1100-dark.png)             | [Card](evidence/card-status-1100-light.png) · [Capture](evidence/status-1100-light.png)             |
| 820 px                                 | [Card](evidence/card-status-820-dark.png) · [Capture](evidence/status-820-dark.png)               | [Card](evidence/card-status-820-light.png) · [Capture](evidence/status-820-light.png)               |
| 390 px                                 | [Card](evidence/card-status-390-dark.png) · [Capture](evidence/status-390-dark.png)               | [Card](evidence/card-status-390-light.png) · [Capture](evidence/status-390-light.png)               |
| The list, 390 px                       | [Card](evidence/card-list-390-dark.png) · [Capture](evidence/list-390-dark.png)                   | [Card](evidence/card-list-390-light.png) · [Capture](evidence/list-390-light.png)                   |
| Status history, 1440 px                | [Card](evidence/card-history-1440-dark.png) · [Capture](evidence/history-1440-dark.png)           | [Card](evidence/card-history-1440-light.png) · [Capture](evidence/history-1440-light.png)           |
| Comms, 1440 px                         | [Card](evidence/card-comms-1440-dark.png) · [Capture](evidence/comms-1440-dark.png)               | [Card](evidence/card-comms-1440-light.png) · [Capture](evidence/comms-1440-light.png)               |
| Pull request card, 1440 px             | [Card](evidence/card-pull-request-1440-dark.png) · [Capture](evidence/pull-request-1440-dark.png) | [Card](evidence/card-pull-request-1440-light.png) · [Capture](evidence/pull-request-1440-light.png) |
| Pull request card, 390 px              | [Card](evidence/card-pull-request-390-dark.png) · [Capture](evidence/pull-request-390-dark.png)   | [Card](evidence/card-pull-request-390-light.png) · [Capture](evidence/pull-request-390-light.png)   |
| Someone who operates no fleet, 1440 px | [Card](evidence/card-no-access-1440-dark.png) · [Capture](evidence/no-access-1440-dark.png)       | [Card](evidence/card-no-access-1440-light.png) · [Capture](evidence/no-access-1440-light.png)       |
