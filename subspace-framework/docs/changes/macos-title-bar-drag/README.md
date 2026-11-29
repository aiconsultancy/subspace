# Dragging the macOS title bar

## Intent

Dragging from the empty title-bar space after **Add a Space** should move
the window. The tab strip covers this gap even when every button fits.

## Spec

- A left-button press on the empty title bar starts AppKit's window drag
  from the original mouse-down. A double-click uses the system title-bar
  preference. In full screen the title bar does neither.
- The overflow toolbar lets its controls handle each press first.
  Presses on its background leave keyboard focus where it was.

## Delivery

The tab and global overflow rows share the shell's title-bar handler.
The overflow toolbar calls it from the clip's mouse-down handler,
before consuming the event to preserve focus.

## Tasks

- Exercise the real app toolbar with a press inside the gap after
  **Add a Space** and verify a single native move request.
- Click the plus in the same fixture and verify that it opens its menu.
