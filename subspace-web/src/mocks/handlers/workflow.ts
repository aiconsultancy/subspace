import { HttpResponse, http } from "msw";
import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { liveChange } from "./issues-rules.ts";
import { issueStore, nextId, recordActivity } from "./issues-store.ts";
import { writable } from "./project-settings.ts";
import { saveProject, workflows } from "./project-store.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { WorkflowState } from "@/integrations/issues/types.ts";

const path = "*/api/v1/projects/:reference/workflow-states";

function invalid() {
  return problem(
    400,
    "Retain every existing state and its type, use unique names and choose one open default.",
  );
}

function replace(project: Project, states: readonly unknown[]) {
  const old = workflows[project.key] ?? [];

  if (states.length < 7 || states.length > 50) return invalid();
  const remaining = new Map(old.map((state) => [state.id, state]));
  const names = new Set<string>();
  const rows: WorkflowState[] = [];

  for (const raw of states) {
    if (!isRecord(raw)) return invalid();
    const { id, name, type, isDefault } = raw;
    const validType = old.find((state) => state.type === type)?.type;

    if (
      !validType ||
      typeof name !== "string" ||
      !name ||
      name.length > 120 ||
      name.trim() !== name ||
      names.has(name.toLocaleLowerCase("en-GB")) ||
      typeof isDefault !== "boolean"
    )
      return invalid();

    if (id !== null && id !== undefined) {
      if (typeof id !== "string" || remaining.get(id)?.type !== type)
        return invalid();
      remaining.delete(id);
    }

    names.add(name.toLocaleLowerCase("en-GB"));
    rows.push({
      name,
      id: typeof id === "string" ? id : nextId(),
      projectId: project.id,
      type: validType,
      isDefault,
      position: rows.filter((state) => state.type === type).length,
    });
  }

  const defaults = rows.filter((row) => row.isDefault);
  const [first] = defaults;

  if (
    remaining.size > 0 ||
    defaults.length !== 1 ||
    !first ||
    !["triage", "backlog", "unstarted"].includes(first.type)
  )
    return invalid();

  if (
    rows.every((row) => {
      const before = old.find((state) => state.id === row.id);

      return (
        before &&
        before.name === row.name &&
        before.position === row.position &&
        before.isDefault === row.isDefault
      );
    })
  )
    return HttpResponse.json(project);
  workflows[project.key] = rows;

  return HttpResponse.json(saveProject(project, { defaultStateId: first.id }));
}

function remove(project: Project, id: string, replacementId: string | null) {
  const rows = workflows[project.key] ?? [];
  const state = rows.find((item) => item.id === id);

  if (!state) return problem(404, "Workflow state not found.");
  const rest = rows.filter((item) => item.id !== id);
  const sibling = rest.find((item) => item.type === state.type);

  if (!sibling || state.isDefault)
    return problem(
      400,
      "Keep the default state and at least one state of each type.",
    );
  const replacement = rest.find((item) => item.id === replacementId);

  if (replacementId && !replacement)
    return problem(400, "Choose a replacement state from this project.");

  const issues = issueStore().issues.filter(
    (issue) => issue.projectKey === project.key && issue.stateId === id,
  );

  if (issues.length > 0 && !replacement)
    return problem(
      409,
      "Choose a replacement for the issues using this state.",
    );

  for (const issue of issues) {
    const next =
      issue.type === "tracker" && replacement?.type !== state.type
        ? sibling
        : replacement;

    if (!next) continue;
    issue.stateId = next.id;
    issue.version += 1;
    recordActivity(issue, "issue.changed", signedInPerson().id, {
      previousStateId: id,
      stateId: next.id,
    });
    liveChange(issue, "issue.changed");
  }

  workflows[project.key] = rest.map((item) =>
    item.type === state.type && item.position > state.position
      ? { ...item, position: item.position - 1 }
      : item,
  );

  return HttpResponse.json(saveProject(project, {}));
}

export const handlers = [
  http.put<{ reference: string }>(
    path,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (!isRecord(body) || !Array.isArray(body["states"])) return invalid();
      const project = writable(params.reference, body["version"]);

      return project instanceof Response
        ? project
        : replace(project, body["states"]);
    }),
  ),
  http.delete<{ reference: string; stateId: string }>(
    `${path}/:stateId`,
    mockRoute(({ params, request }) => {
      const query = new URL(request.url).searchParams;
      const project = writable(params.reference, Number(query.get("version")));

      return project instanceof Response
        ? project
        : remove(project, params.stateId, query.get("replacementStateId"));
    }),
  ),
];
