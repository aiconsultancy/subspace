import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type * as postgres from "../../schema";
import { inboxNotice } from "../../notification-types";
import { documentChangePayload } from "../../updates/document-change";
import { writeSubscription } from "../notifications/query";
import type { DocumentActivity } from "./contract";

type Tables = Pick<typeof postgres | typeof sqlite, "documentSubscriptions">;

/** The changes that followers hear of. The others reach only the people they newly mention. */
const notices: Partial<Record<DocumentActivity["action"], readonly [string, string]>> = {
  "comment.created": ["documentCommentAdded", " commented on a document you follow."],
  "revision.created": ["documentRevisionAdded", " saved a new version of a document you follow."],
};

/** The statements that decide who follows a document and who hears of it, the same on both engines. */
export function documentFollowers<E>(
  { documentSubscriptions }: Tables,
  actor: Member,
  run: (statement: SQL) => Effect.Effect<readonly unknown[], E>,
  publish: (payload: string) => Effect.Effect<void, E>,
  sqliteNotices = false,
) {
  const { organisationId } = actor;
  return {
    follow: (documentId: string) =>
      Effect.asVoid(
        run(sql`
          insert into document_subscriptions (organisation_id, document_id, user_id)
          values (${organisationId}, ${documentId}, ${actor.id})
          on conflict do nothing
        `),
      ),
    chooseSubscription: (documentId: string, subscribed: boolean) =>
      writeSubscription(
        run,
        documentSubscriptions,
        documentSubscriptions.documentId,
        actor,
        documentId,
        subscribed,
      ),
    announce: ({ title, reviewed, mentionUserIds = [], ...change }: DocumentActivity) => {
      const { documentId, commentId, action } = change;
      const notice = notices[action];
      const [type, ordinary] = notice ?? [null, null];
      const message = reviewed
        ? " approved and published a new version of a document you follow."
        : ordinary;
      const mentioned = mentionUserIds.length
        ? sql`u.id in (${sql.join(
            mentionUserIds.map((id) => sql`${id}`),
            sql`, `,
          )})`
        : sql`false`;
      const following = notice
        ? sql`exists (
            select 1 from document_subscriptions s
            where s.organisation_id = u.organisation_id and s.document_id = ${documentId}
              and s.user_id = u.id and s.subscribed
          )`
        : sql`false`;
      return Effect.gen(function* () {
        const recipients = yield* run(sql`
          insert into issue_notifications (organisation_id, user_id, document_id, comment_id,
            actor_user_id, change_id, type, title, body)
          select u.organisation_id, u.id, ${documentId}, ${commentId}, ${actor.id},
            ${crypto.randomUUID()}, case when ${mentioned} then 'mentioned' else ${type} end,
            ${title}, ${actor.displayName} ||
              case when ${mentioned} then ' mentioned you.' else ${message} end
          from users u
          where u.organisation_id = ${organisationId} and u.active and u.id <> ${actor.id}
            and (${mentioned} or ${following})
          ${sqliteNotices ? sql`returning user_id` : sql.empty()}
        `);
        if (sqliteNotices) {
          for (const row of recipients as { user_id: string }[])
            yield* publish(inboxNotice(organisationId, row.user_id));
        }
        yield* publish(documentChangePayload(actor, change));
      });
    },
  };
}
