import { http, HttpResponse } from "msw";
import { server } from "@/test/msw-server.ts";
import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { identityQuery } from "./queries.ts";
import { describe, expect, it } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { failNext, setApiMode } from "@/mocks/state.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { fetchIdentity } from "./api.ts";
import {
  accessFor,
  describeRole,
  displayNameOf,
  withAccessRequired,
} from "./identity.ts";

import type { Persona } from "@/mocks/state.ts";

async function identityOf(persona: Persona) {
  const services = createTestServices();

  await signInAs(services, persona);

  return fetchIdentity(services.api);
}

describe("fetchIdentity", () => {
  it("primes the readable directory without treating every visible initiative as membership", async () => {
    const services = createTestServices();
    await signInAs(services);

    const items = [
      { id: "one", name: "One" },
      { id: "two", name: "Two" },
    ];

    server.use(
      http.get("*/api/v1/me", ({ request }) => {
        expect(new URL(request.url).searchParams.get("includeDirectory")).toBe(
          "true",
        );

        return HttpResponse.json({
          isAdmin: true,
          accessStatus: "available",
          directory: { items, memberIds: ["two"] },
        });
      }),
    );

    const identity = await services.queryClient.query(
      identityQuery(services.api),
    );

    expect(identity.initiatives).toStrictEqual([items[1]]);
    expect(
      services.queryClient.getQueryData(initiativeArchiveKey),
    ).toStrictEqual(items);
  });

  it("lists an administrator's initiatives by name and never makes them wait", async () => {
    const identity = await identityOf("admin");

    expect(identity.waiting).toBe(false);
    expect(identity.initiatives.map((item) => item.name)).toStrictEqual([
      "Mobile client",
      "Platform launch",
    ]);
  });

  it("makes someone in no initiative wait in scoped mode", async () => {
    const identity = await identityOf("waiting");

    expect(identity.waiting).toBe(true);
    expect(identity.initiatives).toStrictEqual([]);
  });

  it("never makes anyone wait in organisation mode, as the API sends an empty list", async () => {
    setApiMode("organisation");

    await expect(identityOf("waiting")).resolves.toMatchObject({
      waiting: false,
      initiatives: [],
    });
  });

  it("lists only memberships in organisation mode, with organisation-wide access", async () => {
    setApiMode("organisation");

    const identity = await identityOf("admin");

    // The administrator owns Platform launch but is a member of Mobile client only.
    expect(identity.initiatives.map((item) => item.name)).toStrictEqual([
      "Mobile client",
    ]);
    expect(identity.initiatives[0]?.access).toMatchObject({
      role: null,
      source: "organisationAdmin",
    });
  });

  it("passes on other failures", async () => {
    const services = createTestServices();

    await signInAs(services, "contributor");
    failNext({ status: 500, path: "/api/v1/me/initiatives", method: "GET" });

    await expect(fetchIdentity(services.api)).rejects.toMatchObject({
      kind: "server",
    });
  });
});

describe("describeRole", () => {
  it.each([
    ["admin", "Administrator"],
    ["contributor", "Contributor · Mobile client, Platform launch"],
    ["viewer", "Viewer · Platform launch"],
    ["waiting", "Awaiting access"],
  ] as const)("describes %s as %s", async (persona, role) => {
    expect(describeRole(await identityOf(persona))).toBe(role);
  });

  it("says Member where the initiatives carry no role", async () => {
    setApiMode("organisation");

    expect(describeRole(await identityOf("viewer"))).toBe(
      "Member · Platform launch",
    );
    expect(describeRole(await identityOf("waiting"))).toBe("Member");
  });
});

describe("accessFor", () => {
  it("lets an administrator do everything anywhere", async () => {
    const identity = await identityOf("admin");

    expect(accessFor(identity, null)).toMatchObject({
      canEditWork: true,
      canManageMembers: true,
    });
  });

  it("follows the initiative role in scoped mode", async () => {
    const identity = await identityOf("viewer");

    expect(accessFor(identity, initiativeIds.platform)).toMatchObject({
      role: "viewer",
      canEditWork: false,
    });
    expect(accessFor(identity, initiativeIds.mobile)).toBeNull();
  });

  it("lets members edit work everywhere in organisation mode", async () => {
    setApiMode("organisation");

    const identity = await identityOf("viewer");

    expect(accessFor(identity, initiativeIds.mobile)).toMatchObject({
      canEditWork: true,
      canManageMembers: false,
    });
  });

  it("gives someone waiting no access", async () => {
    expect(accessFor(await identityOf("waiting"), null)).toBeNull();
  });
});

describe("withAccessRequired", () => {
  it("makes a member wait but leaves an administrator alone", async () => {
    const member = await identityOf("contributor");
    const admin = await identityOf("admin");

    expect(withAccessRequired(member)).toMatchObject({
      waiting: true,
      initiatives: [],
    });
    expect(withAccessRequired(admin)).toBe(admin);
  });
});

describe("displayNameOf", () => {
  it("prefers the identity, then the account, then a placeholder", async () => {
    const identity = await identityOf("contributor");

    expect(displayNameOf(identity, "Account")).toBe("Rui Barros");
    expect(displayNameOf(undefined, " Account ")).toBe("Account");
    expect(displayNameOf(undefined, null)).toBe("Signed in");
  });
});
