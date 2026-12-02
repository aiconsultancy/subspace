import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "./db";
import { type Member } from "./identity";
import { readableIssueIds, readableProjectIds, type InitiativePolicy } from "./initiative-policy";
import {
  cycles,
  decisions,
  issueDocuments,
  milestones,
  projectRepositories,
  projects,
  states,
} from "./schema";
import { isUuid } from "./validation";

type Db = (typeof Database)["Service"];

/** Audit and activity payloads keep historical references even after work moves. */
export function scopeWorkReferences(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  events: readonly { data: Record<string, unknown>; projectId: string | null }[],
) {
  return Effect.gen(function* () {
    if (!policy || !events.length) return events.map(({ data }) => data);
    const projectIds = readableProjectIds(db, member, policy);
    const issueIds = readableIssueIds(db, member, policy);
    const org = member.organisationId;
    function ids(...fields: string[]) {
      return [
        ...new Set(
          events.flatMap(({ data }) =>
            fields.flatMap((field) => {
              const value = data[field];
              return typeof value === "string" && isUuid(value) ? [value] : [];
            }),
          ),
        ),
      ];
    }
    const source = ids("sourceProjectId");
    const docs = ids("documentId");
    const approvals = ids("decisionId");
    const workflow = ids("stateId", "previousStateId");
    const cycleIds = ids("cycleId", "previousCycleId");
    const milestoneIds = ids("milestoneId", "previousMilestoneId");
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
    const eventProjects = [
      ...new Set(events.flatMap(({ projectId }) => (projectId ? [projectId] : []))),
    ];
    const queries = {
      projects: source.length
        ? db
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.organisationId, org),
                inArray(projects.id, source),
                inArray(projects.id, projectIds),
              ),
            )
        : Effect.succeed([]),
      documents: docs.length
        ? db
            .select({ id: issueDocuments.id })
            .from(issueDocuments)
            .where(
              and(
                eq(issueDocuments.organisationId, org),
                inArray(issueDocuments.id, docs),
                inArray(issueDocuments.originalProjectId, projectIds),
                inArray(issueDocuments.issueId, issueIds),
              ),
            )
        : Effect.succeed([]),
      decisions: approvals.length
        ? db
            .select({ id: decisions.id })
            .from(decisions)
            .where(
              and(
                eq(decisions.organisationId, org),
                inArray(decisions.id, approvals),
                inArray(decisions.projectId, projectIds),
              ),
            )
        : Effect.succeed([]),
      states: workflow.length
        ? db
            .select({ id: states.id })
            .from(states)
            .where(
              and(
                eq(states.organisationId, org),
                inArray(states.id, workflow),
                inArray(states.projectId, projectIds),
              ),
            )
        : Effect.succeed([]),
      cycles: cycleIds.length
        ? db
            .select({ id: cycles.id })
            .from(cycles)
            .where(
              and(
                eq(cycles.organisationId, org),
                inArray(cycles.id, cycleIds),
                inArray(cycles.projectId, projectIds),
              ),
            )
        : Effect.succeed([]),
      milestones: milestoneIds.length
        ? db
            .select({ id: milestones.id })
            .from(milestones)
            .where(
              and(
                eq(milestones.organisationId, org),
                inArray(milestones.id, milestoneIds),
                inArray(milestones.projectId, projectIds),
              ),
            )
        : Effect.succeed([]),
      repositories:
        repositories.length && eventProjects.length
          ? db
              .select({
                name: projectRepositories.repository,
                projectId: projectRepositories.projectId,
              })
              .from(projectRepositories)
              .where(
                and(
                  eq(projectRepositories.organisationId, org),
                  inArray(projectRepositories.repository, repositories),
                  inArray(projectRepositories.projectId, eventProjects),
                ),
              )
          : Effect.succeed([]),
    };
    const visible = yield* Effect.all(queries);
    const allowedStates = new Set(visible.states.map(({ id }) => id));
    const allowedCycles = new Set(visible.cycles.map(({ id }) => id));
    const allowedMilestones = new Set(visible.milestones.map(({ id }) => id));
    const visibleRepos = new Set(
      visible.repositories.map(({ name, projectId }) => projectId + ":" + name),
    );
    const allowed = {
      sourceProjectId: new Set(visible.projects.map(({ id }) => id)),
      documentId: new Set(visible.documents.map(({ id }) => id)),
      decisionId: new Set(visible.decisions.map(({ id }) => id)),
      stateId: allowedStates,
      previousStateId: allowedStates,
      cycleId: allowedCycles,
      previousCycleId: allowedCycles,
      milestoneId: allowedMilestones,
      previousMilestoneId: allowedMilestones,
    };
    return events.map(({ data, projectId }) => {
      const projection = { ...data };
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
