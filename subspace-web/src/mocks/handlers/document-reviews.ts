import { HttpResponse, http } from "msw";
import { documentContentLimit } from "@/integrations/documents/types.ts";
import { isRecord } from "@/lib/is-record.ts";
import { everyone, personOf } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem, readObject } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { locate, readPassage } from "./document-comments-store.ts";
import { replace, savedTitle } from "./documents-store.ts";
import {
  invalid,
  missing,
  numbers,
  policyFor,
  savePolicy,
  saved,
  stale,
  stateFor,
} from "./document-reviews-store.ts";
import type { Home, Input } from "./document-reviews-store.ts";
import type { ReviewDraft } from "@/integrations/documents/types.ts";
import type { FixtureHeldDocument } from "@/mocks/fixtures/document-seeds.ts";

function saveDraft(document: FixtureHeldDocument, input: Input) {
  const title = savedTitle(input["title"]);
  const content = input["content"];

  if (
    !title ||
    typeof content !== "string" ||
    content.includes("\0") ||
    content.length > documentContentLimit ||
    (document.title === title && document.content === content)
  )
    return invalid();

  return saved(document.id, {
    title,
    content,
    number: (numbers.get(document.id) ?? 0) + 1,
    baseRevisionNumber: document.revisionNumber,
    baseVersion: document.version,
    authorId: signedInPerson().id,
    requesterId: null,
    reviewerId: null,
    status: "draft",
    passage: null,
    feedback: null,
    publishedRevisionNumber: null,
  });
}

function decide(
  document: FixtureHeldDocument,
  draft: ReviewDraft,
  input: Input,
) {
  const { decision, feedback = "" } = input;
  const approved = decision === "approve";

  if (
    (!approved && decision !== "request-changes") ||
    typeof feedback !== "string" ||
    feedback.length > 10_000 ||
    (!approved && !feedback.trim())
  )
    return invalid();

  const value = input["passage"];
  let passage = null;

  if (value !== undefined) {
    const read =
      isRecord(value) &&
      readPassage({ ...value, revisionNumber: draft.number });

    if (typeof read !== "object" || read === null) return invalid();

    const found = locate(
      { ...document, revisionNumber: draft.number, content: draft.content },
      read,
    );

    if (found instanceof Response) return found;
    passage = { before: found.before, after: found.after, quote: found.quote };
  }

  const number = document.revisionNumber + 1;

  if (approved) {
    const author = everyone.find(({ id }) => id === draft.authorId);
    replace(document.id, {
      title: draft.title,
      content: draft.content,
      revisionNumber: number,
      lastSavedBy: author ? personOf(author) : null,
      lastSavedAt: new Date().toISOString(),
      earlier: [document, ...document.earlier],
    });
  }

  return saved(document.id, {
    ...draft,
    status: approved ? "approved" : "changes-requested",
    feedback: feedback.trim() || null,
    passage,
    publishedRevisionNumber: approved ? number : null,
    reviewerId: signedInPerson().id,
  });
}

function write(action: "save" | "request" | "decide") {
  return mockRoute<{ reference: string }>(async ({ params, request }) => {
    const input = await readObject(request);
    const found = stateFor(params.reference);

    if (!found) return missing();

    const {
      document,
      state: { canEdit, canReview, draft },
    } = found;

    if (!canEdit || (draft?.number ?? 0) !== input["draftNumber"])
      return stale(document.version);

    if (action === "save")
      return document.version === input["version"]
        ? saveDraft(document, input)
        : stale(document.version);

    if (
      !draft ||
      draft.baseVersion !== document.version ||
      draft.status !== (action === "request" ? "draft" : "in-review")
    )
      return stale(document.version);

    if (action === "request")
      return saved(document.id, {
        ...draft,
        status: "in-review",
        requesterId: signedInPerson().id,
      });

    return canReview
      ? decide(document, draft, input)
      : problem(403, "This draft requires a different authorised reviewer.");
  });
}

const policyPath = "*/api/v1/document-review-policies/:homeKind/:homeId";
const root = "*/api/v1/documents/:reference";
const requests = `${root}/review-requests`;

export const handlers = [
  http.get<Home>(
    policyPath,
    mockRoute(({ params }) => {
      const policy = policyFor(params.homeKind, params.homeId);

      return policy ? HttpResponse.json(policy) : missing();
    }),
  ),
  http.put<Home>(
    policyPath,
    mockRoute(async ({ params, request }) =>
      savePolicy(params, await readObject(request)),
    ),
  ),
  http.get<{ reference: string }>(
    requests,
    mockRoute(({ params }) => {
      const found = stateFor(params.reference);

      return found ? HttpResponse.json(found.state) : missing();
    }),
  ),
  http.post(`${root}/drafts`, write("save")),
  http.post(requests, write("request")),
  http.post(`${requests}/verdicts`, write("decide")),
];
