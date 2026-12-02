import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "./db";
import { type Member } from "./identity";
import { readableIssueIds, readableProjectIds, type InitiativePolicy } from "./initiative-policy";
import { decisions, issueDocuments, projects, states } from "./schema";
import { isUuid } from "./validation";

type Db = (typeof Database)["Service"];

/** Audit and activity payloads keep historical references even after work moves. */
export function scopeWorkReferences(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  events: readonly Record<string, unknown>[],
) {
  return Effect.gen(function* () {
    if (!policy || !events.length) return events;
    const projectIds = readableProjectIds(db, member, policy);
    const issueIds = readableIssueIds(db, member, policy);
    const org = member.organisationId;
    function ids(field: string) {
      return [
        ...new Set(
          events.flatMap((data) => {
            const value = data[field];
            return typeof value === "string" && isUuid(value) ? [value] : [];
          }),
        ),
      ];
    }
    const source = ids("sourceProjectId");
    const docs = ids("documentId");
    const approvals = ids("decisionId");
    const workflow = ids("stateId");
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
    };
    const visible = yield* Effect.all(queries);
    const allowed = {
      sourceProjectId: new Set(visible.projects.map(({ id }) => id)),
      documentId: new Set(visible.documents.map(({ id }) => id)),
      decisionId: new Set(visible.decisions.map(({ id }) => id)),
      stateId: new Set(visible.states.map(({ id }) => id)),
    };
    return events.map((data) => {
      const projection = { ...data };
      for (const [field, ids] of Object.entries(allowed)) {
        const value = projection[field];
        if (typeof value !== "string" || ids.has(value)) continue;
        delete projection[field];
        if (field === "sourceProjectId") delete projection.oldIdentifier;
        if (field === "documentId") delete projection.reference;
      }
      return projection;
    });
  });
}
