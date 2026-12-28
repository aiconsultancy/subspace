# The whole request on an ACP approval card

## Intent

A person who answers an ACP agent's permission request sees all of it, with
**Deny** and **Allow** in view, and does not read the same words twice.

## Spec

[Approvals and board tools](../../acp-chat.md#approvals-and-board-tools)
describes the card. Only the request text scrolls, down and never sideways,
and each request starts at its top. In a short pane, such as above a tall
terminal, the text gives way first, down to a line; below that the whole card
scrolls. A question keeps its scrolling card, which also shrinks in a short
pane so that the message box stays in view.

## Delivery

The captures use the desktop's isolated capture build in Twilight Two at 800
by 760, with a fictional ACP agent as `chat.acp.command`. It asks to run
`make test`, to edit a file with a 60-line diff, and to fetch a page with
`allow_always` as its only yes. Before is `main` without this change.

| Request | Before | After | Review |
| --- | --- | --- | --- |
| Short | [Before](evidence/short-before.png) | [After](evidence/short-after.png) | [Review card](evidence/short-review.png) |
| Long | [Before](evidence/long-before.png) | [After](evidence/long-after.png), [scrolled to its end](evidence/long-after-scrolled.png) | [Review card](evidence/long-review.png) |
| Lasting approval only | [Before](evidence/lasting-before.png) | [After](evidence/lasting-after.png) | [Review card](evidence/lasting-review.png) |

## Tasks

- [x] Every part of the request, without repeats.
- [x] Deny and Allow outside the scrolling text, also in a short pane, with
      headless render tests.
- [x] Before and after captures.
