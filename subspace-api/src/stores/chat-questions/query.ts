import { and, eq } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { QuestionRow } from "./contract";

export function questionQueries(
  t: typeof postgres.projectChatQuestions | typeof sqlite.projectChatQuestions,
  users: typeof postgres.users | typeof sqlite.users,
) {
  return {
    actor: (org: string, id: string) =>
      and(eq(users.organisationId, org), eq(users.id, id), eq(users.active, true)),
    byId: (org: string, id: string) => and(eq(t.organisationId, org), eq(t.id, id)),
    byMessage: (row: QuestionRow, messageId: string) =>
      and(
        eq(t.organisationId, row.organisationId),
        eq(t.routeId, row.routeId),
        eq(t.generation, row.generation),
        eq(t.messageId, messageId),
      ),
  };
}
