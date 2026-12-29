import { Effect } from "effect";
import { type Database } from "./db";
import { type Member } from "./identity";
import type { InitiativePolicy } from "./stores/initiative-access/policy";
import type { WorkReferenceRequest, WorkReferenceStore } from "./stores/work-references/contract";
import { postgresWorkReferenceStore } from "./stores/work-references/postgres";
import { isUuid } from "./validation";

/** Keys shared by activity hydration and historical access filtering. */
export const issueReferenceFields = [
  "parentId",
  "previousParentId",
  "relatedIssueIds",
  "removedIssueIds",
] as const;

type Db = (typeof Database)["Service"];

/** Audit and activity payloads keep historical references even after work moves. */
export function scopeWorkReferencesWith(
  store: WorkReferenceStore,
  member: Pick<Member, "organisationId">,
  policy: InitiativePolicy | null,
  events: readonly { data: Record<string, unknown>; projectId: string | null }[],
) {
  return Effect.gen(function* () {
    if (!policy || !events.length) return events.map(({ data }) => data);
    function ids(...fields: readonly string[]) {
      return [
        ...new Set(
          events.flatMap(({ data }) =>
            fields.flatMap((field) => {
              const value = data[field];
              return (Array.isArray(value) ? value : [value]).filter(
                (id): id is string => typeof id === "string" && isUuid(id),
              );
            }),
          ),
        ),
      ];
    }
    const repositories = [
      ...new Set(
        events.flatMap(({ data }) => {
          const repository =
            data.repository ??
            (data.pullRequest as { repository?: unknown } | undefined)?.repository;
          return typeof repository === "string" ? [repository] : [];
        }),
      ),
    ];
    const request: WorkReferenceRequest = {
      projects: ids("sourceProjectId", "projectId"),
      issues: ids(...issueReferenceFields),
      documents: ids("documentId"),
      decisions: ids("decisionId"),
      states: ids("stateId", "previousStateId"),
      cycles: ids("cycleId", "previousCycleId"),
      milestones: ids("milestoneId", "previousMilestoneId"),
      repositories,
      eventProjects: [
        ...new Set(events.flatMap(({ projectId }) => (projectId ? [projectId] : []))),
      ],
    };
    const visible = yield* store.visible(member, policy, request);
    const allowedIssues = new Set(visible.issues);
    const allowedProjects = new Set(visible.projects);
    const allowedStates = new Set(visible.states);
    const allowedCycles = new Set(visible.cycles);
    const allowedMilestones = new Set(visible.milestones);
    const visibleRepos = new Set(
      visible.repositories.map(({ name, projectId }) => projectId + ":" + name),
    );
    const allowed = {
      sourceProjectId: allowedProjects,
      projectId: allowedProjects,
      documentId: new Set(visible.documents),
      decisionId: new Set(visible.decisions),
      stateId: allowedStates,
      previousStateId: allowedStates,
      cycleId: allowedCycles,
      previousCycleId: allowedCycles,
      milestoneId: allowedMilestones,
      previousMilestoneId: allowedMilestones,
    };
    return events.map(({ data, projectId }) => {
      const projection = { ...data };
      for (const field of issueReferenceFields) {
        const value = projection[field];
        if (Array.isArray(value)) projection[field] = value.filter((id) => allowedIssues.has(id));
        else if (typeof value === "string" && !allowedIssues.has(value)) delete projection[field];
      }
      for (const [field, ids] of Object.entries(allowed)) {
        const value = projection[field];
        if (typeof value !== "string" || ids.has(value)) continue;
        delete projection[field];
        if (field === "sourceProjectId") delete projection.oldIdentifier;
        if (field === "documentId") delete projection.reference;
      }
      const repository =
        projection.repository ??
        (projection.pullRequest as { repository?: unknown } | undefined)?.repository;
      if (typeof repository === "string" && !visibleRepos.has(projectId + ":" + repository)) {
        delete projection.repository;
        delete projection.pullRequest;
        delete projection.number;
      }
      return projection;
    });
  });
}

/** The PostgreSQL projection: callers on the PostgreSQL database keep this entry point. */
export function scopeWorkReferences(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  events: readonly { data: Record<string, unknown>; projectId: string | null }[],
) {
  return scopeWorkReferencesWith(postgresWorkReferenceStore(db), member, policy, events);
}
