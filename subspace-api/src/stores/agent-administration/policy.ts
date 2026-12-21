import { Effect, Schema } from "effect";
import { ShipName } from "../../fleets";
import { isKeyOnlySubject, type Member } from "../../identity";
import { problem, validationProblem } from "../../problems";
import { Uuid } from "../../validation";
import type { AgentRow } from "../agent-catalogue/contract";
import * as catalogue from "../agent-catalogue/policy";
import { getAgentWith } from "../agent-catalogue/reads";
import type {
  AgentAdministrationEdits,
  AgentAdministrationStore,
  AgentChange,
  AgentRegistration,
} from "./contract";

const registrationFields = (
  edits: AgentAdministrationEdits,
  member: Member,
  data: AgentRegistration,
  old?: AgentRow,
) =>
  Effect.gen(function* () {
    const provider = yield* edits.signupProvider(member.organisationId);
    const subject =
      provider === "workos" ? data.serviceTokenClientId : data.serviceTokenClientId.toLowerCase();
    // An enrolled agent's subject names no provider account: its edit may keep it, but no
    // registration may give such a subject.
    const keepsKeyOnly = isKeyOnlySubject(subject) && subject === old?.subject;
    if (!keepsKeyOnly && isKeyOnlySubject(subject))
      return yield* Effect.fail(
        validationProblem(
          "serviceTokenClientId",
          "This form of subject is kept for agents enrolled with a key. Use the agent's account subject.",
        ),
      );
    if (
      !keepsKeyOnly &&
      ((provider === "entra" && !Schema.is(Uuid)(subject)) ||
        (provider === "dev" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(subject)))
    )
      return yield* Effect.fail(
        problem(400, "Use the account subject format for this identity provider."),
      );
    const fleetSlug = data.fleet?.trim().toLowerCase();
    const shipName = data.ship?.trim() || null;
    const existingFleet =
      old?.agentFleetId === null && old.agentFleet === data.fleet ? old.agentFleet : null;
    if (
      !data.fleetId &&
      !existingFleet &&
      (!fleetSlug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(fleetSlug) || fleetSlug.length > 80)
    )
      return yield* Effect.fail(
        validationProblem("fleet", "Use a lower-case fleet slug of 1 to 80 characters."),
      );
    if (data.rank === "captain" && !data.shipId && !shipName)
      return yield* Effect.fail(validationProblem("ship", "A captain needs a ship."));
    if (data.rank === "rearAdmiral" && (data.shipId || shipName))
      return yield* Effect.fail(
        validationProblem("ship", "A rear admiral must not supply a ship."),
      );
    if (!data.shipId && shipName && !Schema.is(ShipName)(shipName))
      return yield* Effect.fail(
        validationProblem("ship", "Use a ship name on one line without control characters."),
      );

    const fleet = yield* edits.lockFleet(
      member.organisationId,
      data.fleetId ? { id: data.fleetId } : { slug: fleetSlug! },
    );
    if (!fleet && data.fleetId)
      return yield* Effect.fail(
        validationProblem("fleetId", "Fleet not found. Use an existing fleet ID."),
      );
    let ship: { readonly id: string; readonly name: string } | undefined;
    if (data.shipId) {
      if (fleet) ship = yield* edits.lockShip(fleet.id, data.shipId);
      if (!ship)
        return yield* Effect.fail(
          validationProblem("shipId", "Choose a ship in the selected fleet."),
        );
    } else if (fleet && shipName) {
      ship = yield* edits.placeShip(member.organisationId, fleet.id, shipName);
      if (!ship)
        return yield* Effect.fail(
          problem(409, "The ship name changed. Reload the fleet and retry."),
        );
    }
    return {
      ...catalogue.profileFields(
        { name: data.name, model: data.defaultModel, ircNick: data.ircNick },
        { id: ship?.id ?? null, name: ship?.name ?? shipName },
      ),
      ...catalogue.assignmentFields(data.rank, {
        id: fleet?.id ?? null,
        slug: fleet?.slug ?? existingFleet ?? fleetSlug!,
      }),
      subject,
    };
  });

/**
 * A service identity's edit. It stays a crew agent of its fleet with no ship or IRC nick, which keeps
 * it from officer powers, fleet enrolment and IRC (`service-identity.ts`), so its placement must come
 * back unchanged (409 otherwise). Once checked, the placement is never written again: only the
 * profile is, since its cached fleet slug, say, may differ from a renamed fleet's, which the
 * database would refuse to change.
 */
type Registration = Effect.Success<ReturnType<typeof registrationFields>>;

const serviceAgentChange = (old: AgentRow, registration: Registration) =>
  registration.agentRank === old.agentRank &&
  registration.agentFleetId === old.agentFleetId &&
  registration.agentShipId === old.agentShipId &&
  (registration.agentIrcNick ?? null) === old.agentIrcNick
    ? Effect.succeed({
        displayName: registration.displayName,
        agentModel: registration.agentModel,
        subject: registration.subject,
      })
    : Effect.fail(
        problem(
          409,
          "A service identity's rank, fleet, ship and IRC nick cannot change. Deactivate it and enrol another.",
        ),
      );

/**
 * A service identity's reactivation, only while service identities are enabled, as the guarded
 * transaction read the switch (`serviceGuardedTransaction`). The database refuses it unless this code
 * marks it, which it does only here.
 */
const serviceReactivation = (
  edits: AgentAdministrationEdits,
  old: AgentRow,
  switchOn: boolean | undefined,
) =>
  switchOn === true
    ? edits.markServiceReactivation(old.id)
    : Effect.fail(problem(409, "Service identities are disabled for this installation."));

/**
 * One change, in the transaction the store opened with the organisation's lock. `switchOn` is the
 * service identity switch when the store took it first, as it does for a reactivation only.
 */
function changeAgentIn(
  edits: AgentAdministrationEdits,
  member: Member,
  change: AgentChange,
  id: string | undefined,
  switchOn?: boolean,
) {
  return Effect.gen(function* () {
    const old = id ? yield* edits.agentById(member.organisationId, id) : undefined;
    if (id && !old)
      return yield* Effect.fail(
        problem(404, "Agent was not found. Use the userId returned by the agents list."),
      );
    if (old && change.version !== undefined && change.version !== old.version)
      return yield* Effect.fail(
        problem(
          409,
          `The agent changed. Reload it and retry. Current version is ${old.version}.`,
          old.version,
        ),
      );
    const active =
      change.kind === "activate" ? true : change.kind === "deactivate" ? false : undefined;
    if (old && active === old.active)
      return yield* getAgentWith(edits.reads(member.organisationId), old.id);
    const service = old ? yield* edits.isServiceAgent(member.organisationId, old.id) : false;
    if (old && service && active) yield* serviceReactivation(edits, old, switchOn);
    const registration =
      "registration" in change
        ? yield* registrationFields(edits, member, change.registration, old)
        : undefined;
    if (registration && old && registration.subject !== old.subject)
      return yield* Effect.fail(
        problem(409, "Register a new agent to bind a different account subject."),
      );
    const profile =
      registration && old && service ? yield* serviceAgentChange(old, registration) : registration;
    if (registration)
      yield* catalogue.checkAgentNames(edits, member.organisationId, registration, old);
    const saved = old
      ? yield* catalogue.updateRegistration(edits, old, {
          ...profile,
          active,
          deactivatedAt: active === undefined ? undefined : active ? null : new Date(),
          deactivatedById: active === undefined ? undefined : active ? null : member.id,
        })
      : yield* catalogue.insertRegistration(edits, {
          ...registration!,
          organisationId: member.organisationId,
          registeredById: member.id,
        });
    const action = {
      register: "agentRegistered",
      update: "agentUpdated",
      activate: "agentReactivated",
      deactivate: "agentDeactivated",
    }[change.kind];
    yield* edits.audit(member, {
      action,
      entityType: "Agent",
      entityId: saved.id,
      summary: "Changed an agent registration.",
      changes: { rank: saved.agentRank, active: saved.active },
    });
    // An agent moved to another fleet keeps none of its keys: the previous fleet's gateway
    // holds them, and the new fleet enrols a fresh one.
    const movedFleet =
      old !== undefined &&
      (old.agentFleetId !== saved.agentFleetId ||
        (old.agentFleetId === null && old.agentFleet !== saved.agentFleet));
    if (movedFleet) {
      const revoked = yield* edits.revokeCredentials(member.organisationId, saved.id, member.id);
      for (const credential of revoked)
        yield* edits.audit(member, {
          action: "agentCredentialRevoked",
          entityType: "AgentCredential",
          entityId: credential.id,
          summary: "Revoked an agent's key credential when the agent moved to another fleet.",
          changes: {
            agentId: saved.id,
            fingerprint: credential.fingerprint,
            reason: "fleetChanged",
            fromFleetId: old.agentFleetId,
            toFleetId: saved.agentFleetId,
          },
        });
    }
    return yield* getAgentWith(edits.reads(member.organisationId), saved.id);
  });
}

/**
 * An administrator's agent registration change, in one write transaction on either engine. The
 * caller's store supplies the transaction and the engine's operations.
 */
export function changeAgentWith(
  store: AgentAdministrationStore,
  member: Member,
  change: AgentChange,
  id?: string,
) {
  return Effect.gen(function* () {
    if (member.role !== "admin" || member.agentRank)
      return yield* Effect.fail(
        problem(403, "Agent registration changes require an organisation administrator."),
      );
    const organisationId = member.organisationId;
    return yield* change.kind === "activate"
      ? store.reactivation(organisationId, (edits, switchOn) =>
          changeAgentIn(edits, member, change, id, switchOn),
        )
      : store.transaction(organisationId, (edits) => changeAgentIn(edits, member, change, id));
  });
}
