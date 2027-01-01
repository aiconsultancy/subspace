import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Statement } from "effect/sql";
import * as sqlite from "../src/db/sqlite-schema";
import { users } from "../src/schema";
import { databaseLayer } from "../src/db";
import { onBackend, SelectedDatabase } from "../src/db/selected";
import { CurrentMember } from "../src/identity";
import { postgresRows, sqliteRows } from "../src/stores/fleet-reads/queries";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { notificationsLayer } from "../src/stores/notifications/layer";
import { subscribe, UpdateHub } from "../src/updates";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

/** Statements to open a stream on one project, and to refuse it when the hub is full. Do not raise them. */
const oneProject = {
  postgres: {
    organisation: { admin: [6, 2], member: [7, 3] },
    scoped: { admin: [8, 2], member: [12, 5] },
  },
  sqlite: {
    organisation: { admin: [5, 1], member: [6, 2] },
    scoped: { admin: [7, 1], member: [11, 4] },
  },
};

/** A project of another organisation, whose lead belongs there too. */
const foreignProject = (read: ReturnType<typeof postgresRows>) =>
  Effect.gen(function* () {
    const org = crypto.randomUUID();
    const lead = crypto.randomUUID();
    const project = { id: crypto.randomUUID(), key: "FOREIGN" };
    yield* read(
      sql`insert into organisations (id, provider, external_id) values (${org}, 'dev', ${org})`,
    );
    yield* read(sql`insert into users (id, organisation_id, subject, display_name)
      values (${lead}, ${org}, 'lead', 'Example Lead')`);
    yield* read(sql`insert into projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
      values (${project.id}, ${org}, ${project.key}, 'Example project', ${lead}, ${lead}, ${crypto.randomUUID()})`);
    return project;
  });

const checkAdmission = Effect.gen(function* () {
  const selected = yield* SelectedDatabase;
  const read =
    selected.backend === "postgres" ? postgresRows(selected.db) : sqliteRows(selected.db);
  const org = crypto.randomUUID();
  const id = crypto.randomUUID();
  const initiative = crypto.randomUUID();
  yield* read(
    sql`insert into organisations (id, provider, external_id) values (${org}, 'dev', ${org})`,
  );
  yield* read(sql`insert into users (id, organisation_id, subject, display_name)
    values (${id}, ${org}, 'viewer', 'Example Viewer')`);
  yield* read(sql`insert into initiatives (id, organisation_id, name, owner_id)
    values (${initiative}, ${org}, 'Example initiative', ${id})`);
  const foreign = yield* foreignProject(read);
  const projects = Array.from({ length: 32 }, (_, index) => ({
    id: crypto.randomUUID(),
    key: `PROJ${index}`,
    stateId: crypto.randomUUID(),
  }));
  yield* read(sql`insert into projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id, initiative_id)
    values ${sql.join(
      projects.map(
        (project, index) => sql`(
      ${project.id}, ${org}, ${project.key}, 'Example project', ${id}, ${id}, ${project.stateId},
      ${index === 31 ? null : initiative})`,
      ),
      sql`, `,
    )}`);
  yield* read(
    sql`update projects set archived_at = CURRENT_TIMESTAMP where id = ${projects[30]!.id}`,
  );
  const [actor] = yield* onBackend({
    postgres: (db) => db.select().from(users).where(eq(users.id, id)),
    sqlite: ({ db }) => db.select().from(sqlite.users).where(eq(sqlite.users.id, id)),
  });
  const member = {
    ...actor!,
    roleSource: "provisioned" as const,
    tokenGrant: null,
    tokenExpiresAt: Math.floor(Date.now() / 1000) + 60,
  };
  const accepted = { run: "", seq: 0, resumed: false };
  let admission: ReturnType<(typeof UpdateHub)["Service"]["subscribe"]> = accepted;
  let statements = 0;
  let lookup: ReturnType<Statement.Statement<unknown>["compile"]> | undefined;
  let admitted: Parameters<(typeof UpdateHub)["Service"]["subscribe"]>[0];
  const open = (references: readonly string[], badges = true) =>
    subscribe(references, badges).pipe(
      Effect.provide(notificationsLayer),
      Effect.provideService(CurrentMember, member),
      Effect.provideService(UpdateHub, {
        subscribe: (subscriber) => {
          admitted = subscriber;
          return admission;
        },
        position: () => null,
        remove: () => {},
        readEvent: (_event, _authority, read) => read,
      }),
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          statements++;
          const compiled = statement.compile();
          if (compiled[0].includes("as archived")) lookup = compiled;
          return statement;
        }),
      ),
      Effect.scoped,
    );

  for (const mode of ["organisation", "scoped"] as const) {
    yield* read(sql`update organisations set initiative_access_mode = ${mode} where id = ${org}`);
    for (const role of ["admin", "member"] as const) {
      yield* read(sql`update users set role = ${role} where id = ${id}`);
      member.role = role;
      const counts: number[] = [];
      for (const size of [0, 1, 10, 30]) {
        statements = 0;
        const refs = projects.slice(0, size).map(({ key }) => key.toLowerCase());
        expect((yield* open(refs)).status).toBe(200);
        expect(admitted!.projects.size).toBe(size);
        counts.push(statements);
      }
      expect(counts[0]).toBeLessThanOrEqual(counts[1]!);
      expect(counts.slice(1)).toEqual(Array(3).fill(counts[1]));
      admission = "full";
      statements = 0;
      expect(yield* Effect.flip(open([projects[0]!.key]))).toMatchObject({ status: 429 });
      expect([mode, role, counts[1], statements]).toEqual([
        mode,
        role,
        ...oneProject[selected.backend][mode][role],
      ]);
      admission = accepted;
    }
    const first = projects[0]!;
    const second = projects[1]!;
    expect((yield* open([first.id, second.key])).status).toBe(200);
    expect(admitted!.projects).toEqual(new Set([first.id, second.id]));
    expect((yield* open([first.key, first.key.toLowerCase(), first.id.toUpperCase()])).status).toBe(
      200,
    );
    expect([...admitted!.projects]).toEqual([first.id]);
    if (selected.backend === "sqlite") {
      const [text, params] = lookup!;
      const plan = yield* selected.db.$client.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${text}`,
        params,
      );
      const details = plan.map(({ detail }) => detail).join("\n");
      expect(details).toContain("(organisation_id=? AND id=?)");
      expect(details).toContain("(organisation_id=? AND key=?)");
    }
    const rejects = (refs: string[], badges = true) => Effect.flip(open(refs, badges));
    for (const unknown of ["MISSING", foreign.key, foreign.id])
      for (const named of [first.key, first.id])
        expect(yield* rejects([named, unknown])).toMatchObject({
          status: 404,
          detail: "Project not found.",
        });
    expect(yield* rejects([projects[30]!.key])).toMatchObject({
      status: 404,
      detail: "Project unavailable.",
    });
    if (mode === "scoped") {
      expect(yield* rejects([projects[31]!.key])).toMatchObject({
        status: 404,
        detail: "Project not found.",
      });
      expect((yield* open([], false)).status).toBe(200);
    } else {
      expect(yield* rejects([], false)).toMatchObject({ status: 400 });
    }
    admission = "offline";
    statements = 0;
    expect(yield* rejects([], false)).toMatchObject({ status: 503 });
    expect(statements).toBe(0);
    expect(yield* rejects(["MISSING"])).toMatchObject({ status: 404 });
    admission = "full";
    expect(yield* rejects(["MISSING"])).toMatchObject({ status: 404 });
    admission = accepted;
  }
});

test("SQLite stream admission uses a bounded number of statements", () =>
  withSqlite((db) =>
    checkAdmission.pipe(
      Effect.provideService(SelectedDatabase, {
        backend: "sqlite",
        ...sqliteIssueActivity(db, () => Effect.void),
      }),
    ),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL stream admission uses a bounded number of statements",
  async () => {
    const fixture = await isolatedDatabase("stream_admission");
    try {
      await Effect.runPromise(checkAdmission.pipe(Effect.provide(databaseLayer(fixture.url))));
    } finally {
      await fixture.drop();
    }
  },
  30_000,
);
