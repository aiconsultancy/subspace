import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { commandRoles, FleetRole, FleetSubject } from "./fleet-access-schema";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { ServiceAccess } from "./service-access";
import { getFleetAccess, listMyFleets, updateFleetAccess } from "./stores/fleet-access";
import { ircGrants } from "./stores/irc-grants";
import { Host, Port, Uuid } from "./validation";

const path = "/fleets/:fleetId/access";
const identity = { account: Schema.String, subjectId: Uuid };
const permissionFlags = {
  pairing: Schema.Boolean,
  officerCode: Schema.Boolean,
  providers: Schema.Boolean,
};
const version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const services = Schema.Struct({
  ...permissionFlags,
  stargate: Schema.NullOr(Schema.String),
  agentsview: Schema.NullOr(Schema.String),
});
const access = Schema.Struct({
  ...permissionFlags,
  version,
  role: Schema.NullOr(FleetRole),
  canManage: Schema.Boolean,
  services,
  grants: Schema.Array(
    Schema.Struct({
      ...permissionFlags,
      subject: FleetSubject,
      role: FleetRole,
    }),
  ),
  people: Schema.Array(Schema.Struct({ id: Uuid, name: Schema.String })),
});

export const fleetAccessGroup = HttpApiGroup.make("fleetAccess")
  .add(
    HttpApiEndpoint.get("listMyFleets", "/me/fleets", {
      success: Schema.Struct({
        items: Schema.Array(
          Schema.Struct({
            id: Uuid,
            name: Schema.String,
            role: FleetRole,
            canMessage: Schema.Boolean,
          }),
        ),
      }),
      error: endpointErrors,
    })
      .annotate(ServiceAccess, true)
      .annotate(
        OpenApi.Description,
        "Returns the caller's fleets and effective roles. Messaging requires a personal admiral or fleet administrator grant.",
      ),
    HttpApiEndpoint.get("getFleetIrcGrants", "/fleets/:fleetId/irc-grants", {
      params: { fleetId: Uuid },
      query: Schema.Struct({ nonce: Uuid }),
      success: Schema.Struct({
        fleetId: Uuid,
        officerId: Uuid,
        shipId: Schema.NullOr(Uuid),
        nonce: Uuid,
        server: Schema.Struct({ host: Host, port: Port, tls: Schema.Boolean }),
        accounts: Schema.Array(
          Schema.Union([
            Schema.Struct({
              ...identity,
              authority: Schema.Literal("human"),
              role: Schema.Literals(commandRoles),
            }),
            Schema.Struct({
              ...identity,
              authority: Schema.Literal("agent"),
              role: Schema.Literals(["rearAdmiral", "captain"]),
            }),
          ]),
        ),
      }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "A signed officer reads the current fleet IRC roster for one request. Verify the nonce, officer, placement and server before use.",
    ),
    HttpApiEndpoint.get("getFleetAccess", path, {
      params: { fleetId: Uuid },
      success: access,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Returns the caller's fleet capabilities. Managers also receive grants and eligible people.",
    ),
    HttpApiEndpoint.put("updateFleetAccess", `${path}/:subject`, {
      params: { fleetId: Uuid, subject: FleetSubject },
      payload: Schema.Struct({
        ...permissionFlags,
        officerCode: Schema.optionalKey(Schema.Boolean),
        role: Schema.NullOr(FleetRole),
        version,
      }),
      success: access,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Sets or removes a fleet grant at the supplied version. The subject is a person ID or all. Omitting officerCode preserves an existing opt-in for admirals and fleet administrators. New grants default to false.",
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const fleetAccessHandlers =
  (options: { readonly sessions: boolean; readonly pairing: boolean }) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof fleetAccessGroup>,
  ) => {
    const elevated = options.sessions && options.pairing;
    const available = (result: typeof access.Type) => ({
      ...result,
      services: {
        stargate: options.sessions ? result.services.stargate : null,
        agentsview: options.sessions ? result.services.agentsview : null,
        officerCode: elevated && result.services.officerCode,
        providers: elevated && result.services.providers,
        pairing: options.pairing && result.services.pairing,
      },
    });
    return handlers
      .handle("listMyFleets", () => handleDb(Effect.flatMap(CurrentMember, listMyFleets)))
      .handle("getFleetIrcGrants", ({ params: { fleetId }, query: { nonce } }) =>
        handleDb(Effect.flatMap(CurrentMember, (member) => ircGrants(member, fleetId, nonce))),
      )
      .handle("getFleetAccess", ({ params: { fleetId } }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (member) => getFleetAccess(member, fleetId)).pipe(
            Effect.map(available),
          ),
        ),
      )
      .handle("updateFleetAccess", ({ params: { fleetId, subject }, payload }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (member) =>
            updateFleetAccess(member, fleetId, { ...payload, subject }),
          ).pipe(Effect.map(available)),
        ),
      );
  };
