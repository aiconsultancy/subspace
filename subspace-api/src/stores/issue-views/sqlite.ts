import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { sqliteComparisonKey } from "../../db/sqlite-lowercase";
import {
  cycles,
  epochMilliseconds,
  issueViews as views,
  labels,
  milestones,
  projects,
  states,
  users,
} from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { recordAuditSqlite } from "../audit/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { IssueViewEdits, IssueViewReads, IssueViewStore, ReferenceFilter } from "./contract";
import { entriesWhere, ownerJoin, referenceScope } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
const lower = (id: string) => id.toLowerCase();
const fields = {
  id: views.id,
  organisationId: views.organisationId,
  ownerId: views.ownerId,
  name: views.name,
  visibility: views.visibility,
  definition: views.definition,
  version: views.version,
  createdAt: views.createdAt,
  updatedAt: views.updatedAt,
};
const scope = (organisationId: string, id: string) =>
  and(eq(views.organisationId, organisationId), eq(views.id, lower(id)));

function references(
  db: Pick<SqliteDatabase, "select">,
  member: Member,
  policy: InitiativePolicy | null,
  filter: ReferenceFilter,
  ids: string[],
  projectId?: string,
) {
  const organisationId = member.organisationId;
  const keys = ids.map(lower);
  const referenceWindow = {
    organisationId,
    ids: keys,
    visible: policy ? readableProjectIdsSqlite(member, policy) : undefined,
  };
  switch (filter) {
    case "stateIds":
      return db
        .select({ id: states.id, label: states.name })
        .from(states)
        .where(
          referenceScope(
            states,
            referenceWindow,
            states.projectId,
            projectId ? lower(projectId) : undefined,
          ),
        );
    case "creators":
    case "assignees":
      return Effect.gen(function* () {
        const people = yield* db
          .select()
          .from(users)
          .where(and(eq(users.organisationId, organisationId), inArray(users.id, keys)));
        const directProjects = [...(policy?.projectGrants.keys() ?? [])];
        const targets =
          projectId || directProjects.length > 0
            ? yield* db
                .select({ id: projects.id, initiativeId: projects.initiativeId })
                .from(projects)
                .where(
                  and(
                    eq(projects.organisationId, organisationId),
                    projectId
                      ? eq(projects.id, lower(projectId))
                      : inArray(projects.id, directProjects),
                    referenceWindow.visible
                      ? inArray(projects.id, referenceWindow.visible)
                      : undefined,
                  ),
                )
            : [];
        const allowed = policy
          ? yield* sqliteInitiativeAuthorisation(db).usersInScope(
              organisationId,
              policy.rows,
              people,
              new Set(projectId ? [] : policy.grants.keys()),
              false,
              false,
              targets,
            )
          : null;
        return people
          .filter(({ id }) => !allowed || allowed.has(id) || id === member.id)
          .map(({ id, displayName, active }) => ({
            id,
            label: displayName,
            formerMember: !active,
          }));
      });
    case "labelIds":
      return db
        .select({
          id: labels.id,
          label: labels.name,
          hidden: sql<boolean>`${labels.state} = 'archived'`.mapWith(Boolean),
        })
        .from(labels)
        .where(referenceScope(labels, referenceWindow));
    case "projects":
      return db
        .select({
          id: projects.id,
          label: projects.name,
          hidden: sql<boolean>`${projects.archivedAt} is not null`.mapWith(Boolean),
        })
        .from(projects)
        .where(referenceScope(projects, referenceWindow, projects.id));
    case "milestones":
      return db
        .select({ id: milestones.id, label: milestones.name })
        .from(milestones)
        .where(referenceScope(milestones, referenceWindow, milestones.projectId));
    case "cycles":
      return db
        .select({ id: cycles.id, label: sql<string>`'Cycle ' || ${cycles.number}` })
        .from(cycles)
        .where(referenceScope(cycles, referenceWindow, cycles.projectId));
  }
}

export function issueViewReadsSqlite(db: Pick<SqliteDatabase, "select">): IssueViewReads {
  return {
    scope: (member) => sqliteInitiativeAuthorisation(db).scoped(member),
    entries: (member, policy, id) =>
      db
        .select({
          row: fields,
          owner: { id: users.id, displayName: users.displayName },
        })
        .from(views)
        .innerJoin(users, ownerJoin(views, users, member.organisationId))
        .where(
          entriesWhere(
            views,
            member,
            id ? lower(id) : undefined,
            policy
              ? or(
                  sql`json_extract(${views.definition}, '$.projectId') is null`,
                  sql`json_extract(${views.definition}, '$.projectId') in ${readableProjectIdsSqlite(member, policy)}`,
                )
              : undefined,
          ),
        ),
    references: (member, policy, filter, ids, projectId) =>
      references(db, member, policy, filter, ids, projectId),
  };
}

function edits(tx: SqliteTransaction): IssueViewEdits {
  return {
    ...issueViewReadsSqlite(tx),
    // A write re-reads the actor inside its transaction, so a revoked administrator loses the scope.
    scope: (member) =>
      sqliteInitiativeAuthorisation(tx)
        .currentScopedActor(member)
        .pipe(Effect.flatMap((actor) => sqliteInitiativeAuthorisation(tx).scoped(actor))),
    ownedCount: (organisationId, ownerId, limit) =>
      tx
        .select({ id: views.id })
        .from(views)
        .where(and(eq(views.organisationId, organisationId), eq(views.ownerId, ownerId)))
        .limit(limit)
        .pipe(Effect.map((rows) => rows.length)),
    nameTaken: (organisationId, ownerId, name, except) =>
      tx
        .select({ id: views.id })
        .from(views)
        .where(
          and(
            eq(views.organisationId, organisationId),
            eq(views.ownerId, ownerId),
            eq(views.nameKey, sqliteComparisonKey(name)),
            except ? ne(views.id, lower(except)) : undefined,
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    insert: (organisationId, ownerId, input) =>
      tx
        .insert(views)
        .values({
          ...input,
          nameKey: sqliteComparisonKey(input.name),
          organisationId,
          ownerId,
        })
        .returning(fields)
        .pipe(Effect.map(([row]) => row)),
    update: (organisationId, id, changes) =>
      tx
        .update(views)
        .set({
          ...changes,
          nameKey: changes.name === undefined ? undefined : sqliteComparisonKey(changes.name),
          updatedAt: epochMilliseconds,
        })
        .where(scope(organisationId, id))
        .returning(fields)
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, id) =>
      tx.delete(views).where(scope(organisationId, id)).pipe(Effect.asVoid),
    audit: (member, audit) => recordAuditSqlite(tx, member, audit),
  };
}

export function issueViewStoreSqlite(db: SqliteDatabase): IssueViewStore {
  return {
    ...issueViewReadsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(edits(tx))),
  };
}
