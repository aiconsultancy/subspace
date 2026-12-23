import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { problem } from "../../problems";
import type { postgresRows } from "../fleet-reads/queries";
import type { TeamsReply } from "./reply";

const stale = () => Effect.fail(problem(409, "This Teams review is no longer available."));

export function receiptStore(rows: ReturnType<typeof postgresRows>, org: string) {
  function verifyEvidence(key: string, digest: string) {
    return Effect.gen(function* () {
      const [row] = yield* rows(
        sql`select digest from teams_review_receipts where organisation_id=${org} and receipt_key=${key}`,
      );
      if (row?.digest !== digest) return yield* stale();
    });
  }
  return {
    verifyEvidence,
    pinEvidence: (key: string, id: string, digest: string) =>
      Effect.gen(function* () {
        yield* rows(sql`insert into teams_review_receipts (organisation_id,receipt_key,decision_id,digest)
     values (${org},${key},${id},${digest}) on conflict do nothing returning receipt_key`);
        yield* verifyEvidence(key, digest);
      }),
    claimReply: (key: string, reply: TeamsReply, digest: string) =>
      Effect.gen(function* () {
        const [claim] = yield* rows(sql`insert into teams_review_receipts
   (organisation_id,receipt_key,decision_id,digest,request_message_id,reply_message_id)
   values (${org},${key},${reply.decisionId},${digest},${reply.requestMessageId},${reply.replyMessageId}) on conflict do nothing returning receipt_key`);
        if (!claim) return yield* stale();
      }),
  };
}
