import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fixtures from "../docs/changes/initiative-access/http-fixtures.json";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";

describe.skipIf(!testDatabase)("published initiative access HTTP fixtures", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let provider: Awaited<ReturnType<typeof entraTenant>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  const organisation = "00000000-0000-4000-8000-000000000010";
  const tokens = new Map<string, string>();

  beforeAll(async () => {
    database = await isolatedDatabase("initiative_access_http_fixtures");
    provider = await entraTenant();
    api = await startApi(database.url, provider.env, provider.fetchRemote);
    for (const member of fixtures.seed.members)
      tokens.set(member.key, await provider.sign(member.userId, { name: member.displayName }));
  });
  afterAll(async () => {
    await api?.close();
    await database?.drop();
  });

  async function seed(setup?: (typeof fixtures.cases)[number]["setup"]) {
    const { client } = database;
    const { members, initiatives, project, decision } = fixtures.seed;
    const adminId = members.find(({ key }) => key === "admin")!.userId;
    await client.query("TRUNCATE organisations CASCADE");
    await client.query(
      "INSERT INTO organisations (id, provider, external_id, initiative_access_mode) VALUES ($1, 'entra', $2, $3)",
      [organisation, provider.tenant, setup?.mode ?? fixtures.seed.mode],
    );
    for (const member of members)
      await client.query(
        "INSERT INTO users (id, organisation_id, subject, display_name, role) VALUES ($1, $2, $1::uuid::text, $3, $4)",
        [member.userId, organisation, member.displayName, member.role],
      );
    for (const base of initiatives) {
      const overrides = setup?.initiativeOverrides as
        | Record<string, Partial<(typeof initiatives)[number]>>
        | undefined;
      const row = { ...base, ...overrides?.[base.id] };
      await client.query(
        "INSERT INTO initiatives (id, organisation_id, parent_id, owner_id, name, version) VALUES ($1, $2, $3, $4, $5, $6)",
        [row.id, organisation, row.parentId ?? null, row.ownerId, row.name, row.version],
      );
      for (const member of row.memberships)
        await client.query(
          "INSERT INTO initiative_memberships (organisation_id, initiative_id, user_id, role) VALUES ($1, $2, $3, $4)",
          [organisation, row.id, member.userId, member.role],
        );
    }
    await client.query(
      "INSERT INTO projects (id, organisation_id, key, name, initiative_id, lead_id, created_by_user_id, default_state_id) VALUES ($1, $2, $3, 'Example project', $4, $5, $5, gen_random_uuid())",
      [project.id, organisation, project.key, project.initiativeId, adminId],
    );
    await client.query(
      "INSERT INTO project_decisions (id, organisation_id, project_id, recorded_by_id, identifier, title, decision, decided_on, made_by_type, status, version, choices) VALUES ($1, $2, $3, $4, $5, 'Example decision', 'Make a choice', '2026-01-01', 'human', $6, $7, $8)",
      [
        decision.id,
        organisation,
        decision.projectId,
        adminId,
        "D-00001-" + project.key,
        decision.status,
        decision.version,
        decision.choices,
      ],
    );
  }

  type Example = Pick<(typeof fixtures.cases)[number], "caller" | "request" | "expect">;
  async function check({ caller, request, expect: expected }: Example) {
    const response = await api.call(
      request.path,
      tokens.get(caller),
      request.method,
      "body" in request ? request.body : undefined,
    );
    expect(response.status).toBe(expected.status);
    if ("bodyIncludes" in expected)
      expect(await response.json()).toMatchObject(expected.bodyIncludes!);
  }

  for (const example of fixtures.cases)
    test(example.name, async () => {
      await seed(example.setup);
      await check(example);
      if (example.followUp) await check(example.followUp);
    });
});
