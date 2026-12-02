import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { validateApprovalApprovers } from "./approval-approvers";
import { Database } from "./db";
import { validateHumanApprovalTypes } from "./document-approval-policy";
import { reconcileHumanApprovalReadiness } from "./human-approvals";
import { requireScopedAdmin } from "./initiative-policy";
import type { Member } from "./identity";
import { lockIssues } from "./issues";
import { writeReviewRequirements } from "./model-review-policy";
import { problem } from "./problems";
import {
  getProject,
  projectDto,
  type ProjectUpdate,
  readProject,
  readProjectForWrite,
  validateProjectInitiative,
} from "./projects";
import { projects, users } from "./schema";

export const editProject = (
  member: Member,
  reference: string,
  data: { version?: number; archived?: boolean; fields?: typeof ProjectUpdate.Type },
) =>
  Effect.flatMap(Database, (db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockIssues(tx, member);
        const { project, actor } = yield* readProjectForWrite(tx, member, reference);
        if (data.archived !== undefined || data.fields?.initiativeId !== undefined)
          yield* requireScopedAdmin(tx, member);
        if (actor.role !== "admin" && actor.id !== project.leadId) {
          return yield* Effect.fail(
            problem(403, "Project changes require the project lead or an organisation admin."),
          );
        }
        const version = data.fields?.version ?? data.version;
        if (version !== undefined && version !== project.version) {
          return yield* Effect.fail(problem(409, "The project version is stale.", project.version));
        }
        let changes: Partial<typeof projects.$inferInsert>;
        if (data.archived !== undefined) {
          if (data.archived === Boolean(project.archivedAt))
            return yield* getProject(member, project.id).pipe(Effect.provideService(Database, tx));
          changes = {
            archivedAt: data.archived ? new Date() : null,
            archivedByUserId: data.archived ? member.id : null,
          };
        } else if (data.fields) {
          if (project.archivedAt)
            return yield* Effect.fail(problem(409, "Unarchive the project before editing."));
          const {
            version: _,
            key,
            requiredHumanApprovalTypes,
            humanApprovalApprovers,
            reviewRequirements,
            ...fields
          } = data.fields;
          if ((reviewRequirements || fields.initiativeId !== undefined) && version === undefined)
            return yield* Effect.fail(problem(400, "Supply the current project version."));
          if (fields.initiativeId !== undefined)
            yield* validateProjectInitiative(tx, member, fields.initiativeId);
          if (
            fields.requireFrontendDesignApproval !== undefined ||
            requiredHumanApprovalTypes !== undefined ||
            humanApprovalApprovers !== undefined
          ) {
            if (member.agentRank)
              return yield* Effect.fail(problem(403, "A person must change human approval rules."));
            if (version === undefined)
              return yield* Effect.fail(problem(400, "Supply the current project version."));
          }
          if (key && key !== project.key)
            return yield* Effect.fail(problem(409, "Project keys remain fixed after creation."));
          if (fields.leadId) {
            const [lead] = yield* tx
              .select({ id: users.id })
              .from(users)
              .where(
                and(
                  eq(users.organisationId, member.organisationId),
                  eq(users.id, fields.leadId),
                  isNull(users.agentRank),
                  eq(users.active, true),
                ),
              );
            if (!lead)
              return yield* Effect.fail(
                problem(400, "The project lead must be an active organisation member."),
              );
          }
          const start = fields.startDate === undefined ? project.startDate : fields.startDate;
          const target = fields.targetDate === undefined ? project.targetDate : fields.targetDate;
          if (start && target && start > target)
            return yield* Effect.fail(
              problem(400, "The project target date must be on or after its start date."),
            );
          const types =
            requiredHumanApprovalTypes === undefined
              ? project.requiredHumanApprovalTypes
              : yield* validateHumanApprovalTypes(
                  tx,
                  member,
                  requiredHumanApprovalTypes,
                  project.requiredHumanApprovalTypes,
                );
          const enabled = new Set(types);
          if (fields.requireFrontendDesignApproval ?? project.requireFrontendDesignApproval)
            enabled.add("design");
          const initiativeId =
            fields.initiativeId === undefined
              ? project.initiativeId
              : (fields.initiativeId?.toLowerCase() ?? null);
          const approvers =
            humanApprovalApprovers === undefined
              ? Object.fromEntries(
                  Object.entries(project.humanApprovalApprovers).filter(([type]) =>
                    enabled.has(type),
                  ),
                )
              : yield* validateApprovalApprovers(
                  tx,
                  member,
                  initiativeId,
                  humanApprovalApprovers,
                  enabled,
                );
          if (
            initiativeId !== project.initiativeId &&
            humanApprovalApprovers === undefined &&
            Object.keys(approvers).length
          )
            return yield* Effect.fail(
              problem(409, "Clear or reassign named approvers before moving the project."),
            );
          changes = {
            ...fields,
            requiredHumanApprovalTypes: types,
            humanApprovalApprovers: approvers,
          };
        } else {
          return yield* Effect.fail(problem(400, "Supply project changes."));
        }
        const [saved] = yield* tx
          .update(projects)
          .set({
            ...changes,
            updatedAt: sql`now()`,
            version: project.version + 1,
          })
          .where(
            and(
              eq(projects.organisationId, member.organisationId),
              eq(projects.id, project.id),
              eq(projects.version, project.version),
            ),
          )
          .returning();
        if (!saved) return yield* Effect.fail(problem(409, "The project version is stale."));
        if (data.fields?.reviewRequirements)
          yield* writeReviewRequirements(
            tx,
            member,
            saved.id,
            saved.version,
            data.fields.reviewRequirements,
          );
        if (
          (saved.requireFrontendDesignApproval && !project.requireFrontendDesignApproval) ||
          saved.requiredHumanApprovalTypes.some(
            (type) => !project.requiredHumanApprovalTypes.includes(type),
          )
        )
          yield* reconcileHumanApprovalReadiness(tx, member, saved);
        const current = yield* readProject(tx, member, project.id);
        return projectDto(current.project, current.lead);
      }),
    ),
  );
