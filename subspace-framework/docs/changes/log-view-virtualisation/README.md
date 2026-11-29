# Log view virtualisation

## Intent

The Logs view should stay fast with thousands of records on show.

## Spec

- `log_view` builds only the rows in and near its viewport, with GPUI's
  variable-height `list` and a `ListState`, in place of one child for each of
  up to 5,000 shown records on every frame.
- It keeps the sequence numbers of the matching records, keeps the first
  visible surviving record in place when a filter changes away from the tail,
  stays at the tail when it was there, and measures the rows again when the
  rem size, the monospace font, the level lane or the row padding changes.
- Copy still copies every matching record.

## Delivery

Tests cover the viewport and wheel scrolling, filters at and away from the
tail, the scroll anchor, wrapped rows and the follow rollover, with an
ignored frame probe.
With 5,000 records the median headless frame fell from 127–218 ms to about
2 ms.

## Tasks

- [x] The virtualised list and its measurements.
- [x] Tests and the frame probe.
