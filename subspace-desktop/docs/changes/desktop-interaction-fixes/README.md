# Desktop interaction fixes

Back to the [change records](../README.md).

## Intent

People need to copy long channel conversations, see the pull requests a message mentions, and resolve unsaved issue edits before changing Spaces. Issue Properties should expose agent readiness. Update offers should lead directly to installation and restart. Fleet Console should make long task previews readable at a glance. Starbase should keep its roster visible during fleet refreshes.

## Behaviour

- Channel and Thread text selections stay in the pane where the drag starts. A held drag scrolls through loaded channel history, and Copy includes selected rows outside the viewport.
- Starbase keeps its last known ship rows in place during a reconnect or while the current feed supplies a retained overview.
- Each message shows one tile per distinct pull request with available details. In play groups references across the conversation.
- Properties shows **Ready for agents** when the API supplies it and allows edits for eligible open, unassigned issues. Leaving Issues with a dirty issue editor offers **Keep editing**, **Save and leave**, and **Discard and leave**. A failed save keeps the issue and the draft available.
- About shows download progress on a stable line. The update notification starts installation, and successful installation offers a restart. **Later** keeps the restart action available.
- Fleet Console task hover cards use the inspector's formatting for paragraphs, lists, emphasis and code. Long previews point to the crew details.

## Verification

The Channels, Issues, updater and Fleet Console tests cover selection boundaries, repeated PR references, versioned edits, navigation after save, update state transitions, formatted hover text and Starbase roster updates. Native leave and restart prompts are exercised by headless window tests. The built-in capture runner uses fictional GitHub, IRC and Fleet API data in Twilight Two.

## Board checklist

| Area | Evidence |
| --- | --- |
| Identity and registration | Channels, Issues and Fleet Console keep their registered identities and artwork. |
| Layout, controls, navigation, palette and keys | The changes use the existing transcript, Thread, Properties, toolbar and Fleet Console layout. Screenshots below show the common text edges and dock alignment. |
| Services, persistence, refresh and searches | The existing Space storage, search and refresh paths support the interactions. PR metadata still resolves through the GitHub contract. Issue saves use the versioned API path. |
| Tools, chat context and notifications | Existing Space capabilities apply. The updater's notifications belong to the Framework shell. |
| Documentation, links and diagnostics | The Channels and capture guides describe the new behaviour. The updater and issue writes keep their existing diagnostics. |
| Tests and screenshots | Regression tests and fixture captures cover the changed surfaces. |

## Evidence

| Surface | Before | After |
| --- | --- | --- |
| Channels message tiles | [Repeated PR reference](evidence/channels-before.png) | [Separate tiles under both messages](evidence/channels-after.png) |
| Starbase | [Ship list hidden while the overview is stale](evidence/starbase-before.png) | [Ship list remains visible with Last known](evidence/starbase-after.png) |
| Issue Properties | [Inspector without the readiness field](evidence/issue-before.png) | [Ready for agents is visible](evidence/issue-after.png) |
| Update available | [Update status in the footer](evidence/update-available-before.png) | [Install update notification](evidence/update-available-after.png) |
| Updater download | [Download progress beside the disabled check button](evidence/updater-download-before.png) | [Progress stays on one line](evidence/updater-download-after.png) |
| Update installed | | [Restart notification](evidence/update-installed.png) |
| Fleet Console hover | [Task summary is plain text](evidence/fleet-hover-before.png) | [Formatted task preview](evidence/fleet-hover-after.png) |

The Fleet Console captures use synthetic pointer input on the fictional
crew fixture to trigger the map's usual hover handler.
