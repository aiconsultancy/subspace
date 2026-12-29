import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { documentTypes } from "@/mocks/fixtures/document-types.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { projectDocuments } from "./documents-store.ts";
import { nextId } from "./issues-store.ts";

import type { DocumentType } from "@/integrations/projects/types.ts";

const path = "*/api/v1/document-types";
let types = [...documentTypes];

onMockReset(() => {
  types = [...documentTypes];
});

export function documentTypeById(id: string) {
  return types.find((type) => type.id === id);
}

export function activeDocumentType(id: string) {
  return documentTypeById(id)?.isActive === true;
}

function canManage() {
  const person = signedInPerson();

  return person.isAdmin && person.kind === "human";
}

function save(input: unknown, typeId?: string) {
  if (!canManage())
    return problem(403, "Document types require an organisation admin.");

  if (!isRecord(input)) return problem(400, "Provide a document type.");

  const previous = types.find((type) => type.id === typeId);

  if (typeId && !previous) return problem(404, "Document type not found.");

  if (previous && input["version"] !== previous.version)
    return problem(409, "The document type has changed.", {
      currentVersion: previous.version,
    });

  const name = "name" in input ? input["name"] : previous?.name;

  if (typeof name !== "string" || !name.trim() || name.trim().length > 120)
    return problem(400, "Enter a name of up to 120 characters.");

  if (
    types.some(
      (type) =>
        type.id !== typeId &&
        type.name.toLowerCase() === name.trim().toLowerCase(),
    )
  )
    return problem(409, "A document type with this name already exists.");

  const saved: DocumentType = {
    id: previous?.id ?? nextId(),
    name: name.trim(),
    version: (previous?.version ?? 0) + 1,
    isActive:
      previous && typeof input["isActive"] === "boolean"
        ? input["isActive"]
        : (previous?.isActive ?? true),
  };

  if (previous) types[types.indexOf(previous)] = saved;
  else types.push(saved);

  for (const [index, doc] of projectDocuments.entries()) {
    if (doc.documentType?.id === saved.id)
      projectDocuments[index] = {
        ...doc,
        documentType: {
          id: saved.id,
          name: saved.name,
          isActive: saved.isActive,
        },
      };
  }

  return HttpResponse.json(saved);
}

export const handlers = [
  http.get(
    path,
    mockRoute(({ request }) => {
      const url = new URL(request.url);

      const rows = types
        .filter(
          (type) =>
            type.isActive || url.searchParams.get("includeRetired") === "true",
        )
        .toSorted((a, b) => a.name.localeCompare(b.name));

      const page = paginate(rows, url);

      return page instanceof Response
        ? page
        : HttpResponse.json({ ...page, canManage: canManage() });
    }),
  ),
  http.post(
    path,
    mockRoute(async ({ request }) => save(await request.json())),
  ),
  http.put<{ typeId: string }>(
    `${path}/:typeId`,
    mockRoute(async ({ request, params }) =>
      save(await request.json(), params.typeId),
    ),
  ),
];
