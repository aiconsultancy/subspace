# Board checklist for Channels

## Identity and registration

- [x] ID, name, icon, product descriptor, artwork and registration stay the same.
- [x] Process retention is unchanged. The action starts no process.

## Layout and UI

- [x] Preserve the conversation workspace, message text edge, tab strips,
      top and side navigator layouts and saved dock settings.
- [x] Keep the custom layout for simultaneous conversations. The new
      action precedes Find in the shared overflow toolbar.
- [x] Use the existing quiet action button, anchored popup and FileDiff
      icon. No new gallery component or custom modal is needed.
- [x] Leave connection state, counts, badges and busy state in place.
- [x] Offer the same checkouts via the command palette. Existing keys,
      help footer and menu dismissal apply. No new key binding.
- [x] Offer entries only for available data. The ship and viewer retain
      their loading, empty, retry and error feedback.
- [x] No quit warning is needed for navigation.

## Settings, caching and refresh

- [x] No new preference, connection, secret, opt-in or feature flag.
- [x] No new stored data or refresh cycle. Render from the existing
      fleet feed and validate the selected entry when invoked.

## Search, agent tools and notifications

- [x] Find, recent items, opened references and indexing stay unchanged.
      The command palette can find the branch by name.
- [x] No new tool, cloud task, MCP or CLI operation, chat context,
      notification or badge. This is local navigation.

## Help, contracts and diagnostics

- [x] Update the existing board guide and the documentation index.
      Keep the screenshots with this change.
- [x] Use the declared OpenCrewDiff request and FleetApi service.
      No new Framework state, board dependency or responder.
- [x] Use the existing internal route with a return location. No new
      external links, decisions, citations, writes or diagnostic logs.

## Testing and evidence

- [x] Check checkout identity and return navigation in the Channels
      tests and run the board's headless layout tests.
- [x] Compare fixture screenshots from the capture build in Twilight Two.
