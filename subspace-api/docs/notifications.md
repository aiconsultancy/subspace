# Notification inbox

The inbox shows notifications for the issues, decisions and project or
initiative documents the signed-in member can read. Each item includes `actorKind`, which is `human` or `agent` from the
actor's current user record, or `null` if the actor is missing.

An `issueAssigned` notification goes to the new assignee when someone else
assigns them an issue, including when the issue is created. For example, the
assignee sees “Alex assigned you an issue.” An unchanged assignment, a
self-assignment, an unassignment or an import creates no assignment notice.

## Filters

`GET /api/v1/notifications` and `GET /api/v1/notifications/unread-counts`
accept the same filters. Combine them to narrow the results.

The `types` filter accepts `mentioned`, `issueCommentAdded`,
`issueStateChanged`, `issueAssigned`, `decisionAnswerChanged`,
`decisionCommentAdded`, `documentCommentAdded` and `documentRevisionAdded`. The
last four count as important when the actor is a person. See
[decision collaboration](decision-collaboration.md) for decision notice
recipients.

A document notification has a `documentId`, with `issueId` and `decisionId`
null. It goes to the people who
[follow the document](../README.md#document-comments-and-following). A comment or
reply is `documentCommentAdded`, or `mentioned` for the people it mentions, with
its `commentId`. A save with a new title or text is one `documentRevisionAdded`.
Clients should show a type they do not know by its `title` and `body`.

| Filter           | Matches                                                                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `types`          | Any of the listed types. On a GET request, use comma-separated names or repeat the parameter. Supply at least one type when using this filter. |
| `from`           | `people` matches human actors. `agents` matches agent actors and notifications without an actor.                                               |
| `important=true` | Mentions, assignments and all notifications from human actors. Omit the field or send `false` to skip this filter.                             |

Blank filter values, unknown type names and unknown `from` values return HTTP 400. For example,
`GET /api/v1/notifications?types=mentioned,issueAssigned&from=agents&important=true`
lists agent and integration mentions and assignments. The list also accepts
`unreadOnly`, `limit` and `cursor`. Use the same filters, including
`unreadOnly`, when continuing from `nextCursor`.

Unread counts return `{ total, groups: [{ type, from, count }] }`. The total
is the sum of the matching unread groups. Groups with zero unread items are
omitted.

`POST /api/v1/notifications/read-all` accepts an optional JSON body with
`types` as an array, plus `from` and `important`. It marks matching unread
items as read and returns their count. Unknown body fields and an empty
`types` array return HTTP 400. A request without a body marks the
whole visible inbox as read. To change one item, use
`POST /api/v1/notifications/{notificationId}/read` or
`POST /api/v1/notifications/{notificationId}/unread`.

A captain or rear admiral acting for a crew member can include
`{"relayedCrew":{"name":"Planner","model":"Example 1"}}` in the JSON body
of any of these read-state changes. The inbox and permissions still belong
to the signed-in officer. The audit entry records the officer and crew
member together. Repeating an unchanged read state creates no entry.

## MCP tools

`subspace_list_notifications` and `subspace_mark_all_notifications_read` take
optional `types`, `from` and `important` arguments, using the same JSON
fields as the read-all request. The list tool also takes `unreadOnly`,
`limit` and `cursor`. Calling the mark-all tool with empty arguments marks
the whole visible inbox as read.

For one item, pass `notificationId` to `subspace_mark_notification_read`
or `subspace_mark_notification_unread`. Both tools and the mark-all tool
accept the same optional `relayedCrew` field as the REST routes.
