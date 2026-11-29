# Comms, reference tiles and window dragging

## Intent

Scan unread activity in Comms, read formatted messages without opening the
thread, and recognise the kind of record a Channels tile opens. Read linked
threads before opening them and copy a decision number from its page. On macOS,
press and drag empty toolbar space to move the window.

## Behaviour

- Comms keeps a date and time column and a separate unread column. A row picks up
  the theme accent while activity is unread. Opening it marks that activity read.
  The selected thread retains a neutral highlight.
- Hover over the row to see the latest message in the Channels text renderer.
  The preview stays open when the pointer moves into it, and long bodies scroll.
- Issue and PR tiles share the same wider size. Issues lead with a checklist,
  tinted by state. PRs use their Git status glyph, and decision questions use
  scales. The issue summary is in the hover card. Clicking a tile opens the record.
  Issue and PR hover cards also share a width.
- IRC thread links show a conversation icon and a short title. A hover
  card shows the original and latest loaded reply. A link to older history
  shows its channel until the original is loaded by opening the thread.
- An open Thread inspector requests issue, PR and decision summaries for
  its displayed messages, including replies hidden from the transcript.
  It revalidates issue and PR references about every 30 seconds, and
  expired decision previews are read again under the current account.
- The Decisions page has a **Copy decision number** context menu on its
  identifier. In an active decision question, **Open decision** sits after
  **Reject** in the same action row. The row wraps in a narrow pane.
- The macOS toolbar passes an unclaimed primary-button press to AppKit for
  window dragging. Double-clicking uses the system title-bar preference.
  Buttons and tabs still take their own presses.

## Delivery

- The Channels Space keeps its navigator, pane and Thread inspector, with its
  existing filters and read action. The preview uses Kit Tooltip and the existing
  rich-text renderer. Rows and tiles use the shared button and reference components.
- The fixture tests cover the formatted preview, scroll, column alignment,
  tile sizing, inspector loading, decision number copying and toolbar press routing. The Channels help describes Comms.
- Channels, PRs and Decisions keep their current registration, settings and
  tools. Channels uses the existing issue and GitHub contracts. The GitHub
  request gains an optional refresh for the specific PRs on screen. Decision
  previews stay in an account-scoped memory cache.

## Tasks

- [x] Format and cap hover previews, and align unread and timestamp columns.
- [x] Simplify issue tiles and distinguish issue, PR and decision cards.
- [x] Add friendly thread links and preload records in open threads.
- [x] Add the decision number context menu and compact the decision actions.
- [x] Hand the toolbar's background press to AppKit.

## Evidence

Captured in Twilight Two with `make capture` against the loopback IRC and
tracker fixtures. The captures use fictional names, records and messages.

| View | Before | After |
| --- | --- | --- |
| Comms inbox | [Inbox](evidence/before-inbox.png) | [Aligned unread and time columns](evidence/after-inbox.png) |
| Comms hover | [Plain preview](evidence/before-preview.png) | [Formatted preview](evidence/after-preview.png) |
| Live tiles | [Issue disclosure](evidence/before-tiles.png) | [Shared widths and distinct icons](evidence/after-tiles.png) |
| IRC thread link | [Raw link](evidence/before-thread-link.png) | [Title and formatted preview](evidence/after-thread-link.png) |
| Decision question | [Separate action line](evidence/before-decision.png) | [One action row](evidence/after-decision.png) |
| Decision details | [Identifier](evidence/before-decision-copy.png) | [Copy decision number](evidence/after-decision-copy.png) |

[Decision actions in a narrow pane](evidence/after-decision-narrow.png)
