import { and, eq, lt } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

export function queries(
  t: typeof postgres.projectChatAdmissions | typeof sqlite.projectChatAdmissions,
  users: typeof postgres.users | typeof sqlite.users,
  org: string,
) {
  const scope = eq(t.organisationId, org);
  return {
    member: (id: string) =>
      and(eq(users.organisationId, org), eq(users.id, id), eq(users.active, true)),
    event: (key: string) => and(scope, eq(t.eventKey, key)),
    expired: (now: Date) => and(scope, lt(t.expiresAt, now)),
  };
}
