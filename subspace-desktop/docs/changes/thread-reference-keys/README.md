# Keyboard access in Thread

## Intent and behaviour

Removing the cards below messages left a reply visible only in Thread
without a keyboard route to its pull requests. Shift+Tab from the reply input
focuses the first such issue or pull request. Tab and Shift+Tab now
reach issue and pull request links in those replies. Focus shows the
same passive preview as hover. Escape closes it, Enter opens the link
and moving focus clears the previous preview.

## Delivery and board checklist for irc

- [x] Reuse the inline link, native focus and activation, shared floating
  preview and existing navigation. The main transcript keeps its own cursor.
- [x] Name the PR preview and show passed and total counts when known.
  Keep unavailable details private and preserve the existing loading notes.
- [x] Update Channels help and the developer guide. Check visible inline
  references, focus, dismissal and navigation in the fixture tests.
- [x] Compare [fixture captures](evidence/) in Twilight Two. The shell,
  text edge, layout and inspector stay in place.
- [x] Registration, art, settings, storage, search, commands, tools,
  notifications, diagnostics and data contracts do not apply because
  this change only affects existing reference links and previews.
