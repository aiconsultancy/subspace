import { randomUUID } from "node:crypto";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
  OpenApi,
} from "effect/http-api";
import { CertificatePem, CredentialScopes } from "./agent-keys";
import { AgentName, IrcNick } from "./agents";
import { Database } from "./db";
import { onBackend, SelectedDatabase } from "./db/selected";
import { FleetRef, ShipName } from "./fleets";
import { CurrentMember, type Member } from "./identity";
import { mintOneTimeToken, readOneTimeToken, sameHash } from "./one-time-tokens";
import {
  BearerAuth,
  databaseFailure,
  handleDb,
  ValidationErrors,
  versionedApi,
} from "./middleware";
import { endpointErrors, InternalError, problem, Unauthorised } from "./problems";
import type {
  EnrolmentTokenStore,
  NewTokenRow,
  TokenRow,
} from "./stores/enrolment-tokens/contract";
import {
  enrolmentTokenStorePostgres,
  insertTokenPostgres,
} from "./stores/enrolment-tokens/postgres";
import { enrolmentTokenStoreSqlite } from "./stores/enrolment-tokens/sqlite";
import type { EnrolmentAuthStore } from "./stores/enrolment-auth/contract";
import { enrolmentAuthStorePostgres } from "./stores/enrolment-auth/postgres";
import { enrolmentAuthStoreSqlite } from "./stores/enrolment-auth/sqlite";
import {
  checkEnrolmentWith,
  enrolWith,
  invalidToken,
  spent,
} from "./stores/enrolment-redemption/policy";
import { enrolmentRedemptionStorePostgres } from "./stores/enrolment-redemption/postgres";
import { enrolmentRedemptionStoreSqlite } from "./stores/enrolment-redemption/sqlite";
import { dateTime, dateTimeOrNull, Line, Timestamp, Uuid } from "./validation";

/**
 * Fleet enrolment. An administrator issues a token for one fleet; the fleet's gateway, with no
 * other login, registers that fleet's rear admiral and captains and their key credentials with
 * it. A token is `senr1.` and the unpadded base64url encoding of 48 bytes: its 16-byte ID and 32
 * random bytes. Only the SHA-256 of the whole text is stored, and it is compared in constant time.
 */
export const enrolmentTokenPrefix = "senr1.";
export const defaultEnrolmentLifetime = 3600;
export const maxEnrolmentLifetime = 7 * 24 * 3600;
/** Enough for a rear admiral and the installer's twelve captains, with room to spare. */
export const defaultEnrolmentUses = 16;
export const maxEnrolmentUses = 100;

/** A new token for the row `id`, and the hash to store. */
export const mintEnrolmentToken = (id: string) => mintOneTimeToken(enrolmentTokenPrefix, id);

/** The row ID a token names and its hash, if it has the token's shape. */
export const readEnrolmentToken = (token: string) => readOneTimeToken(enrolmentTokenPrefix, token);

/** The fleet and organisation an accepted enrolment token registers agents in. */
export class EnrolmentGrant extends Context.Service<
  EnrolmentGrant,
  { readonly tokenId: string; readonly organisationId: string; readonly fleetId: string }
>()("subspace/EnrolmentGrant") {}

/** Authorises the enrolment route by an enrolment token alone, never by a member's token. */
export class EnrolmentAuth extends HttpApiMiddleware.Service<
  EnrolmentAuth,
  { provides: EnrolmentGrant }
>()("subspace/EnrolmentAuth", {
  security: { enrolmentToken: HttpApiSecurity.bearer },
  error: [Unauthorised, InternalError],
}) {}

/**
 * The grant a presented enrolment token names, if its row accepts it: the row must exist and its
 * stored hash must match the token's in constant time, then it must be unrevoked and unexpired by
 * this instance's clock. Uses are not checked, so an exhausted grant still authenticates; the
 * enrolment itself refuses a new registration once it is used up.
 */
export const checkEnrolmentToken = (store: EnrolmentAuthStore, token: string) =>
  Effect.gen(function* () {
    const read = readEnrolmentToken(token);
    if (!read) return yield* Effect.fail(problem(401, invalidToken));
    const row = yield* store.findGrant(read.id).pipe(
      Effect.tapError((error) =>
        Effect.logError("The enrolment token could not be read", databaseFailure(error)),
      ),
      Effect.mapError(() => problem(500, "The enrolment token could not be checked.")),
    );
    if (!row || !sameHash(read.hash, row.tokenHash))
      return yield* Effect.fail(problem(401, invalidToken));
    const reason = spent(row);
    if (reason) return yield* Effect.fail(problem(401, reason));
    return { tokenId: row.id, organisationId: row.organisationId, fleetId: row.fleetId };
  });

const enrolmentAuthWith = (store: EnrolmentAuthStore) =>
  EnrolmentAuth.of({
    enrolmentToken: (next, { credential }) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!/^Bearer [^\s]+$/iu.test(request.headers.authorization ?? ""))
          return yield* Effect.fail(problem(401, invalidToken));
        const grant = yield* checkEnrolmentToken(store, Redacted.value(credential));
        return yield* next.pipe(
          Effect.provideService(EnrolmentGrant, grant),
          Effect.map(HttpServerResponse.setHeader("Cache-Control", "no-store")),
        );
      }),
  });

export const enrolmentAuth = Layer.effect(
  EnrolmentAuth,
  Effect.map(SelectedDatabase, (selected) =>
    enrolmentAuthWith(
      selected.backend === "postgres"
        ? enrolmentAuthStorePostgres(selected.db)
        : enrolmentAuthStoreSqlite(selected.db),
    ),
  ),
);

const EnrolmentTokenSummary = Schema.Struct({
  id: Uuid,
  fleetId: Uuid,
  expiresAt: Timestamp,
  maxUses: Schema.Int,
  uses: Schema.Int,
  createdAt: Timestamp,
  createdByUserId: Uuid,
  revokedAt: Schema.NullOr(Timestamp),
  revokedByUserId: Schema.NullOr(Uuid),
}).annotate({ identifier: "EnrolmentToken" });

const IssuedEnrolmentToken = Schema.Struct({
  id: Uuid,
  token: Schema.String,
  expiresAt: Timestamp,
  maxUses: Schema.Int,
}).annotate({ identifier: "IssuedEnrolmentToken" });

const NewEnrolmentToken = Schema.Struct({
  expiresInSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: maxEnrolmentLifetime })),
  ),
  maxUses: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxEnrolmentUses })),
  ),
}).annotate({ identifier: "NewEnrolmentToken" });

const tokenDto = (row: TokenRow) => ({
  id: row.id,
  fleetId: row.fleetId,
  expiresAt: dateTime(row.expiresAt),
  maxUses: row.maxUses,
  uses: row.uses,
  createdAt: dateTime(row.createdAt),
  createdByUserId: row.createdById,
  revokedAt: dateTimeOrNull(row.revokedAt),
  revokedByUserId: row.revokedById,
});

const adminOnly = (member: Member) =>
  member.role !== "admin" || member.agentRank
    ? Effect.fail(problem(403, "Enrolment tokens are managed by an organisation administrator."))
    : Effect.void;

const fleetNotFound = () => problem(404, "Fleet not found.");

type Db = (typeof Database)["Service"];

export type EnrolmentGrantInput = Pick<
  TokenRow,
  "organisationId" | "fleetId" | "createdById" | "maxUses"
> & { lifetime: number };

/** A new fleet grant's row and its token text, which is never stored. */
export function newEnrolmentGrant(input: EnrolmentGrantInput): {
  token: string;
  row: NewTokenRow;
} {
  const { lifetime, ...fields } = input;
  const id = randomUUID();
  const { token, hash } = mintEnrolmentToken(id);
  return {
    token,
    row: { ...fields, id, tokenHash: hash, expiresAt: new Date(Date.now() + lifetime * 1000) },
  };
}

/** The grant as its issuer sees it: the token text, returned once, with the stored expiry and uses. */
export const issuedEnrolmentGrant = (row: TokenRow, token: string) => ({
  id: row.id,
  token,
  expiresAt: dateTime(row.expiresAt),
  maxUses: row.maxUses,
});

/** Insert a fleet grant within the caller's transaction. The caller audits its own provenance. */
export const insertEnrolmentToken = (tx: Db, input: EnrolmentGrantInput) =>
  Effect.gen(function* () {
    const { token, row } = newEnrolmentGrant(input);
    return issuedEnrolmentGrant(yield* insertTokenPostgres(tx, row), token);
  });

/** Issues a fleet's token and audits it in one transaction. The token text is returned only here. */
export const issueTokenWith = (
  store: EnrolmentTokenStore,
  member: Member,
  reference: string,
  payload: typeof NewEnrolmentToken.Type,
) =>
  Effect.gen(function* () {
    yield* adminOnly(member);
    return yield* store.transaction((tx) =>
      Effect.gen(function* () {
        const fleet = yield* tx.fleet(member.organisationId, reference);
        if (!fleet) return yield* Effect.fail(fleetNotFound());
        const { token, row } = newEnrolmentGrant({
          organisationId: member.organisationId,
          fleetId: fleet.id,
          createdById: member.id,
          lifetime: payload.expiresInSeconds ?? defaultEnrolmentLifetime,
          maxUses: payload.maxUses ?? defaultEnrolmentUses,
        });
        const grant = issuedEnrolmentGrant(yield* tx.insert(row), token);
        yield* tx.audit(member, {
          action: "enrolmentTokenCreated",
          entityType: "EnrolmentToken",
          entityId: grant.id,
          summary: "Issued an enrolment token for a fleet.",
          changes: {
            fleetId: fleet.id,
            expiresAt: grant.expiresAt,
            maxUses: grant.maxUses,
          },
        });
        return grant;
      }),
    );
  });

const issueToken = (member: Member, reference: string, payload: typeof NewEnrolmentToken.Type) =>
  onBackend({
    postgres: (db) => issueTokenWith(enrolmentTokenStorePostgres(db), member, reference, payload),
    sqlite: ({ db }) => issueTokenWith(enrolmentTokenStoreSqlite(db), member, reference, payload),
  });

/** Lists a fleet's tokens, newest first, without their secrets. */
export const listTokensWith = (store: EnrolmentTokenStore, member: Member, reference: string) =>
  Effect.gen(function* () {
    yield* adminOnly(member);
    const fleet = yield* store.reads.fleet(member.organisationId, reference);
    if (!fleet) return yield* Effect.fail(fleetNotFound());
    const rows = yield* store.reads.tokens(member.organisationId, fleet.id);
    return { items: rows.map(tokenDto) };
  });

const listTokens = (member: Member, reference: string) =>
  onBackend({
    postgres: (db) => listTokensWith(enrolmentTokenStorePostgres(db), member, reference),
    sqlite: ({ db }) => listTokensWith(enrolmentTokenStoreSqlite(db), member, reference),
  });

/** Revokes a fleet's token under the organisation's lock, keeping its record. A repeat is unchanged. */
export const revokeTokenWith = (
  store: EnrolmentTokenStore,
  member: Member,
  reference: string,
  tokenId: string,
) =>
  Effect.gen(function* () {
    yield* adminOnly(member);
    return yield* store.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.lockOrganisation(member.organisationId);
        const fleet = yield* tx.fleet(member.organisationId, reference);
        if (!fleet) return yield* Effect.fail(fleetNotFound());
        const old = yield* tx.lockToken(member.organisationId, fleet.id, tokenId);
        if (!old) return yield* Effect.fail(problem(404, "Enrolment token not found."));
        if (old.revokedAt) return tokenDto(old);
        const row = yield* tx.revoke(old.id, member.id, new Date());
        yield* tx.audit(member, {
          action: "enrolmentTokenRevoked",
          entityType: "EnrolmentToken",
          entityId: row.id,
          summary: "Revoked an enrolment token.",
          changes: { fleetId: fleet.id, uses: row.uses },
        });
        return tokenDto(row);
      }),
    );
  });

const revokeToken = (member: Member, reference: string, tokenId: string) =>
  onBackend({
    postgres: (db) => revokeTokenWith(enrolmentTokenStorePostgres(db), member, reference, tokenId),
    sqlite: ({ db }) => revokeTokenWith(enrolmentTokenStoreSqlite(db), member, reference, tokenId),
  });

const Enrolment = Schema.Struct({
  name: AgentName,
  rank: Schema.Literals(["rearAdmiral", "captain"]),
  ship: Schema.optional(Schema.NullOr(ShipName)),
  model: Line(100),
  ircNick: Schema.optional(Schema.NullOr(IrcNick)),
  certificate: CertificatePem,
  scopes: CredentialScopes,
}).annotate({ identifier: "AgentEnrolment" });

const Enrolled = Schema.Struct({
  agentId: Uuid,
  credentialId: Uuid,
  fingerprint: Schema.String,
}).annotate({ identifier: "AgentEnrolled" });

/**
 * Registers an agent of the token's fleet, or a credential of an existing one, on the selected
 * backend (see `enrolWith`). The same certificate again for the same agent and scopes is answered
 * 200 with the same IDs and uses nothing; any other registration is answered 201.
 */
const enrol = (grant: (typeof EnrolmentGrant)["Service"], payload: typeof Enrolment.Type) =>
  onBackend({
    postgres: (db) => enrolWith(enrolmentRedemptionStorePostgres(db), grant, payload),
    sqlite: ({ db }) => enrolWith(enrolmentRedemptionStoreSqlite(db), grant, payload),
  }).pipe(
    Effect.map(({ created, enrolled }) =>
      created ? enrolled : HttpServerResponse.jsonUnsafe(enrolled, { status: 200 }),
    ),
  );

/** At most this many agents in one enrolment check: a rear admiral and the installer's captains. */
export const maxEnrolmentChecks = 50;

const EnrolmentCheck = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      name: AgentName,
      rank: Schema.Literals(["rearAdmiral", "captain"]),
      ship: Schema.optional(Schema.NullOr(ShipName)),
      ircNick: Schema.optional(Schema.NullOr(IrcNick)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(maxEnrolmentChecks)),
}).annotate({ identifier: "AgentEnrolmentCheck" });

const EnrolmentCheckResult = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      outcome: Schema.Literals(["new", "existing", "refused"]),
      detail: Schema.NullOr(Schema.String),
    }),
  ),
}).annotate({ identifier: "AgentEnrolmentCheckResult" });

/**
 * What enrolling each agent with this token would do, without a key and without changing
 * anything or using the token (see `checkEnrolmentWith`), on the selected backend.
 */
const checkEnrolment = (
  grant: (typeof EnrolmentGrant)["Service"],
  payload: typeof EnrolmentCheck.Type,
) =>
  onBackend({
    postgres: (db) => checkEnrolmentWith(enrolmentRedemptionStorePostgres(db), grant, payload),
    sqlite: ({ db }) => checkEnrolmentWith(enrolmentRedemptionStoreSqlite(db), grant, payload),
  });

const fleetParams = { reference: FleetRef };

/** An administrator's enrolment tokens for a fleet, on the main listener only. */
export const enrolmentTokenGroup = HttpApiGroup.make("enrolmentTokens")
  .add(
    HttpApiEndpoint.post("issueEnrolmentToken", "/fleets/:reference/enrolment-tokens", {
      params: fleetParams,
      // The body is optional: none, an empty one or null takes the defaults.
      payload: [NewEnrolmentToken, Schema.Null],
      success: IssuedEnrolmentToken.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `An organisation administrator issues a token with which the fleet's gateway enrols the fleet's agents. The token is returned once, begins ${enrolmentTokenPrefix} and is stored only as a hash. The body may be left out. expiresInSeconds defaults to ${defaultEnrolmentLifetime} (60 to ${maxEnrolmentLifetime}) and maxUses to ${defaultEnrolmentUses} (1 to ${maxEnrolmentUses}).`,
    ),
    HttpApiEndpoint.get("listEnrolmentTokens", "/fleets/:reference/enrolment-tokens", {
      params: fleetParams,
      success: Schema.Struct({ items: Schema.Array(EnrolmentTokenSummary) }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An organisation administrator lists the fleet's enrolment tokens, newest first, without their secrets.",
    ),
    HttpApiEndpoint.delete("revokeEnrolmentToken", "/fleets/:reference/enrolment-tokens/:tokenId", {
      params: { ...fleetParams, tokenId: Uuid },
      success: EnrolmentTokenSummary,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An organisation administrator revokes an enrolment token. The record is kept.",
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const enrolmentPath = `${versionedApi}/agents/enrol`;
export const enrolmentCheckPath = `${enrolmentPath}/check`;

/**
 * The fleet gateway's enrolment route, authorised by an enrolment token alone: outside the
 * administrator routes and on the main listener only.
 */
export const enrolmentGroup = HttpApiGroup.make("enrolment")
  .add(
    HttpApiEndpoint.post("enrolAgent", "/agents/enrol", {
      payload: Enrolment,
      success: [Enrolled.pipe(HttpApiSchema.status(201)), Enrolled],
      error: [...endpointErrors, Unauthorised],
    }).annotate(
      OpenApi.Description,
      "A fleet's gateway registers a rear admiral or captain of the enrolment token's fleet with a certificate, or adds the certificate to the active agent of that name and rank in that fleet (201). The same certificate with the same scopes again answers 200 with the same IDs. 401 for a missing, unknown, expired, revoked or used-up token; 409 for a name held in another fleet, by a deactivated agent or with another rank, a new agent's name or IRC nick that another agent or person holds (the detail names the agent and its fleet), or a certificate registered elsewhere or revoked.",
    ),
    HttpApiEndpoint.post("checkEnrolment", "/agents/enrol/check", {
      payload: EnrolmentCheck,
      success: EnrolmentCheckResult,
      error: [...endpointErrors, Unauthorised],
    }).annotate(
      OpenApi.Description,
      `A fleet's installer asks, with the fleet's enrolment token, what enrolling each of up to ${maxEnrolmentChecks} agents would do, by the same rules as enrolment: existing (a key is added to the active agent of that name and rank in the token's fleet), new (the name and IRC nick are free) or refused, with the reason, which names the agent and fleet that hold a name. It takes no key, changes nothing and uses none of the token's uses. 401 for a missing, unknown, expired or revoked token.`,
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(EnrolmentAuth)
  .middleware(ValidationErrors);

export const enrolmentTokenHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof enrolmentTokenGroup>,
) =>
  handlers
    .handle("issueEnrolmentToken", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          issueToken(member, params.reference, payload ?? {}),
        ),
      ),
    )
    .handle("listEnrolmentTokens", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listTokens(member, params.reference))),
    )
    .handle("revokeEnrolmentToken", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          revokeToken(member, params.reference, params.tokenId),
        ),
      ),
    );

export const enrolmentHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof enrolmentGroup>,
) =>
  handlers
    .handle("enrolAgent", ({ payload }) =>
      handleDb(Effect.flatMap(EnrolmentGrant, (grant) => enrol(grant, payload))),
    )
    .handle("checkEnrolment", ({ payload }) =>
      handleDb(Effect.flatMap(EnrolmentGrant, (grant) => checkEnrolment(grant, payload))),
    );
