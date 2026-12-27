import { HttpResponse, http } from "msw";

import { initiativeDocuments } from "@/mocks/fixtures/documents.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import {
  accessMode,
  initiativeAccess,
  readableProject,
  readableProjects,
  waitsForAccess,
} from "@/mocks/scope.ts";

import { allRecords, canReadKey } from "./decisions-store.ts";
import { projectDocuments } from "./documents-store.ts";
import {
  canRead,
  issueStore,
  keyOf,
  projectOf,
  stateOf,
} from "./issues-store.ts";

import type { SearchResults } from "@/integrations/search/types.ts";

function snippet(content: string, query: string): string | null {
  const folded = content.toLowerCase();
  const start = folded.indexOf(query);

  if (start === -1 || folded.length !== content.length) return null;

  const end = start + query.length;
  const before = Array.from(content.slice(0, start));
  const after = Array.from(content.slice(end));
  const cutStart = before.length > 60;
  const cutEnd = after.length > 100;
  const leading = before.slice(-60).join("");
  const trailing = after.slice(0, 100).join("");

  const prefix =
    cutStart && /\S/u.test(before.at(-61) ?? "")
      ? leading.replace(/^\S{1,20}(?=\s)/u, "")
      : leading;

  const suffix =
    cutEnd && /\S/u.test(after[100] ?? "")
      ? trailing.replace(/(?<=\s)\S{1,20}$/u, "")
      : trailing;

  const line = `${prefix}${content.slice(start, end)}${suffix}`
    .replaceAll(/\s+/gu, " ")
    .trim();

  return `${cutStart ? "…" : ""}${line}${cutEnd ? "…" : ""}`;
}

export const handlers = [
  http.get(
    "/api/v1/search",
    mockRoute(({ request }) => {
      if (accessMode() === "scoped" && waitsForAccess())
        return problem(403, "You are waiting for initiative access.");

      const params = new URL(request.url).searchParams;
      const text = (params.get("q") ?? "").trim().toLowerCase();

      const names = params
        .get("types")
        ?.toLowerCase()
        .split(",")
        .map((type) => type.trim());

      const limit = Number(params.get("limit") ?? "6");

      if (
        !text ||
        text.length > 200 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 20 ||
        names?.some(
          (name) =>
            !["issues", "decisions", "projects", "documents"].includes(name),
        )
      )
        return problem(400, "The search contains invalid fields.");

      const scope = params.get("project")?.trim();
      const scopedKey = scope ? readableProject(scope)?.key : undefined;

      const matches = (value: string | null) =>
        value?.toLowerCase().includes(text) === true;

      const exact = (value: string) => value.toLowerCase() === text;
      const scoped = (projectKey: string) => !scope || projectKey === scopedKey;
      const wants = (type: string) => !names || names.includes(type);

      const group = <T>(items: readonly T[]) => ({
        items: items.slice(0, limit),
        hasMore: items.length > limit,
      });

      const issues = wants("issues")
        ? issueStore()
            .issues.filter(
              (issue) =>
                !issue.archivedAt &&
                canRead(issue) &&
                !projectOf(issue)?.archived &&
                scoped(issue.projectKey) &&
                (exact(keyOf(issue)) ||
                  exact(issue.id) ||
                  matches(issue.title) ||
                  matches(issue.summary)),
            )
            .toSorted(
              (left, right) =>
                Number(exact(keyOf(right)) || exact(right.id)) -
                  Number(exact(keyOf(left)) || exact(left.id)) ||
                right.updatedAt.localeCompare(left.updatedAt) ||
                left.id.localeCompare(right.id),
            )
            .map((issue) => {
              const state = stateOf(issue);

              return {
                type: issue.type,
                stateName: state.name,
                stateType: state.type,
                id: issue.id,
                identifier: keyOf(issue),
                title: issue.title,
                projectKey: issue.projectKey,
              };
            })
        : [];

      const decisions = wants("decisions")
        ? allRecords()
            .filter(
              (decision) =>
                canReadKey(decision.projectKey) &&
                scoped(decision.projectKey) &&
                (decision.identifier.toLowerCase().startsWith(text) ||
                  matches(decision.title) ||
                  decision.tags.some(matches)),
            )
            .toSorted(
              (left, right) =>
                Number(exact(right.identifier)) -
                  Number(exact(left.identifier)) ||
                right.createdAt.localeCompare(left.createdAt) ||
                left.id.localeCompare(right.id),
            )
            .map(
              ({ id, identifier, title, projectKey, status, decidedOn }) => ({
                status,
                decidedOn,
                id,
                identifier,
                title,
                projectKey,
              }),
            )
        : [];

      const projects = wants("projects")
        ? readableProjects()
            .filter(
              (project) =>
                !project.archived &&
                (matches(project.key) || matches(project.name)),
            )
            .toSorted(
              (left, right) =>
                Number(exact(right.key)) - Number(exact(left.key)) ||
                left.name.localeCompare(right.name) ||
                left.id.localeCompare(right.id),
            )
            .map(({ id, key, name, archived }) => ({ id, key, name, archived }))
        : [];

      const documents = wants("documents")
        ? [
            ...projectDocuments.filter(
              ({ projectKey }) =>
                readableProject(projectKey) && scoped(projectKey),
            ),
            // The API adds these when no project is asked for.
            ...initiativeDocuments.filter(
              ({ initiativeId }) =>
                !scope && initiativeAccess(initiativeId) !== undefined,
            ),
          ]
            .filter(
              (document) =>
                !document.archivedAt &&
                (matches(document.title) || matches(document.content)),
            )
            .toSorted(
              (left, right) =>
                Number(matches(right.title)) - Number(matches(left.title)) ||
                right.lastSavedAt.localeCompare(left.lastSavedAt) ||
                left.id.localeCompare(right.id),
            )
            .map(({ id, title, content }) => ({
              id,
              title,
              snippet: snippet(content, text),
            }))
        : [];

      return HttpResponse.json({
        issues: group(issues),
        decisions: group(decisions),
        projects: group(projects),
        documents: group(documents),
      } satisfies SearchResults);
    }),
  ),
];
