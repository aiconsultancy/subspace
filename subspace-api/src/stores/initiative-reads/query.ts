import { and, eq } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "initiatives" | "initiativeMemberships" | "initiativeStakeholders" | "fleets" | "users"
>;

export function initiativeReadQueries<S extends Tables>(schema: S) {
  const initiatives = column(schema, "initiatives");
  const memberships = column(schema, "initiativeMemberships");
  const contacts = column(schema, "initiativeStakeholders");
  const fleets = column(schema, "fleets");
  const users = column(schema, "users");
  return {
    fields: {
      initiative: initiatives,
      ownerName: column(users, "displayName"),
      ownerAvailable: column(users, "active"),
      fleet: fleets,
    },
    ownerJoin: (organisationId: string) =>
      and(eq(users.id, initiatives.ownerId), eq(users.organisationId, organisationId)),
    fleetJoin: (organisationId: string) =>
      and(eq(fleets.id, initiatives.fleetId), eq(fleets.organisationId, organisationId)),
    rows: (organisationId: string) => eq(initiatives.organisationId, organisationId),
    contacts: (organisationId: string) => eq(contacts.organisationId, organisationId),
    membership: (organisationId: string, userId: string) =>
      and(eq(memberships.organisationId, organisationId), eq(memberships.userId, userId)),
  };
}
