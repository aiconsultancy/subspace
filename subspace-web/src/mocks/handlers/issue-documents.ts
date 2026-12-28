/**
 * An issue's documents in the shape of project documents
 * (`/issues/{reference}/issue-documents`), which the desktop app lists. The
 * other routes in `documents.ts` read the same records.
 */
import { http } from "msw";

import { documentTypes } from "@/mocks/fixtures/document-types.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import { isUuid, mockRoute, pageResponse, problem } from "@/mocks/http.ts";

import { issueDocuments, revisionId } from "./documents-store.ts";
import { findIssue } from "./issues-store.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";
import type {
  FixtureIssueDocument,
  FixtureRevision,
} from "@/mocks/fixtures/document-seeds.ts";

type IssueDocument = components["schemas"]["IssueDocumentSummary"];

/** The built-in types, whose IDs every organisation shares. */
const systemTypes = {
  spec: {
    systemTypeId: "997e8a4c-dc4a-4c22-8f9a-fc39b67ea9db",
    systemTypeKey: "system:specification",
    systemTypeName: "Specification",
  },
  requirements: {
    systemTypeId: "36f09899-011f-42e9-93ee-3374b4348083",
    systemTypeKey: "system:requirements",
    systemTypeName: "Requirements",
  },
  design: {
    systemTypeId: "3b61358d-3406-430e-a465-3777605abe2b",
    systemTypeKey: "system:design",
    systemTypeName: "Design",
  },
  general: {
    systemTypeId: "c9832b23-ba31-4b27-b9c1-e7cd371e45f6",
    systemTypeKey: "system:general",
    systemTypeName: "General",
  },
};

const systemTypeIds = new Set(
  Object.values(systemTypes).map(({ systemTypeId }) => systemTypeId),
);

/** What the API's schema accepts in each filter, and its message for the rest. */
const filterRules = [
  {
    field: "systemTypeId",
    accepts: (value: string) => systemTypeIds.has(value.toLowerCase()),
    message: "Use the ID of one of the four built-in types.",
  },
  {
    field: "customSubtypeId",
    accepts: isUuid,
    message:
      "Choose an active document type in this organisation, for a general document.",
  },
  {
    field: "q",
    accepts: (value: string) => value.trim().length <= 200,
    message: "Use 1 to 200 characters.",
  },
];

const parameters = new Set([
  "limit",
  "cursor",
  "includeArchived",
  ...filterRules.map(({ field }) => field),
]);

function invalid(field: string, message: string) {
  return problem(
    400,
    "One or more validation errors occurred. Correct the listed fields.",
    { errors: { [field]: [message] } },
  );
}

/** The API's 400 for a query that its schema does not accept, if any. */
function refusal(query: URLSearchParams) {
  const names = [...query.keys()];

  if (
    names.length > new Set(names).size ||
    names.some((name) => !parameters.has(name))
  )
    return invalid(
      "query",
      "Use only the parameters of this route, each of them once.",
    );

  if (!["true", "false"].includes(query.get("includeArchived") ?? "false"))
    return problem(400, "The request contains invalid fields.");

  const broken = filterRules.find(({ field, accepts }) => {
    const value = query.get(field);

    return value !== null && !accepts(value);
  });

  return broken && invalid(broken.field, broken.message);
}

function summaryOf(document: FixtureIssueDocument): readonly IssueDocument[] {
  const [first] = document.revisions;
  const latest = document.revisions.at(-1);

  if (!first || !latest) return [];

  const archived = document.archivedAt !== null;
  const custom = documentTypes.find(({ id }) => id === document.documentTypeId);

  return [
    {
      id: document.id,
      issueId: document.issueId,
      reference: document.reference,
      title: latest.title,
      version: latest.number + (archived ? 1 : 0),
      ...systemTypes[document.type],
      customSubtypeId: custom?.id ?? null,
      customSubtypeKey: custom ? `custom:${custom.id}` : null,
      customSubtypeName: custom?.name ?? null,
      subtype: document.subtype,
      revisionId: revisionId(document.id, latest.number),
      revisionNumber: latest.number,
      lastSavedBy: personOf(latest.author),
      lastSavedAt: latest.createdAt,
      createdAt: first.createdAt,
      archived,
    },
  ];
}

function mentions(revision: FixtureRevision | undefined, search: string) {
  return [revision?.title, revision?.content].some((text) =>
    text?.toLowerCase().includes(search),
  );
}

export const handlers = [
  http.get<{ reference: string }>(
    "*/api/v1/issues/:reference/issue-documents",
    mockRoute(({ params, request }) => {
      const issue = findIssue(params.reference);

      if (!issue) return problem(404, "Issue not found.");

      const url = new URL(request.url);
      const refused = refusal(url.searchParams);

      if (refused) return refused;

      const asked = (name: string) => url.searchParams.get(name)?.toLowerCase();
      const search = asked("q")?.trim() ?? "";

      const items = issueDocuments
        .filter(
          ({ issueId, revisions }) =>
            issueId === issue.id && mentions(revisions.at(-1), search),
        )
        .flatMap((document) => summaryOf(document))
        .filter(
          (item) =>
            (!item.archived || asked("includeArchived") === "true") &&
            item.systemTypeId ===
              (asked("systemTypeId") ?? item.systemTypeId) &&
            item.customSubtypeId ===
              (asked("customSubtypeId") ?? item.customSubtypeId),
        )
        .toSorted(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) ||
            left.id.localeCompare(right.id),
        );

      return pageResponse(items, url, { defaultLimit: 20 });
    }),
  ),
];
