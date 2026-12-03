import { and, asc, eq } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type Identities = typeof postgres.memberIdentities | typeof sqlite.memberIdentities;

export function identityLinkQueries<T extends Identities>(links: T) {
  const byId = (organisationId: string, id: string) =>
    and(eq(links.organisationId, organisationId), eq(links.id, id));
  return {
    byId,
    owned: (organisationId: string, memberId: string, id: string) =>
      and(byId(organisationId, id), eq(links.userId, memberId)),
    forMember: (organisationId: string, memberId: string) =>
      and(eq(links.organisationId, organisationId), eq(links.userId, memberId)),
    target: {
      provider: column(links, "provider"),
      externalOrganisation: column(links, "externalOrganisation"),
    },
    order: [asc(links.provider), asc(links.id)],
  };
}
