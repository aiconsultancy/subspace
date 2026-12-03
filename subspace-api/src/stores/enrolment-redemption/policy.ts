import { randomUUID } from "node:crypto";
import { Effect, Result } from "effect";
import type { CredentialScope } from "../../agent-keys";
import { keyOnlySubject } from "../../identity";
import { problem, validationProblem } from "../../problems";
import type { auditLogs } from "../../schema";
import { checkAgentNames, findFleetOfficer, registerFleetOfficer } from "../agent-catalogue/policy";
import { readCertificate, registerCertificate } from "../credential-management/policy";
import type { TokenRow } from "../enrolment-tokens/contract";
import type { EnrolmentAuditRow, EnrolmentRedemptionStore, ShipRow } from "./contract";

export const invalidToken = "A valid enrolment token is required.";

/** Why a token whose secret is right no longer registers anything, if it does not. */
export function spent(row: TokenRow, now = Date.now()) {
  if (row.revokedAt) return "This enrolment token was revoked.";
  if (row.expiresAt.valueOf() <= now) return "This enrolment token has expired.";
  return undefined;
}

/** The fleet and organisation an accepted enrolment token registers agents in. */
export interface EnrolmentGrantRef {
  readonly tokenId: string;
  readonly organisationId: string;
  readonly fleetId: string;
}

export interface EnrolmentRequest {
  readonly name: string;
  readonly rank: "rearAdmiral" | "captain";
  readonly ship?: string | null;
  readonly model: string;
  readonly ircNick?: string | null;
  readonly certificate: string;
  readonly scopes: readonly CredentialScope[];
}

export interface EnrolmentCheckRequest {
  readonly agents: readonly Wanted[];
}

type Wanted = Pick<EnrolmentRequest, "name" | "rank" | "ship" | "ircNick">;

export interface Enrolled {
  readonly agentId: string;
  readonly credentialId: string;
  readonly fingerprint: string;
}

/** The ship a rank takes: a captain's own (required), none for a rear admiral (400 otherwise). */
const shipOf = (payload: Wanted) => {
  const shipName = payload.ship?.trim() || null;
  if (payload.rank === "captain" && !shipName)
    return Effect.fail(validationProblem("ship", "A captain needs a ship."));
  if (payload.rank === "rearAdmiral" && shipName)
    return Effect.fail(validationProblem("ship", "A rear admiral must not supply a ship."));
  return Effect.succeed(shipName);
};

/** A refusal an enrolment answers with a status and detail (400 or 409), as opposed to a failure. */
const refusal = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "status" in error &&
  (error.status === 400 || error.status === 409) &&
  "detail" in error &&
  typeof error.detail === "string"
    ? error.detail +
      ("errors" in error && error.errors && typeof error.errors === "object"
        ? Object.values(error.errors as Record<string, readonly string[]>)
            .flat()
            .map((message) => ` ${message}`)
            .join("")
        : "")
    : undefined;

type AuditFields = Pick<
  EnrolmentAuditRow,
  "action" | "entityType" | "entityId" | "summary" | "changes"
>;

/** An audit row written by an enrolment token rather than a member. */
const tokenAudit = (organisationId: string, fields: AuditFields): EnrolmentAuditRow =>
  ({
    ...fields,
    organisationId,
    actorType: "integration",
    actorId: null,
    actorDisplayName: "Enrolment token",
    source: "rest",
  }) satisfies Partial<typeof auditLogs.$inferInsert>;

/**
 * Registers an agent of the token's fleet, or a credential of an existing one, under the
 * organisation's lock and the token's row lock. The agent is the active agent of that name in the
 * token's fleet, with the requested rank (findFleetOfficer); a new agent's name and IRC nick must
 * be free in the organisation (checkAgentNames). The same certificate again for the same agent
 * and scopes is answered with the same IDs and `created: false`, and uses nothing; any other
 * registration uses one of the token's uses, and the credential, the use and both audit rows
 * commit together or not at all.
 */
export function enrolWith(
  store: EnrolmentRedemptionStore,
  grant: EnrolmentGrantRef,
  payload: EnrolmentRequest,
) {
  return Effect.gen(function* () {
    const shipName = yield* shipOf(payload);
    const certificate = yield* readCertificate(payload.certificate);
    const scopes = [...payload.scopes].sort();
    return yield* store.transaction(grant.organisationId, (tx) =>
      Effect.gen(function* () {
        const token = yield* tx.lockToken(grant.organisationId, grant.tokenId);
        if (!token) return yield* Effect.fail(problem(401, invalidToken));
        const reason = spent(token);
        if (reason) return yield* Effect.fail(problem(401, reason));
        const fleet = yield* tx.lockFleet(token.organisationId, token.fleetId);
        if (!fleet) return yield* Effect.fail(problem(401, invalidToken));

        // Agent names are unique in an organisation, so at most one agent has this one.
        const existing = yield* findFleetOfficer(tx.agents, fleet, payload);

        const active = yield* tx.credentials.activeCredential(certificate.fingerprint);
        if (active) {
          const same =
            existing &&
            active.organisationId === token.organisationId &&
            active.userId === existing.id;
          if (!same)
            return yield* Effect.fail(problem(409, "This certificate is already registered."));
          if (active.scopes.join(",") !== scopes.join(","))
            return yield* Effect.fail(
              problem(409, "This certificate is registered with other scopes."),
            );
          const enrolled: Enrolled = {
            agentId: existing.id,
            credentialId: active.id,
            fingerprint: active.fingerprint,
          };
          return { created: false, enrolled };
        }
        if (token.uses >= token.maxUses)
          return yield* Effect.fail(problem(401, "This enrolment token has been used up."));

        let agentId = existing?.id;
        if (!existing) {
          let ship: ShipRow | undefined;
          if (shipName) {
            ship = yield* tx.placeShip(fleet.organisationId, fleet.id, shipName);
            if (!ship)
              return yield* Effect.fail(
                problem(409, "The ship name changed. Retry the enrolment."),
              );
          }
          // The administrator who issued the token is the registered sponsor of new officers.
          agentId = yield* registerFleetOfficer(tx.agents, fleet, ship, payload, token.createdById);
          yield* tx.audit([
            tokenAudit(token.organisationId, {
              action: "agentEnrolled",
              entityType: "Agent",
              entityId: agentId,
              summary: "Registered an agent with an enrolment token.",
              changes: { enrolmentTokenId: token.id, fleetId: fleet.id, rank: payload.rank },
            }),
          ]);
        }

        const credential = yield* registerCertificate(tx.credentials, {
          organisationId: token.organisationId,
          userId: agentId!,
          certificate,
          scopes,
          enrolmentTokenId: token.id,
        });
        const uses = yield* tx.useToken(token.id);
        yield* tx.audit([
          tokenAudit(token.organisationId, {
            action: "agentCredentialAdded",
            entityType: "AgentCredential",
            entityId: credential.id,
            summary: "Added a key credential to an agent with an enrolment token.",
            changes: {
              agentId: agentId!,
              fingerprint: credential.fingerprint,
              scopes: credential.scopes,
              enrolmentTokenId: token.id,
            },
          }),
          tokenAudit(token.organisationId, {
            action: "enrolmentTokenUsed",
            entityType: "EnrolmentToken",
            entityId: token.id,
            summary: "Used an enrolment token.",
            changes: {
              agentId: agentId!,
              credentialId: credential.id,
              agentCreated: !existing,
              uses,
            },
          }),
        ]);
        const enrolled: Enrolled = {
          agentId: agentId!,
          credentialId: credential.id,
          fingerprint: credential.fingerprint,
        };
        return { created: true, enrolled };
      }),
    );
  });
}

/**
 * What enrolling each agent with this token would do, without a key and without changing
 * anything or using the token: add a key to the existing agent of that name in the fleet, make
 * a new agent, or refuse it, with the refusal's detail. The same rules as enrolment.
 */
export function checkEnrolmentWith(
  store: EnrolmentRedemptionStore,
  grant: EnrolmentGrantRef,
  payload: EnrolmentCheckRequest,
) {
  return store.read((reads) =>
    Effect.gen(function* () {
      const fleet = yield* reads.fleet(grant.organisationId, grant.fleetId);
      if (!fleet) return yield* Effect.fail(problem(401, invalidToken));
      const items = [];
      for (const wanted of payload.agents) {
        const decided = yield* Effect.gen(function* () {
          yield* shipOf(wanted);
          const existing = yield* findFleetOfficer(reads.agents, fleet, wanted);
          if (existing) return "existing" as const;
          yield* checkAgentNames(reads.agents, grant.organisationId, {
            subject: keyOnlySubject(randomUUID()),
            displayName: wanted.name,
            agentIrcNick: wanted.ircNick ?? null,
          });
          return "new" as const;
        }).pipe(Effect.result);
        if (Result.isSuccess(decided)) {
          items.push({ name: wanted.name, outcome: decided.success, detail: null });
          continue;
        }
        const detail = refusal(decided.failure);
        if (detail === undefined) return yield* Effect.fail(decided.failure);
        items.push({ name: wanted.name, outcome: "refused" as const, detail });
      }
      return { items };
    }),
  );
}
