import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { keyOnlySubject } from "../../identity";
import { problem, validationProblem } from "../../problems";
import { canonicalName, isReservedUsername, ReservedUsernames } from "../../usernames";
import type {
  AgentCatalogueEdits,
  AgentInsert,
  AgentRow,
  AgentUpdate,
  HolderSummary,
  OfficerFleet,
  OfficerShip,
} from "./contract";

export type AgentRank = NonNullable<AgentRow["agentRank"]>;

export interface AgentProfile {
  readonly name: string;
  readonly model: string;
  readonly ircNick?: string | null;
}

export interface ShipPlacement {
  readonly id: string | null;
  readonly name: string | null;
}

export interface OfficerIdentity {
  readonly name: string;
  readonly rank: "rearAdmiral" | "captain";
}

export type OfficerRegistration = OfficerIdentity & AgentProfile;

/**
 * Who holds a name, in the words a refusal uses: an agent by its name and fleet, or a person,
 * whom a refusal never names (the enrolment check answers a fleet's gateway, not a member).
 */
export function nameHolder(row: HolderSummary) {
  if (!row.agentRank) return "a person in this organisation";
  const fleet = row.fleet ? ` of fleet ${row.fleet}` : "";
  return `agent ${row.displayName}${fleet}${row.active ? "" : " (deactivated)"}`;
}

const uniqueNames =
  "An agent has one name: agent names and IRC nicks are unique in an organisation, across its fleets and people's usernames, compared without case. Choose another name.";

export function profileFields(data: AgentProfile, ship: ShipPlacement | undefined) {
  return {
    displayName: data.name,
    agentModel: data.model,
    agentShip: ship?.name ?? null,
    agentShipId: ship?.id ?? null,
    // Left out of an edit, the nick stays as it is; null clears it. The username is the nick,
    // in the same write, so people and agents share one namespace.
    agentIrcNick: data.ircNick,
    username: data.ircNick,
  };
}

export const assignmentFields = (rank: AgentRank, fleet: { id: string | null; slug: string }) => ({
  agentRank: rank,
  agentFleet: fleet.slug,
  agentFleetId: fleet.id,
});

const registrationChanged = () => problem(409, "The agent registration changed.");

export const insertRegistration = (edits: AgentCatalogueEdits, fields: AgentInsert) =>
  Effect.gen(function* () {
    const saved = yield* edits.insertAgent(fields);
    return saved ?? (yield* Effect.fail(registrationChanged()));
  });

/** The columns an agent's activation or deactivation sets, by the member who changes it. */
export const activityFields = (active: boolean, byId: string) => ({
  active,
  deactivatedAt: active ? null : new Date(),
  deactivatedById: active ? null : byId,
});

/** Deactivate an agent as the deactivate route does: its key credentials stay, refused while inactive. */
export const deactivateAgent = (edits: AgentCatalogueEdits, agent: AgentRow, byId: string) =>
  updateRegistration(edits, agent, activityFields(false, byId));

export const updateRegistration = (
  edits: AgentCatalogueEdits,
  old: AgentRow,
  fields: AgentUpdate,
) =>
  Effect.gen(function* () {
    const saved = yield* edits.updateAgent(old, fields);
    return saved ?? (yield* Effect.fail(registrationChanged()));
  });

/**
 * Refuses an agent registration whose new IRC nick is reserved (400) or was retired by another
 * record (409), or whose account subject, agent name or IRC nick another record holds (409),
 * naming the agent and fleet that hold it. An agent has one name, so a new or changed name may
 * not be another record's IRC nick or username either, nor a new or changed nick another agent's
 * name; names an organisation already shares that way stay as they are until one of them
 * changes. A person's username counts as a taken IRC nick: it is their IRC account name. Call it
 * inside the transaction that holds the organisation's lock, with the record being edited as
 * `old`.
 */
export const checkAgentNames = (
  edits: AgentCatalogueEdits,
  organisationId: string,
  registration: { subject: string; displayName: string; agentIrcNick?: string | null },
  old?: { id: string; displayName: string; agentIrcNick: string | null },
) =>
  Effect.gen(function* () {
    const nick = registration.agentIrcNick;
    const nameKey = canonicalName(registration.displayName);
    const nickKey = typeof nick === "string" ? canonicalName(nick) : null;
    const newNick =
      nickKey !== null &&
      nickKey !== (old?.agentIrcNick == null ? null : canonicalName(old.agentIrcNick));
    const newName = old === undefined || canonicalName(old.displayName) !== nameKey;
    if (newNick && isReservedUsername(nick!, yield* ReservedUsernames))
      return yield* Effect.fail(
        validationProblem("ircNick", "This IRC nick is reserved. Choose another."),
      );
    const retired = newNick
      ? yield* edits.retiredHolder(organisationId, nick!, old?.id)
      : undefined;
    if (retired)
      return yield* Effect.fail(
        problem(
          409,
          `The IRC nick ${nick} was used before in this organisation, by ${nameHolder(retired)}, and cannot be given to another account. Choose another name.`,
        ),
      );
    const rows = yield* edits.claimants(organisationId, {
      subject: registration.subject,
      displayName: registration.displayName,
      nameKey,
      nickKey,
      newName,
      newNick,
      excludeId: old?.id,
    });
    if (!rows.length) return;
    const subjectHolder = rows.find((row) => row.subject === registration.subject);
    if (subjectHolder)
      return yield* Effect.fail(
        problem(
          409,
          `This account subject is already registered to ${nameHolder(subjectHolder)}. Register a new agent with its own account subject, or edit that one.`,
        ),
      );
    const key = (value: string | null) => (value === null ? null : canonicalName(value));
    for (const [wanted, label] of [
      [nameKey, `The name ${registration.displayName}`],
      [nickKey, `The IRC nick ${nick}`],
    ] as const) {
      if (wanted === null) continue;
      const holder = rows.find(
        (row) =>
          (row.agentRank !== null && key(row.displayName) === wanted) ||
          key(row.agentIrcNick) === wanted ||
          key(row.username) === wanted,
      );
      if (!holder) continue;
      const as = !holder.agentRank
        ? "their username"
        : key(holder.displayName) === wanted
          ? "its name"
          : "its IRC nick";
      return yield* Effect.fail(
        problem(409, `${label} is taken: ${nameHolder(holder)} has it as ${as}. ${uniqueNames}`),
      );
    }
    return yield* Effect.fail(
      problem(
        409,
        `An account subject, agent name or IRC nick is already registered. ${uniqueNames}`,
      ),
    );
  });

/** Find the active officer of this name, fleet and rank, or refuse the conflicting registration. */
export const findFleetOfficer = (
  edits: AgentCatalogueEdits,
  fleet: OfficerFleet,
  request: OfficerIdentity,
) =>
  Effect.gen(function* () {
    const held = yield* edits.agentNamed(fleet.organisationId, request.name);
    if (!held) return undefined;
    const { agent } = held;
    if (agent.agentFleetId !== fleet.id)
      return yield* Effect.fail(
        problem(
          409,
          `The name ${request.name} is taken: agent ${agent.displayName} of fleet ${held.fleet ?? "(none)"} has it, and agent names are unique in an organisation, ignoring case. Choose another name.`,
        ),
      );
    if (!agent.active)
      return yield* Effect.fail(
        problem(
          409,
          `Agent '${agent.displayName}' is deactivated. Ask an administrator to reactivate it.`,
        ),
      );
    if (agent.agentRank !== request.rank)
      return yield* Effect.fail(
        problem(
          409,
          `Agent '${agent.displayName}' is registered with the rank ${agent.agentRank}.`,
        ),
      );
    return agent;
  });

/** Register a key-only officer without adding a credential. The caller holds the organisation lock. */
export const registerFleetOfficer = (
  edits: AgentCatalogueEdits,
  fleet: OfficerFleet,
  ship: OfficerShip | undefined,
  request: OfficerRegistration,
  registeredById: string,
) =>
  Effect.gen(function* () {
    const id = randomUUID();
    const registration = {
      ...profileFields({ ...request, ircNick: request.ircNick ?? null }, ship),
      ...assignmentFields(request.rank, fleet),
      subject: keyOnlySubject(id),
    };
    yield* checkAgentNames(edits, fleet.organisationId, registration);
    const saved = yield* insertRegistration(edits, {
      ...registration,
      id,
      organisationId: fleet.organisationId,
      registeredById,
    });
    return saved.id;
  });

/**
 * Reconcile an officer's profile under the organisation lock. Check for a conflicting officer
 * before the caller's ship placement runs. Never move, reactivate or rebind an existing officer.
 */
export function reconcileFleetOfficer<E, R>(
  edits: AgentCatalogueEdits,
  fleet: OfficerFleet,
  request: OfficerRegistration & { ircNick: string },
  registeredById: string,
  placeShip: Effect.Effect<OfficerShip | undefined, E, R>,
) {
  return Effect.gen(function* () {
    const old = yield* findFleetOfficer(edits, fleet, request);
    const ship = yield* placeShip;
    const shipId = ship?.id ?? null;
    if (!old) {
      const id = yield* registerFleetOfficer(edits, fleet, ship, request, registeredById);
      return { id, shipId, outcome: "created" as const };
    }
    const changes = profileFields(request, ship);
    if (
      (Object.keys(changes) as (keyof typeof changes)[]).every((key) => old[key] === changes[key])
    )
      return { id: old.id, shipId, outcome: "unchanged" as const };
    yield* checkAgentNames(edits, fleet.organisationId, { ...changes, subject: old.subject }, old);
    yield* updateRegistration(edits, old, changes);
    return { id: old.id, shipId, outcome: "changed" as const };
  });
}
