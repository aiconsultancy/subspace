/** The mock's issue records in the API's response shapes. */
import {
  activitySeeds,
  loggedDecision,
} from "@/mocks/fixtures/issues-conversation.ts";
import { fileSeeds } from "@/mocks/fixtures/issues-files.ts";
import { personOf } from "@/mocks/fixtures/issues.ts";
import { people } from "@/mocks/fixtures/people.ts";

import {
  canRead,
  issueById,
  issueByKey,
  issueStore,
  keyOf,
  labelsOf,
  personById,
  stateOf,
} from "./issues-store.ts";

import type { CommentRecord, IssueRecord, TodoRecord } from "./issues-store.ts";

function childrenOf(issue: IssueRecord) {
  return issueStore().issues.filter(
    (child) => child.parentId === issue.id && child.archivedAt === null,
  );
}

function progressOf(issue: IssueRecord) {
  if (issue.type !== "tracker") return null;

  const types = childrenOf(issue).map((child) => stateOf(child).type);

  return {
    total: types.length,
    done: types.filter((type) => type === "completed").length,
    canceled: types.filter((type) => type === "canceled").length,
    duplicate: types.filter((type) => type === "duplicate").length,
    sample: childrenOf(issue)
      .slice(0, 10)
      .map((child) => ({ id: child.id, stateType: stateOf(child).type })),
    hasMore: types.length > 10,
  };
}

function todosOf(issue: IssueRecord) {
  return issueStore()
    .todos.filter((todo) => todo.issueId === issue.id)
    .toSorted((a, b) => a.position - b.position);
}

function commentsOf(issue: IssueRecord) {
  return issueStore().comments.filter(
    (comment) => comment.issueId === issue.id && comment.deletedAt === null,
  );
}

function isBlocked(issue: IssueRecord) {
  const key = keyOf(issue);

  return issueStore().relations.some((relation) => {
    if (relation.kind !== "blocks" || relation.to !== key) return false;

    const blocker = issueByKey(relation.from);

    return blocker !== undefined && stateOf(blocker).type !== "completed";
  });
}

/** One row of `GET /issues`. */
export function summaryOf(issue: IssueRecord) {
  const todos = todosOf(issue);

  return {
    id: issue.id,
    identifier: keyOf(issue),
    projectId: projectIdOf(issue),
    projectKey: issue.projectKey,
    type: issue.type,
    title: issue.title,
    summary: issue.summary,
    state: stateOf(issue),
    assignee: personById(issue.assigneeId),
    readyForAgents: issue.readyForAgents,
    owner: personById(issue.ownerId),
    priority: issue.priority,
    estimate: issue.estimate,
    dueDate: issue.dueDate,
    labels: labelsOf(issue),
    milestoneId: issue.milestoneId,
    parentId: issue.parentId,
    blocked: isBlocked(issue),
    archivedAt: issue.archivedAt,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    version: issue.version,
    progress: progressOf(issue),
    commentCount: commentsOf(issue).length,
    todoCounts: {
      total: todos.length,
      done: todos.filter((todo) => todo.done).length,
    },
    lastActivityAt: issue.updatedAt,
    lastActivity: null,
    relayedCrew: null,
    provenance: null,
    cycle: null,
    cycleId: null,
    pullRequestSummary: null,
  };
}

function projectIdOf(issue: Pick<IssueRecord, "projectKey">) {
  const ids: Readonly<Record<string, string>> = {
    PLAT: "00000000-0000-4000-8000-000000000201",
    MOB: "00000000-0000-4000-8000-000000000202",
    LEG: "00000000-0000-4000-8000-000000000203",
  };

  return ids[issue.projectKey] ?? "";
}

function referenceOf(issue: IssueRecord | undefined) {
  if (!issue || !canRead(issue)) return null;

  return {
    id: issue.id,
    identifier: keyOf(issue),
    title: issue.title,
    summary: issue.summary,
    type: issue.type,
    state: stateOf(issue),
    archived: issue.archivedAt !== null,
  };
}

export function todoOf(todo: TodoRecord) {
  const by = personById(todo.createdById) ?? personOf(people.ada);

  return {
    id: todo.id,
    issueId: todo.issueId,
    position: todo.position,
    text: todo.text,
    done: todo.done,
    doneAt: todo.doneAt,
    createdBy: by,
    updatedBy: null,
    doneBy: personById(todo.doneById),
    relayedCrew: null,
    updatedRelayedCrew: null,
    version: todo.version,
    createdAt: "2026-11-23T09:00:00Z",
    updatedAt: todo.doneAt ?? "2026-11-23T09:00:00Z",
  };
}

/** `GET /issues/{reference}`: relations are always null, as the API sends them. */
export function detailOf(issue: IssueRecord) {
  const children = childrenOf(issue).filter((child) => canRead(child));
  const firstPage = 50;

  return {
    ...summaryOf(issue),
    description: issue.description,
    mentions: [],
    todos: todosOf(issue).map((todo) => todoOf(todo)),
    createdBy: personById(issue.createdById),
    startedAt: issue.startedAt,
    completedAt: issue.completedAt,
    canceledAt: issue.canceledAt,
    archivedBy: personById(issue.archivedById),
    parent: referenceOf(issueById(issue.parentId)),
    duplicateOf: null,
    children:
      issue.type === "tracker" || children.length > 0
        ? {
            items: children
              .slice(0, firstPage)
              .map((child) => summaryOf(child)),
            nextCursor: children.length > firstPage ? String(firstPage) : null,
          }
        : null,
    relations: null,
    humanApproval: null,
  };
}

export function attachmentOf(id: string, sizeBytes: number) {
  const seed = fileSeeds.find((file) => file.id === id);

  return {
    mediaId: id,
    version: 1,
    kind: seed?.kind ?? "file",
    fileName: seed?.fileName ?? "file",
    contentType: seed?.contentType ?? "application/octet-stream",
    sizeBytes,
    sha256: "0".repeat(64),
    url: `/api/v1/issues/attachments/${id}`,
    expiresAt: null,
    publicFileId: id,
    removal: "available" as const,
  };
}

export function commentOf(
  comment: CommentRecord,
  sizes: ReadonlyMap<string, number>,
) {
  const replies = issueStore().comments.filter(
    (item) => item.parentCommentId === comment.id,
  );

  const author = personById(comment.authorId) ?? personOf(people.ada);

  return {
    id: comment.id,
    issueId: comment.issueId,
    parentCommentId: comment.parentCommentId,
    body: comment.body,
    version: comment.version,
    actualAuthor: author,
    createdAt: comment.createdAt,
    displayCreatedAt: comment.createdAt,
    editedAt: comment.editedAt,
    deletedAt: comment.deletedAt,
    resolved: comment.resolvedById !== null,
    resolvedBy: personById(comment.resolvedById),
    resolvedAt: comment.resolvedAt,
    replyCount: replies.length,
    hasReplies: replies.length > 0,
    provenance: null,
    relayedCrew: null,
    media: comment.mediaIds.map((id) => attachmentOf(id, sizes.get(id) ?? 0)),
    mentions: [],
  };
}

function actorOf(actorId: string) {
  const person = personById(actorId);

  if (!person)
    return {
      type: "integration" as const,
      person: null,
      userId: null,
      label: "GitHub",
    };

  return {
    type: person.kind,
    person,
    userId: person.userId,
    label: null,
  };
}

/** The issue's activity, newest first, with the decisions it mentions. */
export function activityOf(issue: IssueRecord) {
  const key = keyOf(issue);

  const created = {
    id: `${issue.id}-created`,
    kind: "issue.created",
    actorId: issue.createdById ?? people.ada.id,
    at: issue.createdAt,
    data: { mentionUserIds: [] },
  };

  const seeded = activitySeeds
    .filter((seed) => seed.issue === key)
    .map((seed, index) => ({
      id: `${issue.id}-seed-${String(index)}`,
      kind: seed.kind,
      actorId: people[seed.actor].id,
      at: seed.at,
      data: seed.data ?? {},
    }));

  const written = issueStore().activity.filter(
    (entry) => entry.issueId === issue.id,
  );

  const entries = [created, ...seeded, ...written]
    .toSorted((a, b) => b.at.localeCompare(a.at))
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      occurredAt: entry.at,
      actor: actorOf(entry.actorId),
      data: entry.data,
      displayAt: entry.at,
      comment: null,
    }));

  const decisions = entries.some((entry) => entry.kind === "decision.logged")
    ? [
        {
          id: loggedDecision.id,
          title: loggedDecision.title,
          status: loggedDecision.status,
        },
      ]
    : [];

  return { items: entries, nextCursor: null, references: { decisions } };
}
