import { HttpResponse, http } from "msw";

import { decisionCommentSeeds } from "@/mocks/fixtures/decision-comments.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { findReadable, projectOf } from "./decisions-store.ts";

import type { DecisionComment } from "@/integrations/decisions/comments.ts";
import type { FixtureDecision } from "@/mocks/fixtures/decision-seeds.ts";

const rootsPath = "*/api/v1/decisions/:id/comments";
const itemPath = `${rootsPath}/:commentId`;
const store = new Map<string, DecisionComment[]>();

const reset = () => {
  store.clear();
};

onMockReset(reset);

function seeded({ id, identifier }: FixtureDecision): DecisionComment[] {
  const seeds = decisionCommentSeeds.filter(
    ({ decision }) => decision === identifier,
  );

  return seeds.map((seed) => {
    const author = people[seed.author];

    return {
      id: seed.id,
      decisionId: id,
      kind: seed.kind ?? "comment",
      needsAttention: seed.needsAttention ?? false,
      parentCommentId: seed.parent ?? null,
      body: seed.body,
      replyCount: seeds.filter(({ parent }) => parent === seed.id).length,
      version: 1,
      authorUserId: author.id,
      author: {
        userId: author.id,
        displayName: author.displayName,
        kind: author.kind,
        available: true,
      },
      createdAt: seed.at,
      editedAt: null,
      deletedAt: null,
      mentions: [],
    };
  });
}

function comments(decision: FixtureDecision) {
  const items = store.get(decision.id) ?? seeded(decision);

  store.set(decision.id, items);

  return items;
}

async function parsed(request: Request) {
  const body: unknown = await request.json().catch(() => null);

  return isRecord(body) ? body : {};
}

const read = mockRoute<{ id: string; root?: string }>(({ request, params }) => {
  const decision = findReadable(params.id);

  if (decision === undefined) return problem(404, "Decision not found.");

  const rows = comments(decision);
  const parent = params.root ?? null;

  if (
    parent !== null &&
    !rows.some((row) => row.id === parent && row.parentCommentId === null)
  )
    return problem(404, "Comment thread not found.");

  return pageResponse(
    rows
      .filter((row) => row.parentCommentId === parent)
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      ),
    new URL(request.url),
  );
});

export const handlers = [
  http.get(rootsPath, read),
  http.get<{ id: string; commentId: string }>(
    itemPath,
    mockRoute(({ params }) => {
      const decision = findReadable(params.id);

      if (decision === undefined) return problem(404, "Decision not found.");

      const comment = comments(decision).find(
        ({ id }) => id === params.commentId,
      );

      return comment
        ? HttpResponse.json(comment)
        : problem(404, "Comment not found.");
    }),
  ),
  http.get(`${rootsPath}/:root/replies`, read),
  http.post<{ id: string }>(
    rootsPath,
    mockRoute(async ({ request, params }) => {
      const decision = findReadable(params.id);

      if (decision === undefined) return problem(404, "Decision not found.");

      if (projectOf(decision.projectKey)?.archived)
        return problem(409, "Unarchive the project before changing comments.");

      const body = await parsed(request);
      const text = body["body"];
      const parent = body["parentCommentId"] ?? null;
      const rows = comments(decision);

      const root = rows.find(
        (row) =>
          row.id === parent &&
          row.parentCommentId === null &&
          row.deletedAt === null,
      );

      if (parent !== null && root === undefined)
        return problem(404, "Comment thread not found.");

      if (typeof text !== "string" || text.trim() === "")
        return problem(400, "Write a comment.");

      const { id, displayName } = signedInPerson();

      const item: DecisionComment = {
        id: crypto.randomUUID(),
        decisionId: decision.id,
        kind: "comment",
        needsAttention: body["needsAttention"] === true,
        parentCommentId: root?.id ?? null,
        authorUserId: id,
        author: { userId: id, displayName, kind: "human", available: true },
        body: text.trim(),
        version: 1,
        createdAt: new Date().toISOString(),
        editedAt: null,
        deletedAt: null,
        replyCount: 0,
        mentions: [],
      };

      if (root) root.replyCount++;
      rows.unshift(item);

      return HttpResponse.json(item, { status: 201 });
    }),
  ),
  http.put<{ id: string; commentId: string }>(
    itemPath,
    mockRoute(change(false)),
  ),
  http.post<{ id: string; commentId: string }>(
    `${itemPath}/delete`,
    mockRoute(change(true)),
  ),
];

function change(remove: boolean) {
  return async ({
    request,
    params,
  }: {
    request: Request;
    params: { id: string; commentId: string };
  }) => {
    const decision = findReadable(params.id);

    if (decision === undefined) return problem(404, "Decision not found.");

    if (projectOf(decision.projectKey)?.archived)
      return problem(409, "Unarchive the project before changing comments.");

    const rows = comments(decision);
    const prior = rows.find((row) => row.id === params.commentId);

    if (prior === undefined) return problem(404, "Comment not found.");

    const body = await parsed(request);
    const { id, isAdmin } = signedInPerson();

    if (prior.authorUserId !== id && (!remove || !isAdmin))
      return problem(403, "You cannot change this comment.");

    if (prior.version !== body["version"])
      return problem(409, "The comment changed.", {
        currentVersion: prior.version,
      });

    const text = body["body"];
    const now = new Date().toISOString();

    if (!remove && (typeof text !== "string" || text.trim() === ""))
      return problem(400, "Write a comment.");

    const next = {
      ...prior,
      body: typeof text === "string" && !remove ? text.trim() : "",
      version: prior.version + 1,
      editedAt: remove ? prior.editedAt : now,
      deletedAt: remove ? now : null,
    };

    rows.splice(rows.indexOf(prior), 1, next);

    return HttpResponse.json(next);
  };
}
