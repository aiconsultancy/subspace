import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { adminOnlyTools } from "../src/agent-listener";
import { mcpTools } from "../src/mcp-tools";
import {
  entraTenant,
  isolatedDatabase,
  signedInPerson,
  startApi,
  testDatabase,
} from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Person = Awaited<ReturnType<typeof signedInPerson>>;
type Item = { id: string; version: number };
type Tool = keyof typeof mcpTools;
type Page<T> = { items: T[]; nextCursor: string | null };
const accept = { Accept: "application/json, text/event-stream" };

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !testDatabase)(`MCP management on ${backend}`, () => {
    let cleanup: (() => Promise<void>) | undefined;
    let api: Awaited<ReturnType<typeof startApi>>;
    let admin: Person;
    let member: Person;

    beforeAll(async () => {
      const tenant = await entraTenant();
      const database =
        backend === "sqlite"
          ? await isolatedSqliteDatabase()
          : await isolatedDatabase("mcp_management");
      cleanup = database.drop;
      api = await startApi(
        "url" in database ? database.url : undefined,
        {
          ...tenant.env,
          ...("path" in database
            ? { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: database.path }
            : {}),
          ENTRA_ADMIN_ROLE: "Example.Admin",
        },
        tenant.fetchRemote,
      );
      admin = await signedInPerson(tenant, api, "Taylor", ["Example.Admin"]);
      member = await signedInPerson(tenant, api, "Morgan");
      const scope = "update organisations set initiative_access_mode = 'scoped'";
      if ("client" in database) await database.client.query(scope);
      else {
        using sqlite = new Database(database.path);
        sqlite.run(scope);
      }
    }, 20_000);

    afterAll(async () => {
      await api?.close();
      await cleanup?.();
    });

    async function rest<T>(
      status: number,
      path: string,
      method = "GET",
      body?: object,
      person = admin,
    ) {
      const response = await api.call(`/api/v1${path}`, person.token, method, body);
      const value = await response.json();
      expect(response.status, `${method} ${path}: ${JSON.stringify(value).slice(0, 500)}`).toBe(
        status,
      );
      return value as T;
    }

    async function rpc<T>(method: string, params?: object, person = admin) {
      const response = await api.call(
        "/mcp",
        person.token,
        "POST",
        { jsonrpc: "2.0", id: 1, method, params },
        accept,
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { result: T }).result;
    }

    async function call<T>(name: Tool, args: object, status = 200, person = admin) {
      const result = await rpc<{
        isError: boolean;
        structuredContent: T & { status?: number };
        content: { text: string }[];
      }>("tools/call", { name, arguments: args }, person);
      expect(
        result.isError,
        `${name}: ${JSON.stringify(result.structuredContent).slice(0, 500)}`,
      ).toBe(status !== 200);
      if (status !== 200) expect(result.structuredContent.status).toBe(status);
      else expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
      return result.structuredContent;
    }

    async function createInitiative(name: string, parentId?: string) {
      const initiative = await call<Item>("subspace_create_initiative", {
        name,
        ownerId: admin.id,
        parentId,
      });
      expect(initiative).not.toHaveProperty("description");
      return initiative;
    }

    async function createProject(key: string) {
      return rest<Item>(201, "/projects", "POST", { key, name: key });
    }

    test("discovers management tools and retains the existing tool names", async () => {
      const { tools } = await rpc<{
        tools: { name: string; annotations: { readOnlyHint: boolean }; inputSchema: unknown }[];
      }>("tools/list");
      const byName = new Map(tools.map((entry) => [entry.name, entry]));
      for (const name of [
        "subspace_list_initiative_catalogue",
        "subspace_get_initiative",
        "subspace_list_initiative_projects",
        "subspace_list_repository_projects",
        "subspace_list_initiative_repositories",
      ]) {
        expect(byName.get(name)?.annotations.readOnlyHint).toBe(true);
        expect(adminOnlyTools.has(name)).toBe(false);
      }
      for (const name of [
        "subspace_create_initiative",
        "subspace_update_initiative_channel_configuration",
        "subspace_set_initiative_fleets",
        "subspace_set_initiative_repository",
        "subspace_remove_initiative_repository",
        "subspace_set_project_fleet_checkout",
      ]) {
        expect(byName.get(name)?.annotations.readOnlyHint).toBe(false);
        expect(adminOnlyTools.has(name)).toBe(true);
      }
      for (const name of [
        "subspace_list_initiatives",
        "subspace_list_project_repositories",
        "subspace_set_project_repositories",
        "subspace_list_fleet_repositories",
        "subspace_list_project_members",
        "subspace_set_project_member",
        "subspace_remove_project_member",
        "subspace_list_issue_statuses",
        "subspace_replace_issue_statuses",
      ]) {
        expect(byName.has(name)).toBe(true);
      }
      expect(byName.get("subspace_delete_issue_status")?.inputSchema).toMatchObject({
        required: ["project", "stateId", "version"],
      });
      expect(await call("subspace_list_initiatives", {})).toMatchObject({
        items: expect.any(Array),
        nextCursor: null,
      });
    });

    test("pages initiatives, reads detail and respects versions, hierarchy and channel access", async () => {
      await call(
        "subspace_create_initiative",
        { name: "Unauthorised", ownerId: member.id },
        403,
        member,
      );
      const parent = await createInitiative("Navigation Programme");
      const child = await createInitiative("Navigation Delivery", parent.id);
      const page = await call<Page<Item>>("subspace_list_initiative_catalogue", {
        search: "Navigation",
        limit: 1,
      });
      expect(page.items).toHaveLength(1);
      expect(page.nextCursor).toBeString();
      const next = await call<Page<Item>>("subspace_list_initiative_catalogue", {
        search: "Navigation",
        limit: 1,
        cursor: page.nextCursor,
      });
      expect(new Set([...page.items, ...next.items].map(({ id }) => id))).toEqual(
        new Set([parent.id, child.id]),
      );
      await call("subspace_get_initiative", { initiativeId: parent.id }, 404, member);
      const updated = await call<Item>("subspace_update_initiative", {
        initiativeId: parent.id,
        version: parent.version,
        description: "Delivery plans",
      });
      expect(updated).toMatchObject({ version: parent.version + 1 });
      expect(updated).not.toHaveProperty("description");
      await call(
        "subspace_update_initiative",
        { initiativeId: parent.id, version: updated.version, parentId: child.id },
        400,
      );
      const channels = await call<Item>("subspace_update_initiative_channel_configuration", {
        initiativeId: parent.id,
        version: updated.version,
        channels: "#planning",
        addMemberUserIds: [member.id],
      });
      expect<unknown>(channels).toEqual({ id: parent.id, version: updated.version + 1 });
      const stale = await call<{ currentVersion: number }>(
        "subspace_update_initiative_channel_configuration",
        { initiativeId: parent.id, version: updated.version, channels: "#stale" },
        409,
      );
      expect(stale.currentVersion).toBe(channels.version);
      const readable = await call(
        "subspace_get_initiative",
        { initiativeId: parent.id },
        200,
        member,
      );
      expect(readable).toMatchObject({
        channels: "#planning",
        description: "Delivery plans",
      });
      const memberList = await call<Page<Item>>("subspace_list_initiatives", {}, 200, member);
      expect(memberList.items.map(({ id }) => id)).toContain(parent.id);
      await call(
        "subspace_update_initiative_channel_configuration",
        { initiativeId: parent.id, version: channels.version, channels: "#refused" },
        403,
        member,
      );

      const fleetInput = {
        name: "Navigation Fleet",
        slug: "navigation",
        ircHost: "irc.example.com",
        ircPort: 6697,
        ircTls: true,
      };
      const fleet = await call<Item>("subspace_create_fleet", { fleet: fleetInput });
      const { name, slug } = fleetInput;
      expect<unknown>(fleet).toEqual({ id: expect.any(String), version: 1, name, slug });
      const updatedFleet = await call<Item>("subspace_update_fleet", {
        reference: fleet.id,
        changes: { version: fleet.version, ircHost: "irc2.example.com" },
      });
      expect(updatedFleet).toEqual({ ...fleet, version: fleet.version + 1 });
      expect(await call("subspace_get_fleet", { reference: fleet.id })).toMatchObject({
        ircHost: "irc2.example.com",
      });
      const assigned = await call<Item>("subspace_set_initiative_fleets", {
        initiativeId: parent.id,
        version: channels.version,
        fleetIds: [fleet.id],
      });
      expect(assigned).toMatchObject({ fleetIds: [fleet.id] });
      expect(assigned).not.toHaveProperty("description");
      await call(
        "subspace_set_initiative_fleets",
        { initiativeId: parent.id, version: assigned.version, fleetIds: [] },
        403,
        member,
      );

      const archivedChild = await call<Item>("subspace_archive_initiative", {
        initiativeId: child.id,
        version: child.version,
      });
      const archived = await call<Item>("subspace_archive_initiative", {
        initiativeId: parent.id,
        version: assigned.version,
      });
      expect(archived).toMatchObject({ archived: true });
      expect(archived).not.toHaveProperty("description");
      const newProject = await createProject("NAV");
      await call(
        "subspace_set_project_initiative",
        { project: "NAV", initiativeId: parent.id, version: newProject.version },
        400,
      );
      expect(
        await call<Page<Item>>("subspace_list_initiative_catalogue", { search: "Navigation" }),
      ).toMatchObject({ items: [] });
      expect(
        (
          await call<Page<Item>>("subspace_list_initiative_catalogue", {
            search: "Navigation",
            includeArchived: true,
          })
        ).items,
      ).toHaveLength(2);
      await call(
        "subspace_unarchive_initiative",
        { initiativeId: child.id, version: archivedChild.version },
        409,
      );
      const restored = await call("subspace_unarchive_initiative", {
        initiativeId: parent.id,
        version: archived.version,
      });
      expect(restored).not.toHaveProperty("description");
      expect(
        await call("subspace_unarchive_initiative", {
          initiativeId: child.id,
          version: archivedChild.version,
        }),
      ).toMatchObject({ archived: false });
    });

    test("places projects, maps repositories and preserves direct project access", async () => {
      const initiative = await createInitiative("Platform Programme");
      const child = await createInitiative("Platform Delivery", initiative.id);
      const project = await createProject("PLAT");
      await call(
        "subspace_set_project_initiative",
        { project: "PLAT", initiativeId: initiative.id, version: project.version },
        404,
        member,
      );
      const placed = await call<Item>("subspace_set_project_initiative", {
        project: "PLAT",
        initiativeId: child.id,
        version: project.version,
      });
      expect(placed).toMatchObject({ initiativeId: child.id });
      expect(placed).not.toHaveProperty("description");
      expect(
        await call<Page<Item>>("subspace_list_initiative_projects", {
          initiativeId: initiative.id,
          scope: "direct",
        }),
      ).toMatchObject({ items: [] });
      expect(
        await call<Page<Item>>("subspace_list_initiative_projects", {
          initiativeId: initiative.id,
        }),
      ).toMatchObject({ items: [{ id: project.id }] });
      await call(
        "subspace_set_project_initiative",
        { project: "PLAT", initiativeId: null, version: project.version },
        409,
      );
      const membership = await call<Item>("subspace_set_project_member", {
        projectId: project.id,
        userId: member.id,
        role: "viewer",
        version: placed.version,
      });
      expect(await call("subspace_list_project_members", { projectId: project.id })).toMatchObject({
        items: [{ userId: member.id, role: "viewer" }],
      });
      const catalogue = await call<Item>("subspace_set_initiative_repository", {
        initiativeId: child.id,
        repository: "example/platform",
        fleetCheckoutEnabled: false,
        version: child.version,
      });
      expect<unknown>(catalogue).toEqual({ version: child.version + 1 });
      await call(
        "subspace_set_initiative_repository",
        {
          initiativeId: child.id,
          repository: "example/other",
          fleetCheckoutEnabled: false,
          version: catalogue.version,
        },
        403,
        member,
      );
      await call(
        "subspace_add_project_repository",
        { project: "PLAT", repository: "example/platform" },
        400,
      );
      const one = await call<Item>("subspace_add_project_repository", {
        project: "PLAT",
        repository: "example/platform",
        version: membership.version,
      });
      const two = await call<Item>("subspace_add_project_repository", {
        project: "PLAT",
        repository: "example/temp",
        version: one.version,
      });
      expect<unknown>(two).toEqual({ project: "PLAT", version: one.version + 1 });
      expect(await call("subspace_list_project_repositories", { project: "PLAT" })).toMatchObject({
        version: two.version,
        items: [{ repository: "example/platform" }, { repository: "example/temp" }],
      });
      await call(
        "subspace_remove_project_repository",
        { project: "PLAT", repository: "example/temp", version: one.version },
        409,
      );
      const kept = await call<Item>("subspace_remove_project_repository", {
        project: "PLAT",
        repository: "example/temp",
        version: two.version,
      });
      expect<unknown>(kept).toEqual({ project: "PLAT", version: two.version + 1 });
      const left = await call<Page<Item>>("subspace_list_project_repositories", {
        project: "PLAT",
      });
      expect(left.items).toHaveLength(1);
      expect(left.items[0]).toMatchObject({ repository: "example/platform" });
      const result = await call(
        "subspace_list_repository_projects",
        { repository: "EXAMPLE/PLATFORM" },
        200,
        member,
      );
      expect(result).toMatchObject({
        items: [
          {
            key: "PLAT",
            initiativeId: null,
            access: { role: "viewer", source: "direct", canEditWork: false },
          },
        ],
      });
      await call("subspace_list_initiative_repositories", { initiativeId: child.id }, 404, member);
      await call("subspace_list_project_members", { projectId: project.id }, 403, member);
      await call(
        "subspace_set_project_fleet_checkout",
        { project: "PLAT", repositories: ["example/platform"], version: kept.version },
        403,
        member,
      );
      const enabled = await call<Item>("subspace_set_project_fleet_checkout", {
        project: "PLAT",
        repositories: ["example/platform"],
        version: kept.version,
      });
      const catalog = await call<Item>("subspace_list_initiative_repositories", {
        initiativeId: child.id,
      });
      expect(catalog).toMatchObject({
        items: expect.arrayContaining([
          { repository: "example/platform", fleetCheckoutEnabled: true },
        ]),
      });
      await call(
        "subspace_remove_initiative_repository",
        { initiativeId: child.id, repository: "example/platform", version: catalog.version },
        409,
      );
      const archived = await rest<Item>(200, "/projects/PLAT/archive", "POST", {
        version: enabled.version,
      });
      await call(
        "subspace_add_project_repository",
        { project: "PLAT", repository: "example/archived", version: archived.version },
        409,
      );
      expect(
        await call<Page<Item>>("subspace_list_repository_projects", {
          repository: "example/platform",
        }),
      ).toMatchObject({ items: [] });
      expect(
        await call<Page<Item>>("subspace_list_repository_projects", {
          repository: "example/platform",
          includeArchived: true,
        }),
      ).toMatchObject({ items: [{ id: project.id }] });
      const restored = await rest<Item>(200, "/projects/PLAT/unarchive", "POST", {
        version: archived.version,
      });
      const unlinked = await call<Item>("subspace_set_project_repositories", {
        project: "PLAT",
        repositories: [],
        version: restored.version,
      });
      expect<unknown>(unlinked).toEqual({ project: "PLAT", version: restored.version + 1 });
      const latest = await call<Item>("subspace_list_initiative_repositories", {
        initiativeId: child.id,
      });
      const removed = await call("subspace_remove_initiative_repository", {
        initiativeId: child.id,
        repository: "example/platform",
        version: latest.version,
      });
      expect<unknown>(removed).toEqual({ version: latest.version + 1 });
      expect(
        await call("subspace_list_initiative_repositories", { initiativeId: child.id }),
      ).toMatchObject({ items: [{ repository: "example/temp", fleetCheckoutEnabled: false }] });
      await call("subspace_remove_project_member", {
        projectId: project.id,
        userId: member.id,
        version: unlinked.version,
      });
      await call("subspace_get_project", { project: "PLAT" }, 404, member);
    });

    test("deletes workflow states through the same versioned migration as REST", async () => {
      const initiative = await createInitiative("Workflow Programme");
      const created = await createProject("FLOW");
      const project = await call<Item>("subspace_set_project_initiative", {
        project: "FLOW",
        initiativeId: initiative.id,
        version: created.version,
      });
      type State = { id: string; name: string; type: string; isDefault: boolean };
      const states = await call<Page<State>>("subspace_list_issue_statuses", { project: "FLOW" });
      const replacement = states.items.find(({ type }) => type === "started")!;
      const defaultState = states.items.find(({ isDefault }) => isDefault)!;
      const edited = await call<Item>("subspace_replace_issue_statuses", {
        project: "FLOW",
        version: project.version,
        states: [
          ...states.items.map(({ id, name, type, isDefault }) => ({ id, name, type, isDefault })),
          { name: "Checking", type: "started", isDefault: false },
        ],
      });
      expect<unknown>(edited).toEqual({
        id: project.id,
        key: "FLOW",
        version: project.version + 1,
        defaultStateId: defaultState.id,
      });
      const current = await call<Page<State>>("subspace_list_issue_statuses", { project: "FLOW" });
      const target = current.items.find(({ name }) => name === "Checking")!;
      const issue = await call<{ identifier: string }>("subspace_create_issue", {
        project: "FLOW",
        title: "Validate reports",
        summary: "Confirm the reports have been checked.",
        stateId: target.id,
      });
      const blocker = await call<Item>("subspace_create_issue", {
        project: "FLOW",
        title: "Collect reports",
        summary: "Collect the reports to check.",
      });
      const waiting = await call<Item>("subspace_update_issue", {
        issue: issue.identifier,
        changes: { version: 1, relations: { add: { blockedBy: [blocker.id] } } },
      });
      expect(waiting).toMatchObject({ blocked: true });
      expect(
        await call("subspace_update_issue", {
          issue: issue.identifier,
          changes: { version: waiting.version, relations: { remove: { blockedBy: [blocker.id] } } },
        }),
      ).toMatchObject({ blocked: false });
      const { version } = await call<Item>("subspace_set_project_member", {
        projectId: project.id,
        userId: member.id,
        version: edited.version,
        role: "contributor",
      });
      await call(
        "subspace_delete_issue_status",
        { project: "FLOW", stateId: target.id, replacementStateId: replacement.id, version },
        403,
        member,
      );
      await call(
        "subspace_delete_issue_status",
        { project: "FLOW", stateId: defaultState.id, version },
        400,
      );
      await call(
        "subspace_delete_issue_status",
        { project: "FLOW", stateId: target.id, version },
        409,
      );
      await call(
        "subspace_delete_issue_status",
        {
          project: "FLOW",
          stateId: target.id,
          replacementStateId: replacement.id,
          version: project.version,
        },
        409,
      );
      const deleted = await call<Item & { key: string; defaultStateId: string }>(
        "subspace_delete_issue_status",
        {
          project: "FLOW",
          stateId: target.id,
          replacementStateId: replacement.id,
          version,
        },
      );
      expect(deleted).toEqual({
        id: project.id,
        key: "FLOW",
        version: version + 1,
        defaultStateId: defaultState.id,
      });
      expect(
        await call<{
          project: Item & { key: string; estimateScale: string };
          changes: { issuesMapped: number };
        }>("subspace_update_estimate_scale", {
          project: "FLOW",
          version: deleted.version,
          scale: "fibonacci",
        }),
      ).toEqual({
        project: {
          id: project.id,
          key: "FLOW",
          version: deleted.version + 1,
          estimateScale: "fibonacci",
        },
        changes: { issuesMapped: 0 },
      });
      const kinds = { spec: [{ model: "fixture-model", reasoning: "high" }] };
      expect<unknown>(
        await call("subspace_set_review_requirements", {
          project: "FLOW",
          version: deleted.version + 1,
          kinds,
        }),
      ).toEqual({ project: "FLOW", version: deleted.version + 2 });
      expect(await call("subspace_get_review_requirements", { project: "FLOW" })).toMatchObject({
        kinds,
      });
      const notes = "The collected reports cover the required checks.";
      const review = await call<Item>("subspace_record_review", {
        issue: issue.identifier,
        kind: "spec",
        model: "fixture-model",
        reasoning: "high",
        verdict: "approved",
        subject: "Reports",
        revision: "1",
        notes,
      });
      expect<unknown>(review).toEqual({
        id: expect.any(String),
        kind: "spec",
        verdict: "approved",
        subject: "Reports",
        revision: "1",
        documentId: null,
        documentRevision: null,
      });
      expect(await call("subspace_list_reviews", { issue: issue.identifier })).toMatchObject({
        items: [{ id: review.id, notes }],
      });
      const moved = await rest(200, `/issues/${issue.identifier}`);
      expect(moved).toMatchObject({ state: { id: replacement.id } });
      expect(
        (await call<Page<State>>("subspace_list_issue_statuses", { project: "FLOW" })).items.map(
          ({ id }) => id,
        ),
      ).not.toContain(target.id);
    });

    test("answers a move with the versions that the next edits need", async () => {
      await createProject("HERE");
      const { id: destinationProjectId } = await createProject("THERE");
      const file = (title: string, parentId?: string) =>
        call<Item & { identifier: string }>("subspace_create_issue", {
          project: "HERE",
          title,
          summary: "A moved issue",
          parentId,
        });
      const parent = await file("Parent");
      const child = await file("Child", parent.id);
      const { version } = await rest<Item>(200, `/issues/${parent.id}`);
      const move = { issue: parent.id, destinationProjectId, version };
      type MoveRow = Item & { oldIdentifier: string; newIdentifier: string };
      const { token, issues } = await call<{ token: string; issues: MoveRow[] }>(
        "subspace_preview_issue_move",
        move,
      );
      const receipt = await call<{ issue: Item; moved: Item[] }>("subspace_move_issue", {
        ...move,
        token,
      });
      expect(receipt.issue).not.toHaveProperty("description");
      expect(receipt.moved).toEqual(
        issues.map(({ id, oldIdentifier, newIdentifier, version }) => ({
          id,
          oldIdentifier,
          newIdentifier,
          version: version + 1,
        })),
      );
      expect(receipt.moved[0]!.version).toBe(receipt.issue.version);
      const edited = await call<Item>("subspace_update_issue", {
        issue: child.id,
        changes: { version: receipt.moved[1]!.version, title: "Edited after the move" },
      });
      const archived = await call<Item>("subspace_archive_issue", {
        issue: child.id,
        version: edited.version,
      });
      expect(archived).toMatchObject({
        version: edited.version + 1,
        archivedAt: expect.stringMatching(/^\d{4}-.+Z$/),
      });
      expect(archived).not.toHaveProperty("description");
      const restored = await call("subspace_unarchive_issue", {
        issue: child.id,
        version: archived.version,
      });
      expect(restored).toMatchObject({ version: archived.version + 1, archivedAt: null });
      expect(restored).not.toHaveProperty("description");
    });
  });
}
