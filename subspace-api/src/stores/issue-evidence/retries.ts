import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Schema } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { deletedUploadAssignments, pendingUploadCutoff } from "../uploads/query";

type RetryTable = typeof postgres.evidenceWriteRetries | typeof sqlite.evidenceWriteRetries;
type UploadTable = typeof postgres.uploads | typeof sqlite.uploads;
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

type Retry = Pick<
  typeof postgres.evidenceWriteRetries.$inferSelect,
  "id" | "issueId" | "resultId"
> & {
  mediaIds: string;
};

const decodeMedia = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export function evidenceWriteRetryStore(
  retries: RetryTable,
  uploads: UploadTable,
  query: <A extends object>(statement: SQL) => Query<readonly A[]>,
) {
  const projection = sql`${retries.id}, ${retries.issueId} as "issueId", ${retries.resultId} as "resultId",
    cast(${retries.mediaIds} as text) as "mediaIds"`;
  const retryId = (organisationId: string, id: string) =>
    and(eq(retries.organisationId, organisationId), eq(retries.id, id));
  const media = (organisationId: string, retry: Retry) =>
    and(
      eq(uploads.organisationId, organisationId),
      inArray(uploads.id, decodeMedia(retry.mediaIds)),
    );
  const pending = (organisationId: string, retry: Retry) =>
    and(media(organisationId, retry), eq(uploads.state, "pending"));

  return {
    find: (organisationId: string, actorId: string, key: string, targetId: string | null) =>
      query<Retry>(
        sql`select ${projection} from ${retries} where ${and(
          eq(retries.organisationId, organisationId),
          eq(retries.actorId, actorId),
          eq(retries.key, key),
          targetId ? eq(retries.targetId, targetId) : isNull(retries.targetId),
        )}`,
      ).pipe(Effect.map(([retry]) => retry)),
    pendingEdits: (organisationId: string, evidenceId: string) =>
      query<Retry>(
        sql`select ${projection} from ${retries} where ${and(
          eq(retries.organisationId, organisationId),
          eq(retries.targetId, evidenceId),
          isNull(retries.resultId),
        )}`,
      ),
    reserve: (input: Omit<typeof postgres.evidenceWriteRetries.$inferInsert, "resultId">) =>
      query(sql`insert into ${retries}
        (id, organisation_id, issue_id, actor_id, key, target_id, media_ids)
        values (${input.id}, ${input.organisationId}, ${input.issueId}, ${input.actorId},
          ${input.key}, ${input.targetId ?? null}, ${sql.param(input.mediaIds, retries.mediaIds)})
        returning id`).pipe(Effect.asVoid),
    complete: (organisationId: string, id: string, resultId: string) =>
      query(sql`update ${retries} set result_id = ${resultId}
        where ${retryId(organisationId, id)} returning id`).pipe(Effect.asVoid),
    inProgress: (organisationId: string, retry: Retry) => {
      const now = new Date();
      return query(sql`select id from ${uploads} where ${pending(organisationId, retry)}
        and coalesce(write_lease_until > ${sql.param(now, uploads.writeLeaseUntil)},
          created_at >= ${sql.param(pendingUploadCutoff(now), uploads.createdAt)})
        limit 1`).pipe(Effect.map((rows) => rows.length > 0));
    },
    hasFirstImage: (organisationId: string, retry: Retry) =>
      query(
        sql`select id from ${uploads} where ${and(
          eq(uploads.organisationId, organisationId),
          eq(uploads.id, retry.id),
          eq(uploads.state, "ready"),
        )}`,
      ).pipe(Effect.map((rows) => rows.length > 0)),
    /** A caller holds the evidence write lock across the expiry check and both writes. */
    discard: (organisationId: string, retry: Retry) =>
      query(sql`update ${uploads} set ${deletedUploadAssignments(uploads)}
        where ${pending(organisationId, retry)} returning id`).pipe(
        Effect.andThen(
          query(sql`delete from ${retries}
          where ${retryId(organisationId, retry.id)} returning id`),
        ),
        Effect.asVoid,
      ),
  };
}
