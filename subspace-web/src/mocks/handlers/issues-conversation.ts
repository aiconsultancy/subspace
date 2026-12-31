/**
 * The conversation on an issue: comments and replies, editing and resolving
 * threads, the activity feed, to-dos, and following.
 */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { todoTextError } from "@/lib/todo-text.ts";
import { inOrderMade, mockRoute, paginate, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { liveChange } from "./issues-rules.ts";
import {
  activityOf,
  commentOf,
  threadArchivedAt,
  todoOf,
} from "./issues-shapes.ts";
import {
  canEdit,
  findIssue,
  issueStore,
  nextId,
  recordActivity,
} from "./issues-store.ts";

import type { CommentRecord, IssueRecord } from "./issues-store.ts";

const notFound = () =>
  problem(
    404,
    "This issue isn't available. It doesn't exist, or you don't have access to it.",
  );

const forbidden = () => problem(403, "You do not have permission to do that.");

const maxCommentLength = 20_000;

/** A number as the API reads it in a query. `Number` also takes others, such as `1.`. */
const decimal = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/iu;

function issueFor(reference: string | readonly string[] | undefined) {
  return typeof reference === "string" ? findIssue(reference) : undefined;
}

async function readObject(request: Request) {
  const body: unknown = await request.json();

  return isRecord(body) ? body : null;
}

/** One page of comments, oldest first, or the limit problem. */
function commentPage(comments: readonly CommentRecord[], url: URL) {
  const page = paginate(comments.toSorted(inOrderMade), url);

  if (page instanceof Response) return page;

  return { ...page, items: page.items.map((comment) => commentOf(comment)) };
}

function commentById(
  issue: IssueRecord,
  id: string | readonly string[] | undefined,
) {
  return issueStore().comments.find(
    (comment) => comment.id === id && comment.issueId === issue.id,
  );
}

function hasReplies(comment: CommentRecord) {
  return issueStore().comments.some(
    (reply) => reply.parentCommentId === comment.id,
  );
}

function bodyProblem(value: unknown) {
  if (typeof value !== "string" || value.trim() === "")
    return problem(422, "Check the highlighted fields.", {
      errors: { body: ["Write something first."] },
    });

  if (value.length > maxCommentLength)
    return problem(422, "Check the highlighted fields.", {
      errors: {
        body: [`Keep it to ${String(maxCommentLength)} characters or fewer.`],
      },
    });

  return null;
}

function addComment(
  issue: IssueRecord,
  body: Readonly<Record<string, unknown>>,
) {
  if (!canEdit(issue.projectKey)) return forbidden();

  const invalid = bodyProblem(body["body"]);

  if (invalid) return invalid;

  const parentId =
    typeof body["parentCommentId"] === "string"
      ? body["parentCommentId"]
      : null;

  const parent = parentId === null ? null : commentById(issue, parentId);

  if (parentId !== null && parent?.parentCommentId !== null)
    return problem(422, "Check the highlighted fields.", {
      errors: { parentCommentId: ["Reply to a comment on this issue."] },
    });

  if (parent?.archivedAt)
    return problem(409, "Restore this thread before replying.");

  const comment: CommentRecord = {
    kind: "comment",
    needsAttention: body["needsAttention"] === true,
    id: nextId(),
    issueId: issue.id,
    parentCommentId: parentId,
    authorId: signedInPerson().id,
    body: String(body["body"]),
    version: 1,
    createdAt: new Date().toISOString(),
    editedAt: null,
    deletedAt: null,
    archivedAt: null,
    resolvedById: null,
    resolvedAt: null,
    mediaIds: [],
  };

  issueStore().comments.push(comment);

  // Commenting follows the issue, unless the person chose otherwise.
  if (!issue.followChoiceIds.has(signedInPerson().id))
    issue.followerIds.add(signedInPerson().id);
  liveChange(issue, "commentCreated");

  return HttpResponse.json(commentOf(comment), { status: 201 });
}

function editComment(
  issue: IssueRecord,
  comment: CommentRecord,
  body: Readonly<Record<string, unknown>>,
) {
  if (threadArchivedAt(comment))
    return problem(409, "Restore this thread before changing it.");

  if (comment.authorId !== signedInPerson().id || comment.deletedAt !== null)
    return forbidden();

  if (
    typeof body["version"] === "number" &&
    body["version"] !== comment.version
  )
    return problem(409, "Someone else changed this comment.", {
      currentVersion: comment.version,
    });

  const invalid = bodyProblem(body["body"]);

  if (invalid) return invalid;

  comment.body = String(body["body"]);

  if (typeof body["needsAttention"] === "boolean")
    comment.needsAttention = body["needsAttention"];
  comment.version += 1;
  comment.editedAt = new Date().toISOString();
  liveChange(issue, "commentEdited");

  return null;
}

function resolveComment(
  issue: IssueRecord,
  comment: CommentRecord,
  body: Readonly<Record<string, unknown>>,
) {
  if (!canEdit(issue.projectKey)) return forbidden();

  if (threadArchivedAt(comment))
    return problem(409, "Restore this thread before changing it.");

  if (comment.parentCommentId !== null)
    return problem(409, "Resolve the thread from its first comment.");

  if (
    typeof body["version"] === "number" &&
    body["version"] !== comment.version
  )
    return problem(409, "Someone else changed this thread.", {
      currentVersion: comment.version,
    });

  const resolved = body["resolved"] === true;
  const me = signedInPerson().id;

  if (resolved === (comment.resolvedById !== null)) return null;

  comment.resolvedById = resolved ? me : null;
  comment.resolvedAt = resolved ? new Date().toISOString() : null;
  comment.version += 1;
  // As the API: the entry names the comment, not whether it was resolved.
  recordActivity(issue, "comment.resolved", me, { commentId: comment.id });
  liveChange(issue, "commentResolutionChanged");

  return null;
}

function archiveThread(
  issue: IssueRecord,
  comment: CommentRecord,
  body: Readonly<Record<string, unknown>> | null,
) {
  if (!canEdit(issue.projectKey)) return forbidden();

  if (issue.archivedAt !== null)
    return problem(
      409,
      "Unarchive the issue and project before changing comments.",
    );

  if (signedInPerson().kind !== "human")
    return problem(403, "Only a person may archive or restore a thread.");

  if (comment.parentCommentId !== null)
    return problem(400, "Archiving applies to root threads.");

  const { archived, version } = body ?? {};

  if (
    typeof archived !== "boolean" ||
    (version !== undefined &&
      (typeof version !== "number" ||
        !Number.isInteger(version) ||
        version < 1 ||
        version > 2_147_483_647))
  )
    return problem(400, "The request contains invalid fields.");

  if (version !== undefined && version !== comment.version)
    return problem(409, "The comment version is stale.", {
      currentVersion: comment.version,
    });

  if (archived !== (comment.archivedAt !== null)) {
    comment.archivedAt = archived ? new Date().toISOString() : null;
    comment.version += 1;
    recordActivity(
      issue,
      archived ? "comment.archived" : "comment.restored",
      signedInPerson().id,
      { commentId: comment.id },
    );
    // The API has no name of its own for this change.
    liveChange(issue, "issueUpdated");
  }

  return HttpResponse.json(commentOf(comment));
}

function setTodo(
  issue: IssueRecord,
  todoId: string | readonly string[] | undefined,
  body: Readonly<Record<string, unknown>>,
) {
  const { text, done, version } = body;

  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1 ||
    (text !== undefined &&
      (typeof text !== "string" || todoTextError(text) !== null)) ||
    (done !== undefined && typeof done !== "boolean")
  )
    return problem(400, "The request contains invalid fields.");

  if (!canEdit(issue.projectKey)) return forbidden();

  if (issue.archivedAt !== null)
    return problem(
      409,
      "Unarchive the issue and project before changing todos.",
    );

  const todo = issueStore().todos.find(
    (item) => item.id === todoId && item.issueId === issue.id,
  );

  if (!todo) return problem(404, "Todo not found.");

  if (version !== todo.version)
    return problem(409, "The todo version is stale.", {
      currentVersion: todo.version,
    });

  if (text === undefined && done === undefined)
    return problem(400, "Supply todo text or completion status.");

  const trimmed = typeof text === "string" ? text.trim() : todo.text;
  const completionChanged = typeof done === "boolean" && done !== todo.done;

  if (trimmed === todo.text && !completionChanged)
    return HttpResponse.json(todoOf(todo));

  const me = signedInPerson().id;
  const at = new Date().toISOString();

  if (completionChanged) {
    todo.done = done;
    todo.doneAt = done ? at : null;
    todo.doneById = done ? me : null;
  }

  todo.text = trimmed;
  todo.version += 1;
  todo.updatedById = me;
  todo.updatedAt = at;

  const completion = done
    ? ({ kind: "item.completed", action: "issueTodoCompleted" } as const)
    : ({ kind: "item.reopened", action: "issueTodoReopened" } as const);

  const { kind, action } = completionChanged
    ? completion
    : ({ kind: "item.edited", action: "issueTodoUpdated" } as const);

  recordActivity(issue, kind, me, { todoId: todo.id });
  liveChange(issue, action);

  return HttpResponse.json(todoOf(todo));
}

export const handlers = [
  http.get(
    "*/api/v1/issue-comments/:commentId/location",
    mockRoute(({ params }) => {
      const rows = issueStore().comments;
      const target = rows.find((row) => row.id === params["commentId"]);

      if (!target || !findIssue(target.issueId))
        return problem(404, "Comment not found.");

      const root = rows.find(
        (row) => row.id === (target.parentCommentId ?? target.id),
      );

      if (!root) return problem(404, "Comment not found.");

      return HttpResponse.json({
        issueId: target.issueId,
        requestedCommentId: target.id,
        root: commentOf(root),
        replies: rows
          .filter((row) => row.parentCommentId === root.id)
          .map((row) => commentOf(row)),
        beforeCursor: null,
        afterCursor: null,
      });
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference/comments",
    mockRoute(({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const url = new URL(request.url);
      const archived = url.searchParams.get("archived");

      const asked = url.searchParams.get("replies");
      const replies = Number(asked);

      if (
        (archived !== null && archived !== "true" && archived !== "false") ||
        (asked !== null &&
          !(
            decimal.test(asked) &&
            Number.isInteger(replies) &&
            replies >= 1 &&
            replies <= 10
          ))
      )
        return problem(400, "The request contains invalid fields.");

      const page = commentPage(
        issueStore().comments.filter(
          (comment) =>
            comment.issueId === issue.id &&
            comment.parentCommentId === null &&
            (comment.archivedAt !== null) === (archived === "true") &&
            (comment.deletedAt === null || hasReplies(comment)),
        ),
        url,
      );

      if (page instanceof Response) return page;

      if (asked === null) return HttpResponse.json(page);

      const byRoot = Map.groupBy(
        issueStore().comments,
        (comment) => comment.parentCommentId,
      );

      // As the replies route would send them, so its cursor goes on from here.
      const firstReplies = new URL(`?limit=${replies}`, url);

      return HttpResponse.json({
        ...page,
        items: page.items.map((root) => ({
          ...root,
          replies: commentPage(byRoot.get(root.id) ?? [], firstReplies),
        })),
      });
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference/comments/:root/replies",
    mockRoute(({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const root = commentById(issue, params["root"]);

      if (!root) return problem(404, "That comment isn't on this issue.");

      const page = commentPage(
        issueStore().comments.filter(
          (comment) => comment.parentCommentId === root.id,
        ),
        new URL(request.url),
      );

      return page instanceof Response ? page : HttpResponse.json(page);
    }),
  ),

  http.post(
    "*/api/v1/issues/:reference/comments",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const body = await readObject(request);

      return body
        ? addComment(issue, body)
        : problem(400, "Send a JSON object.");
    }),
  ),

  http.patch(
    "*/api/v1/issues/:reference/comments/:commentId",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);
      const comment = issue && commentById(issue, params["commentId"]);

      if (!issue || !comment) return notFound();

      return archiveThread(issue, comment, await readObject(request));
    }),
  ),

  http.put(
    "*/api/v1/issues/:reference/comments/:commentId",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);
      const comment = issue && commentById(issue, params["commentId"]);

      if (!issue || !comment) return notFound();

      const body = await readObject(request);

      if (!body) return problem(400, "Send a JSON object.");

      return (
        editComment(issue, comment, body) ??
        HttpResponse.json(commentOf(comment))
      );
    }),
  ),

  http.put(
    "*/api/v1/issues/:reference/comments/:commentId/resolution",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);
      const comment = issue && commentById(issue, params["commentId"]);

      if (!issue || !comment) return notFound();

      const body = await readObject(request);

      if (!body) return problem(400, "Send a JSON object.");

      return (
        resolveComment(issue, comment, body) ??
        HttpResponse.json(commentOf(comment))
      );
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference/activity",
    mockRoute(({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const activity = activityOf(issue);
      const url = new URL(request.url);
      const limit = Number(url.searchParams.get("limit") ?? "50");

      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        return problem(400, "Use a limit from 1 to 200 (default 50).");

      return HttpResponse.json({
        ...activity,
        items: activity.items.slice(0, limit),
        nextCursor: activity.items.length > limit ? String(limit) : null,
      });
    }),
  ),

  http.patch(
    "*/api/v1/issues/:reference/todos/:todoId",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const body = await readObject(request);

      return body
        ? setTodo(issue, params["todoId"], body)
        : problem(400, "Send a JSON object.");
    }),
  ),

  http.put(
    "*/api/v1/issues/:reference/subscription",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const body = await readObject(request);

      if (typeof body?.["subscribed"] !== "boolean")
        return problem(422, "Check the highlighted fields.", {
          errors: { subscribed: ["Say whether to follow the issue."] },
        });

      const me = signedInPerson().id;

      if (body["subscribed"]) issue.followerIds.add(me);
      else issue.followerIds.delete(me);

      issue.followChoiceIds.add(me);

      return HttpResponse.json({
        issueId: issue.id,
        subscribed: body["subscribed"],
        explicitChoice: true,
      });
    }),
  ),
];
