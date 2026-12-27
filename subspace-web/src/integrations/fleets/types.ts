import type { components, paths } from "@/lib/api/generated/schema.d.ts";

/** One entry of `GET /api/v1/fleets`. */
export type Fleet = components["schemas"]["Fleet"];

export type FleetAccess =
  paths["/api/v1/fleets/{fleetId}/access"]["get"]["responses"][200]["content"]["application/json"];

export type FleetGrant = FleetAccess["grants"][number];

export type FleetAccessUpdate =
  paths["/api/v1/fleets/{fleetId}/access/{subject}"]["put"]["requestBody"]["content"]["application/json"];
