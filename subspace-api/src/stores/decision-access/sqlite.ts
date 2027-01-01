import { sqliteRows } from "../fleet-reads/queries";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { approvalCandidateReadsSqlite } from "../approval-approvers/sqlite";
import { approvalCandidatesWith } from "../approval-approvers/policy";
import type { SqliteDatabase } from "../../db/sqlite";
import { documents, issueDocuments, issues, projects, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { hasDesignApprovalEvidenceWith } from "../human-approvals/policy";
import type { ApprovalDocument } from "./policy";
import {
  approvalTargetQueries,
  targetKey,
  type ApprovalTargetRef,
  type CachedApprovalReads,
} from "./query";

const target = approvalTargetQueries({ documents, issueDocuments, issues, projects });

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
function stored<T extends ApprovalTargetRef>(ref: T): T {
  return { ...ref, documentId: ref.documentId.toLowerCase(), issueId: ref.issueId.toLowerCase() };
}

export function decisionApprovalReadsSqlite(
  db: Pick<SqliteDatabase, "all" | "select">,
  member: Member,
): CachedApprovalReads {
  const org = member.organisationId;
  const candidateReads = approvalCandidateReadsSqlite(db, member);
  const memberCache = new Map<string, Member | undefined>();
  const documentTypeCache = new Map<
    string,
    Pick<ApprovalDocument, "type" | "documentTypeId"> | undefined
  >();
  const candidateCache = new Map<string, boolean>();
  return {
    ...target.reads(sqliteRows(db), "sqlite", member),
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
      const uniqueRefs = [
        ...new Map(refs.map((ref) => [targetKey(ref), stored(ref)])).values(),
      ].filter((ref) => !documentTypeCache.has(targetKey(ref)));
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
      hasDesignApprovalEvidenceWith(humanApprovalReadsSqlite(db, member), stored(ref), lock),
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
        .where(target.scope(org, stored(ref)))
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
        .where(and(eq(users.organisationId, org), eq(users.id, key)))
        .pipe(
          Effect.map(([row]) => {
            memberCache.set(key, row);
            return row;
          }),
        );
    },
  };
}
