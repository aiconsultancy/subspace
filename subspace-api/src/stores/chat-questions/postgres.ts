import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { projectChatQuestions as table, users } from "../../schema";
import { projectRosterEditsPostgres } from "../project-members/postgres";
import type { QuestionStore } from "./contract";
import { questionQueries } from "./query";

const query = questionQueries(table, users);

/** The caller serialises changes using the organisation write lock. */
export function questionStorePostgres(tx: EffectPgDatabase): QuestionStore {
  return {
    roster: projectRosterEditsPostgres(tx, true),
    actor: (org, id) =>
      tx
        .select()
        .from(users)
        .where(query.actor(org, id))
        .pipe(Effect.map(([actor]) => actor)),
    find: (org, id) =>
      tx
        .select()
        .from(table)
        .where(query.byId(org, id))
        .pipe(Effect.map(([row]) => row)),
    messageTaken: (row, messageId) =>
      tx
        .select({ id: table.id })
        .from(table)
        .where(query.byMessage(row, messageId))
        .pipe(Effect.map((rows) => rows.length > 0)),
    create: (input) => tx.insert(table).values(input).pipe(Effect.asVoid),
    change: (row, values) =>
      tx
        .update(table)
        .set(values)
        .where(query.byId(row.organisationId, row.id))
        .pipe(Effect.asVoid),
  };
}
