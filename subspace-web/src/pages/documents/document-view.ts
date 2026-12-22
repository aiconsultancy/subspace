/** Wording and parsing for the issue document page. */
import { apiErrorFor, toApiError } from "@/lib/api/errors.ts";

import type {
  DocumentReviewStatus,
  DocumentRevision,
  DocumentRevisionDetail,
  HumanApprovalItem,
  HumanApprovalStatus,
  IssueDocument,
  ReviewRequirement,
} from "@/integrations/documents/types.ts";

/** What `?revision=` asks for: the latest, a revision number, or something that is not one. */
export type RequestedRevision =
  | { readonly kind: "latest" }
  | { readonly kind: "number"; readonly number: number }
  | { readonly kind: "invalid"; readonly text: string };

const maximumRevision = 2_147_483_647;
const revisionNumber = /^[1-9]\d{0,9}$/u;

/** Reads `?revision=`: only a whole number from 1 (no leading zero) names a revision. */
export function parseRevision(value: string | undefined): RequestedRevision {
  const text = value?.trim() ?? "";

  if (text === "") return { kind: "latest" };

  return revisionNumber.test(text) && Number(text) <= maximumRevision
    ? { kind: "number", number: Number(text) }
    : { kind: "invalid", text };
}

const kindLabels: Readonly<Record<string, string>> = {
  spec: "Spec",
  requirements: "Requirements",
  design: "Design",
  general: "General",
};

/** "Design", or with a subtype "Design · API". */
export function documentKindLabel(kind: string, subtype?: string | null) {
  const label =
    kindLabels[kind] ??
    `${kind.charAt(0).toLocaleUpperCase("en-GB")}${kind.slice(1)}`;

  const extra = subtype?.trim() ?? "";

  return extra === "" ? label : `${label} · ${extra}`;
}

/** One line on a revision's required reviews. */
export function reviewHeadline(
  status: Pick<DocumentReviewStatus, "requirements" | "allMet">,
  revision: number,
) {
  if (status.requirements.length === 0)
    return `No reviews are required for revision ${revision}.`;

  if (status.allMet)
    return `The required reviews for revision ${revision} are met.`;

  const missing = status.requirements.filter(
    (item) => item.status !== "met",
  ).length;

  return missing === 1
    ? `Revision ${revision} is missing 1 required review.`
    : `Revision ${revision} is missing ${missing} required reviews.`;
}

/** "claude-opus-5-5, high reasoning", or "…, any reasoning" without a level. */
export function requirementLabel(
  requirement: Pick<ReviewRequirement, "model" | "reasoning">,
) {
  return `${requirement.model}, ${requirement.reasoning ?? "any"} reasoning`;
}

const approvalStates: Readonly<Record<string, string>> = {
  approved: "Approved",
  changesRequested: "Changes requested",
  proposed: "Waiting for an answer",
  missing: "Not yet proposed",
};

export function approvalStateLabel(state: string) {
  return approvalStates[state] ?? state;
}

/**
 * The approval the API names for exactly this revision. The API reports
 * only each document's current revision, so an older one never matches.
 */
export function approvalFor(
  status: HumanApprovalStatus | undefined,
  reference: string,
  revision: number,
): HumanApprovalItem | undefined {
  const wanted = reference.toUpperCase();

  return status?.items.find(
    (item) =>
      item.documentReference.toUpperCase() === wanted &&
      item.revision === revision,
  );
}

/** A revision's author, marked when an agent wrote it. */
export function authorName(author: {
  readonly displayName: string;
  readonly kind: string;
}) {
  return author.kind === "agent"
    ? `${author.displayName} (agent)`
    : author.displayName;
}

/** "PLAT-DOC-4 · revision 5, the latest" or "PLAT-DOC-4 · revision 3 of 5". */
export function revisionLine(reference: string, shown: number, latest: number) {
  return shown === latest
    ? `${reference} · revision ${shown}, the latest`
    : `${reference} · revision ${shown} of ${latest}`;
}

/** "PLAT-DOC-2 has 1 revision." or "… has 5 revisions." */
export function revisionCount(reference: string, count: number) {
  return `${reference} has ${count} ${count === 1 ? "revision" : "revisions"}.`;
}

/** A 403 on a document reads as not found: the page does not say it exists. */
export function documentProblem(error: unknown) {
  const problem = toApiError(error);

  return problem.kind === "forbidden" ? apiErrorFor(404, null) : problem;
}

/** The revision on screen: its number, title, Markdown, author and date. */
export interface ShownRevision {
  readonly number: number;
  readonly title: string;
  readonly content: string;
  readonly author: IssueDocument["author"];
  readonly createdAt: string;
}

/**
 * The revision to show: the older snapshot when one was asked for, else
 * the document itself. The author and date come from the revision list
 * when it has that revision.
 */
export function shownRevision(
  document: IssueDocument,
  snapshot: DocumentRevisionDetail | undefined,
  revisions: readonly DocumentRevision[] | undefined,
): ShownRevision {
  const base = snapshot ?? {
    number: document.revision,
    title: document.title,
    content: document.content,
    author: document.author,
    createdAt: document.updatedAt,
  };

  const entry = revisions?.find((item) => item.number === base.number);

  return {
    number: base.number,
    title: base.title,
    content: base.content,
    author: entry?.author ?? base.author,
    createdAt: entry?.createdAt ?? base.createdAt,
  };
}
