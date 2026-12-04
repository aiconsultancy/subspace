/**
 * The conversation on an issue: comments and replies, editing and resolving
 * threads, the activity feed, ticking to-dos, and following.
 */
import { HttpResponse, http } from "msw";

import { fileBytes, fileSeeds } from "@/mocks/fixtures/issues-files.ts";
import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { liveChange } from "./issues-rules.ts";
import { activityOf, commentOf, todoOf } from "./issues-shapes.ts";
import {
  canEdit,
  findIssue,
  issueStore,
  nextId,
  personById,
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

function issueFor(reference: string | readonly string[] | undefined) {
  return typeof reference === "string" ? findIssue(reference) : undefined;
}

async function readObject(request: Request) {
  const body: unknown = await request.json();

  return isRecord(body) ? body : null;
}

/** The byte sizes of the files comments carry, for their media entries. */
async function mediaSizes(comments: readonly CommentRecord[]) {
  const ids = new Set(comments.flatMap((comment) => comment.mediaIds));
  const sizes = new Map<string, number>();

  for (const seed of fileSeeds.filter((file) => ids.has(file.id))) {
    // oxlint-disable-next-line no-await-in-loop -- built once, then cached
    const bytes = await fileBytes(seed);

    sizes.set(seed.id, bytes.byteLength);
  }

  return sizes;
}

async function commentsJson(comments: readonly CommentRecord[], url: URL) {
  const sizes = await mediaSizes(comments);

  return paginate(
    comments
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((comment) => commentOf(comment, sizes)),
    url,
  );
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

  const comment: CommentRecord = {
    id: nextId(),
    issueId: issue.id,
    parentCommentId: parentId,
    authorId: signedInPerson().id,
    body: String(body["body"]),
    version: 1,
    createdAt: new Date().toISOString(),
    editedAt: null,
    deletedAt: null,
    resolvedById: null,
    resolvedAt: null,
    mediaIds: [],
  };

  issueStore().comments.push(comment);
  issue.followerIds.add(signedInPerson().id);
  liveChange(issue, "issueCommentAdded");

  return HttpResponse.json(commentOf(comment, new Map()), { status: 201 });
}

function editComment(
  issue: IssueRecord,
  comment: CommentRecord,
  body: Readonly<Record<string, unknown>>,
) {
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
  comment.version += 1;
  comment.editedAt = new Date().toISOString();
  liveChange(issue, "issueCommentEdited");

  return null;
}

function resolveComment(
  issue: IssueRecord,
  comment: CommentRecord,
  body: Readonly<Record<string, unknown>>,
) {
  if (!canEdit(issue.projectKey)) return forbidden();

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

  comment.resolvedById = resolved ? signedInPerson().id : null;
  comment.resolvedAt = resolved ? new Date().toISOString() : null;
  comment.version += 1;
  liveChange(issue, "issueCommentResolved");

  return null;
}

function setTodo(
  issue: IssueRecord,
  todoId: string | readonly string[] | undefined,
  body: Readonly<Record<string, unknown>>,
) {
  const todo = issueStore().todos.find(
    (item) => item.id === todoId && item.issueId === issue.id,
  );

  if (!todo) return problem(404, "That to-do isn't on this issue.");

  if (!canEdit(issue.projectKey)) return forbidden();

  if (body["version"] !== todo.version)
    return problem(409, "Someone else changed this to-do.", {
      currentVersion: todo.version,
    });

  if (typeof body["done"] === "boolean" && body["done"] !== todo.done) {
    const me = signedInPerson().id;

    todo.done = body["done"];
    todo.doneAt = todo.done ? new Date().toISOString() : null;
    todo.doneById = todo.done ? me : null;
    recordActivity(issue, todo.done ? "item.completed" : "item.reopened", me, {
      todoId: todo.id,
    });
  }

  if (typeof body["text"] === "string" && body["text"].trim() !== "")
    todo.text = body["text"];

  todo.version += 1;
  liveChange(issue, "issueTodoChanged");

  return HttpResponse.json(todoOf(todo));
}

export const handlers = [
  http.get(
    "*/api/v1/issues/:reference/comments",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const roots = issueStore().comments.filter(
        (comment) =>
          comment.issueId === issue.id &&
          comment.parentCommentId === null &&
          (comment.deletedAt === null || hasReplies(comment)),
      );

      return commentsJson(roots, new URL(request.url));
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference/comments/:root/replies",
    mockRoute(async ({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      const root = commentById(issue, params["root"]);

      if (!root) return problem(404, "That comment isn't on this issue.");

      return commentsJson(
        issueStore().comments.filter(
          (comment) => comment.parentCommentId === root.id,
        ),
        new URL(request.url),
      );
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
        HttpResponse.json(commentOf(comment, await mediaSizes([comment])))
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
        HttpResponse.json(commentOf(comment, await mediaSizes([comment])))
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

  http.get(
    "*/api/v1/issues/:reference/subscribers",
    mockRoute(({ params, request }) => {
      const issue = issueFor(params["reference"]);

      if (!issue) return notFound();

      return paginate(
        [...issue.followerIds].flatMap((id) => {
          const person = personById(id);

          return person ? [person] : [];
        }),
        new URL(request.url),
      );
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

      return HttpResponse.json({
        issueId: issue.id,
        subscribed: body["subscribed"],
        explicitChoice: true,
      });
    }),
  ),
];
