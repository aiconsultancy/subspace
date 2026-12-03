import { type Database } from "./db";
import { type Member } from "./identity";
import {
  type DispatchInput,
  lockInitiativeFleetWith,
  lockProjectFleetWith,
  requireFleetOwnershipWith,
  requireMoveOwnershipWith,
  requireReparentOwnershipWith,
} from "./stores/fleet-ownership/policy";
import { fleetOwnershipPostgres } from "./stores/fleet-ownership/postgres";

type Db = (typeof Database)["Service"];
type Actor = Pick<Member, "id" | "organisationId" | "agentRank">;

export {
  dispatchesIssue,
  foreignFleetDetail,
  foreignFleetMoveDetail,
  foreignFleetReparentDetail,
} from "./stores/fleet-ownership/policy";

/**
 * Reads the fleet that owns an initiative: its own fleet, or else the fleet of its nearest
 * ancestor with one. Returns null when nothing on the path has a fleet, including when
 * `initiativeId` is null.
 *
 * Each initiative row read on the path is locked for share until the transaction ends. A
 * concurrent change to the parent or fleet of an initiative on the path therefore either commits
 * first and is read here, or waits until this transaction commits.
 */
export function lockInitiativeFleet(db: Db, organisationId: string, initiativeId: string | null) {
  return lockInitiativeFleetWith(fleetOwnershipPostgres(db), organisationId, initiativeId);
}

/**
 * Reads the fleet that owns a project: its initiative's fleet, or else the fleet of that
 * initiative's nearest ancestor with one. Returns null when nothing on the path has a fleet.
 *
 * The project row is locked for share until the transaction ends, and so is each initiative row
 * read on the path. A concurrent change to the project's initiative therefore either commits first
 * and is read here, or waits until this transaction commits.
 */
export function lockProjectFleet(db: Db, organisationId: string, projectId: string) {
  return lockProjectFleetWith(fleetOwnershipPostgres(db), organisationId, projectId);
}

/**
 * Refuses an agent's dispatch write when the issue's project belongs to a fleet other than the
 * agent's own. Call it inside the write transaction, before the write.
 */
export function requireFleetOwnership(
  db: Db,
  member: Actor,
  projectId: string,
  input: DispatchInput,
) {
  return requireFleetOwnershipWith(fleetOwnershipPostgres(db), member, projectId, input);
}

/**
 * Refuses an agent's move when the source or destination project belongs to a fleet other than
 * the agent's own. Call it inside the move transaction, before the write.
 */
export function requireMoveOwnership(
  db: Db,
  member: Actor,
  sourceProjectId: string,
  destinationProjectId: string,
) {
  return requireMoveOwnershipWith(
    fleetOwnershipPostgres(db),
    member,
    sourceProjectId,
    destinationProjectId,
  );
}

/**
 * Refuses an agent's reparenting of an initiative when the initiative's current fleet, or the new
 * parent's fleet, is a fleet other than the agent's own. A null `parentId` makes the initiative a
 * root. Humans and agents without a fleet are unaffected.
 *
 * Call it inside the update transaction after `lockInitiativeWrites`, before the write.
 */
export function requireReparentOwnership(
  db: Db,
  member: Actor,
  initiativeId: string,
  parentId: string | null,
) {
  return requireReparentOwnershipWith(fleetOwnershipPostgres(db), member, initiativeId, parentId);
}
