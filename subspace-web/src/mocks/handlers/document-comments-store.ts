/** The mock's comments on documents, and the passages that they are about. */
import { isRecord } from "@/lib/is-record.ts";
import { documentCommentSeeds } from "@/mocks/fixtures/document-comments.ts";
import { everyone, people, personOf } from "@/mocks/fixtures/people.ts";
import { problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { savedDocuments } from "./documents-store.ts";

import type { DocumentComment } from "@/integrations/documents/comments.ts";
import type { DocumentCommentSeed } from "@/mocks/fixtures/document-comments.ts";
import type { FixtureHeldDocument } from "@/mocks/fixtures/document-seeds.ts";

export type Passage = NonNullable<DocumentComment["passage"]>;

export type Stored = Omit<
  DocumentComment,
  "hasReplies" | "mentions" | "replyCount"
>;

const contextLength = 200;

export function readPassage(value: unknown): Passage | null | undefined {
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

const unixLines = (text: string) => text.replaceAll(/\r\n?/gu, "\n");

/** The one place that a passage names in its revision, or why there is none. */
export function locate(
  document: FixtureHeldDocument,
  { revisionNumber, quote, before, after }: Passage,
): Passage | Response {
  const revision = [document, ...document.earlier].find(
    (item) => item.revisionNumber === revisionNumber,
  );

  if (!revision) return problem(404, "Document revision not found.");

  const content = unixLines(revision.content);
  const text = unixLines(before) + unixLines(quote) + unixLines(after);
  const found = content.indexOf(text);

  if (found === -1)
    return problem(400, "The quoted passage is not in that revision.");

  if (content.includes(text, found + 1))
    return problem(
      400,
      "The passage appears more than once. Send more of the text around it.",
    );

  const start = found + unixLines(before).length;
  const end = start + unixLines(quote).length;

  return {
    revisionNumber,
    quote: unixLines(quote),
    before: Array.from(content.slice(0, start)).slice(-contextLength).join(""),
    after: Array.from(content.slice(end)).slice(0, contextLength).join(""),
  };
}

function seededPassage({ id, documentId, passage }: DocumentCommentSeed) {
  if (!passage) return null;

  const document = savedDocuments().find((item) => item.id === documentId);

  const located =
    document && locate(document, { before: "", after: "", ...passage });

  if (!located || located instanceof Response)
    throw new Error(`The passage of comment ${id} is not in its document.`);

  return located;
}

function seeded(seed: DocumentCommentSeed): Stored {
  const { resolved } = seed;

  return {
    id: seed.id,
    documentId: seed.documentId,
    parentCommentId: seed.parent ?? null,
    passage: seededPassage(seed),
    body: seed.body,
    version: 1,
    actualAuthor: personOf(people[seed.author]),
    createdAt: seed.at,
    editedAt: seed.editedAt ?? null,
    deletedAt: seed.deletedAt ?? null,
    resolved: resolved !== undefined,
    resolvedBy: resolved ? personOf(people[resolved.by]) : null,
    resolvedAt: resolved?.at ?? null,
  };
}

const seeds = () => documentCommentSeeds.map((seed) => seeded(seed));

export const comments = seeds();

/** Who chose to follow a document, or not to, by person and document. */
const choices = new Map<string, boolean>();

const choiceKey = (documentId: string) =>
  `${signedInPerson().id} ${documentId}`;

onMockReset(() => {
  comments.splice(0, comments.length, ...seeds());
  choices.clear();
});

export function chooseToFollow(documentId: string, subscribed: boolean) {
  choices.set(choiceKey(documentId), subscribed);
}

/** Whether the persona follows a document: as they chose, or since they saved it or commented on it. */
export function subscriptionTo(id: string) {
  const me = signedInPerson().id;
  const choice = choices.get(choiceKey(id));
  const document = savedDocuments().find((item) => item.id === id);

  const revisions = document ? [document, ...document.earlier] : [];

  return {
    subscribed:
      choice ??
      (revisions.some(({ lastSavedBy }) => lastSavedBy?.userId === me) ||
        comments.some(
          ({ documentId, actualAuthor }) =>
            documentId === id && actualAuthor.userId === me,
        )),
    explicitChoice: choice !== undefined,
  };
}

export function mentionsIn(body: string) {
  return [...body.matchAll(/@\[[^\]]*\]\(member:([^)]+)\)/gu)].flatMap(
    ([, id = ""]) => everyone.find((person) => person.id === id) ?? { id },
  );
}

/** A comment as the API answers with it. */
export function view(comment: Stored): DocumentComment {
  const replyCount = comments.filter(
    ({ parentCommentId }) => parentCommentId === comment.id,
  ).length;

  return {
    ...comment,
    replyCount,
    hasReplies: replyCount > 0,
    mentions: mentionsIn(comment.body).map((person) => ({
      userId: person.id,
      status: "displayName" in person ? "canRead" : "notMember",
      displayName: "displayName" in person ? person.displayName : null,
      role: "displayName" in person ? person.kind : null,
      reason: null,
    })),
  };
}

export function thread(documentId: string, id: unknown) {
  return comments.find(
    (item) =>
      item.id === id &&
      item.documentId === documentId &&
      item.parentCommentId === null,
  );
}
