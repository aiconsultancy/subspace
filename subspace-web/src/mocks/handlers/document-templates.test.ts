import { describe, expect, it } from "vitest";

import { templateIds } from "@/mocks/fixtures/document-templates.ts";
import { customTypeIds } from "@/mocks/fixtures/document-types.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type {
  DocumentTemplate,
  DocumentTemplateSummary,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

interface Refusal {
  readonly detail?: string;
  readonly errors?: object;
  readonly currentVersion?: number;
}

interface TemplateList {
  readonly items: readonly DocumentTemplateSummary[];
  readonly nextCursor: string | null;
  readonly canManage: boolean;
}

const projectId = (key: string) =>
  projects.find((project) => project.key === key)?.id ?? "";

const homeOf = (key: string) => ({
  kind: "project",
  projectId: projectId(key),
});

const list = async (query = "") =>
  call<Refusal & TemplateList>(`/document-templates${query}`);

const offeredIn = (key: string) => `?homeKind=project&homeId=${projectId(key)}`;

const read = async (id: string) =>
  call<DocumentTemplate & Refusal>(`/document-templates/${id}`);

const write = async (
  method: "POST" | "PUT",
  path: string,
  body?: Record<string, unknown>,
) =>
  call<DocumentTemplate & Refusal>(`/document-templates${path}`, {
    method,
    body,
  });

const text = { title: "Field notes", content: "# What we saw" };

describe("the mock's list of templates", () => {
  it("offers a project's templates and the organisation's, by title and without their text", async () => {
    const { body } = await list(offeredIn("WEB"));

    expect(body.items.map(({ title }) => title)).toStrictEqual([
      "Answer for the support guide",
      "Decision background",
      "Handover to another team",
      "Release plan",
    ]);
    expect(body.canManage).toBe(true);
    expect(body.items[0]).not.toHaveProperty("content");
  });

  it("lists those of every project that the person can open without a home, a page at a time", async () => {
    setPersona("viewer");

    const { body } = await list("?limit=2&cursor=2");

    // The Mobile app's template is not for them.
    expect(body.items.map(({ title }) => title)).toStrictEqual([
      "Handover to another team",
      "Release plan",
    ]);
    expect(body).toMatchObject({ nextCursor: null, canManage: false });
  });

  it("adds the archived ones only for who may bring them back", async () => {
    const archived = `${offeredIn("WEB")}&includeArchived=true`;
    const ids = (page: TemplateList) => page.items.map(({ id }) => id);

    expect(ids((await list(archived)).body)).toContain(
      templateIds.weeklyBilling,
    );
    setPersona("contributor");
    expect(ids((await list(archived)).body)).not.toContain(
      templateIds.weeklyBilling,
    );
    expect((await read(templateIds.weeklyBilling)).status).toBe(404);
  });

  it("refuses half a home, and a project that the person cannot open", async () => {
    expect((await list("?homeKind=project")).body.errors).toHaveProperty(
      "homeId",
    );
    setPersona("viewer");
    expect((await list(offeredIn("MOB"))).status).toBe(404);
    setPersona("waiting");
    expect((await list()).status).toBe(403);
  });
});

describe("a write of a template in the mock", () => {
  it("creates, edits, archives and unarchives one, and raises its version each time", async () => {
    const created = await write("POST", "", {
      ...text,
      home: homeOf("WEB"),
      documentTypeId: customTypeIds.runbook,
    });

    expect(created).toMatchObject({
      status: 201,
      body: { ...text, version: 1, documentTypeId: customTypeIds.runbook },
    });

    const path = `/${created.body.id}`;

    const edited = await write("PUT", path, {
      ...text,
      title: " Field notes, by phone ",
      version: 1,
    });

    // A missing type keeps the current one.
    expect(edited.body).toMatchObject({
      title: "Field notes, by phone",
      version: 2,
      documentTypeId: customTypeIds.runbook,
    });
    await write("POST", `${path}/archive`);

    // Doing it again changes nothing.
    const archived = await write("POST", `${path}/archive`);

    expect(archived.body).toMatchObject({
      version: 3,
      archivedAt: expect.any(String),
    });
    await expect(
      write("PUT", path, { ...text, version: 3 }),
    ).resolves.toMatchObject({
      status: 409,
      body: { detail: "Unarchive the template before editing it." },
    });
    expect((await write("POST", `${path}/unarchive`)).body).toMatchObject({
      version: 4,
      archivedAt: null,
    });
  });

  it("refuses an older version, with the one it has now", async () => {
    const { status, body } = await write("PUT", `/${templateIds.releasePlan}`, {
      ...text,
      version: 1,
    });

    expect(status).toBe(409);
    expect(body).toMatchObject({
      detail: "The document template version is stale.",
      currentVersion: 2,
    });
  });

  it("keeps a retired type, but does not assign one", async () => {
    const path = `/${templateIds.handover}`;
    const kept = await write("PUT", path, { ...text, version: 1 });

    expect(kept.body.documentTypeId).toBe(customTypeIds.handover);
    expect(
      (await write("PUT", path, { ...text, version: 2, documentTypeId: null }))
        .body.documentTypeId,
    ).toBeNull();
    expect(
      (
        await write("PUT", path, {
          ...text,
          version: 3,
          documentTypeId: customTypeIds.handover,
        })
      ).body.errors,
    ).toHaveProperty("documentTypeId");
  });

  it.each([
    ["title", { ...text, title: " " }],
    ["content", { title: "Field notes" }],
  ])("names a %s that does not fit", async (field, input) => {
    const { status, body } = await write("POST", "", {
      ...input,
      home: homeOf("WEB"),
    });

    expect(status).toBe(400);
    expect(body.errors).toHaveProperty(field);
  });

  it("is for a project's lead with edit access, and administrators", async () => {
    setPersona("contributor");

    expect(
      (await write("POST", "", { ...text, home: homeOf("MOB") })).status,
    ).toBe(201);
    await expect(
      write("POST", "", { ...text, home: homeOf("WEB") }),
    ).resolves.toMatchObject({
      status: 403,
      body: {
        detail:
          "Project documents require the project lead or an organisation admin.",
      },
    });
    await expect(
      write("POST", "", { ...text, home: { kind: "organisation" } }),
    ).resolves.toMatchObject({
      status: 403,
      body: {
        detail: "Organisation templates require an organisation admin.",
      },
    });
    expect(
      (await write("POST", `/${templateIds.releasePlan}/archive`)).status,
    ).toBe(403);
  });

  it("does not change those of an archived project", async () => {
    expect((await list(offeredIn("LEG"))).body.canManage).toBe(false);
    await expect(
      write("POST", "", { ...text, home: homeOf("LEG") }),
    ).resolves.toMatchObject({
      status: 409,
      body: { detail: "Unarchive the project before changing documents." },
    });
  });
});

describe("a document from a template in the mock", () => {
  const create = async (body: Record<string, unknown>) =>
    call<Refusal & { readonly document: ProjectDocument }>("/documents", {
      method: "POST",
      body: { title: "A copy", home: homeOf("WEB"), ...body },
    });

  it("has the template's text and type", async () => {
    const template = await read(templateIds.supportAnswer);

    const { status, body } = await create({
      templateId: templateIds.supportAnswer,
    });

    expect(status).toBe(201);
    expect(body.document).toMatchObject({
      title: "A copy",
      content: template.body.content,
      documentType: { name: "Runbook" },
    });
  });

  it("needs another type, or none, where the template's is retired", async () => {
    const templateId = templateIds.handover;

    expect((await create({ templateId })).body.errors).toHaveProperty(
      "documentTypeId",
    );

    const { body } = await create({ templateId, documentTypeId: null });

    expect(body.document.documentType).toBeNull();
  });

  it.each([
    ["archived", templateIds.weeklyBilling],
    ["another project's", templateIds.trialReport],
  ])("is refused for an %s template", async (_which, templateId) => {
    const { status, body } = await create({ templateId });

    expect(status).toBe(400);
    expect(body.errors).toStrictEqual({
      templateId: ["Choose an active template that applies to this home."],
    });
  });
});
