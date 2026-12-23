import { Effect } from "effect";
import { effectiveRole, type Member, type RoleSource } from "../../identity";
import { problem } from "../../problems";
import { canEditProjectWork, projectGrant } from "../initiative-access/policy";
import { requireActiveBranch, requireInitiativeAdministrator } from "../initiative-members/policy";
import type { ProjectRosterEdits, ProjectRosterStore } from "./contract";

type Target = { organisationId: string; projectId: string; userId: string };

const denied = () => Effect.fail(problem(403, "Project chat access denied."));

function requireActiveProject(
  edits: ProjectRosterEdits,
  organisationId: string,
  project: { archivedAt: Date | null; initiativeId: string | null },
) {
  return Effect.gen(function* () {
    if (project.archivedAt) return yield* denied();
    if (project.initiativeId) {
      const row = yield* edits.initiative(organisationId, project.initiativeId);
      if (!row) return yield* denied();
      yield* requireActiveBranch(edits, organisationId, row);
    }
  });
}

/** Read-only admission. No receipt or delegated credential crosses this boundary. */
export function projectChatAccess(
  store: ProjectRosterStore,
  target: Target,
  source: RoleSource,
  action: "enquiry" | "advice" | "order",
  topic?: string,
) {
  const { organisationId, projectId, userId } = target;
  return store.transaction(
    (edits) =>
      Effect.gen(function* () {
        const actor = yield* edits.actor(organisationId, userId);
        if (!actor?.active || actor.agentRank) return yield* denied();
        const policy = yield* edits.scopedPolicy({
          id: userId,
          organisationId,
          agentRank: null,
          agentFleetId: null,
          role: effectiveRole(actor, source),
        });
        const project = yield* edits.project(organisationId, projectId);
        if (!project) return yield* denied();
        const grant = policy ? projectGrant(policy, project) : undefined;
        if (policy && !grant) return yield* denied();
        yield* requireActiveProject(edits, organisationId, project);
        const canWrite = canEditProjectWork(project, policy, grant);
        if (action === "order" && !canWrite) return yield* denied();
        if (
          action === "advice" &&
          (!topic || !(yield* edits.topics(organisationId, projectId, userId)).includes(topic))
        )
          return yield* denied();
        return { outcome: "allowed" as const, project: project.key, canWrite };
      }),
    organisationId,
    "read",
  );
}

/** These grants are separate from membership. Even a current grant cannot make a project visible. */
export function chatTopics(
  store: ProjectRosterStore,
  member: Member,
  params: { projectId: string; userId: string },
  change?: { version: number; topics: readonly string[] },
) {
  const { organisationId } = member;
  const projectId = params.projectId.toLowerCase(),
    userId = params.userId.toLowerCase();
  return store.transaction(
    (edits) =>
      Effect.gen(function* () {
        yield* requireInitiativeAdministrator(edits, member);
        const project = yield* edits.project(organisationId, projectId);
        if (!project) return yield* Effect.fail(problem(404, "Project not found."));
        const { version } = project;
        if (change && change.version !== version)
          return yield* Effect.fail(problem(409, "The project version is stale.", version));
        const current = yield* edits.topics(organisationId, projectId, userId);
        if (!change) return { version, topics: current };
        const topics = [...new Set(change.topics)].sort();
        if (topics.length) {
          yield* requireActiveProject(edits, organisationId, project);
          if (!(yield* edits.activeUser(organisationId, userId)))
            return yield* Effect.fail(problem(400, "Choose an active human organisation member."));
        }
        if (topics.length === current.length && topics.every((v, i) => v === current[i]))
          return { version, topics };
        if (version === 2147483647)
          return yield* Effect.fail(problem(409, "The project version limit is reached.", version));
        yield* edits.setTopics(organisationId, projectId, userId, topics);
        yield* edits.setVersion(organisationId, projectId, version + 1);
        yield* edits.audit(member, {
          action: "project.chatTopicsChanged",
          entityType: "project",
          entityId: projectId,
          projectId,
          summary: "Project chat topics changed.",
          changes: { userId, from: current, to: topics, version: version + 1 },
        });
        return { version: version + 1, topics };
      }),
    organisationId,
    change ? "write" : "read",
  );
}
