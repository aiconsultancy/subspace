# Tasks

- [x] Simplify the Channels navigator and keep server commands available.
- [x] Provision and reconcile organisation HQ access.
- [x] Join HQ on the shared server independently of the selected fleets.
- [x] Exercise navigation, eligibility and reconciliation with isolated fixtures.
- [x] Capture the before and after Channels layouts.

### Board checklist for Channels

**Identity and registration**

- [x] The existing `irc` ID, Channels title, artwork and descriptor identify the Space.
- [x] Channels uses its product descriptor, `BoardRegistration` and `ARTWORK`.
- [x] The registration owns process retention for the IRC runtime.

**Layout and UI**

- [x] The workspace navigator holds Comms, HQ and fleet groups. Tabs hold conversations and the inspector holds members.
- [x] Shared workspace insets and reading width define the text edge.
- [x] The workspace strips share height and align with the drawer headers.
- [x] Channels uses its documented side-only navigator for the channel tree.
- [x] `Dashboard::docks` and `Dashboard::toggle_dock` drive the status bar's switches. More exposes relevant actions with the navigator hidden.
- [x] Twilight Two fixtures exercise the design guide's shell and hierarchy.
- [x] `ListDashboard` owns the fleet tree and the workspace's `NavRow` owns HQ.
- [x] The plus menu composes the existing anchored menu and icon button. HQ uses the existing navigator row.
- [x] Connection state is published through `Dashboard::status`.
- [x] The palette exposes Join and searchable HQ and server entries.
- [x] Existing Channels key scopes cover native menu navigation, tab focus and search.
- [x] The native menu owns Escape and focus return. The Join dialog uses the Space's modal handling.
- [x] Connection and membership states use the Space's retry and configuration paths.
- [x] IRC process shutdown is owned by the existing Space lifecycle.

**Settings and configuration**

- [x] The Channels settings description and preferences own notification and update choices.
- [x] The Channels connection editor owns saved network settings.
- [x] The managed account connection resolves its own credentials. The HQ response carries only an address.
- [x] HQ discovery follows the configured Subspace account backend.

**Data caching and refresh**

- [x] Preferences store initiative selection, dock state and network settings.
- [x] IRC history and search use the existing account-scoped store.
- [x] The navigator uses the current IRC state while refresh runs.
- [x] HQ discovery runs in the background. The account generation scopes its answers.

**Search**

- [x] Find in conversation uses the pane toolbar and its binding.
- [x] Item search indexes HQ, fleet channels, the channel directory and server logs.
- [x] Full-text search uses the verified account scope and existing IRC index.
- [x] Cross-board references remain within the existing message index.

**Agent tools, MCP and CLI**

- [x] Existing Channels actions and tools own read and write operations.
- [x] The registration selects app-only tools through `ToolHost`.
- [x] This change concerns navigation and IRC membership. Cloud task registration applies to the host's cloud task providers.
- [x] Service and Space guides describe the feature. The tool catalogue describes Channels' existing actions.

**Chat context**

- [x] The conversation attachment path provides bounded context through `agent_context`.

**Notifications and attention**

- [x] The existing notice path opens the corresponding IRC conversation.
- [x] IRC attention and unread counts use the Space badge and row indicators.

**Help and docs**

- [x] Channels help documents HQ, Other channels and the plus menu.
- [x] The desktop documentation index reaches the Channels guide and this record.

**Communicating with other boards**

- [x] Initiative selection follows the existing shared catalogue and declared contracts.
- [x] Account and connection state stay with the Channels hub and its API client.

**Links, logging and diagnostics**

- [x] Existing navigation and diagnostics own external links, account errors and the config path.
- [x] HQ requests and grants use scoped identities. Credentials stay in the authentication paths.

**Testing and evidence**

- [x] Tests cover menu and layout interactions, a separately hosted HQ and membership reconciliation.
- [x] Native fixture captures document the sidebar and menu.
