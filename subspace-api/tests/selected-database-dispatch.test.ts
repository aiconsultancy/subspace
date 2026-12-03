import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { createIssue, getIssue, groupIssues, listIssues } from "../src/issues";
import { getProject, listProjects } from "../src/projects";
import { withSqlite } from "./local-sqlite";

const ids = {
  org: "00000000-0000-4000-8000-000000000001",
  ada: "00000000-0000-4000-8000-000000000010",
  web: "00000000-0000-4000-8000-000000000020",
  backlog: "00000000-0000-4000-8000-000000000030",
};

function seed(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db
      .insert(sqlite.organisations)
      .values([{ id: ids.org, externalId: ids.org, provider: "dev" as const }]);
    yield* db
      .insert(sqlite.users)
      .values([{ id: ids.ada, organisationId: ids.org, subject: "ada", displayName: "Ada" }]);
    yield* db.insert(sqlite.projects).values([
      {
        id: ids.web,
        organisationId: ids.org,
        key: "WEB",
        name: "Web",
        leadId: ids.ada,
        createdByUserId: ids.ada,
        defaultStateId: ids.backlog,
      },
    ]);
    yield* db.insert(sqlite.states).values([
      {
        id: ids.backlog,
        organisationId: ids.org,
        projectId: ids.web,
        type: "backlog",
        position: 0,
        isDefault: true,
        ...workflowStateNameValues({ name: "Backlog" }),
      },
    ]);
  });
}

describe("selected database dispatch", () => {
  test("public project and issue operations run on the SQLite database", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const [row] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.ada));
        const member = row as Member;
        const published: string[] = [];
        const publish = (payload: string) =>
          Effect.sync(() => {
            published.push(payload);
          });
        const selected = SelectedDatabase.of({
          backend: "sqlite",
          ...sqliteIssueActivity(db, publish),
        });
        const run = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
          effect.pipe(Effect.provideService(SelectedDatabase, selected));

        const projects = yield* run(listProjects(member, {}));
        expect(projects.items.map(({ key, leadName }) => [key, leadName])).toEqual([
          ["WEB", "Ada"],
        ]);
        expect((yield* run(getProject(member, "WEB"))).name).toBe("Web");
        expect(yield* run(Effect.flip(getProject(member, "NOPE")))).toMatchObject({ status: 404 });
        expect(yield* run(Effect.flip(groupIssues(member, { groupBy: "state" })))).toMatchObject({
          status: 400,
        });

        const created = yield* run(
          createIssue(member, { projectId: ids.web, title: "Created", summary: "Created summary" }),
        );
        expect(created.identifier).toBe("WEB-1");
        expect(published.map((payload) => JSON.parse(payload).identifier)).toContain("WEB-1");

        const listed = yield* run(listIssues(member, {}));
        expect(listed.items.map(({ identifier }) => identifier)).toEqual(["WEB-1"]);
        expect((yield* run(getIssue(member, "WEB-1"))).identifier).toBe("WEB-1");
      }),
    );
  });
});
