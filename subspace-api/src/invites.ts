import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { type Coordinator } from "./headscale";
import { CurrentMember } from "./identity";
import { onBackend } from "./db/selected";
import { type Caller } from "./people";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import {
  defaultInviteLifetime,
  maxInviteLifetime,
  minInviteLifetime,
  pairingInvitePrefix,
} from "./pairing-invites";
import { endpointErrors, problemTypes } from "./problems";
import type { InviteRouteStore } from "./stores/invite-routes/contract";
import { inviteRouteStorePostgres } from "./stores/invite-routes/postgres";
import { inviteRouteStoreSqlite } from "./stores/invite-routes/sqlite";
import {
  cancelOwnPairingInviteWith,
  issueOwnPairingInviteWith,
  issuePairingInviteWith,
  ownPairingInviteWith,
  listPendingInvitesWith,
  type OwnPairingInviteRequest,
  type PairingInviteRequest,
  revokeInviteWith,
} from "./stores/invite-routes/policy";
import { Email, Line, Timestamp, Uuid } from "./validation";

/**
 * Pairing invites issued through the API. An administrator invites a new person, or a person who
 * has no other way to sign in; anyone who signs in pairs their own further devices. Each invite
 * records who issued it and, when a device signed the request, which device: revoking that device
 * revokes what it issued (see `devices.ts`). Invites are issued, here and by the owner bootstrap
 * command on the API host, with `pairing-invites.ts`.
 */

export interface InvitePolicy {
  /** The device token audience, or null when pairing is off and no invite can be issued. */
  readonly audience: string | null;
  /** The operator's reserved usernames, in lower case, for a member created with an invite. */
  readonly reservedUsernames: ReadonlySet<string>;
  readonly browserPairingUrl?: string | null;
  readonly workosSignInDisabled: boolean;
  /** The Entra app role that makes a person an administrator, or null (ENTRA_ADMIN_ROLE). */
  readonly entraAdminRole: string | null;
  readonly headscale?: Coordinator | null;
}

const Lifetime = Schema.Int.check(
  Schema.isBetween({ minimum: minInviteLifetime, maximum: maxInviteLifetime }),
);

const NewPairingInvite = Schema.Union([
  Schema.Struct({
    memberId: Uuid,
    expiresInSeconds: Schema.optional(Lifetime),
    headscaleCoordinator: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    displayName: Line(120),
    email: Schema.optional(Schema.NullOr(Email)),
    role: Schema.optional(Schema.Literals(["admin", "member"])),
    requestId: Schema.optional(Uuid),
    expiresInSeconds: Schema.optional(Lifetime),
    headscaleCoordinator: Schema.optional(Schema.String),
  }),
]).annotate({ identifier: "NewPairingInvite" });

const NewOwnPairingInvite = Schema.Struct({
  expiresInSeconds: Schema.optional(Lifetime),
  headscaleCoordinator: Schema.optional(Schema.String),
}).annotate({ identifier: "NewOwnPairingInvite" });

const PairingInviteIssued = Schema.Struct({
  inviteId: Uuid,
  memberId: Uuid,
  memberCreated: Schema.Boolean,
  invite: Schema.String,
  expiresAt: Timestamp,
  network: Schema.optional(Schema.Struct({ coordinator: Schema.String, key: Schema.String })),
}).annotate({ identifier: "PairingInviteIssued" });

const pairingInviteFields = {
  id: Uuid,
  memberId: Uuid,
  createdAt: Timestamp,
  expiresAt: Timestamp,
  redeemedAt: Schema.NullOr(Timestamp),
  revokedAt: Schema.NullOr(Timestamp),
  /** The member who issued it; null for the owner bootstrap command on the API host. */
  createdByUserId: Schema.NullOr(Uuid),
  /** The device that signed the request issuing it, if one did. */
  createdByDeviceId: Schema.NullOr(Uuid),
} as const;

/** An invite's record, never its text, which only the answer that issued it shows. */
const PairingInvite = Schema.Struct(pairingInviteFields).annotate({ identifier: "PairingInvite" });

/** The device an invite paired, once it was redeemed: its credential and the label stored then. */
const RedeemedDevice = Schema.Struct({
  id: Uuid,
  label: Schema.NullOr(Schema.String),
}).annotate({ identifier: "RedeemedDevice" });

/** An invite's record with the device it paired, when it has one. */
const OwnPairingInvite = Schema.Struct({
  ...pairingInviteFields,
  redeemedDevice: Schema.NullOr(RedeemedDevice),
}).annotate({ identifier: "OwnPairingInvite" });

const issued = PairingInviteIssued.pipe(HttpApiSchema.status(201));
const untyped = "Its problems are about:blank.";
const lifetimes = `The invite begins ${pairingInvitePrefix} and expires after expiresInSeconds, ${minInviteLifetime} to ${maxInviteLifetime} (default ${defaultInviteLifetime}); the person's earlier pending invites are revoked. It is shown in this answer only, and is revoked with the device that signed the request, if one did.`;

/** Pairing invites issued through the API, on the main listener only. */
export const inviteGroup = HttpApiGroup.make("invites")
  .add(
    HttpApiEndpoint.get("pairingInviteOptions", "/me/pairing", {
      success: Schema.Struct({
        headscaleCoordinator: Schema.optional(Schema.String),
        memberInviteRequests: Schema.optional(Schema.Literal(true)),
        browserPairingUrl: Schema.optional(Schema.String),
      }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Managed device enrolment options for the signed-in organisation.",
    ),
    HttpApiEndpoint.post("issuePairingInvite", "/pairing/invites", {
      payload: NewPairingInvite,
      success: issued,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `An organisation administrator issues a single-use pairing invite for a new person named by displayName (with an optional email and role, member by default), who is created and signs in only with paired devices until they link a provider account, or for an active person named by memberId who has no other way to sign in: no provider account and no device that was never revoked (201). Set requestId to a fresh UUID for a new person and reuse it on retry. A repeat of a committed request returns ${problemTypes.memberInviteExists} (409) with the previous memberId, without creating another person or revealing the earlier invite. ${lifetimes} ${problemTypes.pairingUnavailable} (404) when this API does not pair devices; an unknown member of the organisation also returns 404. A deactivated member or a person who already signs in also returns 409, with ${problemTypes.memberSignsIn} for the latter. The other problems, including 400 for a malformed body, are about:blank.`,
    ),
    HttpApiEndpoint.post("issueOwnPairingInvite", "/me/pairing/invites", {
      payload: NewOwnPairingInvite,
      success: issued,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `A person who signs in, with a provider account or a paired device, issues a single-use invite that pairs another of their own devices (201). ${lifetimes} 403 for an agent; 404 when this API does not pair devices, with type ${problemTypes.pairingUnavailable}. The other problems, including 400 for a malformed body, are about:blank.`,
    ),
    HttpApiEndpoint.get("getOwnPairingInvite", "/me/pairing/invites/:inviteId", {
      params: { inviteId: Uuid },
      success: OwnPairingInvite,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Read the status of an invite for your own device, including when it was used or revoked. Once it is used, redeemedDevice names the credential it paired and the label stored then; it is null otherwise. The invite text is only shown when it is issued.",
    ),
    HttpApiEndpoint.delete("cancelOwnPairingInvite", "/me/pairing/invites/:inviteId", {
      params: { inviteId: Uuid },
      success: PairingInvite,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Cancel a pending invite you issued for another of your own devices, from any of your devices or your provider account (200). An invite that is already redeemed, revoked or expired returns 409 and is unchanged; in particular, an invite that was just redeemed leaves its new device working. Another member's invite, an invite an administrator issued for the caller, an agent caller, or an unknown ID returns 404 without revealing which. The cancellation is audited. Its other problems are about:blank, and bearer authentication can return typed 401 problems such as urn:subspace:problem:device-revoked.",
    ),
    HttpApiEndpoint.get("listPairingInvites", "/pairing/invites", {
      success: Schema.Struct({ items: Schema.Array(PairingInvite) }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `An organisation administrator lists the organisation's pending pairing invites, newest first: those neither redeemed, revoked nor expired, and whose issuer still vouches for them, as redemption checks: the device that issued one is unrevoked and, for another person's invite, its issuer is still an active administrator from the source their role came from when they issued it. ${untyped}`,
    ),
    HttpApiEndpoint.delete("revokePairingInvite", "/pairing/invites/:inviteId", {
      params: { inviteId: Uuid },
      success: PairingInvite,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `An organisation administrator revokes a pairing invite, which then pairs nothing. An invite that is already redeemed, revoked or expired is returned unchanged. ${untyped}`,
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

const withStore = <A, E, R>(run: (store: InviteRouteStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => run(inviteRouteStorePostgres(db)),
    sqlite: ({ db }) => run(inviteRouteStoreSqlite(db)),
  });

const issuePairingInvite = (caller: Caller, payload: PairingInviteRequest, policy: InvitePolicy) =>
  withStore((store) => issuePairingInviteWith(store, caller, payload, policy));

const issueOwnPairingInvite = (
  caller: Caller,
  payload: OwnPairingInviteRequest,
  policy: InvitePolicy,
) => withStore((store) => issueOwnPairingInviteWith(store, caller, payload, policy));

const listPendingInvites = (caller: Caller, policy: InvitePolicy) =>
  withStore((store) => listPendingInvitesWith(store, caller, policy));

const revokeInvite = (caller: Caller, inviteId: string) =>
  withStore((store) => revokeInviteWith(store, caller, inviteId));

const cancelOwnInvite = (caller: Caller, inviteId: string) =>
  withStore((store) => cancelOwnPairingInviteWith(store, caller, inviteId));

export const inviteHandlers =
  (policy: InvitePolicy) =>
  (handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof inviteGroup>) =>
    handlers
      .handle("pairingInviteOptions", () =>
        Effect.map(CurrentMember, (caller) => ({
          ...(policy.headscale?.organisationId === caller.organisationId && !caller.agentRank
            ? { headscaleCoordinator: policy.headscale.url }
            : {}),
          ...(policy.audience && caller.role === "admin" && !caller.agentRank
            ? { memberInviteRequests: true as const }
            : {}),
          ...(policy.browserPairingUrl && !caller.agentRank
            ? { browserPairingUrl: policy.browserPairingUrl }
            : {}),
        })),
      )
      .handle("issuePairingInvite", ({ payload }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) => issuePairingInvite(caller, payload, policy)),
        ),
      )
      .handle("issueOwnPairingInvite", ({ payload }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) => issueOwnPairingInvite(caller, payload, policy)),
        ),
      )
      .handle("getOwnPairingInvite", ({ params }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) =>
            withStore((store) => ownPairingInviteWith(store, caller, params.inviteId)),
          ),
        ),
      )
      .handle("cancelOwnPairingInvite", ({ params }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) => cancelOwnInvite(caller, params.inviteId)),
        ),
      )
      .handle("listPairingInvites", () =>
        handleDb(Effect.flatMap(CurrentMember, (caller) => listPendingInvites(caller, policy))),
      )
      .handle("revokePairingInvite", ({ params }) =>
        handleDb(Effect.flatMap(CurrentMember, (caller) => revokeInvite(caller, params.inviteId))),
      );
