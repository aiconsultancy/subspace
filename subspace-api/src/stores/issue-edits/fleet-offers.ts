import { Effect } from "effect";
import type { Member } from "../../identity";
import type { FleetOfferRequest, FleetOfferTurn } from "../../issue-contract";
import { problem } from "../../problems";
import { lockProjectFleetsWith } from "../fleet-ownership/policy";
import { isTerminalState } from "../issue-create/policy";
import { readIssueProjectForWriteWith } from "../project-access/policy";
import type { IssueEditRow, IssueEditStore } from "./contract";

function fleetForOffer(store: IssueEditStore, member: Member, issue: IssueEditRow) {
  return Effect.gen(function* () {
    const agent = member.agentRank
      ? yield* store.fleet.agent(member.organisationId, member.id)
      : undefined;
    if (!agent?.fleetId || agent.agentRank !== "rearAdmiral")
      return yield* Effect.fail(problem(403, "Automatic offers require a fleet rear admiral."));
    const fleets = yield* lockProjectFleetsWith(
      store.fleet,
      member.organisationId,
      issue.projectId,
    );
    if (!fleets.includes(agent.fleetId))
      return yield* Effect.fail(
        problem(409, "The fleet is no longer assigned to the project.", issue.version),
      );
    return { fleetId: agent.fleetId, fleets };
  });
}

function requireReady(store: IssueEditStore, issue: IssueEditRow) {
  return Effect.gen(function* () {
    const type = yield* store.stateTypeOf(issue.stateId);
    if (
      !issue.readyForAgents ||
      issue.assigneeId ||
      issue.archivedAt ||
      issue.type !== "issue" ||
      !type ||
      isTerminalState(type)
    )
      return yield* Effect.fail(
        problem(409, "The issue is no longer ready for automatic offers.", issue.version),
      );
  });
}

/** The issue and its fleet membership are checked under the issue edit transaction's lock. */
export function fleetOfferWith(
  store: IssueEditStore,
  member: Member,
  reference: string,
  request: typeof FleetOfferRequest.Type,
) {
  return Effect.gen(function* () {
    const issue = yield* store.issue(reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    const { project } = yield* readIssueProjectForWriteWith(store, member, issue);
    if (project.archivedAt || (!request.release && request.version !== issue.version))
      return yield* Effect.fail(problem(409, "The issue or project changed.", issue.version));
    yield* requireReady(store, issue);
    const { fleetId, fleets } = yield* fleetForOffer(store, member, issue);
    if (fleets.length === 1) return { kind: "legacy" } as const;

    const now = Date.now();
    const expiresAt = now + request.timeoutSeconds * 1_000;
    const token = request.offerId.toLowerCase();
    const order = [...fleets].sort();
    const previous = issue.fleetOffer;
    const index = previous ? order.indexOf(previous.fleetId) : -1;
    const next = index === -1 ? (issue.number - 1) % order.length : (index + 1) % order.length;
    const released = previous?.fleetId === fleetId && previous.offerId === token;
    const waiting = { kind: "waiting" } as const;

    if (request.release && !released) return waiting;
    const live = previous && index !== -1 && previous.expiresAt > now;
    let turn: FleetOfferTurn =
      live && !request.release ? previous : { fleetId: order[next]!, offerId: null, expiresAt };
    if (!request.release && turn.fleetId === fleetId && !turn.offerId) {
      turn = { fleetId, offerId: token, expiresAt };
    }
    if (turn !== previous) yield* store.writeFleetOffer(issue.id, turn);
    return turn.fleetId === fleetId && turn.offerId === token
      ? ({ kind: "held", remainingMs: turn.expiresAt - now } as const)
      : waiting;
  });
}

/** Only the current fleet can use its live turn to assign the issue. */
export function requireFleetOfferWith(
  store: IssueEditStore,
  member: Member,
  issue: IssueEditRow,
  offerId: string,
  assigneeId: string | null | undefined,
) {
  return Effect.gen(function* () {
    const { fleetId } = yield* fleetForOffer(store, member, issue);
    yield* requireReady(store, issue);
    const turn = issue.fleetOffer;
    if (
      !turn ||
      turn.fleetId !== fleetId ||
      turn.offerId !== offerId.toLowerCase() ||
      turn.expiresAt <= Date.now()
    )
      return yield* Effect.fail(problem(409, "The fleet offer turn has ended.", issue.version));
    const captain = assigneeId
      ? yield* store.fleet.agent(member.organisationId, assigneeId.toLowerCase())
      : undefined;
    if (captain?.agentRank !== "captain" || captain.fleetId !== fleetId)
      return yield* Effect.fail(
        problem(409, "The accepting captain is no longer in this fleet.", issue.version),
      );
  });
}
