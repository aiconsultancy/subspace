import { describe, expect, it } from "vitest";

import { fetchIdentity } from "@/integrations/identity/api.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import {
  canAddChildPage,
  canManageProjectPages,
  canUnarchive,
  commentsReadOnly,
} from "./access.ts";

import type { DocumentHome } from "./types.ts";
import type { Persona } from "@/mocks/state.ts";

async function identityOf(persona: Persona) {
  const services = createTestServices();

  await signInAs(services, persona);

  return fetchIdentity(services.api);
}

const project = (key: string) => projects.find((item) => item.key === key);

const mobile: DocumentHome = {
  kind: "project",
  id: project("MOB")?.id ?? "",
  name: "Mobile app",
};

const client: DocumentHome = {
  kind: "initiative",
  id: initiativeIds.mobile,
  name: "Mobile client",
};

const scopedOwner = {
  role: "owner",
  source: "owner",
  fromInitiativeId: null,
  canEditWork: true,
  canManageSettings: false,
  canManageMembers: false,
  canTransferOwnership: false,
} as const;

const above = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: String(index),
    title: "Above",
  }));

const page = { home: mobile, archivedAt: null, path: above(1) };

describe("who may create and archive a project's pages", () => {
  it("is an administrator or the project's lead, while the project is active", async () => {
    const admin = await identityOf("admin");
    const lead = await identityOf("contributor");

    expect(canManageProjectPages(admin, project("MOB"))).toBe(true);
    expect(canManageProjectPages(lead, project("MOB"))).toBe(true);
    expect(canManageProjectPages(lead, project("PLAT"))).toBe(false);
    expect(canManageProjectPages(admin, project("LEG"))).toBe(false);
    expect(canManageProjectPages(admin, undefined)).toBe(false);
  });
});

describe("who may add a page below a document", () => {
  it("follows the project that is its home, and is nobody when that is an initiative", async () => {
    const lead = await identityOf("contributor");
    const admin = await identityOf("admin");

    expect(canAddChildPage(lead, page, project("MOB"))).toBe(true);
    expect(canAddChildPage(lead, page, project("PLAT"))).toBe(false);
    expect(canAddChildPage(admin, page, undefined)).toBe(false);
  });

  it("is nobody for a document at level five or archived", async () => {
    const admin = await identityOf("admin");

    const add = (change: Partial<typeof page>) =>
      canAddChildPage(admin, { ...page, ...change }, project("MOB"));

    expect(add({ path: above(3) })).toBe(true);
    expect(add({ path: above(4) })).toBe(false);
    expect(
      canAddChildPage(
        admin,
        { ...page, archivedAt: "2026-12-01T09:00:00Z" },
        project("MOB"),
      ),
    ).toBe(false);
  });
});

describe("who may unarchive a document", () => {
  const archived = { ...page, archivedAt: "2026-12-01T09:00:00Z" };

  it("is who may archive it: the lead or owner of its own home", async () => {
    const lead = await identityOf("contributor");
    const owner = await identityOf("owner");

    expect(canUnarchive(lead, archived, project("MOB"))).toBe(true);
    expect(canUnarchive(lead, page, project("MOB"))).toBe(false);
    expect(canUnarchive(lead, { ...archived, home: client }, undefined)).toBe(
      false,
    );
    expect(canUnarchive(owner, { ...archived, home: client }, undefined)).toBe(
      true,
    );
  });

  it("is the owner of an initiative whose settings only an administrator changes", async () => {
    const owner = await identityOf("owner");

    const scoped = {
      ...owner,
      initiatives: owner.initiatives.map((initiative) => ({
        ...initiative,
        access: scopedOwner,
      })),
    };

    expect(canUnarchive(scoped, { ...archived, home: client }, undefined)).toBe(
      true,
    );
  });

  it("is nobody for an archived initiative, which a scoped administrator's list leaves out", async () => {
    const admin = await identityOf("admin");

    const scoped = {
      ...admin,
      me: { ...admin.me, initiativeAccessMode: "scoped" as const },
    };

    const inArchived = {
      ...archived,
      home: { ...client, id: "00000000-0000-4000-8000-00000000dead" },
    };

    expect(canUnarchive(scoped, { ...archived, home: client }, undefined)).toBe(
      true,
    );
    expect(canUnarchive(scoped, inArchived, undefined)).toBe(false);
  });

  it("is an administrator alone for a document without a home", async () => {
    const lead = await identityOf("contributor");
    const admin = await identityOf("admin");

    expect(canUnarchive(lead, { ...archived, home: null }, undefined)).toBe(
      false,
    );
    expect(canUnarchive(admin, { ...archived, home: null }, undefined)).toBe(
      true,
    );
  });
});

describe("who may comment on a document", () => {
  const readOnly = (what: string) =>
    `Comments are read-only while the ${what} is archived.`;

  const viewers = "Viewers can read comments but not add them.";
  const launch: DocumentHome = { ...client, id: initiativeIds.platform };
  const held = { ...page, home: launch };

  it.each([
    ["contributor", null],
    ["viewer", viewers],
  ] as const)(
    "is decided by the access to its home, for a %s",
    async (persona, expected) => {
      const identity = await identityOf(persona);

      expect(commentsReadOnly(identity, page, project("PLAT"))).toBe(expected);
      expect(commentsReadOnly(identity, held, undefined)).toBe(expected);
    },
  );

  it("is nobody while the document or its home is archived", async () => {
    const admin = await identityOf("admin");
    const archived = { ...page, archivedAt: "2026-12-01T09:00:00Z" };
    const unlisted = { ...page, home: { ...launch, id: "unlisted" } };

    expect(commentsReadOnly(admin, archived, project("MOB"))).toBe(
      readOnly("document"),
    );
    expect(commentsReadOnly(admin, page, project("LEG"))).toBe(
      readOnly("project"),
    );
    expect(commentsReadOnly(admin, unlisted, undefined)).toBe(
      readOnly("initiative"),
    );
  });

  it("is left to the API while the home is not known", async () => {
    const viewer = await identityOf("viewer");
    const homeless = { ...page, home: null };

    expect(commentsReadOnly(viewer, page, undefined)).toBeNull();
    expect(commentsReadOnly(viewer, homeless, undefined)).toBeNull();
  });
});
