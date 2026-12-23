import { Effect } from "effect";
import { withCrew } from "../../crew";
import type { Member } from "../../identity";
import type {
  ActivityQuery,
  ArchiveComment,
  CommentInput,
  EditComment,
  RemoveComment,
  ResolveComment,
  StatusComment,
} from "../../issue-contract";
import { importSource, type CommentProvenance } from "../../issue-provenance";
import { validatedMentionsWith } from "../../mentions";
import {
  ascendingTimeKey,
  byKey,
  cursorAfter,
  encodeInboxCursor,
  page,
  readAscendingCursor,
  readInboxCursor,
} from "../../paging";
import { problem } from "../../problems";
import { person } from "../../projects";
import { dateTime, dateTimeOrNull, isUuid } from "../../validation";
import {
  classifyComment,
  commentContentsWith,
  prepareCommentChangeWith,
} from "../comment-lifecycle";
import { issueActivityInput } from "../issue-activity/activity";
import { readIssueProjectForWriteWith } from "../project-access/policy";
import { activityDto } from "../issue-summary/summary";
import type {
  CommentIssue,
  CommentRecord,
  CommentRow,
  CommentUpdate,
  IssueCommentReadStore,
  IssueCommentStore,
  RootFilters,
} from "./contract";

export type CommentChange =
  | ({ action: "edit" } & typeof EditComment.Type)
  | ({ action: "remove" } & typeof RemoveComment.Type)
  | ({ action: "resolve" } & typeof ResolveComment.Type)
  | ({ action: "archive" } & typeof ArchiveComment.Type);

export type CommentQuery = RootFilters & {
  readonly limit?: number;
  readonly cursor?: string;
};

export const commentKey = ({ comment }: Pick<CommentRecord, "comment">) =>
  ascendingTimeKey(comment.originalCreatedAt ?? comment.createdAt, comment.id);

function commentSource(row: CommentRow) {
  const provenance = row.deletedAt ? null : row.provenance;
  return {
    provenance,
    displayCreatedAt: provenance?.originalCreatedAt ?? dateTime(row.createdAt),
  };
}

function requireIssue(store: Pick<IssueCommentReadStore, "issueByReference">, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* store.issueByReference(reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    return issue;
  });
}

export function commentDtoWith(
  store: IssueCommentReadStore,
  row: CommentRow,
  author: Member,
  replies: number,
  archivedAt = row.archivedAt,
) {
  return Effect.gen(function* () {
    const { people, contents } = yield* commentContentsWith(
      store.mentionPeople,
      [row],
      row.resolvedById ? [row.resolvedById] : [],
    );
    const media = row.deletedAt ? [] : yield* store.media(row.issueId, row.body, false);
    return {
      id: row.id,
      issueId: row.issueId,
      parentCommentId: row.parentCommentId,
      ...contents[0]!,
      kind: row.kind,
      needsAttention: row.needsAttention,
      version: row.version,
      actualAuthor: person(author)!,
      createdAt: dateTime(row.createdAt),
      ...commentSource(row),
      editedAt: dateTimeOrNull(row.editedAt),
      deletedAt: dateTimeOrNull(row.deletedAt),
      archivedAt: dateTimeOrNull(archivedAt),
      resolved: Boolean(row.resolvedAt),
      resolvedBy: row.resolvedById ? person(people.get(row.resolvedById)) : null,
      resolvedAt: dateTimeOrNull(row.resolvedAt),
      replyCount: replies,
      hasReplies: replies > 0,
      relayedCrew: row.relayedCrew,
      media,
    };
  });
}

function olderReplies(items: readonly CommentRecord[], before: string, limit: number) {
  return Effect.gen(function* () {
    const index = items.findIndex(({ comment }) => comment.id === before);
    if (index < 0)
      return yield* Effect.fail(problem(400, "The reply cursor is invalid for this thread."));
    const start = Math.max(0, index - limit);
    return {
      items: items.slice(start, index),
      nextCursor: start ? `before:${items[start]!.comment.id}` : null,
    };
  });
}

export function listCommentsWith(
  store: IssueCommentReadStore,
  member: Member,
  reference: string,
  query: CommentQuery,
  root?: string,
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store, reference);
    if (!root) {
      const limit = query.limit ?? 50;
      const scope = {
        org: member.organisationId,
        issue: issue.id,
        archived: query.archived || undefined,
        from: query.from,
        kind: query.kind && [...new Set(query.kind)].sort(),
      };
      const after = yield* readAscendingCursor(scope, query.cursor);
      const rows = yield* store.discussionRows(issue.id, query, after, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items: yield* Effect.forEach(items, ({ comment, author, replyCount }) =>
          commentDtoWith(store, comment, author, replyCount),
        ),
        nextCursor: last && rows.length > limit ? cursorAfter(scope, commentKey(last)) : null,
      };
    }
    const rows = yield* store.threadRows(issue.id, root);
    const parent = rows.find(
      ({ comment }) => comment.id === root && comment.parentCommentId === null,
    )?.comment;
    if (!parent) return yield* Effect.fail(problem(404, "Comment thread not found."));
    const items = rows
      .filter(({ comment }) => comment.parentCommentId === root)
      .sort(byKey(commentKey));
    const before = query.cursor?.startsWith("before:") ? query.cursor.slice(7) : null;
    const limit = query.limit ?? 50;
    const result =
      before === null
        ? yield* page(
            items,
            {
              org: member.organisationId,
              issue: issue.id,
              root,
              ...(query.archived ? { archived: true } : {}),
            },
            commentKey,
            limit,
            query.cursor,
          )
        : yield* olderReplies(items, before, limit);
    return {
      ...result,
      items: yield* Effect.forEach(result.items, ({ comment, author }) =>
        commentDtoWith(store, comment, author, 0, parent.archivedAt),
      ),
    };
  });
}

export function getCommentWith(store: IssueCommentReadStore, reference: string, id: string) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store, reference);
    const [row] = yield* store.commentRows(issue.id, id);
    if (!row) return yield* Effect.fail(problem(404, "Comment not found."));
    const count = row.comment.parentCommentId
      ? 0
      : yield* store.replyCount(issue.id, row.comment.id);
    const [parent] = row.comment.parentCommentId
      ? yield* store.commentRows(issue.id, row.comment.parentCommentId)
      : [];
    return yield* commentDtoWith(
      store,
      row.comment,
      row.author,
      count,
      parent?.comment.archivedAt ?? row.comment.archivedAt,
    );
  });
}

export function locateCommentWith(store: IssueCommentReadStore, member: Member, id: string) {
  return Effect.gen(function* () {
    const [target] = yield* store.commentRows(undefined, id);
    if (!target) return yield* Effect.fail(problem(404, "Comment not found."));
    const issueId = target.comment.issueId;
    if (!(yield* store.issueByReference(issueId)))
      return yield* Effect.fail(problem(404, "Comment not found."));
    const rootId = target.comment.parentCommentId ?? id;
    const rows = yield* store.threadRows(issueId, rootId);
    const root = rows.find(({ comment }) => comment.id === rootId)!;
    const replies = rows
      .filter(({ comment }) => comment.parentCommentId === rootId)
      .sort(byKey(commentKey));
    const focus = rootId === id ? 0 : replies.findIndex(({ comment }) => comment.id === id);
    const start = Math.max(focus - 10, 0);
    const end = rootId === id ? 20 : focus + 10;
    const window = replies.slice(start, end);
    return {
      issueId,
      requestedCommentId: id,
      root: yield* commentDtoWith(store, root.comment, root.author, replies.length),
      replies: yield* Effect.forEach(window, ({ comment, author }) =>
        commentDtoWith(store, comment, author, 0, root.comment.archivedAt),
      ),
      beforeCursor: start ? `before:${window[0]!.comment.id}` : null,
      afterCursor:
        end < replies.length
          ? cursorAfter(
              { org: member.organisationId, issue: issueId, root: rootId },
              commentKey(window.at(-1)!),
            )
          : null,
    };
  });
}

export function issueTimelineWith(
  store: IssueCommentReadStore,
  member: Member,
  reference: string,
  query: typeof ActivityQuery.Type,
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store, reference);
    const scope = { org: member.organisationId, timeline: issue.id, kind: query.kind };
    const after = yield* readInboxCursor(scope, query.cursor);
    const limit = query.limit ?? 50;
    const rows = yield* store.timeline(issue.id, { after, limit: limit + 1, kind: query.kind });
    const pagedItems = rows.slice(0, limit);
    const last = pagedItems.at(-1);
    const nextCursor =
      last !== undefined && rows.length > limit
        ? encodeInboxCursor(scope, { createdAt: last.event.createdAt, id: last.event.id })
        : null;
    const { data, references } = yield* store.timelineContext(issue.projectId, pagedItems);
    const timelineCommentId = (event: {
      readonly kind: string;
      readonly data: Record<string, unknown>;
    }) => {
      const commentId = event.data.commentId;
      return event.kind !== "comment.archived" &&
        event.kind !== "comment.restored" &&
        typeof commentId === "string" &&
        isUuid(commentId)
        ? commentId
        : undefined;
    };
    const commentIds = [
      ...new Set(
        pagedItems.flatMap(({ event }) => {
          const id = timelineCommentId(event);
          return id ? [id] : [];
        }),
      ),
    ];
    const commentRecords = commentIds.length
      ? yield* store.commentRowsByIds(issue.id, commentIds)
      : [];
    const { people, contents } = commentRecords.length
      ? yield* commentContentsWith(
          store.mentionPeople,
          commentRecords.map(({ comment }) => comment),
          commentRecords.flatMap(({ comment }) =>
            comment.resolvedById ? [comment.resolvedById] : [],
          ),
        )
      : { people: new Map<string, Member>(), contents: [] };
    const commentsById = new Map(
      yield* Effect.forEach(commentRecords, ({ comment: row, author }, idx) =>
        Effect.gen(function* () {
          const media = row.deletedAt ? [] : yield* store.media(row.issueId, row.body, false);
          return [
            row.id.toLowerCase(),
            {
              id: row.id,
              issueId: row.issueId,
              parentCommentId: row.parentCommentId,
              ...contents[idx]!,
              kind: row.kind,
              needsAttention: row.needsAttention,
              version: row.version,
              actualAuthor: person(author)!,
              createdAt: dateTime(row.createdAt),
              ...commentSource(row),
              editedAt: dateTimeOrNull(row.editedAt),
              deletedAt: dateTimeOrNull(row.deletedAt),
              archivedAt: dateTimeOrNull(row.archivedAt),
              resolved: Boolean(row.resolvedAt),
              resolvedBy: row.resolvedById ? person(people.get(row.resolvedById)) : null,
              resolvedAt: dateTimeOrNull(row.resolvedAt),
              replyCount: 0,
              hasReplies: false,
              relayedCrew: row.relayedCrew,
              media,
            },
          ] as const;
        }),
      ),
    );
    const items = pagedItems.map(({ event, actor }, index) => {
      const commentId = timelineCommentId(event);
      const comment = commentId ? (commentsById.get(commentId.toLowerCase()) ?? null) : null;
      const original = event.kind === "comment.created" && comment?.provenance?.originalCreatedAt;
      return {
        ...activityDto({ ...event, data: data[index]! }, actor),
        displayAt: original || dateTime(event.createdAt),
        comment,
      };
    });
    return { nextCursor, items, references };
  });
}

function prepareCommentWrite(
  store: IssueCommentStore,
  member: Member,
  reference: string,
  relayedCrew: Member["relayedCrew"],
) {
  return Effect.gen(function* () {
    const actor = yield* withCrew(member, relayedCrew);
    yield* store.lockForWrite();
    const issue = yield* requireIssue(store, reference);
    const { project } = yield* readIssueProjectForWriteWith(store, member, issue);
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the issue and project before commenting."));
    return { actor, issue };
  });
}

export function createCommentWith(
  store: IssueCommentStore,
  member: Member,
  reference: string,
  payload: typeof CommentInput.Type,
) {
  return Effect.gen(function* () {
    const { actor, issue } = yield* prepareCommentWrite(
      store,
      member,
      reference,
      payload.relayedCrew,
    );
    const provenance = yield* importSource(member, payload.isImport, payload.provenance);
    let parentAuthor: string | undefined;
    if (payload.parentCommentId) {
      const parent = yield* store.rootComment(issue.id, payload.parentCommentId);
      if (!parent) return yield* Effect.fail(problem(404, "Comment thread not found."));
      if (parent.archivedAt)
        return yield* Effect.fail(problem(409, "Restore this thread before replying."));
      parentAuthor = parent.authorId;
    }
    const needsAttention = payload.needsAttention === true;
    return yield* insertCommentWith(
      store,
      actor,
      issue,
      {
        body: payload.body,
        parentCommentId: payload.parentCommentId ?? null,
        kind: yield* classifyComment(
          store.mentionPeople,
          member,
          payload.body,
          needsAttention,
          parentAuthor,
        ),
        needsAttention,
      },
      provenance,
    );
  });
}

/** A status belongs to the authenticated author, including when relaying crew work. */
export function setStatusCommentWith(
  store: IssueCommentStore,
  member: Member,
  reference: string,
  payload: typeof StatusComment.Type,
) {
  return Effect.gen(function* () {
    const { actor, issue } = yield* prepareCommentWrite(
      store,
      member,
      reference,
      payload.relayedCrew,
    );
    const current = yield* store.activeStatus(issue.id, member.id);
    if (current)
      return yield* applyCommentChange(
        store,
        actor,
        issue.id,
        current.id,
        { comment: current, author: member },
        {
          action: "edit",
          body: payload.body,
          version: payload.version,
          relayedCrew: payload.relayedCrew,
        },
      );
    if (payload.version !== undefined)
      return yield* Effect.fail(problem(409, "There is no active status comment to update."));
    return yield* insertCommentWith(store, actor, issue, {
      body: payload.body,
      parentCommentId: null,
      kind: "status",
      needsAttention: false,
    });
  });
}

function insertCommentWith(
  store: IssueCommentStore,
  actor: Member,
  issue: CommentIssue,
  fields: Pick<CommentRow, "body" | "parentCommentId" | "kind" | "needsAttention">,
  provenance: CommentProvenance | null = null,
) {
  return Effect.gen(function* () {
    const row = yield* store.insertComment({
      ...fields,
      provenance,
      originalCreatedAt: provenance?.originalCreatedAt
        ? new Date(provenance.originalCreatedAt)
        : null,
      relayedCrew: actor.relayedCrew,
      body: fields.body.trim(),
      organisationId: actor.organisationId,
      issueId: issue.id,
      authorId: actor.id,
    });
    if (!row) return yield* Effect.fail(problem(500, "The comment could not be created."));
    const mentionUserIds = yield* validatedMentionsWith(
      (ids) => store.mentionPeople(ids),
      row.body,
    );
    if (!provenance) yield* store.touchIssue(issue.id);
    yield* store.recordActivity(
      issueActivityInput(actor, issue.id, "comment.created", {
        commentId: row.id,
        commentKind: row.kind,
        needsAttention: row.needsAttention,
        ...(provenance && { imported: true }),
        mentionUserIds: provenance ? [] : mentionUserIds,
      }),
    );
    yield* store.media(issue.id, row.body, true);
    if (row.parentCommentId) {
      yield* store.recordAudit(actor, {
        action: "issueCommentAdded",
        entityType: "IssueComment",
        entityId: row.id,
        projectId: issue.projectId,
        summary: "Replied to an issue comment.",
        changes: {
          issueId: issue.id,
          parentCommentId: row.parentCommentId,
          imported: Boolean(provenance),
        },
      });
    }
    return yield* commentDtoWith(store, row, actor, 0);
  });
}

export function changeCommentWith(
  store: IssueCommentStore,
  member: Member,
  reference: string,
  id: string,
  change: CommentChange,
) {
  return Effect.gen(function* () {
    const actor =
      change.action === "archive" ? member : yield* withCrew(member, change.relayedCrew);
    yield* store.lockForWrite();
    const issue = yield* requireIssue(store, reference);
    const { project } = yield* readIssueProjectForWriteWith(store, member, issue);
    const [row] = yield* store.commentRows(issue.id, id);
    if (!row) return yield* Effect.fail(problem(404, "Comment not found."));
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the issue and project before changing comments."),
      );
    if (change.action === "archive")
      return yield* setArchiveWith(store, member, issue.id, row, change);

    return yield* applyCommentChange(store, actor, issue.id, id, row, change);
  });
}

/** Both status writes and normal edits reach this point under the same lock and access checks. */
function applyCommentChange(
  store: IssueCommentStore,
  actor: Member,
  issueId: string,
  requestedId: string,
  { comment, author }: CommentRecord,
  change: Exclude<CommentChange, { action: "archive" }>,
) {
  return Effect.gen(function* () {
    const [parent] = comment.parentCommentId
      ? yield* store.commentRows(issueId, comment.parentCommentId)
      : [];
    if (comment.archivedAt || parent?.comment.archivedAt)
      return yield* Effect.fail(problem(409, "Restore this thread before changing it."));
    if (change.action === "resolve" && comment.parentCommentId)
      return yield* Effect.fail(problem(400, "Resolution applies to root threads."));
    if (change.action === "edit" && comment.kind === "status" && change.needsAttention)
      return yield* Effect.fail(problem(400, "A status cannot request attention."));
    const plan = yield* prepareCommentChangeWith(
      store.mentionPeople,
      comment,
      actor.id,
      change,
      !actor.agentRank,
    );
    const count = comment.parentCommentId ? 0 : yield* store.replyCount(issueId, comment.id);
    if (!plan) return yield* commentDtoWith(store, comment, author, count);

    const now = new Date();
    let fields: CommentUpdate;
    if (plan.action === "edit") {
      yield* store.media(issueId, plan.body, true);
      const needsAttention = plan.needsAttention ?? comment.needsAttention;
      fields = {
        body: plan.body,
        editedAt: now,
        needsAttention,
        kind:
          comment.kind === "status"
            ? "status"
            : yield* classifyComment(
                store.mentionPeople,
                actor,
                plan.body,
                needsAttention,
                parent?.comment.authorId,
              ),
        ...(comment.kind === "status" && change.relayedCrew !== undefined
          ? { relayedCrew: actor.relayedCrew }
          : {}),
      };
    } else if (plan.action === "resolve") {
      fields = {
        resolvedAt: plan.resolved ? now : null,
        resolvedById: plan.resolved ? actor.id : null,
      };
    } else {
      fields = { body: "", deletedAt: now };
    }
    const saved = yield* store.updateComment(issueId, comment.id, {
      ...fields,
      version: comment.version + 1,
    });
    if (!saved) return yield* Effect.fail(problem(500, "The comment could not be changed."));
    yield* store.touchIssue(issueId);
    const kind = {
      edit: "comment.edited",
      remove: "comment.deleted",
      resolve: "comment.resolved",
    }[plan.action];
    yield* store.recordActivity(
      issueActivityInput(actor, issueId, kind, {
        commentId: requestedId,
        commentKind: saved.kind,
        needsAttention: saved.needsAttention,
        mentionUserIds: plan.mentionUserIds,
      }),
    );
    return yield* commentDtoWith(store, saved, author, count);
  });
}

function setArchiveWith(
  store: IssueCommentStore,
  member: Member,
  issueId: string,
  { comment, author }: CommentRecord,
  change: typeof ArchiveComment.Type,
) {
  return Effect.gen(function* () {
    if (member.agentRank)
      return yield* Effect.fail(problem(403, "Only a person may archive or restore a thread."));
    if (comment.parentCommentId)
      return yield* Effect.fail(problem(400, "Archiving applies to root threads."));
    if (change.version !== undefined && change.version !== comment.version)
      return yield* Effect.fail(problem(409, "The comment version is stale.", comment.version));

    const count = yield* store.replyCount(issueId, comment.id);
    if (Boolean(comment.archivedAt) === change.archived)
      return yield* commentDtoWith(store, comment, author, count);

    if (
      !change.archived &&
      comment.kind === "status" &&
      !comment.deletedAt &&
      (yield* store.activeStatus(issueId, comment.authorId))
    )
      return yield* Effect.fail(
        problem(409, "Archive the current status before restoring this thread."),
      );

    const saved = yield* store.updateComment(issueId, comment.id, {
      archivedAt: change.archived ? new Date() : null,
      version: comment.version + 1,
    });
    if (!saved) return yield* Effect.fail(problem(500, "The thread could not be changed."));
    yield* store.touchIssue(issueId);
    yield* store.recordActivity(
      issueActivityInput(
        member,
        issueId,
        change.archived ? "comment.archived" : "comment.restored",
        {
          commentId: comment.id,
        },
      ),
    );
    return yield* commentDtoWith(store, saved, author, count);
  });
}
