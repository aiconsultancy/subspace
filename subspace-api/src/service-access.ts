import { Context } from "effect";
import type { HttpApiEndpoint } from "effect/http-api";

/** Marks the few endpoints a service identity may call; the bearer middleware refuses the rest. */
export class ServiceAccess extends Context.Service<ServiceAccess, true>()(
  "subspace/ServiceAccess",
) {}

export const serviceRouteRefusal =
  "A service identity may only create, read and search its project's decisions and comment on them.";

/** Whether a service identity may call this endpoint: only if it is marked with `ServiceAccess`. */
export const serviceMayCall = (endpoint: HttpApiEndpoint.Top) =>
  Context.getOrUndefined(endpoint.annotations, ServiceAccess) === true;
