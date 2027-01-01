import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import type { Member } from "../src/identity";
import { countIssuesPostgres, editIssue, getIssue, listIssues, listRelations } from "../src/issues";
import type { IssueFilter } from "../src/issue-filter";
import { isProblem } from "../src/problems";
import * as postgres from "../src/schema";
import { cycleReadsSqlite } from "../src/stores/cycles/sqlite";
import { getIssueSqlite, listRelationsSqlite } from "../src/stores/issue-detail/sqlite";
import { countIssuesSqlite, listIssuesSqlite } from "../src/stores/issue-list/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${(0xcccc0000 + n).toString(16).padStart(12, "0")}`;
const ids = {
  org: uuid(1),
  ada: uuid(2),
  grace: uuid(3),
  visible: uuid(4),
  hidden: uuid(5),
  openProject: uuid(6),
  closedProject: uuid(7),
  openState: uuid(8),
  closedState: uuid(9),
  visibleIssue: uuid(10),
  childOfHidden: uuid(11),
  hiddenParent: uuid(12),
  hiddenChild: uuid(13),
};
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1) + minutes * 60_000);

const issue = (
  id: string,
  key: string,
  number: number,
  projectId: string,
  stateId: string,
  parentId: string | null,
) => ({
  id,
  organisationId: ids.org,
  projectId,
  stateId,
  number,
  identifier: `${key}-${number}`,
  title: `${key}-${number}`,
  summary: `${key}-${number}`,
  parentId,
  projectRank: number,
  subIssueRank: parentId ? number : null,
  createdById: ids.ada,
  createdAt: at(number),
  updatedAt: at(number),
  lastActivityAt: at(number),
});

const project = (id: string, key: string, initiativeId: string, stateId: string) => ({
  id,
  organisationId: ids.org,
  key,
  name: `${key} project`,
  leadId: ids.ada,
  createdByUserId: ids.ada,
  defaultStateId: stateId,
  initiativeId,
});

const state = (id: string, projectId: string) => ({
  id,
  organisationId: ids.org,
  projectId,
  name: "Backlog",
  type: "backlog" as const,
  position: 0,
  isDefault: true,
});

// Grace is a Contributor of the visible initiative only. OPEN-1 duplicates and is the parent of
// hidden work, and OPEN-2 is a child of the hidden CLOSED-3. OPEN-1 also links to a pull
// request in each project's repository.
function fixture() {
  return {
    organisations: [
      {
        id: ids.org,
        externalId: ids.org,
        provider: "dev" as const,
        initiativeAccessMode: "scoped" as const,
      },
    ],
    users: [
      { id: ids.ada, organisationId: ids.org, subject: "ada", displayName: "Ada" },
      { id: ids.grace, organisationId: ids.org, subject: "grace", displayName: "Grace" },
    ],
    initiatives: [
      { id: ids.visible, organisationId: ids.org, name: "Visible", ownerId: ids.ada },
      { id: ids.hidden, organisationId: ids.org, name: "Hidden", ownerId: ids.ada },
    ],
    memberships: [
      {
        organisationId: ids.org,
        initiativeId: ids.visible,
        userId: ids.grace,
        role: "contributor" as const,
      },
    ],
    projects: [
      project(ids.openProject, "OPEN", ids.visible, ids.openState),
      project(ids.closedProject, "CLOSED", ids.hidden, ids.closedState),
    ],
    states: [state(ids.openState, ids.openProject), state(ids.closedState, ids.closedProject)],
    issues: [
      issue(ids.visibleIssue, "OPEN", 1, ids.openProject, ids.openState, null),
      issue(ids.childOfHidden, "OPEN", 2, ids.openProject, ids.openState, ids.hiddenParent),
      issue(ids.hiddenParent, "CLOSED", 3, ids.closedProject, ids.closedState, null),
      issue(ids.hiddenChild, "CLOSED", 4, ids.closedProject, ids.closedState, ids.visibleIssue),
    ],
    relations: [
      {
        organisationId: ids.org,
        sourceId: ids.visibleIssue,
        targetId: ids.hiddenParent,
        kind: "duplicateOf" as const,
      },
      // The only open blocker of a visible issue is hidden.
      {
        organisationId: ids.org,
        sourceId: ids.hiddenChild,
        targetId: ids.childOfHidden,
        kind: "blocks" as const,
      },
    ],
    repositories: [
      { organisationId: ids.org, projectId: ids.openProject, repository: "example/open" },
      { organisationId: ids.org, projectId: ids.closedProject, repository: "example/closed" },
    ],
    pulls: ["example/open", "example/closed"].map((repository, i) => ({
      id: uuid(20 + i),
      organisationId: ids.org,
      repository,
      number: 1,
      title: `Pull request for ${repository}`,
      state: "open" as const,
      isDraft: false,
      headBranch: "change",
      baseBranch: "main",
      githubUpdatedAt: at(0),
    })),
  };
}

const pullLink = ({ id }: { readonly id: string }) => ({
  organisationId: ids.org,
  issueId: ids.visibleIssue,
  pullRequestId: id,
  kind: "mentions" as const,
  sources: ["title"],
  active: true,
});

type Detail = {
  readonly identifier: string;
  readonly parentId: string | null;
  readonly parent: unknown;
  readonly duplicateOf: unknown;
  readonly blocked: boolean;
  readonly children: { readonly items: readonly unknown[] };
  readonly relations: { readonly items: readonly unknown[]; readonly nextCursor: string | null };
  readonly pullRequestSummary: { readonly total: number } | null;
};

type Reads = {
  readonly count: (filters: IssueFilter) => Effect.Effect<number, unknown>;
  readonly list: () => Effect.Effect<readonly string[], unknown>;
  readonly detail: (reference: string) => Effect.Effect<Detail, unknown>;
  readonly relations: (reference: string) => Effect.Effect<readonly string[], unknown>;
  readonly relationPage: (
    cursor?: string,
    kind?: "duplicateOf",
  ) => Effect.Effect<
    {
      readonly items: readonly {
        readonly identifier: string;
        readonly parentId: string | null;
        readonly kind: string;
        readonly blocked: boolean;
        readonly pullRequestSummary: { readonly total: number } | null;
      }[];
      readonly nextCursor: string | null;
    },
    unknown
  >;
  readonly setMode: (mode: "scoped" | "organisation") => Effect.Effect<void, unknown>;
};

function expectPopulatedRelations(reads: Reads) {
  return Effect.gen(function* () {
    const first = yield* reads.relationPage();
    expect(first.items).toMatchObject([
      {
        identifier: "OPEN-2",
        parentId: null,
        kind: "blocks",
        blocked: true,
        pullRequestSummary: { total: 1 },
      },
    ]);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBeString();
    const second = yield* reads.relationPage(first.nextCursor!);
    expect(second.items).toMatchObject([
      {
        identifier: "OPEN-2",
        parentId: null,
        kind: "relatedTo",
        blocked: true,
        pullRequestSummary: { total: 1 },
      },
    ]);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });
}

const visibleRelationKinds: readonly ("blocks" | "relatedTo")[] = ["blocks", "relatedTo"];
const visibleRelations = visibleRelationKinds.map((kind) => ({
  organisationId: ids.org,
  sourceId: ids.visibleIssue,
  targetId: ids.childOfHidden,
  kind,
}));

const allIdentifiers = ["CLOSED-3", "CLOSED-4", "OPEN-1", "OPEN-2"];
const visibleIdentifiers = ["OPEN-1", "OPEN-2"];

function expectScopedReorder(member: Member) {
  return Effect.gen(function* () {
    const child = yield* getIssue(member, ids.childOfHidden);
    expect(child.subIssueRank).toBeNull();
    for (const change of [
      { subIssuePosition: { at: "first" } },
      { parentId: ids.visibleIssue, subIssuePosition: { after: ids.hiddenChild } },
      { projectPosition: { before: ids.hiddenParent } },
    ] as const) {
      expect(
        yield* Effect.flip(editIssue(member, child.id, { version: child.version, ...change })),
      ).toMatchObject({ status: 404 });
    }
  });
}

function expectScopedReads(reads: Reads) {
  return Effect.gen(function* () {
    expect(yield* reads.count({})).toBe(2);
    expect(yield* reads.count({ parent: "none" })).toBe(1);
    expect(yield* reads.count({ parent: ids.visibleIssue })).toBe(0);
    expect(yield* Effect.flip(reads.count({ parent: ids.hiddenParent }))).toMatchObject({
      status: 404,
    });
    expect((yield* reads.list()).toSorted()).toEqual(visibleIdentifiers);
    const child = yield* reads.detail(ids.childOfHidden);
    expect(child).toMatchObject({ identifier: "OPEN-2", blocked: false });
    expect({ parentId: child.parentId, parent: child.parent }).toEqual({
      parentId: null,
      parent: null,
    });
    const parent = yield* reads.detail(ids.visibleIssue);
    expect(parent.duplicateOf).toBeNull();
    expect(parent.children.items).toEqual([]);
    expect(parent.relations).toEqual({ items: [], nextCursor: null });
    expect(parent.pullRequestSummary?.total).toBe(1);
    expect(yield* reads.relations(ids.visibleIssue)).toEqual([]);
    expect(yield* reads.relationPage(undefined, "duplicateOf")).toEqual({
      items: [],
      nextCursor: null,
    });
    for (const reference of [ids.hiddenParent, "CLOSED-3", uuid(999)]) {
      expect(yield* Effect.flip(reads.relations(reference))).toMatchObject({
        status: 404,
        detail: "Issue not found.",
      });
    }
    const hidden = yield* Effect.flip(reads.detail(ids.hiddenParent));
    expect(isProblem(hidden) && hidden.status).toBe(404);
  });
}

function expectOrganisationReads(reads: Reads) {
  return Effect.gen(function* () {
    expect(yield* reads.count({})).toBe(4);
    expect(yield* reads.count({ parent: ids.visibleIssue })).toBe(1);
    expect((yield* reads.list()).toSorted()).toEqual(allIdentifiers);
    const child = yield* reads.detail(ids.childOfHidden);
    expect(child).toMatchObject({
      blocked: true,
      parentId: ids.hiddenParent,
      parent: { identifier: "CLOSED-3" },
    });
    expect(yield* reads.relations(ids.visibleIssue)).toEqual(["CLOSED-3"]);
    expect((yield* reads.relationPage(undefined, "duplicateOf")).items).toMatchObject([
      { identifier: "CLOSED-3" },
    ]);
    expect((yield* reads.detail(ids.visibleIssue)).duplicateOf).toMatchObject({
      id: ids.hiddenParent,
      identifier: "CLOSED-3",
    });
    expect((yield* reads.detail(ids.visibleIssue)).pullRequestSummary?.total).toBe(2);
  });
}

describe("scoped issue reads on SQLite", () => {
  test("scope issue details, relations and pull-request summaries by initiative", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* db.insert(sqlite.organisations).values(data.organisations);
        yield* db.insert(sqlite.users).values(data.users);
        yield* db.insert(sqlite.initiatives).values(data.initiatives);
        yield* db.insert(sqlite.initiativeMemberships).values(data.memberships);
        yield* db.insert(sqlite.projects).values(data.projects);
        yield* db
          .insert(sqlite.states)
          .values(data.states.map((row) => ({ ...row, ...workflowStateNameValues(row) })));
        yield* db
          .insert(sqlite.issues)
          .values(data.issues.map((row) => ({ ...row, ...issueTextValues(row) })));
        yield* db.insert(sqlite.issueRelations).values(data.relations);
        yield* db.insert(sqlite.projectRepositories).values(data.repositories);
        yield* db.insert(sqlite.pullRequests).values(data.pulls);
        yield* db
          .insert(sqlite.pullRequestLinks)
          .values(
            data.pulls.flatMap((pull) => [
              pullLink(pull),
              { ...pullLink(pull), issueId: ids.childOfHidden },
            ]),
          );
        const grace = (yield* db
          .select()
          .from(sqlite.users)
          .where(eq(sqlite.users.id, ids.grace)))[0]!;
        const reads: Reads = {
          count: (filters) => countIssuesSqlite(db, grace, filters),
          list: () =>
            listIssuesSqlite(db, grace, {}).pipe(
              Effect.map(({ items }) => items.map(({ identifier }) => identifier)),
            ),
          detail: (reference) => getIssueSqlite(db, grace, reference),
          relationPage: (cursor, kind) =>
            listRelationsSqlite(db, grace, ids.visibleIssue, { limit: 1, cursor, kind }),
          relations: (reference) =>
            listRelationsSqlite(db, grace, reference, {}).pipe(
              Effect.map(({ items }) => items.map(({ identifier }) => identifier)),
            ),
          setMode: (mode) =>
            db
              .update(sqlite.organisations)
              .set({ initiativeAccessMode: mode })
              .where(eq(sqlite.organisations.id, ids.org))
              .pipe(Effect.asVoid),
        };
        yield* expectScopedReads(reads);
        yield* expectScopedReorder(grace).pipe(
          Effect.provideService(SelectedDatabase, {
            backend: "sqlite",
            ...sqliteIssueActivity(db, () => Effect.void),
          }),
        );
        yield* db.insert(sqlite.issueRelations).values(visibleRelations);
        yield* expectPopulatedRelations(reads);
        yield* db
          .delete(sqlite.issueRelations)
          .where(
            and(
              eq(sqlite.issueRelations.sourceId, ids.visibleIssue),
              eq(sqlite.issueRelations.targetId, ids.childOfHidden),
            ),
          );
        const summaryIds = [
          ids.childOfHidden,
          ids.hiddenParent,
          ids.visibleIssue.toUpperCase(),
          ids.visibleIssue,
          ids.childOfHidden,
        ];
        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            const cycles = cycleReadsSqlite(tx, grace);
            const summaries = yield* cycles.issueSummaries(summaryIds);
            expect(summaries.map(({ identifier }) => identifier)).toEqual([
              "OPEN-2",
              "OPEN-1",
              "OPEN-2",
            ]);
            expect(summaries[0]?.parentId).toBeNull();
            expect(yield* cycles.issueSummaries([ids.hiddenParent])).toEqual([]);
            expect(yield* cycles.issueSummaries([])).toEqual([]);
            expect(
              yield* Effect.flip(
                cycleReadsSqlite(tx, { ...grace, organisationId: uuid(999) }).issueSummaries([]),
              ),
            ).toMatchObject({ status: 404, detail: "Organisation not found." });
          }),
        );
        yield* reads.setMode("organisation");
        yield* expectOrganisationReads(reads);
        yield* db.insert(sqlite.issueRelations).values(visibleRelations);
        expect((yield* reads.relationPage()).items).toMatchObject([
          {
            identifier: "OPEN-2",
            parentId: ids.hiddenParent,
            pullRequestSummary: { total: 2 },
          },
        ]);
        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            const summaries = yield* cycleReadsSqlite(tx, grace).issueSummaries(summaryIds);
            expect(summaries.map(({ identifier }) => identifier)).toEqual([
              "OPEN-2",
              "CLOSED-3",
              "OPEN-1",
              "OPEN-2",
            ]);
            expect(summaries[0]?.parentId).toBe(ids.hiddenParent);
          }),
        );
      }),
    ));
});

describe.skipIf(!testDatabase)("scoped issue reads on PostgreSQL", () => {
  test("scope issue details, relations and pull-request summaries by initiative", async () => {
    const database = await isolatedDatabase("scoped_issue_reads");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisations);
          yield* db.insert(postgres.users).values(data.users);
          yield* db.insert(postgres.initiatives).values(data.initiatives);
          yield* db.insert(postgres.initiativeMemberships).values(data.memberships);
          yield* db.insert(postgres.projects).values(data.projects);
          yield* db.insert(postgres.states).values(data.states);
          yield* db.insert(postgres.issues).values(data.issues);
          yield* db.insert(postgres.issueRelations).values(data.relations);
          yield* db.insert(postgres.projectRepositories).values(data.repositories);
          yield* db.insert(postgres.pullRequests).values(data.pulls);
          yield* db
            .insert(postgres.pullRequestLinks)
            .values(
              data.pulls.flatMap((pull) => [
                pullLink(pull),
                { ...pullLink(pull), issueId: ids.childOfHidden },
              ]),
            );
          const grace = (yield* db
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, ids.grace)))[0]!;
          const onPostgres = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
            effect.pipe(Effect.provideService(SelectedDatabase, { backend: "postgres", db }));
          const reads: Reads = {
            count: (filters) => countIssuesPostgres(db, grace, filters),
            list: () =>
              onPostgres(listIssues(grace, {})).pipe(
                Effect.map(({ items }) => items.map(({ identifier }) => identifier)),
              ),
            detail: (reference) => onPostgres(getIssue(grace, reference)),
            relationPage: (cursor, kind) =>
              onPostgres(listRelations(grace, ids.visibleIssue, { limit: 1, cursor, kind })),
            relations: (reference) =>
              onPostgres(listRelations(grace, reference, {})).pipe(
                Effect.map(({ items }) => items.map(({ identifier }) => identifier)),
              ),
            setMode: (mode) =>
              db
                .update(postgres.organisations)
                .set({ initiativeAccessMode: mode })
                .where(eq(postgres.organisations.id, ids.org))
                .pipe(Effect.asVoid),
          };
          yield* expectScopedReads(reads);
          yield* onPostgres(expectScopedReorder(grace));
          yield* db.insert(postgres.issueRelations).values(visibleRelations);
          yield* expectPopulatedRelations(reads);
          yield* db
            .delete(postgres.issueRelations)
            .where(
              and(
                eq(postgres.issueRelations.sourceId, ids.visibleIssue),
                eq(postgres.issueRelations.targetId, ids.childOfHidden),
              ),
            );
          yield* reads.setMode("organisation");
          yield* expectOrganisationReads(reads);
          yield* db.insert(postgres.issueRelations).values(visibleRelations);
          expect((yield* reads.relationPage()).items).toMatchObject([
            {
              identifier: "OPEN-2",
              parentId: ids.hiddenParent,
              pullRequestSummary: { total: 2 },
            },
          ]);
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
