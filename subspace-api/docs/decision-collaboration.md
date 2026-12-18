# Decision answers and comments

Decision paths accept a UUID or a full identifier such as `D-00042-ACME`.
The examples below use the `/api/v1` prefix.

## Alternative answers

A person can accept a choice-based proposal with a non-blank `customAnswer`
instead of `selectedOptionId`. Send the current version and up to 2,000
UTF-16 code units. Only direct responses support this field. Document and
design approvals require their original options. Changing or reopening
the decision replaces or clears the answer and records the previous value
in the answer history. The same visibility rules as answer notes apply.

## Change an answer

Use `PUT /api/v1/decisions/{id}/status` for the first answer to a proposal.
Use `PUT /api/v1/decisions/{id}/answer` to change an accepted or rejected
answer on an active project. The project lead, an organisation administrator,
or the decision's assignee can change it with project write access. Decision
list items and detail expose this permission as `canChangeAnswer`.

Send the current `version`, a `status` of `accepted`, `rejected` or
`proposed`, and a `reason` of 1–1,000 characters after trimming. The same
option and feedback fields used to answer a proposal apply to a new answer.
Set `status` to `proposed` to reopen with only the version and reason. A stale
version receives 409 and the current version.

The detail's `answerChanges` lists the newest changes first. Each entry
contains `from` and `to` answers with the status, selected option ID and
label, and the answer notes visible to the caller. It also contains
`reason`, `changedBy` and `changedAt`. Each change saves a decision revision
with `answerChange` in its `changedFields` and a `decision.answer-changed`
audit entry. The current answer fields and approval gates reflect the latest
answer. Reopening clears the answer and notes. If an accepted replacement
stops being accepted, the predecessor is restored when that replacement
still supersedes it.

Accepted and rejected changes replace the pending outcome and reset its
delivery time. Each outcome contains the decision `version` it describes. A
consumer can acknowledge that outcome with
`POST /api/v1/fleets/{fleetId}/decision-outcomes/{id}/delivered?version={version}`.
A version mismatch receives 409 and leaves the queued outcome pending.
An acknowledgement without `version` retains its existing behaviour.
Reopening removes a pending outcome. The in-app inbox reports the reopen.

## Discuss a decision

| Method and path                                           | Behaviour                                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /api/v1/decisions/{id}/comments`                     | Lists root comments oldest first, with each root's `replyCount`.                |
| `GET /api/v1/decisions/{id}/comments/{root}/replies`      | Lists the root's replies oldest first.                                          |
| `POST /api/v1/decisions/{id}/comments`                    | Creates a comment with `body` and an optional `parentCommentId` for a reply.    |
| `GET /api/v1/decisions/{id}/comments/{commentId}`         | Reads one comment.                                                              |
| `PUT /api/v1/decisions/{id}/comments/{commentId}`         | Edits a comment with `body` and `version`. An unchanged body keeps the version. |
| `POST /api/v1/decisions/{id}/comments/{commentId}/delete` | Soft-deletes the comment with `version`, leaving its replies readable.          |

Both lists take `limit` and `cursor`. Continue with the page's `nextCursor`
in the same list. Anyone who can read a decision can comment while its
project is active. Authors can edit and delete their own comments. An
organisation administrator can also delete a comment. A stale edit or
deletion receives 409 and the current comment version. Deleted comments have
an empty `body` and a `deletedAt` timestamp. Comment writes appear in the
audit log as `decision.comment-added`, `decision.comment-edited` and
`decision.comment-deleted`.

## Inbox and live updates

`GET /api/v1/notifications` returns `decisionAnswerChanged` and
`decisionCommentAdded` for the decision recorder, maker and assignee when
they are active members who can see the decision. A comment mention in
`@[Alex](member:<uuid>)` form produces `mentioned` in place of a comment notice.
Edits send mention notices only to people newly mentioned. The actor never
receives a notice for their own action. Decision inbox entries contain
`decisionId` and, for comment notices, `commentId`. The `issueId` is the primary
or first linked issue when the recipient can read it, otherwise null. See the
[notification inbox](notifications.md) for filters and unread counts.

`GET /api/v1/updates?project=ACME` emits `decisionChanged` to subscribers
who can read that project, including for decisions without linked issues.
Its JSON data contains `decisionId`, `projectId`, `identifier`, `action` and
`actorType`.

| Action                                                 | Change                                                                             |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `decision.logged`                                      | A decision was logged.                                                             |
| `decision.statusChanged`                               | A proposal was first answered or withdrawn, or a superseded decision was restored. |
| `decision.updated`                                     | A decision was edited, including reassignment.                                     |
| `decision.superseded`                                  | Another decision superseded this one.                                              |
| `decision.answerChanged`                               | An existing answer was changed or the decision was reopened.                       |
| `comment.created`, `comment.edited`, `comment.deleted` | A comment was added, edited or deleted.                                            |

Use the IDs to reload the affected decision or comment list.

## MCP

`subspace_get_decision` returns `answerChanges` with private notes omitted.
Use `subspace_list_decision_comments` with `decisionId`, optional `limit`
and `cursor` to read root comments. Use `subspace_create_decision_comment`
with `decisionId`, `body` and optional `parentCommentId` to add a comment or
reply. Answer changes go through the REST endpoint.
