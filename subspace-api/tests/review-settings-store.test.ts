import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
import {
  readReviewRequirements,
  type ReviewRequirementsInput,
  type StoredReviewRequirements,
  writeReviewRequirements,
} from "../src/model-review-policy";
import * as postgres from "../src/schema";
import type { AuditRow } from "../src/stores/audit/contract";
import {
  readReviewRequirementsSqlite,
  writeReviewRequirementsSqlite,
} from "../src/stores/review-settings/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  const organisationId = crypto.randomUUID();
  const id = crypto.randomUUID();
  return {
    org: { id: organisationId, externalId: organisationId, provider: "dev" as const },
    owner: { id, organisationId, subject: "lead", displayName: "Lead" },
    project: {
      id: crypto.randomUUID(),
      organisationId,
      key: "PRJ",
      name: "Example project",
      leadId: id,
      createdByUserId: id,
      defaultStateId: crypto.randomUUID(),
    },
  };
}

const empty = { spec: [], requirements: [], design: [], general: [] };
const spec = { spec: [{ model: "Example Reviewer" }] };
const design = { design: [{ model: "Another Reviewer", reasoning: "medium" as const }] };
const afterReplace = { ...empty, ...design };
const rolledBack = "rolled back";
const maybeRollback = <A, E>(write: Effect.Effect<A, E>, abort: boolean) =>
  abort ? Effect.andThen(write, Effect.fail(rolledBack)) : write;

function verify(
  ownerId: string,
  projectId: string,
  read: Effect.Effect<StoredReviewRequirements, unknown>,
  write: (
    version: number,
    input: typeof ReviewRequirementsInput.Type,
    abort?: boolean,
  ) => Effect.Effect<unknown, unknown>,
  readAudit: Effect.Effect<
    Pick<AuditRow, "changes" | "action" | "actorId" | "entityId">[],
    unknown
  >,
) {
  return Effect.gen(function* () {
    expect(yield* read).toEqual(empty);
    yield* write(1, spec);
    expect(yield* read).toEqual({
      ...empty,
      spec: [{ model: "Example Reviewer", reasoning: null }],
    });
    yield* write(2, design);
    expect(yield* read).toEqual(afterReplace);
    expect(yield* Effect.flip(write(3, {}, true))).toBe(rolledBack);
    expect(yield* read).toEqual(afterReplace);
    const audit = yield* readAudit;
    expect(audit).toHaveLength(2);
    for (const version of [1, 2]) {
      expect(audit.find(({ changes }) => changes.version === version)).toMatchObject({
        action: "projectReviewRequirementsUpdated",
        actorId: ownerId,
        entityId: projectId,
        changes: { version },
      });
    }
  });
}

test("SQLite replaces review requirements and rolls back settings and audit together", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const { org, owner, project } = fixture();
      yield* db.insert(sqlite.organisations).values(org);
      const [member] = yield* db.insert(sqlite.users).values(owner).returning();
      yield* db.insert(sqlite.projects).values(project);
      yield* verify(
        owner.id,
        project.id,
        readReviewRequirementsSqlite(db, org.id, project.id),
        (version, input, abort = false) =>
          db.transaction((tx) =>
            maybeRollback(
              writeReviewRequirementsSqlite(tx, member!, project.id, version, input),
              abort,
            ),
          ),
        db.select().from(sqlite.auditLogs),
      );
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL review settings", () => {
  test("replaces kinds, while a failed write keeps the previous settings and audit", async () => {
    const database = await isolatedDatabase("review_settings");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const { org, owner, project } = fixture();
          yield* db.insert(postgres.organisations).values(org);
          const [member] = yield* db.insert(postgres.users).values(owner).returning();
          yield* db.insert(postgres.projects).values(project);
          yield* verify(
            owner.id,
            project.id,
            readReviewRequirements(db, org.id, project.id),
            (version, input, abort = false) =>
              db.transaction((tx) =>
                maybeRollback(
                  writeReviewRequirements(tx, member!, project.id, version, input),
                  abort,
                ),
              ),
            db.select().from(postgres.auditLogs),
          );
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
