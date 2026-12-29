import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as Sqlite } from "bun:sqlite";
import type { IssueFields } from "../src/issue-contract";
import { isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Issue = typeof IssueFields.Type;
type Hit = { id: string; identifier: string; title: string; projectKey: string };
type Project = { id: string; key: string };
type Group<T> = { items: T[]; hasMore: boolean };
type Search = { issues: Group<Hit>; decisions: Group<Hit>; projects: Group<Project> };
type Person = { token: string; userId: string };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`global search on ${engine}`, () => {
    let database: Awaited<ReturnType<typeof isolatedDatabase | typeof isolatedSqliteDatabase>>;
    let api: Awaited<ReturnType<typeof startApi>>;
    let admin: Person;
    let viewer: Person;
    let waiting: Person;
    let outsider: Person;
    let shared: Project;
    let hidden: Project;
    let moved: Issue;
    let previous: string;
    let sharedIssue: Issue;
    let exactDecision: Hit;

    async function json<T>(pending: Promise<Response>, status: number): Promise<T> {
      const response = await pending;
      const body = await response.text();
      expect(response.status, body).toBe(status);
      return JSON.parse(body) as T;
    }

    const read = <T>(path: string, who = admin) =>
      json<T>(api.call(`/api/v1${path}`, who.token), 200);
    const write = <T>(path: string, body: object, status = 201, method = "POST") =>
      json<T>(api.call(`/api/v1${path}`, admin.token, method, body), status);

    const search = (q: string, filters: Record<string, string> = {}, who = admin) =>
      read<Search>(`/search?${new URLSearchParams({ q, ...filters })}`, who);

    async function signIn(email: string, organisation = "example-search"): Promise<Person> {
      const { accessToken: token } = await json<{ accessToken: string }>(
        api.call("/api/v1/auth/dev/token", undefined, "POST", { email, organisation }),
        200,
      );
      const { userId } = await read<{ userId: string }>("/me", { token, userId: "" });
      return { userId, token };
    }

    beforeAll(async () => {
      database =
        engine === "sqlite" ? await isolatedSqliteDatabase() : await isolatedDatabase("search");
      api = await startApi(
        "url" in database ? database.url : undefined,
        {
          AUTH_PROVIDERS: "dev",
          ENABLE_DEV_AUTH: "true",
          ...("path" in database && {
            DATABASE_BACKEND: "sqlite",
            SQLITE_DATABASE_PATH: database.path,
          }),
        },
        undefined,
        undefined,
        crypto.getRandomValues(new Uint8Array(32)),
      );
      admin = await signIn("admin@example.test");
      viewer = await signIn("viewer@example.test");
      waiting = await signIn("waiting@example.test");
      outsider = await signIn("admin@example.test", "outside-search");
      const initiatives = await read<{ items: { id: string }[] }>("/me/initiatives");
      shared = await write<Project>("/projects", {
        key: "CMP",
        name: "Compass",
        initiativeId: initiatives.items[0]!.id,
      });
      hidden = await write<Project>("/projects", { key: "HID", name: "Compass private" });
      const issue = (project: Project, title: string, fields: object = {}) =>
        write<Issue>("/issues", {
          projectId: project.id,
          title,
          summary: "Example work",
          ...fields,
        });
      const decision = (project: Project, title: string, tags: string[]) =>
        write<Hit>("/decisions", {
          projectId: project.id,
          title,
          tags,
          decidedOn: "2026-11-01",
          decision: "body-only text",
        });
      const from = await issue(hidden, "Original issue");
      previous = from.identifier;
      const move = { destinationProjectId: shared.id, version: from.version };
      const { token } = await write<{ token: string }>(
        `/issues/${from.id}/move-preview`,
        move,
        200,
      );
      await write(`/issues/${from.id}/move`, { ...move, token }, 200);
      moved = await read<Issue>(`/issues/${from.id}`);
      sharedIssue = await issue(shared, "Compass issue", { summary: "Literal %_ value" });
      await issue(shared, "Mentions the former key", { summary: previous });
      await issue(shared, "Parallel work", { type: "tracker" });
      await issue(shared, "Parallel work");
      await issue(hidden, "Compass private issue");
      const archived = await issue(shared, "Compass archived issue");
      await write(`/issues/${archived.id}/archive`, {}, 200);
      exactDecision = await decision(shared, "Prefer the existing design", ["compass"]);
      await decision(hidden, "Compass private decision", []);

      const scope =
        "update organisations set initiative_access_mode = 'scoped' where id = (select organisation_id from users where id = $1)";
      if ("client" in database) await database.client.query(scope, [admin.userId]);
      else {
        const db = new Sqlite(database.path);
        try {
          db.query(scope).run(admin.userId);
        } finally {
          db.close();
        }
      }
      await write(
        `/projects/${shared.id}/members/${viewer.userId}`,
        { role: "viewer", version: 1 },
        200,
        "PUT",
      );
    }, 30_000);

    afterAll(async () => {
      await api?.close();
      await database?.drop();
    });

    test("distinguishes identical titles and includes decision context", async () => {
      const results = await search("Parallel work", {}, viewer);
      expect(results.issues.items).toHaveLength(2);
      for (const type of ["issue", "tracker"]) {
        expect(results.issues.items).toContainEqual(
          expect.objectContaining({
            type,
            title: "Parallel work",
            stateName: expect.any(String),
            stateType: expect.any(String),
          }),
        );
      }
      const hit = await search(exactDecision.identifier, {}, viewer);
      expect(hit.decisions.items[0]).toMatchObject({ status: "proposed", decidedOn: "2026-11-01" });
    });

    test("ranks exact and moved issue identifiers first and uses literal text", async () => {
      const alias = await search(previous.toLowerCase(), { types: "issues", limit: "1" });
      expect(alias.issues).toEqual({
        items: [expect.objectContaining({ id: moved.id })],
        hasMore: true,
      });
      expect(alias.decisions).toEqual({ items: [], hasMore: false });
      expect((await search(moved.id)).issues.items[0]?.identifier).toBe(moved.identifier);
      expect((await search(" %_ ")).issues.items.map(({ id }) => id)).toEqual([sharedIssue.id]);
      expect((await search("body-only")).decisions.items).toEqual([]);
      expect((await search(exactDecision.identifier.slice(0, -2))).decisions.items[0]?.id).toBe(
        exactDecision.id,
      );
      expect((await search(exactDecision.identifier.toLowerCase())).decisions.items[0]?.id).toBe(
        exactDecision.id,
      );
    });

    test("scopes every result group and treats hidden and missing projects alike", async () => {
      const results = await search("compass", {}, viewer);
      expect(results.issues.items.map(({ id }) => id)).toEqual([sharedIssue.id]);
      expect(results.decisions.items.map(({ id }) => id)).toEqual([exactDecision.id]);
      expect(results.projects.items.map(({ id }) => id)).toEqual([shared.id]);
      expect(await search("compass", { project: hidden.key }, viewer)).toEqual(
        await search("compass", { project: "NOPE" }, viewer),
      );
      const global = await search("compass", { project: shared.id });
      expect(global.issues.items.map(({ id }) => id)).toEqual([sharedIssue.id]);
      expect(global.projects.items.map(({ key }) => key)).toEqual([shared.key, hidden.key]);
      const foreign = await search("compass", {}, outsider);
      expect(Object.values(foreign).every(({ items, hasMore }) => !items.length && !hasMore)).toBe(
        true,
      );
      expect((await api.call("/api/v1/search?q=compass", waiting.token)).status).toBe(403);
      expect((await api.call("/api/v1/search?q=compass")).status).toBe(401);
    });

    test("rejects invalid limits, type selections and text", async () => {
      for (const query of [
        "",
        "q=%20",
        "q=%00",
        "q=atlas&limit=0",
        "q=atlas&limit=21",
        "q=atlas&types=issues,",
      ]) {
        expect((await api.call(`/api/v1/search?${query}`, admin.token)).status).toBe(400);
      }
    });
  });
}
