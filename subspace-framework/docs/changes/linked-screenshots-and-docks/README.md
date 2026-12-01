# Linked screenshots and wider docks

## Intent

Readers should see a compact screenshot label in a PR description and be
able to widen either side dock when the content needs more room.

## Behaviour

When service HTML links a remote image, its placeholder uses the enclosing
link destination. Standalone remote images keep their original destination.

The navigator and inspector can each use up to half the window. Both docks
yield when the centre pane needs room. Double-clicking an edge restores its
default width.

## Verification

- Regression tests cover linked and standalone screenshots in HTML tables.
- The density round-trip test covers saved widths above both previous limits.
- The desktop fixture shows each dock resizing independently in a real window.
