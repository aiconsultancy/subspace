# Desktop document pages and conversations

The Projects Space can page through a home's root pages and each parent's
children in sibling order. Each row includes the current revision number
and last saved time. To move a page up or down, send its current parent and
position it before or after its neighbour. Reload the affected sibling lists
after a create or move. Parent refusals carry the server's field errors. A
stale move reads the current document so the caller can show the conflict.

Comments and replies page independently. A comment can attach to a passage
in the Markdown. The client locates the passage with its saved context or a
unique quote and returns byte offsets into the original text. When the quote
no longer identifies one passage, the view can still show the saved quote.
A stale comment edit carries the server's refusal as a conflict. A document's
subscription records whether the reader follows it.

A document picker can use the client to list templates for the selected
home and create a document from the chosen template. Template rows require
`updatedAt`. Template management is in the web app. Favourites use the
account's order and the same positioning operations as pages.

Each capability is checked separately. Subspace reads the names in
`/me.features`, and the NETT API uses its organisation capability list.
The Projects Space can name any readable project to open a stream for
visible document updates. It can refresh the open comments or document
and the visible tree while keeping its current data on screen. Reconnection
calls for a refresh of everything currently shown.
The current API sends document hints for comment changes and new text
revisions. Its page creates, moves and archive changes do not emit their own
document hint, so those writes need a refresh on completion.
