# Inline references in Channels

## Intent and behaviour

A busy conversation repeats the same pull request after each update.
Keep issue and pull request references in the text in both the transcript
and the Thread inspector. Loading, failed and successful lookups take no
extra space. Point at the reference or focus it with the keyboard for
details. Click or press Enter to open it.

## Delivery and tasks

- [x] Remove the compact rows, including loading placeholders. Use the
  document client's existing row for documents in both views. Keep the
  first-mention index for document placement and **In play here**.
- [x] Keep the shared opaque reference card and shadow. Blend its outline
  further towards the foreground so the edge stands out over selected
  messages. Keep the issue's descriptive accessible name on the tooltip.
- [x] Cover first mentions, repeats, thread roots and replies, delayed
  answers, keyboard focus, pointer hover and navigation in the IRC tests.

## Board checklist for irc

- [x] Layout and components. The conversation keeps its custom virtualised
  list, text edge, strips, navigator and inspector. The existing inline
  references and shared reference frame handle interaction and appearance.
- [x] Loading and errors. The floating note follows changes to the answer.
  The status bar, commands, shortcuts and menus are unchanged.
- [x] Help and navigation. The Channels guide describes the inline links.
  The existing Issues and PRs contracts still resolve and open them.
- [x] Tests and screenshots. Use the fixture broker for interactions and
  the loopback IRC history fixture in Twilight Two for visual comparison.
- [x] Registration, artwork, lifetime, configuration, storage, refresh,
  search, tools, cloud tasks, chat context, notifications, diagnostics
  and shared state are not applicable because this only changes how the
  existing message references render.

## Evidence

Captured with the desktop capture build and fictional history in
`#aurora-lark`. See the [fixture captures and review cards](evidence/).
