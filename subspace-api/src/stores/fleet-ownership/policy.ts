import { Effect } from "effect";
import { directFleetIds } from "../../initiative-access";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import type { FleetOwnershipReads } from "./contract";

type Actor = Pick<Member, "id" | "organisationId" | "agentRank">;
export type DispatchInput = { assigneeId?: string | null; readyForAgents?: boolean };

export const foreignFleetDetail =
  "The project belongs to another fleet. Fleet agents may assign issues or mark them ready for agents only in their own fleet's projects.";
export const foreignFleetMoveDetail =
  "The project belongs to another fleet. Fleet agents may move issues only between their own fleet's projects and projects without a fleet.";
export const foreignFleetReparentDetail =
  "The initiative belongs to another fleet. Fleet agents may reparent initiatives only between their own fleet's initiatives and initiatives without a fleet.";

/**
 * Whether an issue write asks to dispatch the issue: it names a non-null assignee, or it carries
 * `readyForAgents` with either value. Clearing the assignee is not a dispatch.
 */
export const dispatchesIssue = (input: DispatchInput) =>
  input.assigneeId != null || input.readyForAgents !== undefined;

/**
 * Reads the fleet that owns an initiative: its own fleet, or else the fleet of its nearest
 * ancestor with one. Returns null when nothing on the path has a fleet, including when
 * `initiativeId` is null.
 *
 * The caller's transaction holds each initiative row read on the path until it ends. A concurrent
 * change to the parent or fleet of an initiative on the path therefore either commits first and is
 * read here, or waits until this transaction commits. Ancestors above the first fleet are not read,
 * because they cannot change the answer.
 */
export function lockInitiativeFleetsWith(
  reads: FleetOwnershipReads,
  organisationId: string,
  initiativeId: string | null,
) {
  return Effect.gen(function* () {
    const visited = new Set<string>();
    let id = initiativeId;
    while (id && !visited.has(id)) {
      visited.add(id);
      const initiative = yield* reads.initiative(organisationId, id);
      if (!initiative) break;
      const fleets = directFleetIds(initiative);
      if (fleets.length > 0) return fleets;
      id = initiative.parentId;
    }
    return [];
  });
}

/** Primary fleet used by features that need a single recipient. */
export const lockInitiativeFleetWith = (...args: Parameters<typeof lockInitiativeFleetsWith>) =>
  Effect.map(lockInitiativeFleetsWith(...args), ([primary]) => primary ?? null);

/**
 * Reads the fleet that owns a project: its initiative's fleet, or else the fleet of that
 * initiative's nearest ancestor with one. Returns null when nothing on the path has a fleet.
 *
 * The caller's transaction holds the project row until it ends, and so does each initiative read
 * on the path, as {@link lockInitiativeFleetWith} describes. A concurrent change to the project's
 * initiative therefore either commits first and is read here, or waits until this transaction
 * commits.
 */
export function lockProjectFleetsWith(
  reads: FleetOwnershipReads,
  organisationId: string,
  projectId: string,
) {
  return Effect.gen(function* () {
    const project = yield* reads.project(organisationId, projectId);
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    return yield* lockInitiativeFleetsWith(reads, organisationId, project.initiativeId);
  });
}

export const lockProjectFleetWith = (...args: Parameters<typeof lockProjectFleetsWith>) =>
  Effect.map(lockProjectFleetsWith(...args), ([primary]) => primary ?? null);

/**
 * Reads the fleet of a fleet agent under the caller's lock, so a concurrent re-registration is
 * honoured in the same way as a fleet move. Returns null for humans and agents without a fleet,
 * reading nothing for humans.
 */
function lockAgentFleetWith(reads: FleetOwnershipReads, member: Actor) {
  return Effect.gen(function* () {
    if (!member.agentRank) return null;
    const agent = yield* reads.agent(member.organisationId, member.id);
    return agent?.agentRank ? agent.fleetId : null;
  });
}

/**
 * Refuses an agent's write with `detail` when any of the projects belongs to a fleet other than
 * the agent's own. Humans and agents without a fleet are unaffected, and so are projects without
 * a fleet. The agent's fleet is read again under the caller's lock. Ownership paths are read in
 * project ID order, the order in which a move already locks its two project rows.
 */
function refuseForeignProjectsWith(
  reads: FleetOwnershipReads,
  member: Actor,
  projectIds: readonly string[],
  detail: string,
) {
  return Effect.gen(function* () {
    const fleetId = yield* lockAgentFleetWith(reads, member);
    if (!fleetId) return;
    for (const projectId of [...new Set(projectIds)].sort()) {
      const owners = yield* lockProjectFleetsWith(reads, member.organisationId, projectId);
      if (owners.length && !owners.includes(fleetId))
        return yield* Effect.fail(problem(403, detail));
    }
  });
}

/**
 * Refuses an agent's dispatch write when the issue's project belongs to a fleet other than the
 * agent's own. Call it inside the write transaction, before the write.
 */
export function requireFleetOwnershipWith(
  reads: FleetOwnershipReads,
  member: Actor,
  projectId: string,
  input: DispatchInput,
) {
  return dispatchesIssue(input)
    ? refuseForeignProjectsWith(reads, member, [projectId], foreignFleetDetail)
    : Effect.void;
}

/** Check automatic offers under the same ownership locks used by ordinary issue edits. */
export function requirePrimaryFleetWith(
  reads: FleetOwnershipReads,
  member: Actor,
  projectId: string,
  version: number,
) {
  return Effect.gen(function* () {
    const agent = member.agentRank
      ? yield* reads.agent(member.organisationId, member.id)
      : undefined;
    if (!agent?.fleetId || agent.agentRank !== "rearAdmiral")
      return yield* Effect.fail(problem(403, "Automatic offers require a fleet rear admiral."));
    const fleets = yield* lockProjectFleetsWith(reads, member.organisationId, projectId);
    if (fleets.length > 1)
      return yield* Effect.fail(
        problem(409, "Shared fleet offers require a current turn.", version),
      );
    if (fleets[0] !== agent.fleetId)
      return yield* Effect.fail(
        problem(409, "The fleet is no longer primary for automatic offers.", version),
      );
  });
}

/**
 * Refuses an agent's move when the source or destination project belongs to a fleet other than
 * the agent's own. Call it inside the move transaction, before the write.
 */
export function requireMoveOwnershipWith(
  reads: FleetOwnershipReads,
  member: Actor,
  sourceProjectId: string,
  destinationProjectId: string,
) {
  return refuseForeignProjectsWith(
    reads,
    member,
    [sourceProjectId, destinationProjectId],
    foreignFleetMoveDetail,
  );
}

/**
 * Refuses an agent's reparenting of an initiative when the initiative's current fleet, or the new
 * parent's fleet, is a fleet other than the agent's own. Each is the initiative's own fleet, or
 * else its nearest ancestor's, so reparenting can neither take another fleet's branch out of that
 * fleet nor place a branch under another fleet. A null `parentId` makes the initiative a root,
 * which belongs to no fleet unless it has its own. Humans and agents without a fleet are
 * unaffected.
 *
 * Call it inside the update transaction after `lockInitiativeWrites`, before the write. Both
 * ownership paths are read in initiative ID order.
 */
export function requireReparentOwnershipWith(
  reads: FleetOwnershipReads,
  member: Actor,
  initiativeId: string,
  parentId: string | null,
) {
  return Effect.gen(function* () {
    const fleetId = yield* lockAgentFleetWith(reads, member);
    if (!fleetId) return;
    const ids = [...new Set([initiativeId, ...(parentId ? [parentId] : [])])].sort();
    for (const id of ids) {
      const owners = yield* lockInitiativeFleetsWith(reads, member.organisationId, id);
      if (owners.some((owner) => owner !== fleetId))
        return yield* Effect.fail(problem(403, foreignFleetReparentDetail));
    }
  });
}
