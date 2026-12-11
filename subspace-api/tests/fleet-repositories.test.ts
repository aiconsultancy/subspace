import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OpenApi } from "effect/http-api";
import { documentedApi } from "../src/api";
import { fleetRepositoriesForbidden } from "../src/fleet-repositories";
import { mcpTools } from "../src/mcp-tools";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";

interface Versioned {
  id: string;
  version: number;
}

describe("the fleet repositories contract", () => {
  test("the route is documented as a paged, signed-in read by fleet reference", () => {
    const document = OpenApi.fromApi(documentedApi) as {
      paths: Record<
        string,
        Record<
          string,
          { security?: unknown; parameters?: { name: string }[]; description?: string }
        >
      >;
    };
    const route = document.paths["/api/v1/fleets/{reference}/repositories"]!;
    expect(Object.keys(route)).toEqual(["get"]);
    expect(route.get!.security).toEqual([{ bearer: [] }]);
    expect(route.get!.parameters!.map(({ name }) => name)).toEqual([
      "reference",
      "limit",
      "cursor",
    ]);
    expect(route.get!.description).toContain("nearest nonempty set of fleet assignments");
  });

  test("the MCP tool is read-only and takes a fleet reference and a page", () => {
    const tool = mcpTools.subspace_list_fleet_repositories;
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool.inputSchema).toMatchObject({
      required: ["reference"],
      properties: {
        reference: expect.any(Object),
        limit: expect.any(Object),
        cursor: expect.any(Object),
      },
    });
  });
});

describe.skipIf(!testDatabase)("fleet repositories over HTTP", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let admin: string;
  let member: string;

  beforeAll(async () => {
    database = await isolatedDatabase("fleet_repositories_http");
    const tenant = await entraTenant();
    admin = await tenant.sign(crypto.randomUUID(), {
      name: "Ada Admin",
      email: "ada@example.com",
      roles: ["Subspace.Admin"],
    });
    member = await tenant.sign(crypto.randomUUID(), {
      name: "Ben Member",
      email: "ben@example.com",
    });
    api = await startApi(
      database.url,
      { ...tenant.env, ENTRA_ADMIN_ROLE: "Subspace.Admin" },
      tenant.fetchRemote,
    );
  });
  afterAll(async () => {
    await api?.close();
    await database?.drop();
  });

  async function send<T>(expected: number, path: string, method = "GET", body?: unknown) {
    const response = await api.call(`/api/v1${path}`, admin, method, body);
    const text = await response.text();
    if (response.status !== expected)
      throw new Error(
        `${method} ${path}: received ${response.status}, expected ${expected}. ${text}`,
      );
    return (text ? JSON.parse(text) : undefined) as T;
  }

  test("an initiative's own list and its projects' links reach the fleet's list", async () => {
    const me = await send<{ userId: string }>(200, "/me");
    expect((await api.call("/api/v1/me", member)).status).toBe(200);
    const fleet = (slug: string) =>
      send<Versioned>(201, "/fleets", "POST", {
        slug,
        name: `Fleet ${slug}`,
        ircHost: "irc.example.com",
        ircPort: 6697,
        ircTls: true,
      });
    const alpha = await fleet("alpha");
    await fleet("bravo");

    const created = await send<Versioned>(201, "/initiatives", "POST", {
      name: "Alpha Programme",
      ownerId: me.userId,
    });
    const assigned = await send<Versioned>(200, `/initiatives/${created.id}/fleets`, "PUT", {
      fleetIds: [alpha.id],
      version: created.version,
    });
    await send(200, `/initiatives/${created.id}/repositories`, "PUT", {
      version: assigned.version,
      fleetCheckoutEnabled: false,
      repository: "example/direct",
    });
    const project = await send<Versioned>(201, "/projects", "POST", { key: "ALP", name: "Alpha" });
    const placed = await send<Versioned>(200, "/projects/ALP/initiative", "PUT", {
      initiativeId: created.id,
      version: project.version,
    });
    await send(200, "/projects/ALP/repositories", "PUT", {
      version: placed.version,
      repositories: ["example/app"],
    });

    const initiatives = [{ id: created.id, name: "Alpha Programme" }];
    expect(await send(200, "/fleets/alpha/repositories")).toEqual({
      items: [
        {
          repository: "example/app",
          url: "https://github.com/example/app",
          initiatives,
          projects: [{ id: project.id, key: "ALP", name: "Alpha", initiativeId: created.id }],
        },
        {
          repository: "example/direct",
          url: "https://github.com/example/direct",
          initiatives,
          projects: [],
        },
      ],
      nextCursor: null,
    });
    expect(await send(200, `/fleets/${alpha.id}/repositories?limit=1`)).toMatchObject({
      items: [{ repository: "example/app" }],
      nextCursor: expect.any(String),
    });
    expect(await send(200, "/fleets/bravo/repositories")).toEqual({ items: [], nextCursor: null });
    await send(404, "/fleets/missing/repositories");

    const refused = await api.call("/api/v1/fleets/alpha/repositories", member);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ detail: fleetRepositoriesForbidden });
  });
});
