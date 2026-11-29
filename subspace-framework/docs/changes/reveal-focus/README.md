# Reveal focused controls

## Intent

Keep keyboard focus visible when a user tabs to a control outside a panel's
scroll viewport.

## Spec

The scope scrolls its container just far enough to show the control when
focus enters. The control keeps its own tab stop. A user can scroll normally
while focus stays on the same control.

## Delivery

`dashboard::reveal_focus::scope` wraps an existing control and uses the
container's `ScrollHandle`. It defers any scroll offset change until the
current layout pass finishes.

## Tasks

- Reuse the helper for the inspector rows and keep the issue editor on the
  same implementation.
- Verify visible focus and activation in a short scroll viewport.
