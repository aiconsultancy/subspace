import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Result } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import type { IssueQuery } from "../src/issue-contract";
import { countIssuesPostgres } from "../src/issues";
import { countIssuesSqlite } from "../src/stores/issue-list/sqlite";
import { boundedIssueCount } from "../src/stores/issue-list/query";
import * as postgres from "../src/schema";
import type { IssueViewStore } from "../src/stores/issue-views/contract";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { issueViewStorePostgres } from "../src/stores/issue-views/postgres";
import { issueViewStoreSqlite } from "../src/stores/issue-views/sqlite";
import {
  changeViewWith,
  type CountIssues,
  EditView,
  getViewWith,
  listViewsWith,
  listViews,
  NewView,
} from "../src/views";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type NewInput = typeof NewView.Type;
type EditInput = typeof EditView.Type;
type Count = CountIssues<never, never>;
type People = "owner" | "other" | "crew" | "admin" | "former" | "foreign";
type Backend = {
  store: IssueViewStore;
  people: Record<People, Member>;
  refs: ReturnType<typeof seed>["refs"];
  audits: (organisationId: string) => Effect.Effect<string[], unknown>;
  insertIssues: (rows: (typeof postgres.issues.$inferInsert)[]) => Effect.Effect<unknown, unknown>;
  countIssues: (member: Member) => Effect.Effect<number, unknown>;
  listViews: (
    member: Member,
  ) => Effect.Effect<Effect.Success<ReturnType<typeof listViews>>, unknown>;
};

const definition = {
  version: 2 as const,
  tab: "all" as const,
  q: "login",
  projectId: undefined,
  filters: undefined,
};

const project = (
  organisationId: string,
  id: string,
  key: string,
  name: string,
  leadId: string,
) => ({
  id,
  organisationId,
  key,
  name,
  leadId,
  createdByUserId: leadId,
  defaultStateId: crypto.randomUUID(),
});

function seed() {
  const org = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  const refs = {
    admin: crypto.randomUUID(),
    owner: crypto.randomUUID(),
    other: crypto.randomUUID(),
    former: crypto.randomUUID(),
    crew: crypto.randomUUID(),
    foreignAdmin: crypto.randomUUID(),
    web: crypto.randomUUID(),
    archived: crypto.randomUUID(),
    foreignProject: crypto.randomUUID(),
    stateWeb: crypto.randomUUID(),
    stateElsewhere: crypto.randomUUID(),
    foreignState: crypto.randomUUID(),
    bug: crypto.randomUUID(),
    legacy: crypto.randomUUID(),
    foreignLabel: crypto.randomUUID(),
    launch: crypto.randomUUID(),
    cycle: crypto.randomUUID(),
    missing: crypto.randomUUID(),
  };
  return {
    refs,
    orgs: [org, foreign].map((id) => ({ id, provider: "dev" as const, externalId: id })),
    users: [
      {
        id: refs.admin,
        organisationId: org,
        subject: "admin",
        displayName: "Admin",
        role: "admin" as const,
      },
      { id: refs.owner, organisationId: org, subject: "owner", displayName: "Owner" },
      { id: refs.other, organisationId: org, subject: "other", displayName: "Other" },
      {
        id: refs.former,
        organisationId: org,
        subject: "former",
        displayName: "Former",
        active: false,
      },
      {
        id: refs.crew,
        organisationId: org,
        subject: "crew",
        ...agentNameValues({ name: "Crew" }),
        agentRank: "crew" as const,
        agentFleet: "alpha",
        agentModel: "example-model",
        registeredById: refs.admin,
        agentIrcNick: "crew",
        username: "crew",
      },
      {
        id: refs.foreignAdmin,
        organisationId: foreign,
        subject: "foreign",
        displayName: "Foreign",
        role: "admin" as const,
      },
    ],
    projects: [
      project(org, refs.web, "WEB", "Web", refs.admin),
      {
        ...project(org, refs.archived, "OLD", "Old", refs.admin),
        archivedAt: new Date("2026-11-01T00:00:00Z"),
      },
      project(foreign, refs.foreignProject, "FOR", "Foreign", refs.foreignAdmin),
    ],
    states: [
      {
        id: refs.stateWeb,
        organisationId: org,
        projectId: refs.web,
        name: "In progress",
        type: "started" as const,
        position: 0,
      },
      {
        id: refs.stateElsewhere,
        organisationId: org,
        projectId: refs.archived,
        name: "Elsewhere",
        type: "started" as const,
        position: 0,
      },
      {
        id: refs.foreignState,
        organisationId: foreign,
        projectId: refs.foreignProject,
        name: "Foreign",
        type: "started" as const,
        position: 0,
      },
    ],
    labels: [
      { id: refs.bug, organisationId: org, name: "Bug", color: "#123456" },
      {
        id: refs.legacy,
        organisationId: org,
        name: "Legacy",
        color: "#123456",
        state: "archived" as const,
      },
      { id: refs.foreignLabel, organisationId: foreign, name: "Foreign", color: "#123456" },
    ],
    milestones: [{ id: refs.launch, organisationId: org, projectId: refs.web, name: "Launch" }],
    cycles: [
      {
        id: refs.cycle,
        organisationId: org,
        projectId: refs.web,
        number: 3,
        state: "current" as const,
        startDate: "2026-11-30",
        endDate: "2026-12-13",
      },
    ],
  };
}

function peopleOf(rows: readonly Member[], refs: ReturnType<typeof seed>["refs"]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const pick = (id: string) => {
    const row = byId.get(id);
    if (!row) throw new Error("The fixture user is missing.");
    return row;
  };
  return {
    owner: pick(refs.owner),
    other: pick(refs.other),
    crew: pick(refs.crew),
    admin: pick(refs.admin),
    former: pick(refs.former),
    foreign: pick(refs.foreignAdmin),
  } satisfies Record<People, Member>;
}

const viewActions = (rows: { action: string; entityType: string }[]) =>
  rows.filter((row) => row.entityType === "IssueView").map((row) => row.action);

test("refuses a bounded issue count without a scoped predicate on either backend", () => {
  for (const tables of [sqlite, postgres])
    expect(() => boundedIssueCount(tables, crypto.randomUUID(), undefined)).toThrow(
      "Issue counts require a scoped predicate.",
    );
});

function sqliteBackend(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const data = seed();
    yield* db.insert(sqlite.organisations).values(data.orgs);
    const rows = yield* db.insert(sqlite.users).values(data.users).returning();
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(data.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db.insert(sqlite.labels).values(data.labels);
    yield* db.insert(sqlite.milestones).values(data.milestones);
    yield* db.insert(sqlite.cycles).values(data.cycles);
    return {
      store: issueViewStoreSqlite(db),
      people: peopleOf(rows, data.refs),
      refs: data.refs,
      insertIssues: (rows) =>
        db.insert(sqlite.issues).values(rows.map((row) => ({ ...row, ...issueTextValues(row) }))),
      countIssues: (member) => countIssuesSqlite(db, member, {}),
      listViews: (member) =>
        listViews(member, {}).pipe(
          Effect.provideService(SelectedDatabase, {
            backend: "sqlite",
            ...sqliteIssueActivity(db, () => Effect.void),
          }),
        ),
      audits: (organisationId) =>
        db
          .select({ action: sqlite.auditLogs.action, entityType: sqlite.auditLogs.entityType })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, organisationId))
          .pipe(Effect.map(viewActions)),
    } satisfies Backend;
  });
}

function postgresBackend(db: PgDb) {
  return Effect.gen(function* () {
    const data = seed();
    yield* db.insert(postgres.organisations).values(data.orgs);
    const rows = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.labels).values(data.labels);
    yield* db.insert(postgres.milestones).values(data.milestones);
    yield* db.insert(postgres.cycles).values(data.cycles);
    return {
      store: issueViewStorePostgres(db),
      people: peopleOf(rows, data.refs),
      refs: data.refs,
      insertIssues: (rows) => db.insert(postgres.issues).values(rows),
      countIssues: (member) => countIssuesPostgres(db, member, {}),
      listViews: (member) =>
        listViews(member, {}).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      audits: (organisationId) =>
        db
          .select({
            action: postgres.auditLogs.action,
            entityType: postgres.auditLogs.entityType,
          })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, organisationId))
          .pipe(Effect.map(viewActions)),
    } satisfies Backend;
  });
}

function counting(matches: number) {
  const calls: (typeof IssueQuery.Type)[] = [];
  const count: Count = (_member, query) => {
    calls.push(query);
    return Effect.succeed(matches);
  };
  return { calls, count };
}

function failingAudit(store: IssueViewStore): IssueViewStore {
  const failure = () =>
    Effect.fail(
      new EffectDrizzleQueryError({
        query: "test audit",
        params: undefined,
        cause: new Error("failed before commit"),
      }),
    );
  return {
    ...store,
    transaction: (work, organisationId) =>
      store.transaction((tx) => work({ ...tx, audit: failure }), organisationId),
  };
}

const personal = (name: string): NewInput => ({ name, visibility: "personal", definition });
const create = (b: Backend, member: Member, input: NewInput) =>
  changeViewWith(b.store, member, { create: input });
const edit = (b: Backend, member: Member, id: string, input: EditInput) =>
  changeViewWith(b.store, member, { id, edit: input });
const remove = (b: Backend, member: Member, id: string, version: number) =>
  changeViewWith(b.store, member, { id, remove: version });
const read = (b: Backend, member: Member, id: string) => getViewWith(b.store, member, id);
const list = (
  b: Backend,
  member: Member,
  query: { limit?: number; cursor?: string },
  count: Count = counting(0).count,
) => listViewsWith(b.store, member, query, count);

function cases(run: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>) {
  test("counts real saved-view matches at 200 and above without widening empty or filtered sets", () =>
    run((b) =>
      Effect.gen(function* () {
        const { owner, other } = b.people;
        const { refs } = b;
        const rows = Array.from({ length: 203 }, (_, index) => ({
          id: crypto.randomUUID(),
          organisationId: owner.organisationId,
          projectId: refs.web,
          stateId: refs.stateWeb,
          number: index + 1,
          identifier: `WEB-${index + 1}`,
          title: "Login",
          summary: "Login",
          createdById: owner.id,
          assigneeId: index < 200 ? owner.id : other.id,
          updatedAt: new Date("2026-11-30T00:00:00Z"),
          lastActivityAt: new Date("2026-11-30T00:00:00Z"),
        }));
        yield* b.insertIssues(rows);
        expect(yield* b.countIssues(owner)).toBe(201);
        const definitions: [string, NewInput["definition"], number, boolean][] = [
          ["Exactly", { version: 2, tab: "my" }, 200, false],
          ["More", { version: 2, tab: "all", filters: { order: "activity" } }, 200, true],
          [
            "Other",
            {
              version: 2,
              tab: "all",
              projectId: refs.web,
              filters: { assignees: [other.id], order: "manual" },
            },
            3,
            false,
          ],
          ["Empty", { version: 2, tab: "all", q: "not present" }, 0, false],
          [
            "Contradiction",
            { version: 2, tab: "active", filters: { stateTypes: ["completed"] } },
            0,
            false,
          ],
          [
            "Dates",
            { version: 2, tab: "all", filters: { updatedSince: "2026-12-01T00:00:00Z" } },
            0,
            false,
          ],
        ];
        for (const [name, definition] of definitions)
          yield* create(b, owner, { name, visibility: "personal", definition });
        yield* b.store.transaction(
          (tx) =>
            tx.insert(owner.organisationId, owner.id, {
              name: "Unavailable",
              visibility: "personal",
              definition: { version: 2, tab: "all", filters: { labelIds: [refs.missing] } },
            }),
          owner.organisationId,
        );
        const page = yield* b.listViews(owner);
        expect(page.items).toHaveLength(7);
        for (const [name, , value, atLeast] of definitions)
          expect(page.items.find((item) => item.name === name)?.issueCount).toEqual({
            value,
            atLeast,
          });
        expect(page.items.find((item) => item.name === "Unavailable")?.issueCount).toEqual({
          value: 0,
          atLeast: false,
        });
      }),
    ));

  test("keeps personal views private until the owner shares them, then refuses other edits", () =>
    run((b) =>
      Effect.gen(function* () {
        const { owner, other, crew, admin, foreign } = b.people;
        const saved = yield* create(b, owner, personal("Mine"));
        expect(saved).toEqual({
          id: expect.any(String),
          name: "Mine",
          visibility: "personal",
          isOwn: true,
          canEdit: true,
          canDelete: true,
          createdBy: { userId: owner.id, name: "Owner" },
          definition,
          effectiveDefinition: definition,
          resolution: { unavailable: [], labels: [] },
          version: 1,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        });
        expect(saved).not.toHaveProperty("nameKey");
        expect(yield* Effect.flip(read(b, other, saved.id))).toMatchObject({ status: 404 });
        expect(yield* Effect.flip(read(b, admin, saved.id))).toMatchObject({ status: 404 });
        expect(yield* Effect.flip(read(b, foreign, saved.id))).toMatchObject({ status: 404 });
        expect((yield* list(b, other, {})).items).toEqual([]);

        expect(
          yield* Effect.flip(edit(b, owner, saved.id, { version: 0, visibility: "shared" })),
        ).toMatchObject({ status: 409, currentVersion: 1 });
        const shared = yield* edit(b, owner, saved.id.toUpperCase(), {
          version: 1,
          visibility: "shared",
        });
        expect(shared).toMatchObject({
          id: saved.id,
          visibility: "shared",
          version: 2,
          isOwn: true,
          canEdit: true,
        });
        expect(yield* read(b, owner, saved.id.toUpperCase())).toMatchObject({ id: saved.id });
        expect(yield* read(b, other, saved.id)).toMatchObject({
          isOwn: false,
          canEdit: false,
          canDelete: true,
          createdBy: { userId: owner.id, name: "Owner" },
        });
        expect(yield* read(b, crew, saved.id)).toMatchObject({ canEdit: false, canDelete: false });
        expect(
          yield* Effect.flip(edit(b, other, saved.id, { version: 2, name: "Theirs" })),
        ).toMatchObject({ status: 403 });
        expect(
          yield* Effect.flip(edit(b, crew, saved.id, { version: 2, name: "Crew" })),
        ).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(remove(b, crew, saved.id, 2))).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(remove(b, owner, saved.id, 1))).toMatchObject({
          status: 409,
          currentVersion: 2,
        });
        expect((yield* list(b, crew, {}, counting(4).count)).items).toMatchObject([
          { id: saved.id, issueCount: { value: 4, atLeast: false } },
        ]);

        yield* remove(b, other, saved.id, 2);
        expect(yield* Effect.flip(read(b, owner, saved.id))).toMatchObject({ status: 404 });
        expect((yield* b.audits(owner.organisationId)).sort()).toEqual([
          "issueViewCreated",
          "issueViewDeleted",
          "issueViewUpdated",
        ]);
      }),
    ));

  test("compares names per owner with Unicode case and lets one versioned edit win", () =>
    run((b) =>
      Effect.gen(function* () {
        const { owner, other, foreign } = b.people;
        const alpha = yield* create(b, owner, personal("Älpha"));
        expect(yield* Effect.flip(create(b, owner, personal("älPHA")))).toMatchObject({
          status: 409,
        });
        expect(yield* create(b, other, personal("älPHA"))).toMatchObject({
          name: "älPHA",
          version: 1,
        });
        expect(yield* create(b, foreign, personal("ÄLPHA"))).toMatchObject({
          name: "ÄLPHA",
          version: 1,
        });
        const dotted = yield* create(b, owner, personal("İzmir"));
        expect(yield* Effect.flip(create(b, owner, personal("izmir")))).toMatchObject({
          status: 409,
        });
        expect(
          yield* Effect.flip(edit(b, owner, alpha.id, { version: 1, name: "IZMIR" })),
        ).toMatchObject({ status: 409 });
        expect(yield* edit(b, owner, alpha.id, { version: 1, name: "ÄLPHA" })).toMatchObject({
          name: "ÄLPHA",
          version: 2,
        });
        expect(
          yield* Effect.flip(edit(b, owner, alpha.id, { version: 1, name: "Stale" })),
        ).toMatchObject({ status: 409, currentVersion: 2 });

        const race = yield* Effect.all(
          ["Ömega", "Äther"].map((name) =>
            Effect.result(edit(b, owner, dotted.id, { version: 1, name })),
          ),
          { concurrency: "unbounded" },
        );
        const winners = race.filter(Result.isSuccess);
        expect(winners).toHaveLength(1);
        expect(race.filter(Result.isFailure).map((result) => result.failure)).toMatchObject([
          { status: 409, currentVersion: 2 },
        ]);
        const winner = winners[0]!.success.name;
        expect(yield* read(b, owner, dotted.id)).toMatchObject({ name: winner, version: 2 });
        expect(yield* Effect.flip(create(b, owner, personal(winner.toLowerCase())))).toMatchObject({
          status: 409,
        });
      }),
    ));

  test("rolls back a rename, a create and their audit rows when the audit write fails", () =>
    run((b) =>
      Effect.gen(function* () {
        const { owner } = b.people;
        const failing = failingAudit(b.store);
        const saved = yield* create(b, owner, personal("Original"));
        expect(
          yield* Effect.flip(
            changeViewWith(failing, owner, { id: saved.id, edit: { version: 1, name: "Changed" } }),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* read(b, owner, saved.id)).toMatchObject({ name: "Original", version: 1 });
        expect(yield* Effect.flip(create(b, owner, personal("ORIGINAL")))).toMatchObject({
          status: 409,
        });
        expect(
          yield* Effect.flip(changeViewWith(failing, owner, { create: personal("Draft") })),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* create(b, owner, personal("Draft"))).toMatchObject({
          name: "Draft",
          version: 1,
        });
        expect(yield* b.audits(owner.organisationId)).toHaveLength(2);

        yield* edit(b, owner, saved.id, { version: 1, name: "Changed" });
        expect(yield* read(b, owner, saved.id)).toMatchObject({ name: "Changed", version: 2 });
        expect(yield* b.audits(owner.organisationId)).toHaveLength(3);
      }),
    ));

  test("resolves stored references inside the organisation with typed hidden and former flags", () =>
    run((b) =>
      Effect.gen(function* () {
        const { owner, foreign } = b.people;
        const { refs } = b;
        const stored = yield* b.store.transaction(
          (tx) =>
            tx.insert(owner.organisationId, owner.id, {
              name: "Scoped",
              visibility: "personal",
              definition: {
                version: 2,
                tab: "all",
                projectId: refs.web,
                filters: {
                  creators: [refs.owner, refs.former, refs.foreignAdmin, refs.missing],
                  stateIds: [refs.stateWeb, refs.stateElsewhere],
                  labelIds: [refs.bug, refs.legacy, refs.foreignLabel, refs.missing],
                  projects: [refs.web, refs.archived, refs.foreignProject],
                  milestones: [refs.launch],
                  cycles: [refs.cycle],
                },
              },
            }),
          owner.organisationId,
        );
        const view = yield* read(b, owner, stored!.id);
        expect(view.effectiveDefinition).toMatchObject({
          projectId: refs.web,
          filters: {
            creators: [refs.owner, refs.former],
            stateIds: [refs.stateWeb],
            labelIds: [refs.bug, refs.legacy],
            projects: [refs.web, refs.archived],
            milestones: [refs.launch],
            cycles: [refs.cycle],
          },
        });
        expect(view.resolution.unavailable).toEqual([
          { filter: "creators", values: [refs.foreignAdmin, refs.missing], wholeFilter: false },
          { filter: "stateIds", values: [refs.stateElsewhere], wholeFilter: false },
          { filter: "labelIds", values: [refs.foreignLabel, refs.missing], wholeFilter: false },
          { filter: "projects", values: [refs.foreignProject], wholeFilter: false },
        ]);
        expect(view.resolution.labels).toEqual([
          {
            filter: "creators",
            value: refs.owner,
            label: "Owner",
            hidden: false,
            formerMember: false,
          },
          {
            filter: "creators",
            value: refs.former,
            label: "Former",
            hidden: false,
            formerMember: true,
          },
          {
            filter: "stateIds",
            value: refs.stateWeb,
            label: "In progress",
            hidden: false,
            formerMember: false,
          },
          { filter: "labelIds", value: refs.bug, label: "Bug", hidden: false, formerMember: false },
          {
            filter: "labelIds",
            value: refs.legacy,
            label: "Legacy",
            hidden: true,
            formerMember: false,
          },
          { filter: "projects", value: refs.web, label: "Web", hidden: false, formerMember: false },
          {
            filter: "projects",
            value: refs.archived,
            label: "Old",
            hidden: true,
            formerMember: false,
          },
          {
            filter: "milestones",
            value: refs.launch,
            label: "Launch",
            hidden: false,
            formerMember: false,
          },
          {
            filter: "cycles",
            value: refs.cycle,
            label: "Cycle 3",
            hidden: false,
            formerMember: false,
          },
        ]);
        expect(yield* Effect.flip(read(b, foreign, stored!.id))).toMatchObject({ status: 404 });

        const gone = yield* b.store.transaction(
          (tx) =>
            tx.insert(owner.organisationId, owner.id, {
              name: "Removed label",
              visibility: "personal",
              definition: { version: 2, tab: "all", filters: { labelIds: [refs.missing] } },
            }),
          owner.organisationId,
        );
        const removed = yield* read(b, owner, gone!.id);
        expect(removed.resolution.unavailable).toEqual([
          { filter: "labelIds", values: [refs.missing], wholeFilter: true },
        ]);
        expect(removed.effectiveDefinition.filters).toBeUndefined();
        const counted = counting(9);
        const page = yield* list(b, owner, {}, counted.count);
        expect(page.items.find(({ id }) => id === gone!.id)?.issueCount).toEqual({
          value: 0,
          atLeast: false,
        });
        expect(counted.calls).toHaveLength(1);

        expect(
          yield* Effect.flip(
            create(b, owner, {
              name: "Foreign label",
              visibility: "personal",
              definition: { version: 2, tab: "all", filters: { labelIds: [refs.foreignLabel] } },
            }),
          ),
        ).toMatchObject({ status: 400 });
        expect(
          yield* Effect.flip(
            create(b, owner, {
              name: "Foreign project",
              visibility: "personal",
              definition: { version: 2, tab: "all", projectId: refs.foreignProject },
            }),
          ),
        ).toMatchObject({ status: 400 });
        expect(
          yield* create(b, owner, {
            name: "Old project",
            visibility: "personal",
            definition: { version: 2, tab: "all", filters: { projects: [refs.archived] } },
          }),
        ).toMatchObject({ resolution: { labels: [{ hidden: true, formerMember: false }] } });
      }),
    ));

  test("counts matches through the effective filters and reports truncated totals", () =>
    run((b) =>
      Effect.gen(function* () {
        const { owner } = b.people;
        const { refs } = b;
        const saved = yield* create(b, owner, {
          name: "Active",
          visibility: "personal",
          definition: {
            version: 2,
            tab: "active",
            projectId: refs.web,
            q: "login",
            filters: {
              stateIds: [refs.stateWeb],
              priorities: [1],
              labelIds: [refs.bug],
              updatedWithin: "P7D",
              includeArchived: true,
            },
          },
        });
        const exact = counting(2);
        const first = yield* list(b, owner, {}, exact.count);
        expect(first.items.find(({ id }) => id === saved.id)?.issueCount).toEqual({
          value: 2,
          atLeast: false,
        });
        expect(exact.calls).toHaveLength(1);
        expect(exact.calls[0]).toMatchObject({
          project: refs.web,
          q: "login",
          state: [refs.stateWeb],
          stateType: ["unstarted", "started"],
          priority: [1],
          label: [refs.bug],
          includeArchived: true,
          parent: "none",
          order: "priority",
        });
        expect(exact.calls[0]!.updatedSince).toBeDefined();

        const truncated = counting(201);
        const more = yield* list(b, owner, {}, truncated.count);
        expect(more.items.find(({ id }) => id === saved.id)?.issueCount).toEqual({
          value: 200,
          atLeast: true,
        });

        const none = yield* create(b, owner, {
          name: "Completed only",
          visibility: "personal",
          definition: { version: 2, tab: "active", filters: { stateTypes: ["completed"] } },
        });
        const skipped = counting(9);
        const empty = yield* list(b, owner, {}, skipped.count);
        expect(empty.items.find(({ id }) => id === none.id)?.issueCount).toEqual({
          value: 0,
          atLeast: false,
        });
        expect(skipped.calls.map((query) => query.project)).toEqual([refs.web]);
      }),
    ));

  test("pages an owner's views by lowercase name and rejects a cursor from another viewer", () =>
    run((b) =>
      Effect.gen(function* () {
        const { owner, other } = b.people;
        for (const name of ["beta", "Alpha", "gamma"]) yield* create(b, owner, personal(name));
        const first = yield* list(b, owner, { limit: 2 });
        expect(first.items.map(({ name }) => name)).toEqual(["Alpha", "beta"]);
        expect(first.nextCursor).toBeString();
        const second = yield* list(b, owner, { limit: 2, cursor: first.nextCursor! });
        expect(second.items.map(({ name }) => name)).toEqual(["gamma"]);
        expect(second.nextCursor).toBeNull();
        expect(yield* Effect.flip(list(b, other, { cursor: first.nextCursor! }))).toMatchObject({
          status: 400,
        });
      }),
    ));

  test(
    "allows fifty views per owner and refuses the fifty-first",
    () =>
      run((b) =>
        Effect.gen(function* () {
          const { owner, other } = b.people;
          for (let index = 0; index < 50; index++) {
            yield* create(b, owner, personal(`View ${index}`));
          }
          expect(yield* Effect.flip(create(b, owner, personal("View 50")))).toMatchObject({
            status: 400,
          });
          expect(yield* create(b, other, personal("View 0"))).toMatchObject({ version: 1 });
        }),
      ),
    30_000,
  );
}

describe("SQLite issue views", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));

  test("stores a comparison key beside each name and keeps it on rollback", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db);
        const { owner } = b.people;
        const saved = yield* create(b, owner, personal("Älpha"));
        const keyOf = (id: string) =>
          db
            .select({ nameKey: sqlite.issueViews.nameKey })
            .from(sqlite.issueViews)
            .where(eq(sqlite.issueViews.id, id))
            .pipe(Effect.map(([row]) => row?.nameKey));
        expect(yield* keyOf(saved.id)).toBe("älpha");
        expect(
          yield* Effect.flip(
            changeViewWith(failingAudit(b.store), owner, {
              id: saved.id,
              edit: { version: 1, name: "Renamed" },
            }),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* keyOf(saved.id)).toBe("älpha");
        yield* edit(b, owner, saved.id, { version: 1, name: "Renamed" });
        expect(yield* keyOf(saved.id)).toBe("renamed");
      }),
    ));

  test("rejects a duplicate owner key written directly", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db);
        const { owner } = b.people;
        yield* create(b, owner, personal("Älpha"));
        const duplicate = yield* db
          .insert(sqlite.issueViews)
          .values({
            organisationId: owner.organisationId,
            ownerId: owner.id,
            name: "ALPHA",
            nameKey: "älpha",
            visibility: "personal",
            definition,
          })
          .onConflictDoNothing()
          .returning();
        expect(duplicate).toEqual([]);
      }),
    ));
});

describe.skipIf(!testDatabase)("PostgreSQL issue views", () => {
  cases(async (use) => {
    const fixture = await isolatedDatabase("issue_views_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db), use)).pipe(
          Effect.provide(databaseLayer(fixture.url)),
        ),
      );
    } finally {
      await fixture.drop();
    }
  });
});
