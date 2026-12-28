/** Document templates: the lists of them, and creating, editing and archiving one. */
import { HttpResponse, http } from "msw";

import { accessRequiredType } from "@/lib/api/errors.ts";
import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { accessMode, readableProject, waitsForAccess } from "@/mocks/scope.ts";

import { fieldProblem, refuseManaging } from "./document-pages-rules.ts";
import { homeOf, textOf, typeOf } from "./document-templates-input.ts";
import {
  canManageTemplates,
  keepTemplate,
  shownTemplate,
  shownTemplates,
} from "./document-templates-store.ts";
import { nextId } from "./issues-store.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";

const path = "*/api/v1/document-templates";
const missing = () => problem(404, "Document template not found.");

/** The refusal to change the templates of a home, or null. */
function refuseHome(home: DocumentTemplate["home"]) {
  if (home.kind === "organisation")
    return canManageTemplates(undefined)
      ? null
      : problem(403, "Organisation templates require an organisation admin.");

  const project = readableProject(home.projectId);

  return project ? refuseManaging(project) : problem(404, "Project not found.");
}

/** The answer to a write: the template as it is now. */
function answer(id: string, status = 200) {
  const template = shownTemplate(id);

  return template ? HttpResponse.json(template, { status }) : missing();
}

function create(input: Record<string, unknown>) {
  const home = homeOf(input["home"]);
  const text = textOf(input);

  if (!home)
    return fieldProblem(
      "home",
      "Choose a project or an initiative, or for a template the organisation or a project.",
    );

  if (text instanceof Response) return text;

  const refusal = refuseHome(home);

  if (refusal) return refusal;

  const documentTypeId = typeOf(input["documentTypeId"], null);

  if (documentTypeId instanceof Response) return documentTypeId;

  const id = nextId();

  keepTemplate({
    id,
    home,
    ...text,
    documentTypeId,
    version: 1,
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  });

  return answer(id, 201);
}

function edit(template: DocumentTemplate, input: Record<string, unknown>) {
  const text = textOf(input);

  if (text instanceof Response) return text;

  const refusal = refuseHome(template.home);

  if (refusal) return refusal;

  if (input["version"] !== template.version)
    return problem(409, "The document template version is stale.", {
      currentVersion: template.version,
    });

  if (template.archivedAt !== null)
    return problem(409, "Unarchive the template before editing it.");

  const documentTypeId = typeOf(
    input["documentTypeId"],
    template.documentTypeId,
  );

  if (documentTypeId instanceof Response) return documentTypeId;

  keepTemplate({
    ...template,
    ...text,
    documentTypeId,
    version: template.version + 1,
    updatedAt: new Date().toISOString(),
  });

  return answer(template.id);
}

/** Archives a template or brings it back. Doing it again changes nothing. */
function setArchived(template: DocumentTemplate, archive: boolean) {
  const refusal = refuseHome(template.home);

  if (refusal) return refusal;

  if (archive !== (template.archivedAt !== null)) {
    const now = new Date().toISOString();

    keepTemplate({
      ...template,
      version: template.version + 1,
      updatedAt: now,
      archivedAt: archive ? now : null,
    });
  }

  return answer(template.id);
}

function list(url: URL) {
  const homeKind = url.searchParams.get("homeKind");
  const homeId = url.searchParams.get("homeId");

  if ((homeKind === null) !== (homeId === null))
    return fieldProblem(
      "homeId",
      "Send homeKind and homeId together, with a UUID.",
    );

  if (accessMode() === "scoped" && waitsForAccess())
    return problem(403, "You are waiting for initiative access.", {
      type: accessRequiredType,
    });

  const project =
    homeKind === "project" && homeId !== null
      ? readableProject(homeId)
      : undefined;

  if (homeKind === "project" && !project)
    return problem(404, "Project not found.");

  const archived = url.searchParams.get("includeArchived") === "true";

  const page = paginate(
    shownTemplates()
      .filter(
        ({ home }) =>
          homeKind === null ||
          home.kind === "organisation" ||
          home.projectId === project?.id,
      )
      .filter(({ archivedAt }) => archived || archivedAt === null),
    url,
    { defaultLimit: 25 },
  );

  return page instanceof Response
    ? page
    : HttpResponse.json({
        nextCursor: page.nextCursor,
        items: page.items.map(({ content: _content, ...summary }) => summary),
        canManage: canManageTemplates(project),
      });
}

export const handlers = [
  http.get(
    path,
    mockRoute(({ request }) => list(new URL(request.url))),
  ),

  http.get<{ templateId: string }>(
    `${path}/:templateId`,
    mockRoute(({ params }) => answer(params.templateId)),
  ),

  http.post(
    path,
    mockRoute(async ({ request }) => {
      const input: unknown = await request.json().catch(() => null);

      return isRecord(input) ? create(input) : problem(400, "Send a template.");
    }),
  ),

  http.put<{ templateId: string }>(
    `${path}/:templateId`,
    mockRoute(async ({ params, request }) => {
      const input: unknown = await request.json().catch(() => null);
      const template = shownTemplate(params.templateId);

      if (!template) return missing();

      return isRecord(input)
        ? edit(template, input)
        : problem(400, "Send a template.");
    }),
  ),

  ...(["archive", "unarchive"] as const).map((action) =>
    http.post<{ templateId: string }>(
      `${path}/:templateId/${action}`,
      mockRoute(({ params }) => {
        const template = shownTemplate(params.templateId);

        return template
          ? setArchived(template, action === "archive")
          : missing();
      }),
    ),
  ),
];
