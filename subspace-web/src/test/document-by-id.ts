import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";

import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { projects } from "@/mocks/fixtures/projects.ts";

import { countRequests } from "./live-transport.ts";
import { call } from "./mock-requests.ts";
import { server } from "./msw-server.ts";

import type {
  IssueDocument,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

/** "Release checklist", whose home is PLAT. */
export const checklistId = "00000000-0000-4000-8000-000000000902";

/** "Launch principles", which an initiative holds and no project links to. */
export const principlesId = "00000000-0000-4000-8000-000000000905";

/** Shows a document's details, and its revisions, in the place of its comments. */
export async function openDetails() {
  await userEvent.click(await screen.findByRole("button", { name: "Details" }));
}

export function projectIdOf(key: string) {
  return projects.find((project) => project.key === key)?.id;
}

/** A project that links to a document, as `GET /documents/{id}/references` has it. */
export function projectLink(key: string, archived = false) {
  return {
    target: { kind: "project", id: projectIdOf(key) },
    label: key,
    archived,
    project: null,
  };
}

/** An issue that links to a document. */
export function issueLink(key: string) {
  return {
    target: { kind: "issue", id: issueIdOf(key) },
    label: key,
    archived: false,
    project: null,
  };
}

/** How the app asks for a document. An issue document's page asks in capitals. */
function references(id: string) {
  return [...new Set([id, id.toUpperCase()])];
}

/** Answers `GET /documents/{id}` with this from now on, or only once. */
export function answerDocument(
  id: string,
  body: object,
  { status = 200, once = false } = {},
) {
  server.use(
    ...references(id).map((reference) =>
      http.get(
        `*/api/v1/documents/${reference}`,
        () => HttpResponse.json(body, { status }),
        { once },
      ),
    ),
  );
}

/** The release checklist, as PLAT holds it. */
export async function checklist() {
  const { body } = await call<ProjectDocument>(`/documents/${checklistId}`);

  return body;
}

/** The launch principles, as the initiative holds them. */
export async function principles() {
  const { body } = await call<ProjectDocument>(`/documents/${principlesId}`);

  return body;
}

/** Counts the reads of a document from now on. */
export function countReads(id: string) {
  const counts = references(id).map((reference) =>
    countRequests(server.events, `/api/v1/documents/${reference}`),
  );

  return () => counts.reduce((total, count) => total + count(), 0);
}

/** Makes these the projects and issues that link to "Launch principles". */
export function linkPrinciples(
  links: readonly ReturnType<typeof issueLink | typeof projectLink>[],
) {
  server.use(
    http.get(`*/api/v1/documents/${principlesId}/references`, () =>
      HttpResponse.json({
        items: links,
        nextCursor: null,
        totalCount: links.length,
      }),
    ),
  );
}

/** PLAT-DOC-4, an issue's document. */
export async function issueDocument() {
  const { body } = await call<IssueDocument>("/documents/PLAT-DOC-4");

  return body;
}
