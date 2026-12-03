import { and, eq, isNull } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { ReviewKindValue } from "../document-reads/contract";
import type { ReviewEvidence, ReviewFilter } from "./contract";

export function reviewQueries(
  { issueReviews: reviews, users }: Pick<typeof postgres | typeof sqlite, "issueReviews" | "users">,
  organisationId: string,
) {
  const scope = (issueId: string) =>
    and(eq(reviews.organisationId, organisationId), eq(reviews.issueId, issueId.toLowerCase()));
  const evidence = (target: ReviewEvidence) =>
    target.target === "document"
      ? and(
          eq(reviews.documentId, target.documentId.toLowerCase()),
          eq(reviews.documentRevision, target.documentRevision),
        )
      : and(
          isNull(reviews.documentId),
          eq(reviews.subject, target.subject),
          eq(reviews.revision, target.revision),
        );
  return {
    authorJoin: and(eq(users.organisationId, organisationId), eq(users.id, reviews.recordedById)),
    filter: (issueId: string, filter: ReviewFilter) =>
      and(
        scope(issueId),
        filter.kind ? eq(reviews.kind, filter.kind) : undefined,
        filter.revision ? eq(reviews.revision, filter.revision) : undefined,
        filter.documentId ? eq(reviews.documentId, filter.documentId.toLowerCase()) : undefined,
        filter.documentRevision === undefined
          ? undefined
          : eq(reviews.documentRevision, filter.documentRevision),
      ),
    approved: (issueId: string, kind: ReviewKindValue, target: ReviewEvidence) =>
      and(
        scope(issueId),
        eq(reviews.kind, kind),
        eq(reviews.verdict, "approved"),
        evidence(target),
      ),
  };
}
