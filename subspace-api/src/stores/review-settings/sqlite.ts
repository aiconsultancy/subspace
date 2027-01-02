import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { projectDocumentTypes, projectReviewRequirements } from "../../db/sqlite-schema";
import { validateHumanApprovalTypesWith } from "../../document-approval-policy";
import type { Member } from "../../identity";
import {
  codeReviewsAudit,
  emptyReviewRequirements,
  type ReviewRequirementsInput,
  writeReviewRequirementsWith,
} from "../../model-review-policy";
import type { CodeReview } from "../../schema";
import { recordAuditSqlite } from "../audit/sqlite";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type Reader = Pick<SqliteDatabase, "select">;

export function validateHumanApprovalTypesSqlite(
  db: Reader,
  member: Member,
  input: readonly string[],
  previous?: readonly string[],
) {
  return validateHumanApprovalTypesWith(
    (ids) =>
      db
        .select({ id: projectDocumentTypes.id })
        .from(projectDocumentTypes)
        .where(
          and(
            eq(projectDocumentTypes.organisationId, member.organisationId),
            eq(projectDocumentTypes.isActive, true),
            inArray(projectDocumentTypes.id, ids),
          ),
        ),
    input,
    previous,
  );
}

export function readReviewRequirementsSqlite(
  db: Reader,
  organisationId: string,
  projectId: string,
) {
  return Effect.map(
    db
      .select({ kinds: projectReviewRequirements.kinds })
      .from(projectReviewRequirements)
      .where(
        and(
          eq(projectReviewRequirements.organisationId, organisationId),
          eq(projectReviewRequirements.projectId, projectId.toLowerCase()),
        ),
      ),
    ([row]) => row?.kinds ?? emptyReviewRequirements(),
  );
}

export function writeReviewRequirementsSqlite(
  tx: SqliteTransaction,
  member: Member,
  projectId: string,
  version: number,
  input: typeof ReviewRequirementsInput.Type,
) {
  const id = projectId.toLowerCase();
  return writeReviewRequirementsWith(
    (kinds) =>
      tx
        .insert(projectReviewRequirements)
        .values({ organisationId: member.organisationId, projectId: id, kinds })
        .onConflictDoUpdate({
          target: [projectReviewRequirements.organisationId, projectReviewRequirements.projectId],
          set: { kinds },
        }),
    (fields) => recordAuditSqlite(tx, member, fields),
    id,
    version,
    input,
  );
}

export function readCodeReviewsSqlite(db: Reader, organisationId: string, projectId: string) {
  return Effect.map(
    db
      .select({ codeReviews: projectReviewRequirements.codeReviews })
      .from(projectReviewRequirements)
      .where(
        and(
          eq(projectReviewRequirements.organisationId, organisationId),
          eq(projectReviewRequirements.projectId, projectId.toLowerCase()),
        ),
      ),
    ([row]) => row?.codeReviews ?? [],
  );
}

export function writeCodeReviewsSqlite(
  tx: SqliteTransaction,
  member: Member,
  projectId: string,
  version: number,
  codeReviews: readonly CodeReview[],
) {
  const id = projectId.toLowerCase();
  return Effect.andThen(
    tx
      .insert(projectReviewRequirements)
      .values({
        organisationId: member.organisationId,
        projectId: id,
        kinds: emptyReviewRequirements(),
        codeReviews,
      })
      .onConflictDoUpdate({
        target: [projectReviewRequirements.organisationId, projectReviewRequirements.projectId],
        set: { codeReviews },
      }),
    recordAuditSqlite(tx, member, codeReviewsAudit(id, version)),
  );
}
