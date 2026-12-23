import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { readableInitiatives } from "./admin.ts";
import { policyChanges } from "./approval-policy.ts";
import { writable } from "./project-guard.ts";
import { saveProject } from "./project-store.ts";

import type { Project } from "@/integrations/projects/types.ts";

const path = "*/api/v1/projects/:reference";

type Params = Record<"reference", string>;

function archive(archived: boolean) {
  return mockRoute<Params>(async ({ request, params }) => {
    const body: unknown = await request.json();

    const project = writable(
      params.reference,
      isRecord(body) ? body["version"] : null,
      "archive",
    );

    if (project instanceof Response) return project;

    if (project.archived === archived) return HttpResponse.json(project);

    return HttpResponse.json(
      saveProject(project, {
        archived,
        archivedAt: archived ? new Date().toISOString() : null,
        archivedByUserId: archived ? signedInPerson().id : null,
      }),
    );
  });
}

const statuses: readonly Project["status"][] = [
  "planned",
  "started",
  "completed",
  "paused",
  "canceled",
  "backlog",
];

function invalid(field: string, message: string) {
  return problem(422, "Check the highlighted fields.", {
    errors: { [field]: [message] },
  });
}

function update(project: Project, body: Record<string, unknown>) {
  const name = body["name"];

  if (
    typeof name !== "string" ||
    name.trim() !== name ||
    !name ||
    name.length > 120
  )
    return invalid("name", "Enter a project name of up to 120 characters.");
  const patch: Partial<Project> = { name };

  if ("leadId" in body) {
    const lead = everyone.find(
      (person) => person.kind === "human" && person.id === body["leadId"],
    );

    if (!lead) return invalid("leadId", "Choose an active project lead.");
    patch.leadId = lead.id;
    patch.leadName = lead.displayName;
  }

  if ("status" in body) {
    const status = statuses.find((value) => value === body["status"]);

    if (!status) return invalid("status", "Choose a valid status.");
    patch.status = status;
  }

  const priority = body["priority"];

  if (priority !== undefined) {
    if (
      typeof priority !== "number" ||
      !Number.isInteger(priority) ||
      priority < 0 ||
      priority > 4
    )
      return invalid("priority", "Choose a priority.");
    patch.priority = priority;
  }

  for (const field of ["startDate", "targetDate", "description"] as const) {
    const value = body[field];

    if (value === undefined) continue;

    if (
      value !== null &&
      (typeof value !== "string" ||
        (field === "description"
          ? value.length > 50_000
          : !/^\d{4}-\d{2}-\d{2}$/u.test(value)))
    )
      return invalid(field, "Check this value.");
    patch[field] = value;
  }

  const { startDate, targetDate } = { ...project, ...patch };

  if (startDate && targetDate && startDate > targetDate)
    return invalid(
      "targetDate",
      "The project target date must be on or after its start date.",
    );

  const policy = policyChanges(project, body);

  if (policy instanceof Response) return policy;

  const saved = saveProject(project, { ...patch, ...policy.patch });
  policy.commitReviews();

  return HttpResponse.json(saved);
}

export const handlers = [
  http.put<Params>(
    `${path}/initiative`,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (!isRecord(body)) return problem(400, "Expected project assignment.");
      const version = body["version"];

      if (
        typeof version !== "number" ||
        !Number.isInteger(version) ||
        version < 1 ||
        version > 2_147_483_647
      )
        return problem(400, "Supply the current project version.");

      const project = writable(params.reference, version, "assign");

      if (project instanceof Response) return project;

      const initiativeId = body["initiativeId"];

      if (
        initiativeId !== project.initiativeId &&
        (Object.keys(project.humanApprovalApprovers).length > 0 ||
          Object.keys(project.humanApprovalRules).length > 0)
      )
        return problem(409, "Clear named approvers before moving the project.");

      if (
        initiativeId !== null &&
        (typeof initiativeId !== "string" ||
          !readableInitiatives().some(
            (item) =>
              item.id === initiativeId &&
              !item.archived &&
              (item.status === "active" || item.status === "planned"),
          ))
      )
        return problem(400, "Select an active or planned initiative.");

      return HttpResponse.json(saveProject(project, { initiativeId }));
    }),
  ),
  http.put<Params>(
    path,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (!isRecord(body)) return problem(400, "Expected project details.");
      const project = writable(params.reference, body["version"]);

      return project instanceof Response ? project : update(project, body);
    }),
  ),
  http.post<Params>(`${path}/archive`, archive(true)),
  http.post<Params>(`${path}/unarchive`, archive(false)),
];
