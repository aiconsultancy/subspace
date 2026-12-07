import { Effect, Schema } from "effect";
import type { Database } from "./db";
import { onBackend } from "./db/selected";
import { type SqliteDatabase, sqliteReadSnapshot } from "./db/sqlite";
import type { Member } from "./identity";
import { problem } from "./problems";
import { readProjectForWrite, readProjectForWriteSqlite } from "./projects";
import {
  activeApprovalUserPostgres,
  approvalCandidatesPostgres,
  validateApprovalApproversPostgres,
} from "./stores/approval-approvers/postgres";
import type { InitiativePolicy } from "./stores/initiative-access/policy";
import { approvalCandidatesSqlite } from "./stores/approval-approvers/sqlite";
import { Line, Uuid } from "./validation";

export {
  activeApprovalUserSqlite,
  approvalCandidatesSqlite,
  validateApprovalApproversSqlite,
} from "./stores/approval-approvers/sqlite";

type Db = (typeof Database)["Service"];
export const ApprovalCandidates = Schema.Struct({
  items: Schema.Array(Schema.Struct({ userId: Uuid, displayName: Line(200) })),
});

export function activeApprovalUser(db: Db, member: Member, id: string) {
  return activeApprovalUserPostgres(db, member, id);
}

export function approvalCandidates(
  db: Db,
  member: Member,
  initiativeId: string | null,
  onlyUserId?: string,
  projectId?: string,
) {
  return approvalCandidatesPostgres(db, member, initiativeId, onlyUserId, projectId);
}

export function validateApprovalApprovers(
  db: Db,
  member: Member,
  initiativeId: string | null,
  input: Readonly<Record<string, string>>,
  enabled: ReadonlySet<string>,
  projectId?: string,
) {
  return validateApprovalApproversPostgres(db, member, initiativeId, input, enabled, projectId);
}

function requireApprovalLead(
  actor: Member,
  project: { readonly leadId: string; readonly initiativeId: string | null },
  policy: InitiativePolicy | null,
) {
  const seesInitiative =
    !policy || (project.initiativeId && policy.grants.has(project.initiativeId));
  return actor.agentRank ||
    (actor.role !== "admin" && (actor.id !== project.leadId || !seesInitiative))
    ? Effect.fail(
        problem(403, "The human project lead or an organisation admin can list approvers."),
      )
    : Effect.void;
}

function listApprovalCandidatesPostgres(db: Db, member: Member, reference: string) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const { project, actor, policy } = yield* readProjectForWrite(tx, member, reference);
        yield* requireApprovalLead(actor, project, policy);
        return yield* approvalCandidatesPostgres(
          tx,
          actor,
          project.initiativeId,
          undefined,
          project.id,
        );
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function listApprovalCandidatesSqlite(db: SqliteDatabase, member: Member, reference: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const { project, actor, policy } = yield* readProjectForWriteSqlite(tx, member, reference);
        yield* requireApprovalLead(actor, project, policy);
        return yield* approvalCandidatesSqlite(
          tx,
          actor,
          project.initiativeId,
          undefined,
          project.id,
        );
      }),
    ),
  );
}

/** The project's human approver candidates on the selected backend, for its lead or an administrator. */
export function listApprovalCandidates(member: Member, reference: string) {
  return onBackend({
    postgres: (db) => listApprovalCandidatesPostgres(db, member, reference),
    sqlite: ({ db }) => listApprovalCandidatesSqlite(db, member, reference),
  }).pipe(Effect.map((items) => ({ items })));
}
