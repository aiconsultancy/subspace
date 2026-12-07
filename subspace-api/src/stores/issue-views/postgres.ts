import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  currentScopedActor,
  readableProjectIds,
  scopedInitiativePolicy,
  usersInInitiativeScope,
} from "../../initiative-policy";
import type { Member } from "../../identity";
import { lockIssues } from "../../issues";
import { cycles, issueViews, labels, milestones, projects, states, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { IssueViewEdits, IssueViewReads, IssueViewStore, ReferenceFilter } from "./contract";
import { entriesWhere, ownerJoin, referenceScope } from "./query";

const scope = (organisationId: string, id: string) =>
  and(eq(issueViews.organisationId, organisationId), eq(issueViews.id, id));

function references(
  db: EffectPgDatabase,
  member: Member,
  policy: InitiativePolicy | null,
  filter: ReferenceFilter,
  ids: string[],
  projectId?: string,
) {
  const organisationId = member.organisationId;
  const referenceWindow = {
    organisationId,
    ids,
    visible: policy ? readableProjectIds(member, policy) : undefined,
  };
  switch (filter) {
    case "stateIds":
      return db
        .select({ id: states.id, label: states.name })
        .from(states)
        .where(referenceScope(states, referenceWindow, states.projectId, projectId));
    case "creators":
    case "assignees":
      return Effect.gen(function* () {
        const people = yield* db
          .select()
          .from(users)
          .where(and(eq(users.organisationId, organisationId), inArray(users.id, ids)));
        const directProjects = [...(policy?.projectGrants.keys() ?? [])];
        const targets =
          projectId || directProjects.length > 0
            ? yield* db
                .select({ id: projects.id, initiativeId: projects.initiativeId })
                .from(projects)
                .where(
                  and(
                    eq(projects.organisationId, organisationId),
                    projectId ? eq(projects.id, projectId) : inArray(projects.id, directProjects),
                    referenceWindow.visible
                      ? inArray(projects.id, referenceWindow.visible)
                      : undefined,
                  ),
                )
            : [];
        const allowed = policy
          ? yield* usersInInitiativeScope(
              db,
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
          hidden: sql<boolean>`${labels.state} = 'archived'`,
        })
        .from(labels)
        .where(referenceScope(labels, referenceWindow));
    case "projects":
      return db
        .select({
          id: projects.id,
          label: projects.name,
          hidden: sql<boolean>`${projects.archivedAt} is not null`,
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

export function issueViewReadsPostgres(db: EffectPgDatabase): IssueViewReads {
  return {
    scope: (member) => scopedInitiativePolicy(db, member),
    entries: (member, policy, id) =>
      db
        .select({ row: issueViews, owner: users })
        .from(issueViews)
        .innerJoin(users, ownerJoin(issueViews, users, member.organisationId))
        .where(
          entriesWhere(
            issueViews,
            member,
            id,
            policy
              ? or(
                  sql`${issueViews.definition}->>'projectId' is null`,
                  sql`${issueViews.definition}->>'projectId' in (select id::text from ${readableProjectIds(member, policy)} visible)`,
                )
              : undefined,
          ),
        )
        .pipe(
          Effect.map((rows) =>
            rows.map(({ row, owner }) => ({
              row,
              owner: { id: owner.id, displayName: owner.displayName },
            })),
          ),
        ),
    references: (member, policy, filter, ids, projectId) =>
      references(db, member, policy, filter, ids, projectId),
  };
}

function edits(tx: EffectPgDatabase): IssueViewEdits {
  return {
    ...issueViewReadsPostgres(tx),
    // A write re-reads the actor under the organisation lock, so a revoked administrator loses the scope.
    scope: (member) =>
      currentScopedActor(tx, member).pipe(
        Effect.flatMap((actor) => scopedInitiativePolicy(tx, actor)),
      ),
    ownedCount: (organisationId, ownerId, limit) =>
      tx
        .select({ id: issueViews.id })
        .from(issueViews)
        .where(and(eq(issueViews.organisationId, organisationId), eq(issueViews.ownerId, ownerId)))
        .limit(limit)
        .pipe(Effect.map((rows) => rows.length)),
    nameTaken: (organisationId, ownerId, name, except) =>
      tx
        .select({ id: issueViews.id })
        .from(issueViews)
        .where(
          and(
            eq(issueViews.organisationId, organisationId),
            eq(issueViews.ownerId, ownerId),
            sql`lower(${issueViews.name}) = lower(${name})`,
            except ? sql`${issueViews.id} <> ${except}` : undefined,
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    insert: (organisationId, ownerId, fields) =>
      tx
        .insert(issueViews)
        .values({ ...fields, organisationId, ownerId })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    update: (organisationId, id, changes) =>
      tx
        .update(issueViews)
        .set({ ...changes, updatedAt: sql`now()` })
        .where(scope(organisationId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, id) =>
      tx.delete(issueViews).where(scope(organisationId, id)).pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditPostgres(tx, member, fields),
  };
}

export function issueViewStorePostgres(db: EffectPgDatabase): IssueViewStore {
  return {
    ...issueViewReadsPostgres(db),
    transaction: (work, organisationId) =>
      db.transaction((tx) => Effect.andThen(lockIssues(tx, { organisationId }), work(edits(tx)))),
  };
}
