import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, linkProviders } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import type { Caller } from "./people";
import { endpointErrors, problemTypes } from "./problems";
import type { LinkedIdentityStore } from "./stores/linked-identities/contract";
import { postgresLinkedIdentityStore } from "./stores/linked-identities/postgres";
import {
  linkIdentityWith,
  linkTokenMaxAge,
  listIdentitiesWith,
  type Verify,
  unlinkIdentityWith,
} from "./stores/linked-identities/policy";
import { sqliteLinkedIdentityStore } from "./stores/linked-identities/sqlite";
import { Timestamp, Uuid } from "./validation";

/**
 * Provider accounts linked to a member. A person who signs in with paired devices links a WorkOS
 * or Entra account from one of those devices, giving a fresh access token of that account, so
 * that one request proves both who the member is (the device's signature) and that they hold the
 * account (the provider's signature). From then on the account signs in as that member, keeping
 * their authorship and IRC account, beside their devices.
 *
 * What stops an account being linked to the wrong member:
 * - the account names at most one member in the database: linking refuses an account that is
 *   linked already, or that a member is registered under in the provider organisation's own
 *   Subspace organisation;
 * - the provider token must have been issued in the last ten minutes, which narrows the use of a
 *   leaked token, and the request must be signed by one of the member's own devices;
 * - linking the first account of a provider organisation into an organisation (other than the
 *   provider organisation's own) lets that provider organisation's accounts be linked there by
 *   anyone holding one of its accounts and a device, so an administrator does it, with an account
 *   whose Entra token says it is a member of the tenant (`acct` 0); after that, members link their own accounts of that provider
 *   organisation, and the host's operator can release it with the provider bindings command
 *   (`releaseProviderOrganisation` in `provider-organisations.ts`);
 * - a provider organisation is linked into at most one Subspace organisation, and never into
 *   another one while its own Subspace organisation has members; once linked, its unknown people
 *   are not registered in an organisation of its own (see `registration.ts`).
 */

export const LinkedIdentity = Schema.Struct({
  id: Uuid,
  memberId: Uuid,
  provider: Schema.Literals(linkProviders),
  /** The WorkOS organisation ID or the Entra tenant ID. */
  externalOrganisation: Schema.String,
  /** The WorkOS user ID or the Entra object ID. */
  subject: Schema.String,
  createdAt: Timestamp,
}).annotate({ identifier: "LinkedIdentity" });

const IdentityLink = Schema.Struct({
  /** A WorkOS or Entra access token for this API, issued within the last ten minutes. */
  token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
}).annotate({ identifier: "IdentityLink" });

const withStore = <A, E, R>(run: (store: LinkedIdentityStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => run(postgresLinkedIdentityStore(db)),
    sqlite: ({ db }) => run(sqliteLinkedIdentityStore(db)),
  });

const linkIdentity = (signedIn: Caller, token: string, verify: Verify) =>
  withStore((store) => linkIdentityWith(store, signedIn, token, verify));

const listIdentities = (caller: Caller, memberId: string | null) =>
  withStore((store) => listIdentitiesWith(store, caller, memberId));

const unlinkIdentity = (signedIn: Caller, memberId: string | null, identityId: string) =>
  withStore((store) => unlinkIdentityWith(store, signedIn, memberId, identityId));

const identities = Schema.Struct({ items: Schema.Array(LinkedIdentity) });
const memberParams = { memberId: Uuid };
const untyped = "Its problems are about:blank.";

/** Linked provider accounts, on the main listener only. */
export const linkedIdentityGroup = HttpApiGroup.make("linkedIdentities")
  .add(
    HttpApiEndpoint.post("linkIdentity", "/me/identities", {
      payload: IdentityLink,
      success: LinkedIdentity.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `Links the WorkOS or Entra account that token proves to the caller, so that it signs in as the caller from then on, keeping their authorship and IRC account (201; the existing link if the caller has linked it already). The request must be signed by one of the caller's paired devices, and token must be an access token for this API issued within the last ${linkTokenMaxAge / 60} minutes (400 with type ${problemTypes.identityTokenUnusable} otherwise). The first account of a provider organisation linked into an organisation other than its own needs an administrator, with an account that is not an Entra guest's: for Entra, the token must carry the optional acct claim, 0, for a member of the tenant (403). 409 with type ${problemTypes.identityConflict} when the account is linked to or registered as another member, the caller has linked another account of that provider, or the provider organisation is linked into another organisation or has its own organisation with members. The other problems, including 400 for a malformed body, are about:blank.`,
    ),
    HttpApiEndpoint.get("listMyIdentities", "/me/identities", {
      success: identities,
      error: endpointErrors,
    }).annotate(OpenApi.Description, `The provider accounts linked to the caller. ${untyped}`),
    HttpApiEndpoint.delete("unlinkMyIdentity", "/me/identities/:identityId", {
      params: { identityId: Uuid },
      success: LinkedIdentity,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `Unlinks one of the caller's provider accounts: from its next request it no longer signs in as the caller. Their devices and other accounts keep working. ${untyped}`,
    ),
    HttpApiEndpoint.get("listMemberIdentities", "/members/:memberId/identities", {
      params: memberParams,
      success: identities,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `An organisation administrator lists the provider accounts linked to a person. ${untyped}`,
    ),
    HttpApiEndpoint.delete("unlinkMemberIdentity", "/members/:memberId/identities/:identityId", {
      params: { ...memberParams, identityId: Uuid },
      success: LinkedIdentity,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      `An organisation administrator unlinks a provider account from a person, such as one linked by mistake: from its next request it no longer signs in as them. ${untyped}`,
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const linkedIdentityHandlers =
  (verify: Verify) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
      typeof linkedIdentityGroup
    >,
  ) =>
    handlers
      .handle("linkIdentity", ({ payload }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) => linkIdentity(caller, payload.token, verify)),
        ),
      )
      .handle("listMyIdentities", () =>
        handleDb(Effect.flatMap(CurrentMember, (caller) => listIdentities(caller, null))),
      )
      .handle("unlinkMyIdentity", ({ params }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) =>
            unlinkIdentity(caller, null, params.identityId),
          ),
        ),
      )
      .handle("listMemberIdentities", ({ params }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) => listIdentities(caller, params.memberId)),
        ),
      )
      .handle("unlinkMemberIdentity", ({ params }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (caller) =>
            unlinkIdentity(caller, params.memberId, params.identityId),
          ),
        ),
      );
