# Reference card edge

The desktop app's reference cards were hard to find against the Channels
transcript. They are the issue, pull request, decision and document cards:
both the inline tiles under a message and the passive hover cards. Their
surface was the theme's popover colour, which is also the colour the
transcript is drawn on. A hover card's only edge was Kit's popover ring, a
1 px line of the text colour at 10% opacity. An inline tile's edge was the
theme's 1 px border, which in Subspace Channel's themes is the background
colour itself. In dark themes the edges disappeared, and a Backlog issue's
grey state pill gave no edge either.

## Card surfaces

Every reference card in the desktop app is drawn by one of the two
constructors in `dashboard::reference_card`. Production code uses only the
outline treatment; the accent and chip treatments appear in the Component
gallery.

| Card | Inline tile (`reference_card::surface`) | Hover card (`reference_card::frame`) |
| --- | --- | --- |
| Issue | `spaces/irc/src/issues/preview.rs` (loaded, loading and unresolved) | `spaces/irc/src/issues/tile.rs` and `issues/tooltip.rs`; the keyboard card in `transcript/line/marks.rs` |
| Pull request | `spaces/irc/src/pull_requests/slot.rs` | `spaces/irc/src/pull_requests/tile.rs` and `pull_requests/tooltip.rs` |
| Decision | none: a decision is a chip | `spaces/irc/src/decision_references.rs` |
| Document | `clients/subspace-api/src/documents/previews.rs` | `clients/subspace-api/src/documents/previews.rs` |

These are not reference cards and are unchanged: the Kit tooltip notes shown
while a card loads or cannot load, inline text references, Kit attachments
(`dashboard::media`), the Issues file rows, the inspector's sections, the
Decisions approval block, the Actions graph's job nodes, and the chat canvas,
Space Lab and gallery cards. The Issues, Decisions and Projects Spaces have
no card views.

## What changed

Both constructors now set the card apart from both colours it sits on or
floats over: the window background (`bg`) and the popover-coloured
`surface`.

- **Surface**: `Tokens::card_surface`, whichever page colour is nearer the
  text, moved 5% further toward it. It is lighter than both in a dark theme
  and a shade darker than both in a light one, and always opaque. An inline
  tile's hover and pressed fills are drawn over it.
- **Edge**: a 2 px `Tokens::card_edge`, the theme's border over the card,
  moved 40% toward the text. It shows even in a theme whose border matches
  its background, such as Subspace Channel. It never takes the issue state's
  tone, which is grey for some states. A tile keeps its full edge while
  hovered or pressed, which is when its hover card shows. Kit draws a custom
  button's hovered and pressed border in the variant's colour, and an
  outline button's at 40% of it, so `reference_card::surface` sets the
  variant's colour to the edge and its callers build their button with the
  new `reference_card::tile_button`, `action::card_button` without the
  outline.
- **Shadow**, hover cards only: two layers in `Tokens::card_shadow`, the
  theme's lifting shadow (the navigation capsule's `glass_shadow`), in place
  of Kit's popover shadow at 10% black. Inline tiles
  sit in the transcript's flow, so they have no shadow, as the gpui-kit
  design guide asks.

The layout inside each card is unchanged: for an issue, the key and state
pill, the title, the summary and the footer with the person and the time.

## Why the shared constructors

Every card above has the same problem for the same reason, and the gpui-kit
design guide asks for one treatment per kind of surface. Fixing the two
constructors fixes every card at once, and a new reference card gets the
edge without opting in; a new tile also keeps it while hovered when its
button comes from `tile_button`. The colours are new token roles in
`dashboard::tokens`, where the design guide puts colour roles, so no card
computes its own.

## Trade-off

The card surface moves 5% toward the text. A larger step set the card apart
more but pushed muted text on the card below 4.5:1 in Subspace's own themes.
At 5% every Subspace theme keeps muted text at 4.5:1 or more on the card.
Seven gpui-kit themes that were between 4.5:1 and 4.8:1 drop to between 4.1:1
and 4.5:1: Alduin, Aurora Light, Flexoki Light, Hybrid Dark, macOS Classic
Light, Solarized Dark and Twilight.

## Screenshots

Each review card compares an `origin/main` build with this change, the
before grid above the after grid. A grid shows the issue, pull request,
Backlog issue, decision and document hover cards, then the inline tiles with
nothing hovered, cropped from fixture captures of a local `#design` channel.

| Theme | Review card | Source grids |
| --- | --- | --- |
| Twilight Two | [twilight-two-review.png](evidence/twilight-two-review.png) | [before](evidence/twilight-two-before.png), [after](evidence/twilight-two-after.png) |
| Subspace Channel Dark | [subspace-channel-dark-review.png](evidence/subspace-channel-dark-review.png) | [before](evidence/subspace-channel-dark-before.png), [after](evidence/subspace-channel-dark-after.png) |
| Cupertino Light | [cupertino-light-review.png](evidence/cupertino-light-review.png) | [before](evidence/cupertino-light-before.png), [after](evidence/cupertino-light-after.png) |
| Subspace Channel Light | [subspace-channel-light-review.png](evidence/subspace-channel-light-review.png) | [before](evidence/subspace-channel-light-before.png), [after](evidence/subspace-channel-light-after.png) |

## Checks

- `reference_card` component tests: the hover card's surface, 2 px edge
  colour and width, padding, radius and shadow, and the inline tile's
  surface, 2 px edge colour and width, padding and absent shadow, for the
  outline and accent treatments.
- `tokens::card` tests: a dark theme raises the card above both page
  colours; a light theme whose border, page and popover are all white shades
  the card and keeps a visible edge; a translucent page still gives an
  opaque card.
- `theme::card_tests`: every bundled theme variant, as the app applies it,
  keeps the edge at 2:1 or more against both page colours and 1.85:1 against
  the card, the card at 1.04:1 or more against both page colours, and, in
  Subspace's own themes, muted text at 4.5:1 on the card.
