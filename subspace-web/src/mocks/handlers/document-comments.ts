/**
 * Comments on a project's or an initiative's document, and following it
 * (`/documents/{reference}/comments…`, `/documents/{reference}/subscription`),
 * by the API's rules: see "Document comments and following" in its README.
 */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import {
  canEditProject,
  initiativeAccess,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";
import { emitLive } from "@/mocks/state.ts";

import {
  comments,
  contextLength,
  locate,
  mentionsIn,
  thread,
  view,
} from "./document-comments-store.ts";
import { archivedProject } from "./document-pages-rules.ts";
import { readableSavedDocument, setSubscription } from "./documents-store.ts";

import type { Passage, Stored } from "./document-comments-store.ts";
import type { FixtureHeldDocument } from "@/mocks/fixtures/document-seeds.ts";

const path = "*/api/v1/documents/:reference/comments";

const invalid = () => problem(400, "The request contains invalid fields.");
const noDocument = () => problem(404, "Document not found.");
const noThread = () => problem(404, "Comment thread not found.");

/** Commenting needs the right to change the document in its home. */
function refuseDiscussion(document: FixtureHeldDocument) {
  const { projectKey, initiativeId } = document;
  const project = readableProject(projectKey ?? "");
  const home = project ? "project" : "initiative";

  const allowed = project
    ? canEditProject(project)
    : initiativeAccess(initiativeId ?? "")?.canEditWork === true;

  if (!allowed)
    return problem(
      403,
      `Contributing to this ${home} requires Contributor access.`,
    );

  if (project?.archived === true) return archivedProject();

  return document.archivedAt === null
    ? null
    : problem(409, "Unarchive the document before editing.");
}

function announce({ id, documentId }: Stored, action: string) {
  emitLive({
    event: "documentChanged",
    data: {
      documentId,
      commentId: id,
      action: `comment.${action}`,
      actorType: signedInPerson().kind,
    },
  });
}

async function readObject(request: Request) {
  const body: unknown = await request.json().catch(() => null);

  return isRecord(body) ? body : {};
}

function validBody(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= 50_000 && /\S/u.test(value)
  );
}

function readPassage(value: unknown): Passage | null | undefined {
  if (value === undefined || value === null) return null;

  if (!isRecord(value)) return;

  const { revisionNumber, quote, before = "", after = "" } = value;

  if (
    typeof revisionNumber !== "number" ||
    typeof quote !== "string" ||
    typeof before !== "string" ||
    typeof after !== "string" ||
    quote.length > 10_000 ||
    !/\S/u.test(quote) ||
    !quote.isWellFormed() ||
    Math.max(before.length, after.length) > contextLength
  )
    return;

  return { revisionNumber, quote, before, after };
}

/** Everyone a text mentions for the first time has to be a member. */
function refuseMentions(body: string, old = "") {
  const known = new Set(mentionsIn(old).map(({ id }) => id));

  return mentionsIn(body).every(
    (person) => known.has(person.id) || "displayName" in person,
  )
    ? null
    : problem(400, "Mention existing active members of this organisation.");
}

function list(root: string | null) {
  return ({ id }: FixtureHeldDocument, request: Request) =>
    pageResponse(
      comments
        .filter(
          (item) => item.documentId === id && item.parentCommentId === root,
        )
        .toSorted(
          (left, right) =>
            left.createdAt.localeCompare(right.createdAt) ||
            left.id.localeCompare(right.id),
        )
        .map((item) => view(item)),
      new URL(request.url),
    );
}

function add(
  document: FixtureHeldDocument,
  { body, parentCommentId, passage: input }: Record<string, unknown>,
) {
  const passage = readPassage(input);
  const parent = parentCommentId ?? null;

  if (!validBody(body) || passage === undefined) return invalid();

  const refusal = refuseDiscussion(document);

  if (refusal) return refusal;

  const root = thread(document.id, parent);

  if (parent !== null && root?.deletedAt !== null) return noThread();

  if (root && passage) return problem(400, "A reply cannot quote a passage.");

  const located = passage && locate(document, passage);

  if (located instanceof Response) return located;

  const unknown = refuseMentions(body);

  if (unknown) return unknown;

  const comment: Stored = {
    id: crypto.randomUUID(),
    documentId: document.id,
    parentCommentId: root?.id ?? null,
    passage: located,
    body: body.trim(),
    version: 1,
    actualAuthor: personOf(signedInPerson()),
    createdAt: new Date().toISOString(),
    editedAt: null,
    deletedAt: null,
    resolved: false,
    resolvedBy: null,
    resolvedAt: null,
  };

  comments.push(comment);

  // A choice not to follow stands.
  if (!document.subscription.explicitChoice)
    setSubscription(document.id, { subscribed: true, explicitChoice: false });

  announce(comment, "created");

  return HttpResponse.json(view(comment), { status: 201 });
}

const events = { edit: "edited", delete: "deleted", resolve: "resolved" };

/** What a change writes, null when it changes nothing, or its refusal. */
function planned(
  action: keyof typeof events,
  comment: Stored,
  { body, resolved }: Record<string, unknown>,
): Partial<Stored> | Response | null {
  const now = new Date().toISOString();

  if (comment.deletedAt !== null)
    return action === "delete"
      ? null
      : problem(409, "The comment has been deleted.");

  switch (action) {
    case "edit": {
      const text = String(body).trim();

      return text === comment.body
        ? null
        : (refuseMentions(text, comment.body) ?? { body: text, editedAt: now });
    }

    case "delete": {
      return { body: "", deletedAt: now };
    }

    case "resolve": {
      if (resolved === comment.resolved) return null;

      return resolved === true
        ? {
            resolved,
            resolvedBy: personOf(signedInPerson()),
            resolvedAt: now,
          }
        : { resolved: false, resolvedBy: null, resolvedAt: null };
    }
  }
}

function change(action: keyof typeof events) {
  return mockRoute<{ reference: string; commentId: string }>(
    async ({ params, request }) => {
      const found = readableSavedDocument(params.reference);
      const input = await readObject(request);
      const { body, resolved, version } = input;

      if (
        (action === "edit" && !validBody(body)) ||
        (action === "resolve" && typeof resolved !== "boolean") ||
        (version !== undefined && !Number.isInteger(version))
      )
        return invalid();

      if (!found) return noDocument();

      const refusal = refuseDiscussion(found.document);

      if (refusal) return refusal;

      const comment = comments.find(
        (item) =>
          item.id === params.commentId && item.documentId === found.document.id,
      );

      if (!comment) return problem(404, "Comment not found.");

      if (action === "resolve" && comment.parentCommentId !== null)
        return problem(400, "Resolution applies to root threads.");

      const person = signedInPerson();

      if (
        comment.actualAuthor.userId !== person.id &&
        (action === "edit" || (action === "delete" && person.kind === "agent"))
      )
        return problem(403, "You cannot change this comment.");

      if (version !== undefined && version !== comment.version)
        return problem(409, "The comment version is stale.", {
          currentVersion: comment.version,
        });

      const plan = planned(action, comment, input);

      if (plan instanceof Response) return plan;

      if (plan) {
        Object.assign(comment, plan, { version: comment.version + 1 });
        announce(comment, events[action]);
      }

      return HttpResponse.json(view(comment));
    },
  );
}

export const handlers = [
  http.get<{ reference: string }>(
    path,
    mockRoute(({ params, request }) => {
      const found = readableSavedDocument(params.reference);

      return found ? list(null)(found.document, request) : noDocument();
    }),
  ),
  http.post<{ reference: string }>(
    path,
    mockRoute(async ({ params, request }) => {
      const found = readableSavedDocument(params.reference);
      const input = await readObject(request);

      return found ? add(found.document, input) : noDocument();
    }),
  ),
  http.get<{ reference: string; commentId: string }>(
    `${path}/:commentId/replies`,
    mockRoute(({ params, request }) => {
      const found = readableSavedDocument(params.reference);

      if (!found) return noDocument();

      const root = thread(found.document.id, params.commentId);

      return root ? list(root.id)(found.document, request) : noThread();
    }),
  ),
  http.put(`${path}/:commentId`, change("edit")),
  http.post(`${path}/:commentId/delete`, change("delete")),
  http.put(`${path}/:commentId/resolution`, change("resolve")),
  http.put<{ reference: string }>(
    "*/api/v1/documents/:reference/subscription",
    mockRoute(async ({ params, request }) => {
      const found = readableSavedDocument(params.reference);
      const { subscribed } = await readObject(request);

      if (typeof subscribed !== "boolean") return invalid();

      if (!found) return noDocument();

      const choice = { subscribed, explicitChoice: true };

      setSubscription(found.document.id, choice);

      return HttpResponse.json({ documentId: found.document.id, ...choice });
    }),
  ),
];
