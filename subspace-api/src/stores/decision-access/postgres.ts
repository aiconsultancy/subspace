import { postgresRows } from "../fleet-reads/queries";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { approvalCandidateReadsPostgres } from "../approval-approvers/postgres";
import { approvalCandidatesWith } from "../approval-approvers/policy";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import { documents, issueDocuments, issues, projects, users } from "../../schema";
import { hasDesignApprovalEvidenceWith } from "../human-approvals/policy";
import type { ApprovalDocument } from "./policy";
import { approvalTargetQueries, targetKey, type CachedApprovalReads } from "./query";

const target = approvalTargetQueries({ documents, issueDocuments, issues, projects });

export function decisionApprovalReadsPostgres(
  db: (typeof Database)["Service"],
  member: Member,
): CachedApprovalReads {
  const org = member.organisationId;
  const candidateReads = approvalCandidateReadsPostgres(db, member);
  const memberCache = new Map<string, Member | undefined>();
  const documentTypeCache = new Map<
    string,
    Pick<ApprovalDocument, "type" | "documentTypeId"> | undefined
  >();
  const candidateCache = new Map<string, boolean>();
  return {
    ...target.reads(postgresRows(db), "postgres", member),
    preloadPlacements: (initiativeIds) => candidateReads.preloadPlacements(initiativeIds),
    preloadMembers: (ids) => {
      const missing = [...new Set(ids.map((id) => id.toLowerCase()))].filter(
        (id) => !memberCache.has(id),
      );
      if (!missing.length) return Effect.void;
      return db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, org), inArray(users.id, missing)))
        .pipe(
          Effect.map((rows) => {
            const found = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
            for (const id of missing) memberCache.set(id, found.get(id));
          }),
        );
    },
    preloadDocumentTypes: (refs) => {
      const uniqueRefs = [...new Map(refs.map((ref) => [targetKey(ref), ref])).values()].filter(
        (ref) => !documentTypeCache.has(targetKey(ref)),
      );
      if (!uniqueRefs.length) return Effect.void;
      const docIds = [...new Set(uniqueRefs.map((ref) => ref.documentId))];
      return db
        .select({
          id: documents.id,
          issueId: target.issueId,
          ...target.type,
        })
        .from(documents)
        .innerJoin(issueDocuments, target.metadataJoin)
        .where(and(eq(documents.organisationId, org), inArray(documents.id, docIds)))
        .pipe(
          Effect.map((rows) => {
            const found = new Map(
              rows.map((row) => [
                `${row.id.toLowerCase()}:${row.issueId.toLowerCase()}`,
                { type: row.type, documentTypeId: row.documentTypeId },
              ]),
            );
            for (const ref of uniqueRefs) {
              const key = targetKey(ref);
              documentTypeCache.set(key, found.get(key));
            }
          }),
        );
    },
    hasDesignEvidence: (ref, lock) =>
      hasDesignApprovalEvidenceWith(humanApprovalStorePostgres(db, member), ref, lock),
    isCandidate: (initiativeId, userId, projectId) => {
      const key = `${initiativeId?.toLowerCase() ?? ""}:${userId.toLowerCase()}:${projectId.toLowerCase()}`;
      if (candidateCache.has(key)) return Effect.succeed(candidateCache.get(key)!);
      return approvalCandidatesWith(candidateReads, initiativeId, userId, projectId).pipe(
        Effect.map((people) => {
          const ok = people.length > 0;
          candidateCache.set(key, ok);
          return ok;
        }),
      );
    },
    documentType: (ref) => {
      const key = targetKey(ref);
      if (documentTypeCache.has(key)) return Effect.succeed(documentTypeCache.get(key));
      return db
        .select(target.type)
        .from(documents)
        .innerJoin(issueDocuments, target.metadataJoin)
        .where(target.scope(org, ref))
        .pipe(
          Effect.map(([row]) => {
            documentTypeCache.set(key, row);
            return row;
          }),
        );
    },
    member: (id) => {
      const key = id.toLowerCase();
      if (memberCache.has(key)) return Effect.succeed(memberCache.get(key));
      return db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, org), eq(users.id, id)))
        .pipe(
          Effect.map(([row]) => {
            memberCache.set(key, row);
            return row;
          }),
        );
    },
  };
}
