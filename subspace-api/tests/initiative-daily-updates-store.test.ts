import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Effect } from "effect";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, sqliteReadSnapshot, type SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import {
  initiativeDailyUpdateActivity,
  listInitiativeDailyUpdates,
  publishInitiativeDailyUpdate,
} from "../src/initiative-daily-updates";
import * as postgres from "../src/schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { dailyUpdatesSqlite } from "../src/stores/initiative-daily-updates/sqlite";
import { publishWith } from "../src/stores/initiative-daily-updates/policy";
import { localDatabase } from "./local-database";
import { withSqlite } from "./local-sqlite";

const testDatabase = process.env.TEST_DATABASE_URL;
const from = new Date("2026-11-30T12:00:00Z");
const during = new Date("2026-12-01T10:00:00Z");
const through = new Date("2026-12-01T12:00:00Z");
const window = { from: from.toISOString(), through: through.toISOString(), timeZone: "UTC" };
const reportDate = "2026-12-01";

function fixture() {
  const org = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const officerId = crypto.randomUUID();
  const fleet = { id: crypto.randomUUID(), organisationId: org, slug: "test", name: "Test fleet" };
  const initiative = {
    id: crypto.randomUUID(),
    organisationId: org,
    name: "Delivery",
    ownerId,
    fleetId: fleet.id,
  };
  const project = {
    id: crypto.randomUUID(),
    organisationId: org,
    name: "Web",
    key: "WEB",
    leadId: ownerId,
    initiativeId: initiative.id,
    createdByUserId: ownerId,
    defaultStateId: crypto.randomUUID(),
  };
  const officer = {
    id: officerId,
    organisationId: org,
    subject: "officer",
    displayName: "Test officer",
    agentRank: "rearAdmiral" as const,
    agentFleetId: fleet.id,
    agentFleet: fleet.slug,
    agentIrcNick: "test-officer",
    username: "test-officer",
    agentModel: "example-model",
    registeredById: ownerId,
  };
  const decision = {
    id: crypto.randomUUID(),
    organisationId: org,
    projectId: project.id,
    identifier: "WEB-D1",
    title: "Current title",
    decision: "Choose a design",
    context: "",
    why: "",
    implications: "",
    alternatives: "",
    recordedById: ownerId,
    madeByType: "human" as const,
    madeByUserId: ownerId,
    decidedOn: "2026-11-30",
  };
  const pull = {
    id: crypto.randomUUID(),
    organisationId: org,
    repository: "example/web",
    number: 1,
    title: "Initial pull",
    state: "open" as const,
    isDraft: false,
    headBranch: "feature",
    baseBranch: "main",
    githubUpdatedAt: during,
    lastObservedAt: during,
  };
  return {
    org,
    ownerId,
    fleet,
    initiative,
    project,
    officer,
    decision,
    pull,
    organisation: {
      id: org,
      provider: "dev" as const,
      externalId: org,
      initiativeAccessMode: "scoped" as const,
    },
    owner: { id: ownerId, organisationId: org, subject: "owner", displayName: "Owner" },
    revisions: [
      { number: 1, savedAt: from, snapshot: { title: "Historical title", status: "proposed" } },
      { number: 2, savedAt: through, snapshot: { title: "Cutoff title", status: "accepted" } },
    ].map((row) => ({
      ...row,
      organisationId: org,
      decisionId: decision.id,
      savedBy: {},
      changedFields: ["title"],
    })),
  };
}
type Fixture = ReturnType<typeof fixture>;
type Backend = {
  f: Fixture;
  member: Member;
  selected: (typeof SelectedDatabase)["Service"];
  changePull: (
    title: string,
    observed: Date,
    state?: "open" | "merged",
  ) => Effect.Effect<void, unknown>;
  observations: () => Effect.Effect<
    readonly { title: string | null; state: string | null }[],
    unknown
  >;
  archive: () => Effect.Effect<void, unknown>;
  revoke: () => Effect.Effect<void, unknown>;
  reportCount: () => Effect.Effect<number, unknown>;
  addPartner: () => Effect.Effect<Member, unknown>;
  addEmptyInitiatives: () => Effect.Effect<void, unknown>;
  viewer: () => Effect.Effect<void, unknown>;
  approval: () => Effect.Effect<void, unknown>;
  seedReports: () => Effect.Effect<void, unknown>;
  attribution: () => Effect.Effect<void, unknown>;
};

function partnerFixture(f: Fixture) {
  const fleet = { ...f.fleet, id: crypto.randomUUID(), slug: "partner", name: "Partner fleet" };
  const officer = {
    ...f.officer,
    id: crypto.randomUUID(),
    subject: "partner-officer",
    displayName: "Partner officer",
    username: "partner-officer",
    agentIrcNick: "partner-officer",
    agentFleet: fleet.slug,
    agentFleetId: fleet.id,
  };
  const assignment = { organisationId: f.org, initiativeId: f.initiative.id, fleetId: fleet.id };
  return { fleet, officer, assignment };
}

function attributionFixture(f: Fixture) {
  const foreign = {
    ...f.initiative,
    id: crypto.randomUUID(),
    name: "Other initiative",
    fleetId: null,
  };
  const otherProject = {
    ...f.project,
    id: crypto.randomUUID(),
    key: "OTHER",
    initiativeId: foreign.id,
  };
  const siblingProject = { ...f.project, id: crypto.randomUUID(), key: "SIBLING" };
  const states = {
    id: f.project.defaultStateId,
    organisationId: f.org,
    projectId: f.project.id,
    name: "Started",
    type: "started" as const,
    position: 0,
  };
  const issues = [1, 2].map((number) => ({
    id: crypto.randomUUID(),
    organisationId: f.org,
    projectId: f.project.id,
    number,
    identifier: `WEB-${number}`,
    title: `Issue ${number}`,
    summary: "Example",
    createdById: f.ownerId,
    stateId: states.id,
  }));
  const pulls = [
    {
      ...f.pull,
      id: crypto.randomUUID(),
      repository: "example/shared",
      number: 2,
      title: "Attributed shared PR",
    },
    {
      ...f.pull,
      id: crypto.randomUUID(),
      repository: "example/shared",
      number: 3,
      title: "Unattributed shared PR",
    },
    {
      ...f.pull,
      id: crypto.randomUUID(),
      repository: "example/misplaced",
      number: 4,
      title: "Wrong project mapping",
    },
  ];
  return {
    foreign,
    projects: [otherProject, siblingProject],
    states,
    issues,
    pulls,
    repositories: [
      { projectId: f.project.id, repository: "example/shared" },
      { projectId: otherProject.id, repository: "example/shared" },
      { projectId: otherProject.id, repository: "example/misplaced" },
      { projectId: siblingProject.id, repository: "example/misplaced" },
    ].map((row) => ({ ...row, organisationId: f.org })),
    links: [pulls[0]!, pulls[2]!].map((pull) => ({
      organisationId: f.org,
      issueId: issues[0]!.id,
      pullRequestId: pull.id,
      kind: "mentions" as const,
      sources: ["body"],
    })),
    activity: issues.map((issue, index) => ({
      organisationId: f.org,
      issueId: issue.id,
      actorId: f.ownerId,
      kind: "commented",
      data: {},
      createdAt: index ? through : from,
    })),
  };
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const f = fixture();
    yield* db.insert(sqlite.organisations).values(f.organisation);
    yield* db.insert(sqlite.users).values(f.owner);
    yield* db.insert(sqlite.fleets).values(f.fleet);
    const [member] = yield* db
      .insert(sqlite.users)
      .values({
        ...f.officer,
        ...agentNameValues({ name: f.officer.displayName }),
      })
      .returning();
    yield* db.insert(sqlite.initiatives).values(f.initiative);
    yield* db.insert(sqlite.initiativeMemberships).values({
      organisationId: f.org,
      initiativeId: f.initiative.id,
      userId: member!.id,
      role: "contributor",
    });
    yield* db.insert(sqlite.projects).values(f.project);
    yield* db.insert(sqlite.decisions).values({ ...f.decision, ...decisionTextValues(f.decision) });
    yield* db.insert(sqlite.decisionRevisions).values(f.revisions);
    yield* db.insert(sqlite.projectRepositories).values({
      organisationId: f.org,
      projectId: f.project.id,
      repository: f.pull.repository,
    });
    yield* db.insert(sqlite.pullRequests).values(f.pull);
    return {
      f,
      member: { ...member!, keyCredential: { id: crypto.randomUUID(), scopes: ["api"] } },
      selected: { backend: "sqlite", ...sqliteIssueActivity(db, () => Effect.void) },
      changePull: (title, observed, state = "open") =>
        db
          .update(sqlite.pullRequests)
          .set({ title, state, lastObservedAt: observed })
          .where(eq(sqlite.pullRequests.id, f.pull.id))
          .pipe(Effect.asVoid),
      observations: () =>
        db
          .select({
            title: sqlite.pullRequestActivity.title,
            state: sqlite.pullRequestActivity.state,
          })
          .from(sqlite.pullRequestActivity)
          .where(eq(sqlite.pullRequestActivity.pullRequestId, f.pull.id)),
      archive: () =>
        db
          .update(sqlite.initiatives)
          .set({ archived: true })
          .where(eq(sqlite.initiatives.id, f.initiative.id))
          .pipe(Effect.asVoid),
      revoke: () =>
        db
          .update(sqlite.users)
          .set({ active: false })
          .where(eq(sqlite.users.id, member!.id))
          .pipe(Effect.asVoid),
      addPartner: () =>
        Effect.gen(function* () {
          const { fleet, officer, assignment } = partnerFixture(f);
          yield* db.insert(sqlite.fleets).values(fleet);
          yield* db.insert(sqlite.initiativeFleets).values(assignment);
          const [partner] = yield* db
            .insert(sqlite.users)
            .values({ ...officer, ...agentNameValues({ name: officer.displayName }) })
            .returning();
          yield* db.insert(sqlite.initiativeMemberships).values({
            organisationId: f.org,
            initiativeId: f.initiative.id,
            userId: officer.id,
            role: "contributor",
          });
          return { ...partner!, keyCredential: { id: crypto.randomUUID(), scopes: ["api"] } };
        }),
      reportCount: () =>
        db
          .select()
          .from(sqlite.initiativeDailyUpdates)
          .pipe(Effect.map((rows) => rows.length)),
      addEmptyInitiatives: () =>
        Effect.gen(function* () {
          for (let i = 0; i < 26; i++) {
            const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
            yield* db
              .insert(sqlite.initiatives)
              .values({ ...f.initiative, id, name: `Empty ${i}` });
            yield* db.insert(sqlite.initiativeMemberships).values({
              organisationId: f.org,
              initiativeId: id,
              userId: member!.id,
              role: "contributor",
            });
          }
        }),
      viewer: () =>
        db
          .update(sqlite.initiativeMemberships)
          .set({ role: "viewer" })
          .where(
            and(
              eq(sqlite.initiativeMemberships.userId, member!.id),
              eq(sqlite.initiativeMemberships.initiativeId, f.initiative.id),
            ),
          )
          .pipe(Effect.asVoid),
      approval: () =>
        db
          .update(sqlite.decisions)
          .set({
            choices: sql`${JSON.stringify({ documentApproval: {} })}`,
          })
          .where(eq(sqlite.decisions.id, f.decision.id))
          .pipe(Effect.asVoid),
      seedReports: () =>
        db
          .insert(sqlite.initiativeDailyUpdates)
          .values(
            ["2026-11-28", "2026-11-29", "2026-11-30"].map((date) => ({
              organisationId: f.org,
              initiativeId: f.initiative.id,
              reportDate: date,
              authorId: member!.id,
              body: date,
            })),
          )
          .pipe(Effect.asVoid),
      attribution: () =>
        Effect.gen(function* () {
          const a = attributionFixture(f);
          yield* db.insert(sqlite.initiatives).values(a.foreign);
          yield* db.insert(sqlite.projects).values(a.projects);
          yield* db
            .insert(sqlite.states)
            .values({ ...a.states, ...workflowStateNameValues(a.states) });
          yield* db
            .insert(sqlite.issues)
            .values(a.issues.map((row) => ({ ...row, ...issueTextValues(row) })));
          yield* db.insert(sqlite.issueActivity).values(a.activity);
          yield* db.insert(sqlite.projectRepositories).values(a.repositories);
          yield* db.insert(sqlite.pullRequests).values(a.pulls);
          yield* db.insert(sqlite.pullRequestLinks).values(a.links);
        }),
    } satisfies Backend;
  });
}

function seedPostgres(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    const f = fixture();
    yield* db.insert(postgres.organisations).values(f.organisation);
    yield* db.insert(postgres.users).values(f.owner);
    yield* db.insert(postgres.fleets).values(f.fleet);
    const [member] = yield* db.insert(postgres.users).values(f.officer).returning();
    yield* db.insert(postgres.initiatives).values(f.initiative);
    yield* db.insert(postgres.initiativeMemberships).values({
      organisationId: f.org,
      initiativeId: f.initiative.id,
      userId: member!.id,
      role: "contributor",
    });
    yield* db.insert(postgres.projects).values(f.project);
    yield* db.insert(postgres.decisions).values(f.decision);
    yield* db.insert(postgres.decisionRevisions).values(f.revisions);
    yield* db.insert(postgres.projectRepositories).values({
      organisationId: f.org,
      projectId: f.project.id,
      repository: f.pull.repository,
    });
    yield* db.insert(postgres.pullRequests).values(f.pull);
    return {
      f,
      member: { ...member!, keyCredential: { id: crypto.randomUUID(), scopes: ["api"] } },
      selected: { backend: "postgres", db },
      changePull: (title, observed, state = "open") =>
        db
          .update(postgres.pullRequests)
          .set({ title, state, lastObservedAt: observed })
          .where(eq(postgres.pullRequests.id, f.pull.id))
          .pipe(Effect.asVoid),
      observations: () =>
        db
          .select({
            title: postgres.pullRequestActivity.title,
            state: postgres.pullRequestActivity.state,
          })
          .from(postgres.pullRequestActivity)
          .where(eq(postgres.pullRequestActivity.pullRequestId, f.pull.id)),
      archive: () =>
        db
          .update(postgres.initiatives)
          .set({ archived: true })
          .where(eq(postgres.initiatives.id, f.initiative.id))
          .pipe(Effect.asVoid),
      revoke: () =>
        db
          .update(postgres.users)
          .set({ active: false })
          .where(eq(postgres.users.id, member!.id))
          .pipe(Effect.asVoid),
      addPartner: () =>
        Effect.gen(function* () {
          const { fleet, officer, assignment } = partnerFixture(f);
          yield* db.insert(postgres.fleets).values(fleet);
          yield* db.insert(postgres.initiativeFleets).values(assignment);
          const [partner] = yield* db.insert(postgres.users).values(officer).returning();
          yield* db.insert(postgres.initiativeMemberships).values({
            organisationId: f.org,
            initiativeId: f.initiative.id,
            userId: officer.id,
            role: "contributor",
          });
          return { ...partner!, keyCredential: { id: crypto.randomUUID(), scopes: ["api"] } };
        }),
      reportCount: () =>
        db
          .select()
          .from(postgres.initiativeDailyUpdates)
          .pipe(Effect.map((rows) => rows.length)),
      addEmptyInitiatives: () =>
        Effect.gen(function* () {
          for (let i = 0; i < 26; i++) {
            const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
            yield* db
              .insert(postgres.initiatives)
              .values({ ...f.initiative, id, name: `Empty ${i}` });
            yield* db.insert(postgres.initiativeMemberships).values({
              organisationId: f.org,
              initiativeId: id,
              userId: member!.id,
              role: "contributor",
            });
          }
        }),
      viewer: () =>
        db
          .update(postgres.initiativeMemberships)
          .set({ role: "viewer" })
          .where(
            and(
              eq(postgres.initiativeMemberships.userId, member!.id),
              eq(postgres.initiativeMemberships.initiativeId, f.initiative.id),
            ),
          )
          .pipe(Effect.asVoid),
      approval: () =>
        db
          .update(postgres.decisions)
          .set({
            choices: sql`${JSON.stringify({ documentApproval: {} })}`,
          })
          .where(eq(postgres.decisions.id, f.decision.id))
          .pipe(Effect.asVoid),
      seedReports: () =>
        db
          .insert(postgres.initiativeDailyUpdates)
          .values(
            ["2026-11-28", "2026-11-29", "2026-11-30"].map((date) => ({
              organisationId: f.org,
              initiativeId: f.initiative.id,
              reportDate: date,
              authorId: member!.id,
              body: date,
            })),
          )
          .pipe(Effect.asVoid),
      attribution: () =>
        Effect.gen(function* () {
          const a = attributionFixture(f);
          yield* db.insert(postgres.initiatives).values(a.foreign);
          yield* db.insert(postgres.projects).values(a.projects);
          yield* db.insert(postgres.states).values(a.states);
          yield* db.insert(postgres.issues).values(a.issues);
          yield* db.insert(postgres.issueActivity).values(a.activity);
          yield* db.insert(postgres.projectRepositories).values(a.repositories);
          yield* db.insert(postgres.pullRequests).values(a.pulls);
          yield* db.insert(postgres.pullRequestLinks).values(a.links);
        }),
    } satisfies Backend;
  });
}

function cases(run: (use: (b: Backend) => Effect.Effect<void, unknown>) => Promise<void>) {
  test("both assigned fleets can discover the activity and share the first published briefing", () =>
    run((b) =>
      Effect.gen(function* () {
        const partner = yield* b.addPartner();
        const activity = yield* initiativeDailyUpdateActivity(
          partner,
          partner.agentFleetId!,
          window,
        );
        expect(activity.items.map((row) => row.initiativeId)).toEqual([b.f.initiative.id]);
        const first = yield* publishInitiativeDailyUpdate(
          partner,
          b.f.initiative.id,
          reportDate,
          window,
        );
        const duplicate = yield* publishInitiativeDailyUpdate(
          b.member,
          b.f.initiative.id,
          reportDate,
          window,
        );
        expect(duplicate).toEqual(first);
        expect(yield* b.reportCount()).toBe(1);
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("observations preserve exact title/state when GitHub's timestamp is unchanged; polling alone adds none", () =>
    run((b) =>
      Effect.gen(function* () {
        expect(yield* b.observations()).toEqual([{ title: "Initial pull", state: "open" }]);
        yield* b.changePull("Renamed pull", new Date("2026-12-01T10:30:00Z"));
        yield* b.changePull("Renamed pull", new Date("2026-12-01T11:00:00Z"));
        yield* b.changePull("Merged pull", through, "merged");
        expect(yield* b.observations()).toHaveLength(3);
        const activity = yield* initiativeDailyUpdateActivity(
          b.member,
          b.f.fleet.id.toUpperCase(),
          window,
        );
        expect(activity.items).toHaveLength(1);
        expect(activity.items[0]!.evidence).toEqual([
          {
            kind: "pullRequest",
            reference: "https://github.com/example/web/pull/1",
            title: "Renamed pull",
            state: "open",
            occurredAt: "2026-12-01T10:30:00.000Z",
          },
          {
            kind: "decision",
            reference: "WEB-D1",
            title: "Historical title",
            state: "proposed",
            occurredAt: from.toISOString(),
          },
        ]);
        const saved = yield* publishInitiativeDailyUpdate(
          b.member,
          b.f.initiative.id,
          reportDate,
          window,
        );
        expect(saved?.body).toContain("Historical title");
        expect(saved?.body).toContain("Renamed pull");
        expect(saved?.body).not.toContain("Cutoff title");
        expect(saved?.body).not.toContain("Merged pull");
        expect(
          yield* publishInitiativeDailyUpdate(b.member, b.f.initiative.id, reportDate, window),
        ).toEqual(saved);
        const page = yield* listInitiativeDailyUpdates(b.member, b.f.initiative.id, { limit: 1 });
        expect(page.items).toEqual([saved!]);
        expect(page.nextBefore).toBeNull();
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("signed officer, contributor grant, fleet ownership, current registration and archive checks guard publication", () =>
    run((b) =>
      Effect.gen(function* () {
        for (const member of [
          { ...b.member, keyCredential: undefined },
          { ...b.member, agentRank: "captain" as const },
          { ...b.member, agentFleetId: crypto.randomUUID() },
        ]) {
          const failure = yield* Effect.flip(
            publishInitiativeDailyUpdate(member, b.f.initiative.id, reportDate, window),
          );
          expect(failure).toMatchObject({ status: 403 });
        }
        const hidden = yield* Effect.flip(
          listInitiativeDailyUpdates(
            { ...b.member, id: crypto.randomUUID(), agentRank: null, agentFleetId: null },
            b.f.initiative.id,
            {},
          ),
        );
        // An unrelated member has no initiative access.
        expect(hidden).toMatchObject({ status: 404 });
        const ownerPage = yield* listInitiativeDailyUpdates(
          { ...b.member, id: b.f.ownerId, agentRank: null, agentFleetId: null },
          b.f.initiative.id,
          {},
        );
        expect(ownerPage.items).toEqual([]);
        yield* b.viewer();
        expect(
          yield* Effect.flip(
            publishInitiativeDailyUpdate(b.member, b.f.initiative.id, reportDate, window),
          ),
        ).toMatchObject({ status: 403 });
        expect(
          (yield* initiativeDailyUpdateActivity(b.member, b.f.fleet.id, window)).items,
        ).toEqual([]);
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("archived and inactive registrations cannot publish, and failed writes leave no report", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.archive();
        expect(
          yield* Effect.flip(
            publishInitiativeDailyUpdate(b.member, b.f.initiative.id, reportDate, window),
          ),
        ).toMatchObject({ status: 409 });
        yield* b.revoke();
        expect(
          yield* Effect.flip(
            publishInitiativeDailyUpdate(b.member, b.f.initiative.id, reportDate, window),
          ),
        ).toMatchObject({ status: 403 });
        expect(yield* b.reportCount()).toBe(0);
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("an empty evidence page still advances across all eligible initiative IDs", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.addEmptyInitiatives();
        const page = yield* initiativeDailyUpdateActivity(b.member, b.f.fleet.id, window);
        expect(page.items).toEqual([]);
        expect(page.nextAfter).toBe("00000000-0000-4000-8000-000000000024");
        const next = yield* initiativeDailyUpdateActivity(b.member, b.f.fleet.id, {
          ...window,
          after: page.nextAfter!,
        });
        expect(next.items.map((item) => item.initiativeId)).toEqual([b.f.initiative.id]);
        expect(next.nextAfter).toBeNull();
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("evidence uses half-open issue activity, excludes approval decisions and requires the linked project's repository", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.attribution();
        yield* b.approval();
        const activity = yield* initiativeDailyUpdateActivity(b.member, b.f.fleet.id, window);
        const evidence = activity.items.find(
          (item) => item.initiativeId === b.f.initiative.id,
        )!.evidence;
        expect(
          evidence
            .filter((row) => row.kind === "pullRequest")
            .map((row) => row.title)
            .sort(),
        ).toEqual(["Attributed shared PR", "Initial pull"]);
        expect(evidence.filter((row) => row.kind === "issue")).toEqual([
          {
            kind: "issue",
            reference: "WEB-1",
            title: "Issue 1",
            state: "Started",
            occurredAt: from.toISOString(),
          },
        ]);
        expect(evidence.some((row) => row.kind === "decision")).toBe(false);
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("date filters and exclusive date cursors page immutable reports without losing a date", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.seedReports();
        const page = yield* listInitiativeDailyUpdates(b.member, b.f.initiative.id, {
          from: "2026-11-29",
          through: "2026-11-30",
          limit: 1,
        });
        expect(page.items.map((row) => row.reportDate)).toEqual(["2026-11-30"]);
        expect(page.nextBefore).toBe("2026-11-30");
        const next = yield* listInitiativeDailyUpdates(b.member, b.f.initiative.id, {
          from: "2026-11-29",
          through: "2026-11-30",
          before: page.nextBefore!,
          limit: 1,
        });
        expect(next.items.map((row) => row.reportDate)).toEqual(["2026-11-29"]);
        expect(next.nextBefore).toBeNull();
        expect(
          yield* Effect.flip(
            listInitiativeDailyUpdates(b.member, b.f.initiative.id, {
              from: "2026-11-30",
              through: "2026-11-29",
            }),
          ),
        ).toMatchObject({ status: 400 });
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("empty windows publish nothing and malformed or still-open windows do not write", () =>
    run((b) =>
      Effect.gen(function* () {
        expect(
          yield* publishInitiativeDailyUpdate(b.member, b.f.initiative.id, "2026-11-29", {
            from: "2026-11-28T12:00:00Z",
            through: "2026-11-29T12:00:00Z",
            timeZone: "UTC",
          }),
        ).toBeUndefined();
        for (const invalid of [
          { ...window, from: window.through },
          { ...window, timeZone: "invalid-zone" },
          { ...window, from: "2026-11-28T12:00:00Z" },
        ])
          expect(
            yield* Effect.flip(
              publishInitiativeDailyUpdate(b.member, b.f.initiative.id, reportDate, invalid),
            ),
          ).toMatchObject({ status: 400 });
        const future = new Date(Date.now() + 3_600_000).toISOString();
        const pending = {
          from: new Date(Date.now()).toISOString(),
          through: future,
          timeZone: "UTC",
        };
        expect(
          yield* Effect.flip(
            publishInitiativeDailyUpdate(b.member, b.f.initiative.id, future.slice(0, 10), pending),
          ),
        ).toMatchObject({ status: 503 });
        expect(
          yield* Effect.flip(initiativeDailyUpdateActivity(b.member, b.f.fleet.id, pending)),
        ).toMatchObject({ status: 503 });
        expect(yield* b.reportCount()).toBe(0);
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));
}

describe("SQLite initiative daily updates", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(seedSqlite(db), use)));

  test("a read snapshot keeps historical evidence stable while another connection commits", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* seedSqlite(db);
        const writer = yield* openSqlite(path);
        yield* sqliteReadSnapshot(
          db.transaction((tx) =>
            Effect.gen(function* () {
              const store = dailyUpdatesSqlite(tx);
              yield* store.policy(b.member);
              yield* writer
                .update(sqlite.pullRequests)
                .set({
                  title: "Concurrent title",
                  lastObservedAt: new Date("2026-12-01T11:00:00Z"),
                })
                .where(eq(sqlite.pullRequests.id, b.f.pull.id));
              const evidence = yield* store.evidence(b.member, b.f.initiative.id, from, through);
              expect(evidence.find((row) => row.kind === "pullRequest")?.title).toBe(
                "Initial pull",
              );
            }),
          ),
        );
        const current = yield* initiativeDailyUpdateActivity(b.member, b.f.fleet.id, window).pipe(
          Effect.provideService(SelectedDatabase, b.selected),
        );
        expect(current.items[0]!.evidence.find((row) => row.kind === "pullRequest")?.title).toBe(
          "Concurrent title",
        );
      }),
    ));

  test("a publication rolls back with the surrounding write transaction", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const b = yield* seedSqlite(db);
        const aborted = yield* Effect.flip(
          db.transaction((tx) =>
            Effect.gen(function* () {
              const saved = yield* publishWith(
                dailyUpdatesSqlite(tx),
                b.member,
                b.f.initiative.id,
                reportDate,
                window,
              );
              expect(saved?.body).toContain("Initial pull");
              return yield* Effect.fail("abort");
            }),
          ),
        );
        expect(aborted).toBe("abort");
        expect(yield* b.reportCount()).toBe(0);
      }),
    ));
});
describe.skipIf(!testDatabase)("PostgreSQL initiative daily updates", () => {
  cases(async (use) => {
    const local = localDatabase(testDatabase!);
    const name = `daily_updates_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Client(local.settings(local.database));
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = local.urlFor(name);
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          migrate(db, {
            migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
          }),
        ).pipe(Effect.provide(databaseLayer(url))),
      );
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => Effect.flatMap(seedPostgres(db), use)).pipe(
          Effect.provide(databaseLayer(url)),
        ),
      );
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  });
});
