# Decisions board checklist

Back to the [change record](README.md).

## Identity and registration

- [x] Decisions keeps its existing ID, title, description, icon, product descriptor, board registration and artwork.
- [x] The Space uses the standard lifecycle for a board without owned processes.

## Layout and UI

- [x] The shared workspace supplies the navigator, tab strip, toolbar, inspector, aligned borders and stored dock switches. The hidden navigator exposes the view menu in the toolbar.
- [x] The decision page uses the shared text edge and reading width. The fixture captures match the zones in the design guide.
- [x] The list uses its established hooks. The page renders links with shared rich text and retains the document preview component.
- [x] The toolbar, status, badge, busy state, palette, key bindings and help follow the existing Decisions registration.
- [x] Modal reporting, Dismiss and loading, empty and Retry states stay with the existing views. Navigation uses the standard board lifecycle when quitting.

## Settings and configuration

- [x] The existing Settings description and opt-ins apply. Decisions uses the shared tracker account and its existing feature registration.
- [x] The shared account owns credentials. This change uses the broker's current issue scope.

## Data caching and refresh

- [x] Preferences, verified account storage, retained reads and refresh still use the Decisions board's existing paths. Opening a reference uses the destination board's regular load path.

## Search

- [x] Find in page reads the shared rich-text view. The existing Space search, recent items, full-text index and reference metadata follow the Decisions registration.

## Agent tools, MCP and CLI

- [x] Decisions retains its app-scoped read tools and published catalogue. Navigation links use the board interface. Cloud-task registration is outside link navigation.

## Chat context and notifications

- [x] Prose retains the existing no-chat menu policy. Unavailable tracker references use the existing toast, and navigation starts no owned process.

## Help and docs

- [x] The board guide and developer page explain reference links. The change record contains the fixture captures.

## Communicating with other boards

- [x] Decisions requests `github@1/open-pull-request` and uses the existing `issues@1/current-scope` request. The [contract inventory](../../spaces-audit.md#declared-contracts) matches the registration.
- [x] The broker owns cross-board navigation. Decisions opens decision references in its own reading view.

## Links, logging and diagnostics

- [x] Existing external links use the shared link policy. Valid internal references use the scoped navigation path. The destination boards own loading and diagnostics.

## Testing and evidence

- [x] The parser and navigation tests cover prose references and existing links.
- [x] The isolated macOS fixture opened all four destinations and captured the [before-and-after views](README.md#captures).
- [x] The decision form offers issue, tag and predecessor suggestions using the shared completion list. Native tests cover keyboard selection and dismissal.
