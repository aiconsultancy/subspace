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

## Current approval status for a document revision

Use `GET /api/v1/documents/{reference}/revisions/{number}/human-approval-status`
to compare a published issue document revision with the current project rule.
The API reads the rule, eligible reviewers, decision and screenshot evidence
in the same snapshot as the authorised revision. An inaccessible or unknown
revision returns 404.

- `required` describes the type under the current project settings and issue
  labels. `appliesToCurrentRevision` is true only for the latest required
  revision of an active document, issue and project.
- `status` describes the visible decision for that exact revision. It can be
  `missing`, `proposed`, `approved` or `changesRequested`. The current project
  takes precedence. A visible decision from a previous project sets
  `previousProject` and cannot satisfy the current rule.
- `satisfiesCurrentRule` is null when the rule does not apply to this revision.
  Otherwise it reports whether the approved decision meets the current
  reviewer rule and any required screenshot is ready. `missingScreenshot`
  identifies a frontend Design revision that lacks a ready embedded image.
- `approvers` lists the configured reviewers, their current eligibility and
  recorded votes. An empty list means no named reviewer is required. A
  group vote counts only for the matching rule version and `mode` determines
  whether one or all must approve. A named single reviewer must have made the
  approval. An unrestricted rule accepts any valid human approval.

This comparison does not change completed decisions or issue readiness.

## Human approval evidence for a document revision

Use `GET /api/v1/documents/{reference}/revisions/{number}/human-approval-evidence`
to read human approval decisions for one published issue document revision.
A document UUID or full reference is accepted. An unavailable document or
revision returns 404. The caller must be able to read the document and
the project of each decision returned. Moving an issue can change which
decision projects a caller can see.

The response pages decisions by ID. Use `limit` and continue with the
`nextCursor` for the same document revision. Each decision reports its
`currentStatus` and the recorded `outcomes`, newest first. An outcome says
who answered, when, and whether they approved or requested changes.
`approvalProgress` contains the rule and votes saved with that outcome
when available. The read applies the decision's answer-note visibility
rules. An unresolved decision or a record without a provable human
answer has an empty `outcomes` list.

Reopening or superseding a decision preserves the evidence already
recorded for that revision. The evidence does not establish whether the
current issue meets its approval requirements. Use
`GET /api/v1/issues/{reference}/human-approval-status` for that check.
Model reviews have their own records.

## Discuss a decision

| Method and path                                           | Behaviour                                                                    |
| --------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `GET /api/v1/decisions/{id}/comments`                     | Lists root comments oldest first, with each root's `replyCount`.             |
| `GET /api/v1/decisions/{id}/comments/{root}/replies`      | Lists the root's replies oldest first.                                       |
| `POST /api/v1/decisions/{id}/comments`                    | Creates a comment with `body` and an optional `parentCommentId` for a reply. |
| `GET /api/v1/decisions/{id}/comments/{commentId}`         | Reads one comment.                                                           |
| `PUT /api/v1/decisions/{id}/comments/{commentId}`         | Edits a comment with `body` and `version`. Unchanged edits keep the version. |
| `POST /api/v1/decisions/{id}/comments/{commentId}/delete` | Soft-deletes the comment with `version`, leaving its replies readable.       |

Both lists take `limit` and `cursor`. Continue with the page's `nextCursor`
in the same list. Anyone who can read a decision can comment while its
project is active. Authors can edit and delete their own comments. An
organisation administrator can also delete a comment. A stale edit or
deletion receives 409 and the current comment version. Deleted comments have
an empty `body` and a `deletedAt` timestamp. Comment writes appear in the
audit log as `decision.comment-added`, `decision.comment-edited` and
`decision.comment-deleted`.

Decision comments return `kind` and `needsAttention`. A person's post is a
`comment`. An agent's post is an `update` unless it mentions a person,
replies to a person or sets `needsAttention` to true. Use that flag when a
person needs to respond. Existing comments keep `kind: "comment"` when
the database is upgraded. Group only explicit updates.

Create and edit accept the optional boolean `needsAttention`. It defaults
to false on creation. Omitting it on edit keeps its saved value. Changing
the flag alone increments the version. The API classifies the saved text
again after an edit. The same rules apply to `subspace_create_decision_comment`.
These labels do not change decision visibility or inbox delivery.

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
