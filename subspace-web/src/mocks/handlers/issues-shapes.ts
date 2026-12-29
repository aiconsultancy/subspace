/** The mock's issue records in the API's response shapes. */
import { findReadable } from "./decisions-store.ts";
import { cyclesByProject } from "@/mocks/fixtures/cycles.ts";
import { sampleAttachment, sampleFiles } from "@/mocks/fixtures/files.ts";
import { activitySeeds } from "@/mocks/fixtures/issues-conversation.ts";
import { issuePullRequests } from "@/mocks/fixtures/issues-pull-requests.ts";
import { people, personOf } from "@/mocks/fixtures/people.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import {
  canRead,
  findIssue,
  issueById,
  issueByKey,
  issueStore,
  keyOf,
  labelsOf,
  personById,
  projectOf,
  stateOf,
} from "./issues-store.ts";

import type { CommentRecord, IssueRecord, TodoRecord } from "./issues-store.ts";

/** Like both API snapshot readers, scope progress as well as detail rows. */
function childrenOf(issue: IssueRecord) {
  return issueStore().issues.filter(
    (child) =>
      child.parentId === issue.id &&
      child.archivedAt === null &&
      canRead(child),
  );
}

function progressOf(issue: IssueRecord) {
  if (issue.type !== "tracker") return null;

  const children = childrenOf(issue).filter((child) => child.type === "issue");
  const types = children.map((child) => stateOf(child).type);

  return {
    total: types.filter((type) => type !== "canceled" && type !== "duplicate")
      .length,
    done: types.filter((type) => type === "completed").length,
    canceled: types.filter((type) => type === "canceled").length,
    duplicate: types.filter((type) => type === "duplicate").length,
    sample: children
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .slice(0, 40)
      .map((child) => ({ id: child.id, stateType: stateOf(child).type })),
    hasMore: types.length > 40,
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

/**
 * The issue's newest recorded change, as the API's `lastActivity` names it
 * (who did what, when), or null before anything was recorded.
 */
function lastActivityOf(issue: IssueRecord) {
  const entry = issueStore().activity.findLast(
    (item) => item.issueId === issue.id,
  );

  if (!entry) return null;

  return {
    kind: entry.kind,
    occurredAt: entry.at,
    actor: actorOf(entry.actorId),
    data: { ...entry.data },
  };
}

/** The linked pull requests' counts, for the issues the fixtures link. */
function pullRequestSummaryOf(issue: IssueRecord) {
  const linked = issuePullRequests[keyOf(issue)];
  const first = linked?.[0];

  if (!linked || !first) return null;

  let lastObservedAt = first.lastObservedAt;

  for (const pull of linked) {
    if (pull.lastObservedAt > lastObservedAt)
      lastObservedAt = pull.lastObservedAt;
  }

  return {
    total: linked.length,
    open: linked.filter(({ state }) => state === "open").length,
    merged: linked.filter(({ state }) => state === "merged").length,
    closed: linked.filter(({ state }) => state === "closed").length,
    closingPending: linked.filter(
      ({ state, referenceKind }) =>
        state === "open" && referenceKind === "closes",
    ).length,
    checksState: null,
    lastObservedAt,
  };
}

function cycleOf(issue: IssueRecord) {
  const cycle = cyclesByProject[issue.projectKey]?.find(
    ({ number }) => number === issue.cycleNumber,
  );

  return cycle ? { ...cycle } : null;
}

/** One row of `GET /issues`. */
export function summaryOf(issue: IssueRecord) {
  const todos = todosOf(issue);
  const cycle = cycleOf(issue);

  return {
    id: issue.id,
    identifier: keyOf(issue),
    projectId: projectOf(issue)?.id ?? "",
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
    projectRank: issue.projectRank,
    subIssueRank: issue.parentId === null ? null : issue.subIssueRank,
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
    lastActivity: lastActivityOf(issue),
    relayedCrew: null,
    workedBy: [],
    provenance: null,
    cycle,
    cycleId: cycle?.id ?? null,
    pullRequestSummary: pullRequestSummaryOf(issue),
  };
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
    updatedBy: personById(todo.updatedById),
    doneBy: personById(todo.doneById),
    relayedCrew: null,
    updatedRelayedCrew: null,
    version: todo.version,
    createdAt: "2026-11-23T09:00:00Z",
    updatedAt: todo.updatedAt,
  };
}

type RelationKind =
  | "blocks"
  | "blockedBy"
  | "relatedTo"
  | "duplicateOf"
  | "duplicatedBy";

/** How the API orders relations: by kind, key and ID, compared bytewise. */
function relationOrder(
  a: { readonly order: string },
  b: { readonly order: string },
) {
  if (a.order === b.order) return 0;

  return a.order < b.order ? -1 : 1;
}

/**
 * The readable issues linked to `issue`, both ways, as the API lists them:
 * each a summary with its kind seen from `issue`.
 */
export function relationsOf(issue: IssueRecord) {
  const key = keyOf(issue);

  const found: { readonly issue: IssueRecord; readonly kind: RelationKind }[] =
    [];

  const add = (otherKey: string, kind: RelationKind) => {
    const other = findIssue(otherKey);

    if (other) found.push({ issue: other, kind });
  };

  for (const relation of issueStore().relations) {
    if (relation.from === key) add(relation.to, relation.kind);

    if (relation.to === key) {
      if (relation.kind === "blocks") add(relation.from, "blockedBy");
      else if (relation.kind === "duplicateOf")
        add(relation.from, "duplicatedBy");
      else add(relation.from, "relatedTo");
    }
  }

  return found
    .map(({ issue: other, kind }) => ({
      order: `${kind}:${keyOf(other)}:${other.id}`,
      relation: { ...summaryOf(other), kind },
    }))
    .toSorted(relationOrder)
    .map(({ relation }) => relation);
}

/** Relations in an issue's detail: the first 20, as the API sends them. */
const detailRelations = 20;

/**
 * `GET /issues/{reference}`: the first page of sub-issues and of relations
 * (whose cursor the relations endpoint continues from), and the signed-in
 * person's subscription.
 */
export function detailOf(issue: IssueRecord) {
  const children = childrenOf(issue).toSorted(
    (a, b) => a.subIssueRank - b.subIssueRank,
  );

  const firstPage = 50;
  const relations = relationsOf(issue);
  const me = signedInPerson().id;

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
    relations: {
      items: relations.slice(0, detailRelations),
      nextCursor:
        relations.length > detailRelations ? String(detailRelations) : null,
    },
    subscription: {
      subscribed: issue.followerIds.has(me),
      explicitChoice: issue.followChoiceIds.has(me),
    },
    humanApproval: null,
  };
}

/** A sample file as an attachment, as comments and issues list them. */
export function attachmentOf(id: string) {
  const file = sampleFiles.find((candidate) => candidate.id === id);

  return file === undefined ? [] : [sampleAttachment(file)];
}

export function threadArchivedAt(comment: CommentRecord) {
  if (comment.parentCommentId === null) return comment.archivedAt;

  return (
    issueStore().comments.find((root) => root.id === comment.parentCommentId)
      ?.archivedAt ?? null
  );
}

export function commentOf(comment: CommentRecord) {
  const replies = issueStore().comments.filter(
    (item) => item.parentCommentId === comment.id,
  );

  const author = personById(comment.authorId) ?? personOf(people.ada);

  return {
    id: comment.id,
    kind: comment.kind,
    needsAttention: comment.needsAttention,
    issueId: comment.issueId,
    parentCommentId: comment.parentCommentId,
    body: comment.body,
    version: comment.version,
    actualAuthor: author,
    createdAt: comment.createdAt,
    displayCreatedAt: comment.createdAt,
    editedAt: comment.editedAt,
    archivedAt: threadArchivedAt(comment),
    deletedAt: comment.deletedAt,
    resolved: comment.resolvedById !== null,
    resolvedBy: personById(comment.resolvedById),
    resolvedAt: comment.resolvedAt,
    replyCount: replies.length,
    hasReplies: replies.length > 0,
    provenance: null,
    relayedCrew: null,
    media: comment.mediaIds.flatMap((id) => attachmentOf(id)),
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
/** The comment an entry names, as it is now (the API sends it with the entry). */
function commentOfEntry(data: Readonly<Record<string, unknown>>) {
  const id = data["commentId"];
  const record = issueStore().comments.find((comment) => comment.id === id);

  return record ? commentOf(record) : null;
}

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
      comment:
        entry.kind === "comment.archived" || entry.kind === "comment.restored"
          ? null
          : commentOfEntry(entry.data),
    }));

  const decisions = entries.flatMap((entry) => {
    const data: Readonly<Record<string, unknown>> = entry.data;
    const id = data["decisionId"];

    const decision =
      entry.kind === "decision.logged" && typeof id === "string"
        ? findReadable(id)
        : undefined;

    return decision === undefined
      ? []
      : [{ id: decision.id, title: decision.title, status: decision.status }];
  });

  return { items: entries, nextCursor: null, references: { decisions } };
}
