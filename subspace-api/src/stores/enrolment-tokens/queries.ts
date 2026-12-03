import { and, desc, eq } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";

export function tokenQueries(
  tokens: typeof postgres.enrolmentTokens | typeof sqlite.enrolmentTokens,
) {
  const scope = (organisationId: string, fleetId: string) =>
    and(eq(tokens.organisationId, organisationId), eq(tokens.fleetId, fleetId));
  return {
    scope,
    token: (organisationId: string, fleetId: string, tokenId: string) =>
      and(scope(organisationId, fleetId), eq(tokens.id, tokenId)),
    order: [desc(tokens.createdAt), desc(tokens.id)],
  };
}
