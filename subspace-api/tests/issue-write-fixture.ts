import { Effect } from "effect";
import type { Database } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";

export const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const ids = {
  org: id(1),
  member: id(3),
  src: id(10),
  dst: id(11),
  srcBacklog: id(20),
  dstBacklog: id(21),
  root: id(30),
  child: id(31),
  standalone: id(32),
  blocker: id(33),
};
function seedRows() {
  const project = (fields: { id: string; key: string; name: string; nextIssueNumber: number }) => ({
    organisationId: ids.org,
    leadId: ids.member,
    createdByUserId: ids.member,
    defaultStateId: fields.id === ids.src ? ids.srcBacklog : ids.dstBacklog,
    version: 1,
    estimateScale: "notUsed" as const,
    ...fields,
  });
  const state = (fields: { id: string; projectId: string; name: string }) => ({
    organisationId: ids.org,
    type: "backlog" as const,
    position: 0,
    ...fields,
  });
  const issue = (fields: {
    id: string;
    projectId: string;
    stateId: string;
    identifier: string;
    number: number;
    version?: number;
    parentId?: string;
  }) => ({
    organisationId: ids.org,
    createdById: ids.member,
    version: 1,
    ...fields,
    title: `Issue ${fields.identifier}`,
    summary: `Summary ${fields.identifier}`,
  });
  return {
    organisations: [{ id: ids.org, provider: "dev" as const, externalId: ids.org }],
    users: [
      {
        id: ids.member,
        organisationId: ids.org,
        subject: "alex@example.com",
        displayName: "Alex Example",
      },
    ],
    projects: [
      project({ id: ids.src, key: "SRC", name: "Source", nextIssueNumber: 4 }),
      project({ id: ids.dst, key: "DST", name: "Destination", nextIssueNumber: 5 }),
    ],
    states: [
      state({ id: ids.srcBacklog, projectId: ids.src, name: "Backlog" }),
      state({ id: ids.dstBacklog, projectId: ids.dst, name: "Queued" }),
    ],
    issues: [
      issue({
        id: ids.root,
        projectId: ids.src,
        stateId: ids.srcBacklog,
        identifier: "SRC-1",
        number: 1,
        version: 3,
      }),
      issue({
        id: ids.child,
        projectId: ids.src,
        stateId: ids.srcBacklog,
        identifier: "SRC-2",
        number: 2,
        parentId: ids.root,
      }),
      issue({
        id: ids.standalone,
        projectId: ids.src,
        stateId: ids.srcBacklog,
        identifier: "SRC-3",
        number: 3,
      }),
      issue({
        id: ids.blocker,
        projectId: ids.dst,
        stateId: ids.dstBacklog,
        identifier: "DST-9",
        number: 9,
      }),
    ],
  };
}

export function seedSqlite(db: SqliteDatabase) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const rows = seedRows();
      yield* tx.insert(sqlite.organisations).values(rows.organisations);
      yield* tx.insert(sqlite.users).values(rows.users);
      yield* tx.insert(sqlite.projects).values(rows.projects);
      yield* tx
        .insert(sqlite.states)
        .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
      yield* tx
        .insert(sqlite.issues)
        .values(rows.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
    }),
  );
}

export function seedPostgres(db: (typeof Database)["Service"]) {
  const rows = seedRows();
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(postgres.organisations).values(rows.organisations);
      yield* tx.insert(postgres.users).values(rows.users);
      yield* tx.insert(postgres.projects).values(rows.projects);
      yield* tx.insert(postgres.states).values(rows.states);
      yield* tx.insert(postgres.issues).values(rows.issues);
    }),
  );
}

export function seedSqlitePlanIssues(db: SqliteDatabase, parentId: string | null = null) {
  return db.$client.unsafe(
    `with recursive numbers(n) as (select 1000 union all select n + 1 from numbers where n < 2999)
     insert into issues (
       id, organisation_id, project_id, state_id, created_by_id, number, identifier,
       title, title_key, summary, summary_key, parent_id
     )
     select printf('00000000-0000-4000-8000-%012x', n), ?, ?, ?, ?, n, 'SRC-' || n,
       'Issue', 'issue', 'Fixture.', 'fixture.', ?
     from numbers`,
    [ids.org, ids.src, ids.srcBacklog, ids.member, parentId],
  );
}
