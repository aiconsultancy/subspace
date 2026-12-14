import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { FleetRole, FleetSubject } from "./fleet-access-schema";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { getFleetAccess, updateFleetAccess } from "./stores/fleet-access";
import { Uuid } from "./validation";

const path = "/fleets/:fleetId/access";
const permissionFlags = { pairing: Schema.Boolean, providers: Schema.Boolean };
const version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const services = Schema.Struct({
  ...permissionFlags,
  officerCode: Schema.Boolean,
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
      payload: Schema.Struct({ ...permissionFlags, role: Schema.NullOr(FleetRole), version }),
      success: access,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Sets or removes a fleet grant at the supplied version. The subject is a person ID or all.",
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
