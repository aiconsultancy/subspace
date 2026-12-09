import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acrossOrganisationLock,
  entraTenant,
  isolatedDatabase,
  startApi,
  testDatabase,
} from "./entra-stack";

describe.skipIf(!testDatabase)("initiative membership roles", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
  const appRole = "Example.Admin";
  let admin: { id: string; token: string };
  let member: typeof admin;
  let second: typeof admin;
  let organisationId: string;

  async function signIn(name: string, roles: string[] = []) {
    const token = await tenant.sign(crypto.randomUUID(), { name, roles });
    const response = await api.call("/api/v1/me", token);
    expect(response.status).toBe(200);
    const profile = await response.json();
    expect(profile.roleSource).toBe("token");
    expect(profile.role).toBe(roles.length > 0 ? "admin" : "member");
    expect(profile.isAdmin).toBe(roles.length > 0);
    return { id: profile.userId as string, token };
  }

  beforeAll(async () => {
    database = await isolatedDatabase("initiative_members");
    tenant = await entraTenant();
    api = await startApi(
      database.url,
      { ...tenant.env, ENTRA_ADMIN_ROLE: appRole },
      tenant.fetchRemote,
    );
    admin = await signIn("Example Admin", [appRole]);
    member = await signIn("Example Viewer");
    second = await signIn("Example Contributor");
    const { rows } = await database.client.query<{ organisation_id: string }>(
      "SELECT organisation_id FROM users WHERE id = $1",
      [admin.id],
    );
    organisationId = rows[0]!.organisation_id;
  });

  afterAll(async () => {
    await api?.close();
    await database?.drop();
  });

  async function create(name: string, options: object = {}) {
    const response = await api.call("/api/v1/initiatives", admin.token, "POST", {
      ownerId: admin.id,
      name,
      ...options,
    });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  }

  const roster = (id: string) => `/api/v1/initiatives/${id}/members`;
  const versions = async (id: string) => {
    const { rows } = await database.client.query<{ action: string; changes: object }>(
      "SELECT action, changes FROM audit_logs WHERE entity_type = 'initiative' AND entity_id = $1 ORDER BY (changes->>'version')::integer",
      [id],
    );
    return rows;
  };

  test("REST writes preserve viewers on legacy edits and audit only committed changes", async () => {
    const id = await create("Review");
    const path = `${roster(id)}/${member.id}`;
    const refused = await api.call(path, member.token, "PUT", { version: 1, role: "viewer" });
    expect(refused.status).toBe(403);
    const owner = await api.call(path, admin.token, "PUT", { version: 1, role: "owner" });
    expect(owner.status).toBe(400);
    const added = await api.call(path, admin.token, "PUT", { version: 1, role: "viewer" });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({
      initiativeId: id,
      version: 2,
      member: { userId: member.id, role: "viewer" },
    });

    const badVersion = await api.call(path, admin.token, "PUT", { version: 1, role: "viewer" });
    expect(badVersion.status).toBe(409);
    expect(await badVersion.json()).toMatchObject({ currentVersion: 2 });

    const legacy = await api.call(
      `/api/v1/initiatives/${id}/channel-configuration`,
      admin.token,
      "PATCH",
      { version: 2, addMemberUserIds: [member.id] },
    );
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ version: 2, memberUserIds: [member.id] });

    const listed = await api.call(roster(id), admin.token);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      ownerId: admin.id,
      version: 2,
      items: [{ userId: member.id, role: "viewer" }],
      nextCursor: null,
    });

    const removed = await api.call(`${path}?version=2`, admin.token, "DELETE");
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ initiativeId: id, version: 3, member: null });
    expect(await versions(id)).toEqual([
      {
        action: "initiative.memberAdded",
        changes: { userId: member.id, from: null, to: "viewer", version: 2 },
      },
      {
        action: "initiative.memberRemoved",
        changes: { userId: member.id, from: "viewer", to: null, version: 3 },
      },
    ]);
    const audit = await api.call(`/api/v1/audit?entityId=${id}`, member.token);
    expect(audit.status).toBe(200);
    expect(await audit.json()).toMatchObject({ items: [] });
  });

  test("an owner and legacy member ID use the same UUID regardless of casing", async () => {
    const id = await create("Canonical IDs", {
      ownerId: admin.id.toUpperCase(),
      channelConfiguration: { memberUserIds: [admin.id.toUpperCase()] },
    });
    const response = await api.call(roster(id), admin.token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ownerId: admin.id,
      items: [{ userId: admin.id, role: "contributor" }],
    });
  });

  test("roster cursors are bound to a version and archived branches are read-only", async () => {
    const id = await create("Planning", {
      channelConfiguration: { memberUserIds: [member.id, second.id] },
    });
    const first = await api.call(`${roster(id)}?limit=1`, admin.token);
    expect(first.status).toBe(200);
    const { nextCursor, items } = await first.json();
    expect(items).toHaveLength(1);
    expect(items[0].role).toBe("contributor");
    const next = await api.call(`${roster(id)}?limit=1&cursor=${nextCursor}`, admin.token);
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({
      items: [{ role: "contributor" }],
      nextCursor: null,
    });
    const child = await create("Delivery", { parentId: id });
    const archived = await api.call(`/api/v1/initiatives/${id}/archive`, admin.token, "POST", {
      version: 1,
    });
    expect(archived.status).toBe(200);
    const stale = await api.call(`${roster(id)}?limit=1&cursor=${nextCursor}`, admin.token);
    expect(stale.status).toBe(400);
    const refused = await api.call(`${roster(child)}/${member.id}`, admin.token, "PUT", {
      version: 1,
      role: "contributor",
    });
    expect(refused.status).toBe(409);
  });

  test("the MCP roster tools share REST authority and versions", async () => {
    const id = await create("Intake");
    const response = await api.call(
      "/mcp",
      admin.token,
      "POST",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "subspace_set_initiative_member",
          arguments: { initiativeId: id, userId: member.id, role: "viewer", version: 1 },
        },
      },
      { Accept: "application/json, text/event-stream" },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).result.isError).not.toBe(true);
    const list = await api.call(roster(id), admin.token);
    expect(await list.json()).toMatchObject({
      version: 2,
      items: [{ userId: member.id, role: "viewer" }],
    });
  });

  test("a legacy channel edit and a roster write compete for the same version", async () => {
    const id = await create("Concurrent changes");
    const responses = await Promise.all([
      api.call(`${roster(id)}/${member.id}`, admin.token, "PUT", {
        version: 1,
        role: "viewer",
      }),
      api.call(`/api/v1/initiatives/${id}/channel-configuration`, admin.token, "PATCH", {
        version: 1,
        addMemberUserIds: [member.id],
      }),
    ]);
    const results = new Map(
      await Promise.all(
        responses.map(async (response) => [response.status, await response.json()] as const),
      ),
    );
    expect(results.get(200)).toMatchObject({ version: 2 });
    expect(results.get(409)).toMatchObject({ currentVersion: 2 });
    expect(await versions(id)).toHaveLength(1);
  });

  test("an organisation admin cannot read a foreign roster or enrol a foreign member", async () => {
    const id = await create("Local initiative");
    const otherOrg = crypto.randomUUID();
    const otherUser = crypto.randomUUID();
    const otherInitiative = crypto.randomUUID();
    await database.client.query(
      "INSERT INTO organisations (id, provider, external_id) VALUES ($1, 'dev', $2)",
      [otherOrg, "external-example"],
    );
    await database.client.query(
      "INSERT INTO users (id, organisation_id, subject, display_name) VALUES ($1, $2, $3, $4)",
      [otherUser, otherOrg, "foreign-member", "Example Foreign Member"],
    );
    await database.client.query(
      "INSERT INTO initiatives (id, organisation_id, owner_id, name) VALUES ($1, $2, $3, $4)",
      [otherInitiative, otherOrg, otherUser, "Foreign initiative"],
    );
    const notFound = await api.call(roster(otherInitiative), admin.token);
    expect(notFound.status).toBe(404);
    const refused = await api.call(`${roster(id)}/${otherUser}`, admin.token, "PUT", {
      version: 1,
      role: "viewer",
    });
    expect(refused.status).toBe(400);
    expect(await versions(id)).toEqual([]);
  });

  test("the admin people view filters membership and activity is throttled", async () => {
    const waiting = await signIn("Example Waiting");
    const route = "/api/v1/users?view=initiativeAccess&membership=none";
    const refused = await api.call(route, member.token);
    expect(refused.status).toBe(403);
    const ordinary = await api.call("/api/v1/users", member.token);
    const ordinaryPerson = (await ordinary.json()).items.find(
      ({ id }: { id: string }) => id === waiting.id,
    );
    expect(ordinaryPerson).not.toHaveProperty("lastActiveAt");
    expect(ordinaryPerson).not.toHaveProperty("initiativeMemberships");

    async function readWaiting() {
      const response = await api.call(route, admin.token);
      expect(response.status).toBe(200);
      const { items } = await response.json();
      return items.find(({ id }: { id: string }) => id === waiting.id);
    }

    const initial = await readWaiting();
    expect(initial).toMatchObject({ initiativeMemberships: [], ownedInitiativeIds: [] });
    expect(typeof initial.lastActiveAt).toBe("string");
    await api.call("/api/v1/me", waiting.token);
    expect((await readWaiting()).lastActiveAt).toBe(initial.lastActiveAt);
    await database.client.query(
      "UPDATE member_activity SET last_active_at = clock_timestamp() - interval '6 minutes' WHERE user_id = $1",
      [waiting.id],
    );
    const rejected = await api.call(route, waiting.token);
    expect(rejected.status).toBe(403);
    expect((await readWaiting()).lastActiveAt < initial.lastActiveAt).toBe(true);
    await api.call("/api/v1/me", waiting.token);
    expect((await readWaiting()).lastActiveAt >= initial.lastActiveAt).toBe(true);
    const id = await create("Onboarding", {
      channelConfiguration: { memberUserIds: [waiting.id] },
    });
    expect(await readWaiting()).toBeUndefined();
    const all = await api.call("/api/v1/users?view=initiativeAccess", admin.token);
    expect((await all.json()).items).toContainEqual(
      expect.objectContaining({
        id: waiting.id,
        initiativeMemberships: [{ initiativeId: id, role: "contributor" }],
      }),
    );
  });

  test("lists other administrators only in the administrator's access roster", async () => {
    const entraAdmin = await signIn("Example Entra Admin", [appRole]);
    const fullAdmin = await signIn("Example Provisioned Admin", [appRole]);
    await database.client.query("UPDATE users SET role = 'admin' WHERE id = $1", [fullAdmin.id]);
    const route = "/api/v1/users?view=initiativeAccess";
    const response = await api.call(route, admin.token);
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: entraAdmin.id, isAdmin: true, isAdminForAllSignIns: false }),
        expect.objectContaining({ id: fullAdmin.id, isAdmin: true, isAdminForAllSignIns: true }),
        expect.objectContaining({ id: member.id, isAdmin: false }),
      ]),
    );
    const waiting = await api.call(`${route}&membership=none`, admin.token);
    expect(waiting.status).toBe(200);
    const { items } = await waiting.json();
    expect(items).toContainEqual(expect.objectContaining({ id: entraAdmin.id }));
    expect(items).not.toContainEqual(expect.objectContaining({ id: fullAdmin.id }));
    const directory = await api.call("/api/v1/users", admin.token);
    expect(directory.status).toBe(200);
    expect((await directory.json()).items).not.toContainEqual(
      expect.objectContaining({ isAdmin: expect.anything() }),
    );
  });

  test("continues people pages in bytewise name order", async () => {
    const firstName = await signIn("Ａlex");
    const lastName = await signIn("𐐀na");
    const route = "/api/v1/users?view=initiativeAccess";
    const response = await api.call(route, admin.token);
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as { items: { id: string }[] };
    const limit = items.length - 1;
    const paged = await api.call(`${route}&limit=${limit}`, admin.token);
    expect(paged.status).toBe(200);
    const first = await paged.json();
    expect(first.items).toHaveLength(limit);
    expect(first.items.at(-1)).toMatchObject({ id: firstName.id });
    expect(first.nextCursor).not.toBeNull();
    const next = await api.call(`${route}&limit=${limit}&cursor=${first.nextCursor}`, admin.token);
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ items: [{ id: lastName.id }], nextCursor: null });
  });

  test("an admin deactivated while waiting for the organisation lock cannot write roles", async () => {
    const id = await create("Review queue");
    const tempAdmin = await signIn("Temporary Admin", [appRole]);
    const response = await acrossOrganisationLock(
      database.url,
      organisationId,
      () =>
        api.call(`${roster(id)}/${member.id}`, tempAdmin.token, "PUT", {
          version: 1,
          role: "viewer",
        }),
      async () => {
        await database.client.query("UPDATE users SET active = false WHERE id = $1", [
          tempAdmin.id,
        ]);
      },
    );
    expect(response?.status).toBe(403);
    expect(await versions(id)).toEqual([]);
  });
});
