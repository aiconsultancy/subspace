import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq, sql } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Redacted, Result, Schema } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase, type SelectedDatabaseValue } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { GithubIntegration, repoList, repositoryProjects, setRepos } from "../src/github";
import type { createGitHubClient } from "../src/github-app";
import { groupIssues } from "../src/issues";
import { changeProjectUpdate, listProjectUpdates } from "../src/planning";
import { getProject, listProjects, ProjectDetail } from "../src/projects";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type { GithubReadStore } from "../src/stores/github-read-settings/contract";
import {
  listDeploymentStatusesWith,
  listPullRequestsWith,
  repoListWith,
  repositoryProjectReferencesWith,
  repositoryProjectsWith,
  setRepositoriesWith,
} from "../src/stores/github-read-settings/policy";
import { githubReadSettingsPostgres } from "../src/stores/github-read-settings/postgres";
import { githubReadSettingsSqlite } from "../src/stores/github-read-settings/sqlite";
import type { isolatedDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Integration = (typeof GithubIntegration)["Service"];
type AppClient = ReturnType<typeof createGitHubClient>;
type Role = "admin" | "lead" | "editor" | "foreignAdmin";
type ProjectName = "web" | "other" | "archived" | "foreign";

const id = () => crypto.randomUUID();
const at = (iso: string) => new Date(iso);
const sha = "a".repeat(40);

function fixture() {
  const ids = {
    org: id(),
    foreignOrg: id(),
    members: { admin: id(), lead: id(), editor: id(), foreignAdmin: id() },
    projects: { web: id(), other: id(), archived: id(), foreign: id() },
    states: { web: id(), other: id(), archived: id(), foreign: id() },
    issues: { web: id(), other: id(), foreign: id() },
    pullRequests: { closing: id(), mentioning: id(), stale: id(), api: id(), foreign: id() },
  };
  const { org, foreignOrg, members, projects, states, issues, pullRequests } = ids;
  const done = id();
  const user = (userId: string, organisationId: string, displayName: string, role?: "admin") => ({
    id: userId,
    organisationId,
    subject: `${userId}@example.com`,
    displayName,
    ...(role ? { role } : {}),
  });
  return {
    ids,
    organisations: [org, foreignOrg].map((organisation) => ({
      id: organisation,
      provider: "dev" as const,
      externalId: organisation,
    })),
    users: [
      user(members.admin, org, "Ada Admin", "admin"),
      user(members.lead, org, "Lee Lead"),
      user(members.editor, org, "Eve Editor"),
      user(members.foreignAdmin, foreignOrg, "Fay Foreign", "admin"),
    ],
    projects: [
      {
        id: projects.web,
        organisationId: org,
        key: "WEB",
        name: "Web",
        leadId: members.lead,
        createdByUserId: members.admin,
        defaultStateId: states.web,
      },
      {
        id: projects.other,
        organisationId: org,
        key: "API",
        name: "API",
        leadId: members.admin,
        createdByUserId: members.admin,
        defaultStateId: states.other,
      },
      {
        id: projects.archived,
        organisationId: org,
        key: "OLD",
        name: "Old",
        leadId: members.admin,
        createdByUserId: members.admin,
        defaultStateId: states.archived,
        archivedAt: at("2026-11-01T00:00:00.000Z"),
        archivedByUserId: members.admin,
      },
      {
        id: projects.foreign,
        organisationId: foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: members.foreignAdmin,
        createdByUserId: members.foreignAdmin,
        defaultStateId: states.foreign,
      },
    ],
    states: [
      {
        id: done,
        organisationId: org,
        projectId: projects.web,
        name: "Done",
        type: "completed" as const,
        position: 0,
      },
      {
        id: states.web,
        organisationId: org,
        projectId: projects.web,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: states.other,
        organisationId: org,
        projectId: projects.other,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: states.archived,
        organisationId: org,
        projectId: projects.archived,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: states.foreign,
        organisationId: foreignOrg,
        projectId: projects.foreign,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
    ],
    issues: [
      issue(
        issues.web,
        org,
        projects.web,
        members.admin,
        states.web,
        "WEB-1",
        1,
        "Ship the web app",
      ),
      {
        ...issue(id(), org, projects.web, members.admin, states.web, "WEB-2", 2, "Old work"),
        archivedById: members.admin,
        archivedAt: at("2026-11-01T00:00:00.000Z"),
      },
      issue(id(), org, projects.web, members.admin, done, "WEB-3", 3, "Closed work"),
      {
        ...issue(id(), org, projects.web, members.admin, states.web, "WEB-4", 4, "Plan"),
        type: "tracker" as const,
      },
      issue(
        issues.other,
        org,
        projects.other,
        members.admin,
        states.other,
        "API-1",
        1,
        "Ship the API",
      ),
      issue(
        issues.foreign,
        foreignOrg,
        projects.foreign,
        members.foreignAdmin,
        states.foreign,
        "FOR-1",
        1,
        "Foreign work",
      ),
    ],
    repositories: [
      { organisationId: org, projectId: projects.web, repository: "example/app" },
      { organisationId: org, projectId: projects.web, repository: "example/api" },
      { organisationId: org, projectId: projects.other, repository: "example/api" },
      { organisationId: org, projectId: projects.archived, repository: "example/app" },
      { organisationId: foreignOrg, projectId: projects.foreign, repository: "example/app" },
    ],
    pullRequests: [
      pull(pullRequests.closing, org, "example/app", 1, "Fix WEB-1", "2026-11-03T09:00:00.000Z"),
      pull(
        pullRequests.mentioning,
        org,
        "example/app",
        2,
        "Mention WEB-1",
        "2026-11-02T09:00:00.000Z",
      ),
      pull(
        pullRequests.stale,
        org,
        "example/app",
        3,
        "Superseded WEB-1",
        "2026-11-04T09:00:00.000Z",
        "closed",
      ),
      pull(pullRequests.api, org, "example/api", 4, "API work", "2026-11-01T09:00:00.000Z"),
      pull(
        pullRequests.foreign,
        foreignOrg,
        "example/app",
        5,
        "Foreign FOR-1",
        "2026-11-01T09:00:00.000Z",
      ),
    ],
    pullRequestLinks: [
      link(org, issues.web, pullRequests.closing, "closes", ["title", "branch"], true),
      link(org, issues.web, pullRequests.mentioning, "mentions", ["body"], true),
      link(org, issues.web, pullRequests.stale, "mentions", ["body"], false),
      link(org, issues.other, pullRequests.api, "mentions", ["title"], true),
      link(foreignOrg, issues.foreign, pullRequests.foreign, "mentions", ["title"], true),
    ],
    deployments: [
      deployment(org, "example/app", 10, 100, "success", "production", "2026-11-01T10:00:00.000Z"),
      deployment(org, "example/app", 11, 110, "failure", "production", "2026-11-02T10:00:00.000Z"),
      deployment(org, "example/api", 12, 120, "success", "staging", "2026-11-02T10:00:00.000Z"),
      deployment(
        org,
        "example/unmapped",
        13,
        130,
        "success",
        "production",
        "2026-11-03T10:00:00.000Z",
      ),
      deployment(
        foreignOrg,
        "example/app",
        14,
        140,
        "success",
        "production",
        "2026-11-04T10:00:00.000Z",
      ),
    ],
  };
}

function issue(
  issueId: string,
  organisationId: string,
  projectId: string,
  createdById: string,
  stateId: string,
  identifier: string,
  number: number,
  title: string,
) {
  return {
    id: issueId,
    organisationId,
    projectId,
    createdById,
    stateId,
    title,
    summary: `${title} summary.`,
    identifier,
    number,
    version: 1,
  };
}

function pull(
  pullId: string,
  organisationId: string,
  repository: string,
  number: number,
  title: string,
  updated: string,
  state: "open" | "closed" = "open",
) {
  return {
    id: pullId,
    organisationId,
    repository,
    number,
    title,
    authorLogin: "ada",
    state,
    isDraft: false,
    headBranch: `feature/${number}`,
    baseBranch: "main",
    mergedAt: null,
    closedAt: state === "closed" ? at(updated) : null,
    githubUpdatedAt: at(updated),
    lastObservedAt: at(updated),
  };
}

function link(
  organisationId: string,
  issueId: string,
  pullRequestId: string,
  kind: "closes" | "mentions",
  sources: string[],
  active: boolean,
) {
  return {
    organisationId,
    issueId,
    pullRequestId,
    kind,
    sources,
    active,
    completion: "none" as const,
  };
}

function deployment(
  organisationId: string,
  repository: string,
  deploymentId: number,
  statusId: number,
  state: "success" | "failure",
  environment: string,
  occurred: string,
) {
  return {
    organisationId,
    repository,
    deploymentId,
    statusId,
    sha,
    environment,
    state,
    occurredAt: at(occurred),
  };
}

type Ids = ReturnType<typeof fixture>["ids"];

type Backend = {
  readonly store: GithubReadStore;
  readonly selected: SelectedDatabaseValue;
  readonly ids: Ids;
  readonly members: Record<Role, Member>;
  readonly version: (project: ProjectName) => Effect.Effect<number, unknown>;
  readonly repositories: (project: ProjectName) => Effect.Effect<string[], unknown>;
  readonly bump: (project: ProjectName) => Effect.Effect<void, unknown>;
};

function membersById(rows: readonly Member[], ids: Record<Role, string>): Record<Role, Member> {
  const member = (memberId: string) => rows.find((row) => row.id === memberId)!;
  return {
    admin: member(ids.admin),
    lead: member(ids.lead),
    editor: member(ids.editor),
    foreignAdmin: member(ids.foreignAdmin),
  };
}

function sqliteBackend(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const rows = yield* db.insert(sqlite.users).values(data.users).returning();
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(data.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db
      .insert(sqlite.issues)
      .values(data.issues.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* db.insert(sqlite.projectRepositories).values(data.repositories);
    yield* db.insert(sqlite.pullRequests).values(data.pullRequests);
    yield* db.insert(sqlite.pullRequestLinks).values(data.pullRequestLinks);
    yield* db.insert(sqlite.githubDeploymentStatuses).values(data.deployments);
    return {
      store: githubReadSettingsSqlite(db),
      selected: SelectedDatabase.of({
        backend: "sqlite",
        ...sqliteIssueActivity(db, () => Effect.void),
      }),
      ids: data.ids,
      members: membersById(rows, data.ids.members),
      version: (name: ProjectName) =>
        db
          .select({ version: sqlite.projects.version })
          .from(sqlite.projects)
          .where(eq(sqlite.projects.id, data.ids.projects[name]))
          .pipe(Effect.map(([row]) => row!.version)),
      repositories: (name: ProjectName) =>
        db
          .select({ repository: sqlite.projectRepositories.repository })
          .from(sqlite.projectRepositories)
          .where(eq(sqlite.projectRepositories.projectId, data.ids.projects[name]))
          .pipe(Effect.map((list) => list.map(({ repository }) => repository).sort())),
      bump: (name: ProjectName) =>
        db
          .update(sqlite.projects)
          .set({ version: sql`${sqlite.projects.version} + 1` })
          .where(eq(sqlite.projects.id, data.ids.projects[name]))
          .pipe(Effect.asVoid),
    } satisfies Backend;
  });
}

function postgresBackend(db: PgDb) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(postgres.organisations).values(data.organisations);
    const rows = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.issues).values(data.issues);
    yield* db.insert(postgres.projectRepositories).values(data.repositories);
    yield* db.insert(postgres.pullRequests).values(data.pullRequests);
    yield* db.insert(postgres.pullRequestLinks).values(data.pullRequestLinks);
    yield* db.insert(postgres.githubDeploymentStatuses).values(data.deployments);
    return {
      store: githubReadSettingsPostgres(db),
      selected: SelectedDatabase.of({ backend: "postgres", db }),
      ids: data.ids,
      members: membersById(rows, data.ids.members),
      version: (name: ProjectName) =>
        db
          .select({ version: postgres.projects.version })
          .from(postgres.projects)
          .where(eq(postgres.projects.id, data.ids.projects[name]))
          .pipe(Effect.map(([row]) => row!.version)),
      repositories: (name: ProjectName) =>
        db
          .select({ repository: postgres.projectRepositories.repository })
          .from(postgres.projectRepositories)
          .where(eq(postgres.projectRepositories.projectId, data.ids.projects[name]))
          .pipe(Effect.map((list) => list.map(({ repository }) => repository).sort())),
      bump: (name: ProjectName) =>
        db
          .update(postgres.projects)
          .set({ version: sql`${postgres.projects.version} + 1` })
          .where(eq(postgres.projects.id, data.ids.projects[name]))
          .pipe(Effect.asVoid),
    } satisfies Backend;
  });
}

const rollbackError = () =>
  new EffectDrizzleQueryError({
    query: "github read settings rollback",
    params: undefined,
    cause: new Error("failed before commit"),
  });

function fakeApp(answer: () => Promise<boolean>) {
  const calls: string[][] = [];
  const client: AppClient = {
    async requestEvidence() {
      throw new Error("No active requests.");
    },
    installedRepositories: async (repositories) => {
      calls.push([...repositories]);
      return answer();
    },
    pulls: async () => {
      throw new Error("pulls is not used by repository settings");
    },
  };
  return { client, calls };
}

function integrationWith(client: AppClient | null, organisationId?: string): Integration {
  return { secret: Redacted.make("fixture"), organisationId, installationId: undefined, client };
}

type Run = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

function cases(run: Run) {
  test("project detail agrees with separate visible reads and leaves list rows compact", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin, editor, foreignAdmin } = b.members;
        const initial = yield* getProject(editor, "WEB");
        expect(initial.latestUpdateAt).toBeNull();
        expect(initial.latestUpdateId).toBeNull();
        expect(initial.repositories).toEqual((yield* repoList(editor, "WEB")).items);
        const counts = yield* groupIssues(editor, {
          project: "WEB",
          groupBy: "stateType",
          stateType: ["triage", "backlog", "unstarted", "started"],
          limitPerGroup: 0,
        });
        expect(initial.openIssueCounts).toEqual({
          triage: 0,
          backlog: 0,
          unstarted: 2,
          started: 0,
        });
        for (const [type, count] of Object.entries(initial.openIssueCounts))
          expect(counts.groups.find((group) => group.stateType === type)?.count).toBe(count);

        for (const body of ["Initial plan", "Ready for review"])
          yield* changeProjectUpdate(admin, "WEB", { create: { body, health: "onTrack" } });
        const detail = Schema.encodeSync(ProjectDetail)(
          yield* getProject(editor, b.ids.projects.web),
        );
        const [latest] = (yield* listProjectUpdates(editor, "WEB", { limit: 1 })).items;
        expect(detail.latestUpdateId).toBe(latest!.id);
        expect(detail.latestUpdateAt).toBe(latest!.createdAt);
        expect((yield* getProject(editor, "API")).latestUpdateId).toBeNull();
        const { items } = yield* listProjects(editor, {});
        expect(items.find((project) => project.key === "WEB")).not.toHaveProperty(
          "openIssueCounts",
        );
        expect(yield* Effect.flip(getProject(foreignAdmin, b.ids.projects.web))).toMatchObject({
          status: 404,
        });
      }).pipe(Effect.provideService(SelectedDatabase, b.selected)),
    ));

  test("repository mutations bind values, isolate the project and tenant, and preserve empty-input behaviour", () =>
    run((b) =>
      Effect.gen(function* () {
        const org = b.ids.org.toUpperCase();
        const project = b.ids.projects.web.toUpperCase();
        const quoted = "example/owner's-tool";
        const start = yield* b.version("web");
        const mappings = () => b.store.reads((reads) => reads.repositories(org, project));
        yield* b.store.transaction((tx) =>
          Effect.gen(function* () {
            expect(() => tx.addRepositories(org, project, [])).toThrow(
              "values() must be called with at least one value",
            );
            yield* tx.setCheckoutEnabled(org, project, [], true);
            yield* tx.addRepositories(org, project, ["example/app", quoted, quoted]);
            yield* tx.setCheckoutEnabled(org, project, ["example/app", quoted], true);
            // Re-adding a conflict must not reset its checkout setting.
            yield* tx.addRepositories(org, project, ["example/app"]);
            yield* tx.setCheckoutEnabled(b.ids.foreignOrg, project, ["example/app"], false);
            yield* tx.removeRepositoriesExcept(b.ids.foreignOrg, project, []);
          }),
        );
        expect(yield* mappings()).toEqual([
          { repository: "example/api", fleetCheckoutEnabled: false },
          { repository: "example/app", fleetCheckoutEnabled: true },
          { repository: quoted, fleetCheckoutEnabled: true },
        ]);
        yield* b.store.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.removeRepositoriesExcept(org, project, [quoted]);
            yield* tx.setCheckoutEnabled(org, project, [quoted], false);
          }),
        );
        expect(yield* mappings()).toEqual([{ repository: quoted, fleetCheckoutEnabled: false }]);
        yield* b.store.transaction((tx) => tx.removeRepositoriesExcept(org, project, []));
        expect(yield* mappings()).toEqual([]);
        expect(yield* b.repositories("other")).toEqual(["example/api"]);
        expect(yield* b.repositories("archived")).toEqual(["example/app"]);
        expect(yield* b.repositories("foreign")).toEqual(["example/app"]);
        // These low-level operations do not own the project version bump.
        expect(yield* b.version("web")).toBe(start);
      }),
    ));

  test("repository settings run on the selected database", () =>
    run((b) =>
      Effect.gen(function* () {
        const selected = <A, E>(
          effect: Effect.Effect<A, E, SelectedDatabase | GithubIntegration>,
        ) =>
          Effect.provideService(
            Effect.provideService(effect, GithubIntegration, integrationWith(null)),
            SelectedDatabase,
            b.selected,
          );
        const version = yield* b.version("web");
        expect(yield* selected(repoList(b.members.editor, "WEB"))).toEqual(
          yield* repoListWith(b.store, b.members.editor, "WEB"),
        );
        expect(
          yield* selected(repositoryProjects(b.members.editor, { repository: "example/app" })),
        ).toEqual(
          yield* repositoryProjectsWith(b.store, b.members.editor, { repository: "example/app" }),
        );
        const changed = yield* selected(
          setRepos(b.members.admin, "WEB", { mode: "add", repository: "example/new", version }),
        );
        expect(changed).toMatchObject({ version: version + 1 });
        expect(changed.items.map(({ repository }) => repository)).toContain("example/new");
      }),
    ));

  test("lists a project's repositories for any member of its organisation and refuses other organisations", () =>
    run((b) =>
      Effect.gen(function* () {
        const version = yield* b.version("web");
        expect(yield* repoListWith(b.store, b.members.editor, "WEB")).toEqual({
          project: "WEB",
          version,
          supportsFleetCheckout: true,
          items: ["example/api", "example/app"].map((repository) => ({
            repository,
            githubRepositoryId: null,
            url: `https://github.com/${repository}`,
            archived: null,
            fleetCheckoutEnabled: false,
          })),
        });
        expect(
          yield* repoListWith(b.store, b.members.editor, b.ids.projects.web.toUpperCase()),
        ).toMatchObject({ project: "WEB", version });
        expect(
          yield* Effect.flip(repoListWith(b.store, b.members.foreignAdmin, "WEB")),
        ).toMatchObject({ status: 404, detail: "Project not found." });
        expect(yield* Effect.flip(repoListWith(b.store, b.members.admin, "FOR"))).toMatchObject({
          status: 404,
          detail: "Project not found.",
        });
        expect(yield* Effect.flip(repoListWith(b.store, b.members.admin, "NOPE"))).toMatchObject({
          status: 404,
          detail: "Project not found.",
        });
      }),
    ));

  test("refuses repository changes from members who are neither the lead nor an authorised administrator", () =>
    run((b) =>
      Effect.gen(function* () {
        const version = yield* b.version("web");
        const change = { mode: "add" as const, repository: "example/new", version };
        expect(
          yield* Effect.flip(
            setRepositoriesWith(b.store, integrationWith(null), b.members.editor, "WEB", change),
          ),
        ).toMatchObject({
          status: 403,
          detail: "Repository configuration requires the project lead or an organisation admin.",
        });
        expect(
          yield* Effect.flip(
            setRepositoriesWith(
              b.store,
              integrationWith(null),
              b.members.foreignAdmin,
              "WEB",
              change,
            ),
          ),
        ).toMatchObject({ status: 404, detail: "Project not found." });
        expect(
          yield* Effect.flip(
            setRepositoriesWith(
              b.store,
              integrationWith(null, b.ids.org),
              b.members.lead,
              "WEB",
              change,
            ),
          ),
        ).toMatchObject({
          status: 403,
          detail:
            "Repository configuration requires an administrator of the GitHub integration organisation.",
        });
        expect(
          yield* Effect.flip(
            setRepositoriesWith(
              b.store,
              integrationWith(null, b.ids.foreignOrg),
              b.members.admin,
              "WEB",
              change,
            ),
          ),
        ).toMatchObject({
          status: 403,
          detail:
            "Repository configuration requires an administrator of the GitHub integration organisation.",
        });
        expect(yield* b.version("web")).toBe(version);
        expect(yield* b.repositories("web")).toEqual(["example/api", "example/app"]);

        const byLead = yield* setRepositoriesWith(
          b.store,
          integrationWith(null),
          b.members.lead,
          "WEB",
          change,
        );
        expect(byLead.version).toBe(version + 1);
        const byAdmin = yield* setRepositoriesWith(
          b.store,
          integrationWith(null, b.ids.org),
          b.members.admin,
          "WEB",
          { ...change, repository: "example/admin", version: version + 1 },
        );
        expect(byAdmin.items.map(({ repository }) => repository)).toEqual([
          "example/admin",
          "example/api",
          "example/app",
          "example/new",
        ]);
      }),
    ));

  test("bumps the version once per change to the mapping and never for a no-op", () =>
    run((b) =>
      Effect.gen(function* () {
        const start = yield* b.version("web");
        const integration = integrationWith(null);
        const same = yield* setRepositoriesWith(b.store, integration, b.members.admin, "WEB", {
          version: start,
          repositories: ["Example/App", "example/api", "example/APP"],
        });
        expect(same).toEqual({
          project: "WEB",
          version: start,
          supportsFleetCheckout: true,
          items: ["example/api", "example/app"].map((repository) => ({
            repository,
            githubRepositoryId: null,
            url: `https://github.com/${repository}`,
            archived: null,
            fleetCheckoutEnabled: false,
          })),
        });
        expect(yield* b.version("web")).toBe(start);

        const added = yield* setRepositoriesWith(b.store, integration, b.members.admin, "WEB", {
          version: start,
          mode: "add",
          repository: "Example/New",
        });
        expect(added).toMatchObject({ version: start + 1 });
        expect(added.items.map(({ repository }) => repository)).toEqual([
          "example/api",
          "example/app",
          "example/new",
        ]);

        const removed = yield* setRepositoriesWith(b.store, integration, b.members.admin, "WEB", {
          version: start + 1,
          mode: "remove",
          repository: "example/APP",
        });
        expect(removed).toMatchObject({ version: start + 2 });

        const absent = yield* setRepositoriesWith(b.store, integration, b.members.admin, "WEB", {
          version: start + 2,
          mode: "remove",
          repository: "example/absent",
        });
        expect(absent).toMatchObject({ version: start + 2 });
        expect(yield* b.version("web")).toBe(start + 2);
        expect(yield* b.repositories("web")).toEqual(["example/api", "example/new"]);
        expect(yield* b.repositories("other")).toEqual(["example/api"]);
      }),
    ));

  test("refuses to map more than 50 repositories and leaves the mapping unchanged", () =>
    run((b) =>
      Effect.gen(function* () {
        const start = yield* b.version("web");
        const names = Array.from(
          { length: 50 },
          (_, i) => `example/bulk-${String(i).padStart(2, "0")}`,
        );
        const full = yield* setRepositoriesWith(
          b.store,
          integrationWith(null),
          b.members.admin,
          "WEB",
          {
            version: start,
            repositories: names,
          },
        );
        expect(full.version).toBe(start + 1);
        expect(
          yield* Effect.flip(
            setRepositoriesWith(b.store, integrationWith(null), b.members.admin, "WEB", {
              version: start + 1,
              mode: "add",
              repository: "example/bulk-50",
            }),
          ),
        ).toMatchObject({ status: 400, detail: "A project can map at most 50 repositories." });
        expect(yield* b.version("web")).toBe(start + 1);
        expect(yield* b.repositories("web")).toEqual([...names].sort());
      }),
    ));

  test("asks the App once for normalised names and writes nothing when it refuses or fails", () =>
    run((b) =>
      Effect.gen(function* () {
        const start = yield* b.version("web");
        const refused = fakeApp(async () => false);
        expect(
          yield* Effect.flip(
            setRepositoriesWith(b.store, integrationWith(refused.client), b.members.admin, "WEB", {
              version: start,
              repositories: ["Example/New", "example/new", "example/Other"],
            }),
          ),
        ).toMatchObject({
          status: 403,
          detail: "The GitHub App installation cannot access every requested repository.",
        });
        expect(refused.calls).toEqual([["example/new", "example/other"]]);

        const failing = fakeApp(async () => {
          throw new Error("network");
        });
        expect(
          yield* Effect.flip(
            setRepositoriesWith(b.store, integrationWith(failing.client), b.members.admin, "WEB", {
              version: start,
              mode: "add",
              repository: "example/new",
            }),
          ),
        ).toMatchObject({ status: 503, detail: "The GitHub App repository list is unavailable." });
        expect(failing.calls).toEqual([["example/new"]]);

        const removal = fakeApp(async () => true);
        yield* setRepositoriesWith(
          b.store,
          integrationWith(removal.client),
          b.members.admin,
          "WEB",
          {
            version: start,
            mode: "remove",
            repository: "example/app",
          },
        );
        expect(removal.calls).toEqual([]);
        expect(yield* b.version("web")).toBe(start + 1);
        expect(yield* b.repositories("web")).toEqual(["example/api"]);
      }),
    ));

  test("checks the version before the App lookup and again under the write lock", () =>
    run((b) =>
      Effect.gen(function* () {
        const start = yield* b.version("web");
        const stale = fakeApp(async () => true);
        expect(
          yield* Effect.flip(
            setRepositoriesWith(b.store, integrationWith(stale.client), b.members.admin, "WEB", {
              version: start - 1,
              mode: "add",
              repository: "example/new",
            }),
          ),
        ).toMatchObject({
          status: 409,
          detail: "The project version is stale.",
          currentVersion: start,
        });
        expect(stale.calls).toEqual([]);

        const racing = fakeApp(async () => {
          await Effect.runPromise(b.bump("web"));
          return true;
        });
        expect(
          yield* Effect.flip(
            setRepositoriesWith(b.store, integrationWith(racing.client), b.members.admin, "WEB", {
              version: start,
              mode: "add",
              repository: "example/new",
            }),
          ),
        ).toMatchObject({
          status: 409,
          detail: "The project version is stale.",
          currentVersion: start + 1,
        });
        expect(racing.calls).toHaveLength(1);
        expect(yield* b.version("web")).toBe(start + 1);
        expect(yield* b.repositories("web")).toEqual(["example/api", "example/app"]);
      }),
    ));

  test("the version compare-and-set refuses a stale version inside the write transaction", () =>
    run((b) =>
      Effect.gen(function* () {
        const start = yield* b.version("web");
        const stale = yield* b.store.transaction((tx) =>
          tx.bumpProject(b.ids.org, b.ids.projects.web, start - 1),
        );
        expect(stale).toBeUndefined();
        expect(yield* b.version("web")).toBe(start);
        expect(
          yield* b.store.transaction((tx) =>
            tx.bumpProject(b.ids.foreignOrg, b.ids.projects.web, start),
          ),
        ).toBeUndefined();
        expect(yield* b.version("web")).toBe(start);
        const bumped = yield* b.store.transaction((tx) =>
          tx.bumpProject(b.ids.org.toUpperCase(), b.ids.projects.web.toUpperCase(), start),
        );
        expect(bumped).toBe(start + 1);
        expect(yield* b.version("web")).toBe(start + 1);
      }),
    ));

  test("rolls back the version bump and the mapping removals when a later write fails", () =>
    run((b) =>
      Effect.gen(function* () {
        const failing: GithubReadStore = {
          ...b.store,
          transaction: (work) =>
            b.store.transaction((tx) =>
              work({
                ...tx,
                addRepositories: (organisationId, projectId, repositories) =>
                  Effect.andThen(
                    tx.addRepositories(organisationId, projectId, repositories),
                    Effect.fail(rollbackError()),
                  ),
              }),
            ),
        };
        const start = yield* b.version("web");
        expect(
          yield* Effect.flip(
            setRepositoriesWith(failing, integrationWith(null), b.members.admin, "WEB", {
              version: start,
              repositories: ["example/api"],
            }),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* b.version("web")).toBe(start);
        expect(yield* b.repositories("web")).toEqual(["example/api", "example/app"]);

        expect(
          yield* setRepositoriesWith(b.store, integrationWith(null), b.members.admin, "WEB", {
            version: start,
            repositories: ["example/api", "example/new"],
          }),
        ).toMatchObject({ version: start + 1 });
        expect(yield* b.repositories("web")).toEqual(["example/api", "example/new"]);
      }),
    ));

  test("lets one of two concurrent changes at the same version win", () =>
    run((b) =>
      Effect.gen(function* () {
        const start = yield* b.version("web");
        const change = (repository: string) =>
          setRepositoriesWith(b.store, integrationWith(null), b.members.admin, "WEB", {
            version: start,
            mode: "add",
            repository,
          });
        const race = yield* Effect.all(
          [change("example/first"), change("example/second")].map((attempt) =>
            Effect.result(attempt),
          ),
          { concurrency: "unbounded" },
        );
        const winners = race.filter(Result.isSuccess);
        const losers = race.filter(Result.isFailure);
        expect(winners).toHaveLength(1);
        expect(losers.map((result) => result.failure)).toMatchObject([
          { status: 409, currentVersion: start + 1 },
        ]);
        expect(yield* b.version("web")).toBe(start + 1);
        expect(yield* b.repositories("web")).toHaveLength(3);
      }),
    ));

  test("lists an issue's pull requests within its organisation, active only unless asked, paged by scope", () =>
    run((b) =>
      Effect.gen(function* () {
        const { pullRequests } = b.ids;
        const active = yield* listPullRequestsWith(b.store, b.members.editor, "WEB-1", {});
        expect(active.items.map(({ id: pullId }) => pullId)).toEqual([
          pullRequests.closing,
          pullRequests.mentioning,
        ]);
        expect(active.items[0]).toMatchObject({
          number: 1,
          url: "https://github.com/example/app/pull/1",
          referenceKind: "closes",
          referenceSources: ["title", "branch"],
          referenceActive: true,
          completion: "none",
          state: "open",
          repository: { owner: "example", name: "app", fullName: "example/app" },
        });

        const everything = yield* listPullRequestsWith(b.store, b.members.editor, "web-1", {
          includeInactive: true,
        });
        expect(everything.items.map(({ id: pullId }) => pullId)).toEqual([
          pullRequests.stale,
          pullRequests.closing,
          pullRequests.mentioning,
        ]);
        expect(everything.items[0]).toMatchObject({
          referenceActive: false,
          referenceKind: "mentions",
          state: "closed",
        });

        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = yield* listPullRequestsWith(b.store, b.members.editor, "WEB-1", {
            includeInactive: true,
            limit: 1,
            cursor,
          });
          seen.push(...page.items.map(({ id: pullId }) => pullId));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toEqual([pullRequests.stale, pullRequests.closing, pullRequests.mentioning]);

        const first = yield* listPullRequestsWith(b.store, b.members.editor, "WEB-1", {
          includeInactive: true,
          limit: 1,
        });
        expect(
          yield* Effect.flip(
            listPullRequestsWith(b.store, b.members.editor, "WEB-1", {
              cursor: first.nextCursor ?? undefined,
            }),
          ),
        ).toMatchObject({ status: 400, detail: "The cursor is invalid for these filters." });

        expect(
          (yield* listPullRequestsWith(b.store, b.members.admin, "API-1", {})).items.map(
            ({ id: pullId }) => pullId,
          ),
        ).toEqual([pullRequests.api]);
        expect(
          yield* Effect.flip(listPullRequestsWith(b.store, b.members.editor, "WEB-9", {})),
        ).toMatchObject({ status: 404, detail: "Issue not found." });
        expect(
          yield* Effect.flip(listPullRequestsWith(b.store, b.members.foreignAdmin, "WEB-1", {})),
        ).toMatchObject({ status: 404, detail: "Issue not found." });
        expect(
          yield* Effect.flip(
            listPullRequestsWith(b.store, b.members.admin, b.ids.issues.foreign, {}),
          ),
        ).toMatchObject({ status: 404, detail: "Issue not found." });
      }),
    ));

  test("lists deployment statuses for the project's mapped repositories, newest first, with scoped paging", () =>
    run((b) =>
      Effect.gen(function* () {
        const statuses = yield* listDeploymentStatusesWith(b.store, b.members.editor, "WEB", {});
        expect(statuses.items.map(({ statusId }) => statusId)).toEqual([120, 110, 100]);
        expect(statuses.items[0]).toMatchObject({
          repository: "example/api",
          deploymentId: 12,
          environment: "staging",
          state: "success",
          sha,
          occurredAt: "2026-11-02T10:00:00.000Z",
        });

        const first = yield* listDeploymentStatusesWith(b.store, b.members.editor, "WEB", {
          limit: 2,
        });
        expect(first.items.map(({ statusId }) => statusId)).toEqual([120, 110]);
        expect(first.nextCursor).not.toBeNull();
        const second = yield* listDeploymentStatusesWith(b.store, b.members.editor, "WEB", {
          limit: 2,
          cursor: first.nextCursor ?? undefined,
        });
        expect(second.items.map(({ statusId }) => statusId)).toEqual([100]);
        expect(second.nextCursor).toBeNull();
        expect(
          yield* Effect.flip(
            listDeploymentStatusesWith(b.store, b.members.admin, "API", {
              cursor: first.nextCursor ?? undefined,
            }),
          ),
        ).toMatchObject({ status: 400, detail: "The cursor is invalid for these filters." });

        const api = yield* listDeploymentStatusesWith(b.store, b.members.admin, "API", {});
        expect(api.items.map(({ statusId }) => statusId)).toEqual([120]);
        expect(
          yield* Effect.flip(
            listDeploymentStatusesWith(b.store, b.members.foreignAdmin, "WEB", {}),
          ),
        ).toMatchObject({ status: 404, detail: "Project not found." });
      }),
    ));

  test("scoped pull reads exclude links after their repository is unmapped", () =>
    run((b) =>
      Effect.gen(function* () {
        const { org, issues, projects, pullRequests } = b.ids;
        const issue = { id: issues.web, projectId: projects.web };
        const linked = (scoped: boolean) =>
          b.store.reads((reads) => reads.pullRequests(org, issue, false, scoped));

        expect((yield* linked(true)).map(({ pr }) => pr.id).toSorted()).toEqual(
          [pullRequests.closing, pullRequests.mentioning].toSorted(),
        );
        yield* b.store.transaction((edits) =>
          edits.removeRepositoriesExcept(org, projects.web, ["example/api"]),
        );
        expect(yield* linked(true)).toEqual([]);
        expect((yield* linked(false)).map(({ pr }) => pr.id).toSorted()).toEqual(
          [pullRequests.closing, pullRequests.mentioning].toSorted(),
        );
      }),
    ));

  test("lists projects mapped to a repository in key order, hiding archived projects unless asked", () =>
    run((b) =>
      Effect.gen(function* () {
        const app = yield* repositoryProjectsWith(b.store, b.members.editor, {
          repository: "Example/App",
        });
        expect(app.items.map(({ key }) => key)).toEqual(["WEB"]);
        expect(app.items[0]).toMatchObject({
          id: b.ids.projects.web,
          leadName: "Lee Lead",
          leadAvailable: true,
          archived: false,
        });

        const withArchived = yield* repositoryProjectsWith(b.store, b.members.editor, {
          repository: "example/app",
          includeArchived: true,
        });
        expect(withArchived.items.map(({ key }) => key)).toEqual(["OLD", "WEB"]);
        expect(withArchived.items[0]).toMatchObject({
          archived: true,
          archivedAt: "2026-11-01T00:00:00.000Z",
        });

        expect(
          (yield* repositoryProjectsWith(b.store, b.members.editor, {
            repository: "example/api",
          })).items.map(({ key }) => key),
        ).toEqual(["API", "WEB"]);

        const first = yield* repositoryProjectsWith(b.store, b.members.editor, {
          repository: "example/app",
          includeArchived: true,
          limit: 1,
        });
        expect(first.items.map(({ key }) => key)).toEqual(["OLD"]);
        const second = yield* repositoryProjectsWith(b.store, b.members.editor, {
          repository: "example/app",
          includeArchived: true,
          limit: 1,
          cursor: first.nextCursor ?? undefined,
        });
        expect(second.items.map(({ key }) => key)).toEqual(["WEB"]);
        expect(
          yield* Effect.flip(
            repositoryProjectsWith(b.store, b.members.editor, {
              repository: "example/app",
              cursor: first.nextCursor ?? undefined,
            }),
          ),
        ).toMatchObject({ status: 400, detail: "The cursor is invalid for these filters." });

        expect(
          yield* repositoryProjectsWith(b.store, b.members.editor, {
            repository: "example/unmapped",
          }),
        ).toMatchObject({ items: [] });
        const foreign = yield* repositoryProjectsWith(b.store, b.members.foreignAdmin, {
          repository: "example/app",
          includeArchived: true,
        });
        expect(foreign.items.map(({ key }) => key)).toEqual(["FOR"]);
      }),
    ));

  test("references active projects in requested repository order, without archived or foreign projects", () =>
    run((b) =>
      Effect.gen(function* () {
        const { org, foreignOrg, projects } = b.ids;
        expect(
          yield* repositoryProjectReferencesWith(b.store, org, [
            "Example/API",
            "example/app",
            "example/api",
            "example/unmapped",
          ]),
        ).toEqual([
          { repository: "example/api", id: projects.other, key: "API" },
          { repository: "example/api", id: projects.web, key: "WEB" },
          { repository: "example/app", id: projects.web, key: "WEB" },
        ]);
        expect(yield* repositoryProjectReferencesWith(b.store, org, [])).toEqual([]);
        expect(
          yield* repositoryProjectReferencesWith(b.store, foreignOrg, [
            "example/app",
            "example/APP",
          ]),
        ).toEqual([{ repository: "example/app", id: projects.foreign, key: "FOR" }]);
      }),
    ));
}

describe("SQLite GitHub repository settings", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("PostgreSQL GitHub repository settings", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  beforeAll(async () => {
    database = await (await import("./entra-stack")).isolatedDatabase("github_read_settings");
  });
  afterAll(async () => {
    await database.drop();
  });
  cases((use) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db), use)).pipe(
        Effect.provide(databaseLayer(database.url, 4)),
      ),
    ),
  );
});
