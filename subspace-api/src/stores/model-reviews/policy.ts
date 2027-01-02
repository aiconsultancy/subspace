import { Effect } from "effect";
import type { Member } from "../../identity";
import type { ReviewRequirementsInput, StoredReviewRequirements } from "../../model-review-policy";
import { byKey, page } from "../../paging";
import { person } from "../../projects";
import { problem } from "../../problems";
import { type CodeReview, reviewReasoning } from "../../schema";
import { dateTime } from "../../validation";
import type { ReviewKindValue } from "../document-reads/contract";
import { requireDocument, requireIssue, requireRevision } from "../document-reads/policy";
import { issueActivityInput } from "../issue-activity/activity";
import {
  readIssueProjectForWriteWith,
  readProjectForWriteWith,
  readProjectWith,
} from "../project-access/policy";
import type {
  IssueReviewStore,
  ModelReviewReads,
  ProjectReviewStore,
  ReviewEvidence,
  ReviewRow,
  ReviewWithAuthor,
} from "./contract";

export type ReviewRecord = {
  readonly kind?: ReviewKindValue | undefined;
  readonly revision?: string | undefined;
  readonly document?: string | undefined;
  readonly documentRevision?: number | undefined;
  readonly model: string;
  readonly reasoning?: ReviewRow["reasoning"] | undefined;
  readonly verdict: ReviewRow["verdict"];
  readonly subject?: string | undefined;
  readonly notes?: string | null | undefined;
};

export type ReviewListQuery = {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
  readonly kind?: ReviewKindValue | undefined;
  readonly revision?: string | undefined;
  readonly document?: string | undefined;
  readonly documentRevision?: number | undefined;
};

export type IssueReviewStatusQuery = {
  readonly kind: ReviewKindValue;
  readonly subject: string;
  readonly revision: string;
};

export type ReviewStatusTarget = {
  readonly kind: ReviewKindValue;
  readonly revision: string;
} & (
  | { readonly subject: null; readonly documentId: string; readonly documentRevision: number }
  | { readonly subject: string; readonly documentId: null; readonly documentRevision: null }
);

type RequirementEntry = StoredReviewRequirements[keyof StoredReviewRequirements][number];

export function reviewDto(row: ReviewRow, author: Member) {
  const {
    id,
    kind,
    model,
    reasoning,
    verdict,
    subject,
    revision,
    documentId,
    documentRevision,
    notes,
  } = row;
  return {
    id,
    kind,
    model,
    reasoning,
    verdict,
    subject,
    revision,
    documentId,
    documentRevision,
    notes,
    recordedBy: person(author)!,
    createdAt: dateTime(row.createdAt),
  };
}

const modelTokens = (model: string) =>
  model
    .toLowerCase()
    .split(/[-_.\s]+/u)
    .filter(Boolean);

function matches(requirement: RequirementEntry, review: ReviewRow) {
  const required = modelTokens(requirement.model);
  const actual = modelTokens(review.model);
  return (
    actual.some((_, start) =>
      required.every((token, offset) => actual[start + offset] === token),
    ) &&
    (requirement.reasoning === null ||
      (review.reasoning !== null &&
        reviewReasoning.indexOf(review.reasoning) >=
          reviewReasoning.indexOf(requirement.reasoning)))
  );
}

/** Each requirement, in order, takes the first approved review of its target that meets it and is unused. */
export function reviewStatusWith(
  store: Pick<ModelReviewReads, "requirements" | "approvedReviews">,
  issue: { readonly id: string; readonly projectId: string },
  target: ReviewStatusTarget,
) {
  return Effect.gen(function* () {
    const required = (yield* store.requirements(issue.projectId))[target.kind];
    const evidence: ReviewEvidence =
      target.documentId !== null
        ? {
            target: "document",
            documentId: target.documentId,
            documentRevision: target.documentRevision,
          }
        : { target: "external", subject: target.subject, revision: target.revision };
    const rows = yield* store.approvedReviews(issue.id, target.kind, evidence);
    const used = new Set<string>();
    const status = required.map((requirement) => {
      const review = rows.find((row) => !used.has(row.id) && matches(requirement, row));
      if (review) used.add(review.id);
      return {
        ...requirement,
        status: review ? ("met" as const) : ("missing" as const),
        reviewId: review?.id ?? null,
      };
    });
    return {
      ...target,
      requirements: status,
      allMet: status.every(({ status }) => status === "met"),
    };
  });
}

export function getRequirementsWith(store: ModelReviewReads, member: Member, reference: string) {
  return Effect.gen(function* () {
    const { project } = yield* readProjectWith(store, member, reference);
    return {
      project: project.key,
      version: project.version,
      kinds: yield* store.requirements(project.id),
    };
  });
}

/** Moves the project to its next version, for its lead or an administrator. */
function nextVersionWith(
  store: ProjectReviewStore,
  member: Member,
  reference: string,
  expected: number,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues();
    const { project, actor } = yield* readProjectForWriteWith(store, member, reference);
    if (actor.role !== "admin" && actor.id !== project.leadId)
      return yield* Effect.fail(
        problem(403, "Review requirements can be set by the project lead or an administrator."),
      );
    if (project.archivedAt || expected !== project.version)
      return yield* Effect.fail(
        problem(409, "The project is archived or its version is stale.", project.version),
      );
    const version = project.version + 1;
    if (!(yield* store.advanceProjectVersion(project.id, expected, version)))
      return yield* Effect.fail(problem(409, "The project version is stale."));
    return { id: project.id, project: project.key, version };
  });
}

export function setRequirementsWith(
  store: ProjectReviewStore,
  member: Member,
  reference: string,
  input: { readonly version: number; readonly kinds: typeof ReviewRequirementsInput.Type },
) {
  return Effect.gen(function* () {
    const { id, ...saved } = yield* nextVersionWith(store, member, reference, input.version);
    const kinds = yield* store.writeRequirements(id, saved.version, input.kinds);
    return { ...saved, kinds };
  });
}

export function getCodeReviewsWith(store: ModelReviewReads, member: Member, reference: string) {
  return Effect.gen(function* () {
    const { project } = yield* readProjectWith(store, member, reference);
    return {
      project: project.key,
      version: project.version,
      reviews: yield* store.codeReviews(project.id),
    };
  });
}

export function setCodeReviewsWith(
  store: ProjectReviewStore,
  member: Member,
  reference: string,
  input: { readonly version: number; readonly reviews: readonly CodeReview[] },
) {
  return Effect.gen(function* () {
    const { id, ...saved } = yield* nextVersionWith(store, member, reference, input.version);
    yield* store.writeCodeReviews(id, saved.version, input.reviews);
    return { ...saved, reviews: input.reviews };
  });
}

export const reviewKey = ({ row }: ReviewWithAuthor) =>
  `${String(Number.MAX_SAFE_INTEGER - row.createdAt.valueOf()).padStart(16, "0")}:${row.id}`;

export function listReviewsWith(
  store: Pick<ModelReviewReads, "documents" | "reviews">,
  member: Pick<Member, "organisationId">,
  reference: string,
  query: ReviewListQuery,
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store.documents, reference);
    const document = query.document
      ? (yield* requireDocument(store.documents, query.document)).doc
      : null;
    if (document && document.issueId !== issue.id)
      return yield* Effect.fail(problem(404, "Document not found for this issue."));
    if (query.documentRevision !== undefined && !document)
      return yield* Effect.fail(problem(400, "Supply a document for its revision."));
    const rows = yield* store.reviews(issue.id, {
      kind: query.kind,
      revision: query.revision,
      documentId: document?.id,
      documentRevision: query.documentRevision,
    });
    const result = yield* page(
      rows.sort(byKey(reviewKey)),
      {
        org: member.organisationId,
        issue: issue.id,
        kind: query.kind,
        revision: query.revision,
        document: document?.id,
        documentRevision: query.documentRevision,
      },
      reviewKey,
      query.limit,
      query.cursor,
    );
    return {
      ...result,
      items: result.items.map(({ row, author }) => reviewDto(row, author)),
    };
  });
}

export function recordReviewWith(
  store: IssueReviewStore,
  member: Member,
  reference: string,
  input: ReviewRecord,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues();
    const issue = yield* requireIssue(store.documents, reference);
    const { project } = yield* readIssueProjectForWriteWith(store, member, issue);
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the issue and project before recording reviews."),
      );
    const { document, documentRevision: number, ...fields } = input;
    const doc = document ? (yield* requireDocument(store.documents, document)).doc : null;
    if (doc && doc.issueId !== issue.id)
      return yield* Effect.fail(problem(404, "Document not found for this issue."));
    if (
      (!doc && number !== undefined) ||
      (doc && (fields.revision || fields.subject || (fields.kind && fields.kind !== doc.type)))
    )
      return yield* Effect.fail(
        problem(400, "Use either a document revision or an external review subject and revision."),
      );
    if (!doc && Boolean(fields.subject) !== Boolean(fields.revision))
      return yield* Effect.fail(problem(400, "Provide both external review subject and revision."));
    if (doc?.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the document before recording reviews."));
    const revision = doc ? (number ?? doc.currentRevision) : null;
    if (doc && revision !== null) yield* requireRevision(store.documents, doc.id, revision);
    const row = yield* store.insertReview({
      ...fields,
      kind: doc?.type ?? fields.kind ?? "general",
      organisationId: member.organisationId,
      issueId: issue.id,
      documentId: doc?.id,
      documentRevision: revision,
      recordedById: member.id,
    });
    if (!row) return yield* Effect.fail(problem(500, "The review could not be recorded."));
    yield* store.touchIssue(issue.id);
    yield* store.recordActivity(
      issueActivityInput(member, issue.id, "review.recorded", {
        reviewId: row.id,
        verdict: row.verdict,
      }),
    );
    return reviewDto(row, member);
  });
}

export function issueReviewStatusWith(
  store: Pick<ModelReviewReads, "documents" | "requirements" | "approvedReviews">,
  reference: string,
  query: IssueReviewStatusQuery,
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store.documents, reference);
    return yield* reviewStatusWith(store, issue, {
      ...query,
      documentId: null,
      documentRevision: null,
    });
  });
}

export function documentReviewStatusWith(
  store: Pick<ModelReviewReads, "documents" | "requirements" | "approvedReviews">,
  reference: string,
  requested?: number,
) {
  return Effect.gen(function* () {
    const { doc } = yield* requireDocument(store.documents, reference);
    const issue = yield* requireIssue(store.documents, doc.issueId);
    const revision = requested ?? doc.currentRevision;
    if (requested !== undefined) yield* requireRevision(store.documents, doc.id, revision);
    return yield* reviewStatusWith(store, issue, {
      kind: doc.type,
      revision: String(revision),
      subject: null,
      documentId: doc.id,
      documentRevision: revision,
    });
  });
}
