# Board checklist: Channels, AgentsView and CLIProxyAPI

- [x] Identity and registration: use the existing IDs, descriptors, registrations, icons and retention policies.
- [x] Layout and components: AgentsView and CLIProxyAPI put the standard Fleet menu in their pane toolbars; Channels uses its existing navigator groups, including in the top navigator layout. Existing text edges, strips, docks and status areas still apply. No new shared component or gallery card is needed.
- [x] Interaction: the web Spaces offer named fleet switches in the palette and report and dismiss the native menu through the shell. Channels uses its existing group and join commands. No new key binding or quit warning is needed.
- [x] Loading and settings: each web Space opens the selected connection through its existing loading and error states. AgentsView opens its existing settings drawer for the selected address and keeps keys bound to that address. No settings keys, permissions or feature flags are added.
- [x] Choices, cache and refresh: the choice is scoped to this session, account and initiative; a newly opened app takes the primary default. Existing catalogue refresh and page lifecycles remain in use. No new persistent choice, store or refresh job is required.
- [x] Search, links and logs: Channels keeps searchable channel names and existing redirects; the web Spaces use their existing browser links. No search index, link contract or credential logging changes.
- [x] Agent tools, chat, notifications and board contracts: not applicable because fleet switching is a native navigation action and no tools, context, notices or published contracts are added or changed.
- [x] Help: update both web guides and the Channels guide alongside the change record.
- [x] Evidence: test fleet eligibility and group ownership and exercise switching and joining in a macOS capture build with fictional data. See [captures and checks](README.md#checks).
