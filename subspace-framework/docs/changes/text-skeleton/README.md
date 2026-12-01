# Text skeleton

## Intent

A detail panel that loads its description after the rest should hold the
place of that text while it loads, as the list skeleton holds the place of
list rows, so the panel does not jump when the text arrives.

## Spec

- `feedback::text_skeleton(tokens, id, lines)` draws `lines` placeholder
  bars, each one body-text line high, the last one shorter, as a paragraph
  ends.
- The block has the status role and the accessible name "Loading…".
- The list skeleton (`feedback::skeleton`) is unchanged. Both live in
  `feedback/skeletons.rs`.

## Delivery

A render test checks the block's role, name, height (three lines of body
text) and width. The Component gallery's Feedback section has a card for
`feedback::text_skeleton`. The UI components catalogue lists it under
`feedback`. No visible change by default: no Space uses it yet.

## Tasks

- [x] `feedback::text_skeleton` and its render test.
- [x] Status role on the block, asserted in the render test.
- [x] Component gallery card.
- [x] UI components catalogue.
