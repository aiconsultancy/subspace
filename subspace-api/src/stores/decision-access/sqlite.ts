import { sqliteRows } from "../fleet-reads/queries";
import { isAdministrator } from "../../identity";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { approvalCandidateReadsSqlite } from "../approval-approvers/sqlite";
import { approvalCandidatesWith } from "../approval-approvers/policy";
import type { SqliteDatabase } from "../../db/sqlite";
import { documents, issueDocuments, issues, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import { readableIssueExistsSqlite, readableProjectIdsSqlite } from "../initiative-access/sqlite";
import {
  type AnswerTarget,
  type ApprovalAnswer,
  type ApprovalTargetRef,
  approvalTargetQueries,
} from "./query";
import { hasDesignApprovalEvidenceWith } from "../human-approvals/policy";
import type { ApprovalDocument, ApprovalReads } from "./policy";

const target = approvalTargetQueries({ documents, issueDocuments, issues });

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
function stored<T extends ApprovalTargetRef>(ref: T): T {
  return { ...ref, documentId: ref.documentId.toLowerCase(), issueId: ref.issueId.toLowerCase() };
}

const targetKey = (ref: ApprovalTargetRef) =>
  `${ref.documentId.toLowerCase()}:${ref.issueId.toLowerCase()}`;

export type CachedApprovalReads = ApprovalReads & {
  readonly answerTargets: (
    policy: InitiativePolicy | null,
    requests: readonly AnswerTarget[],
  ) => Effect.Effect<ReadonlyMap<string, ApprovalAnswer>, EffectDrizzleQueryError>;
  readonly preloadMembers: (ids: readonly string[]) => Effect.Effect<void, unknown>;
  readonly preloadDocumentTypes: (
    refs: readonly ApprovalTargetRef[],
  ) => Effect.Effect<void, unknown>;
  readonly preloadPlacements: (initiativeIds: readonly string[]) => Effect.Effect<void, unknown>;
};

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
  const canReadTargetCache = new WeakMap<InitiativePolicy, Map<string, boolean>>();
  const candidateCache = new Map<string, boolean>();
  return {
    answerTargets: (policy, requests) =>
      target.answerTargets(
        sqliteRows(db),
        "sqlite",
        org,
        requests,
        !policy || isAdministrator(member)
          ? undefined
          : target.visible(
              readableProjectIdsSqlite(member, policy),
              readableIssueExistsSqlite(member, policy, documents.homeIssueId),
            ),
      ),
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
    currentDocument: (projectId, { target: ref, field }) =>
      db
        .select({ reference: target.reference, ...target.type })
        .from(documents)
        .innerJoin(issueDocuments, target.metadataJoin)
        .innerJoin(issues, target.issueJoin)
        .where(target.current(org, projectId, stored(ref), field))
        .pipe(Effect.map(([row]) => row)),
    canReadTarget: (policy, ref) => {
      const key = targetKey(ref);
      let policyCache = canReadTargetCache.get(policy);
      if (policyCache?.has(key)) return Effect.succeed(policyCache.get(key)!);
      return db
        .select({ id: documents.id })
        .from(documents)
        .innerJoin(issueDocuments, target.metadataJoin)
        .where(
          and(
            target.scope(org, stored(ref)),
            target.visible(
              readableProjectIdsSqlite(member, policy),
              readableIssueExistsSqlite(member, policy, documents.homeIssueId),
            ),
          ),
        )
        .pipe(
          Effect.map(([row]) => {
            const readable = Boolean(row);
            if (!policyCache) {
              policyCache = new Map();
              canReadTargetCache.set(policy, policyCache);
            }
            policyCache.set(key, readable);
            return readable;
          }),
        );
    },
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
