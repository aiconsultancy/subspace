import { PgClient } from "@effect/sql-pg";
import { expect, setDefaultTimeout, test } from "bun:test";
import { EffectLogger } from "drizzle-orm/effect-core";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Effect, Redacted } from "effect";
import { organisations, users } from "../src/schema";
import { issueSnapshotPostgres } from "../src/stores/issue-snapshot/postgres";
import { postgresNotificationStore } from "../src/stores/notifications/postgres";
import { isolatedDatabase, testDatabase } from "./entra-stack";

// Each PostgreSQL test creates and migrates a database, which a busy machine does slowly.
setDefaultTimeout(60_000);

type Plan = {
  readonly "Node Type": string;
  readonly "Index Name"?: string;
  readonly Alias?: string;
  readonly "Join Type"?: string;
  readonly "Parent Relationship"?: string;
  readonly "Index Cond"?: string;
  readonly Plans?: readonly Plan[];
};

const nodes = (plan: Plan): readonly Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

test.skipIf(!testDatabase)(
  "PostgreSQL uses bounded lookups for inbox and issue-page facts",
  async () => {
    const { url, client, drop } = await isolatedDatabase("page_plans");
    try {
      const queries: { statement: string; args: unknown[] }[] = [];
      const issueId = crypto.randomUUID();
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* PgDrizzle.make().pipe(
            Effect.provideService(EffectLogger, {
              logQuery: (statement, args) =>
                Effect.sync(() => void queries.push({ statement, args })),
            }),
            Effect.provide(PgDrizzle.DefaultServices),
          );
          const [organisation] = yield* db
            .insert(organisations)
            .values({ provider: "dev", externalId: "sample" })
            .returning();
          const [member] = yield* db
            .insert(users)
            .values({ organisationId: organisation!.id, subject: "sample", displayName: "Sample" })
            .returning();
          queries.length = 0;
          const notifications = postgresNotificationStore(db);
          yield* notifications.selectInbox(member!, null, {}, 50);
          yield* notifications.selectInbox(member!, null, { unreadOnly: true }, 50, {
            createdAt: new Date("2026-01-01T00:00:00.123Z"),
            id: member!.id,
          });
          yield* notifications.unreadCounts(member!, null, {});
          yield* issueSnapshotPostgres(
            db,
            member!,
            [
              {
                issue: {
                  id: issueId,
                  projectId: member!.id,
                  parentId: null,
                  assigneeId: null,
                  ownerId: null,
                  archivedById: null,
                  createdById: member!.id,
                  description: null,
                },
              },
            ],
            undefined,
            null,
          );
        }).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url), maxConnections: 1 }))),
      );
      const explain = async ({ statement, args }: (typeof queries)[number]) => {
        const { rows } = await client.query<{ "QUERY PLAN": [{ Plan: Plan }] }>(
          `EXPLAIN (FORMAT JSON) ${statement}`,
          args,
        );
        return nodes(rows[0]!["QUERY PLAN"][0].Plan);
      };

      // The tiny fixture makes scans look cheap. Check the index can serve the
      // whole order and the continuation can begin at the cursor time.
      await client.query("set enable_seqscan = off");
      const inbox = await explain(queries[0]!);
      expect(
        inbox.some((node) => node["Index Name"] === "issue_notifications_inbox_order_idx"),
      ).toBe(true);
      const continuation = await explain(queries[1]!);
      expect(
        continuation.find(
          (node) => node["Index Name"] === "issue_notifications_unread_order_idx",
        )?.["Index Cond"],
      ).toContain("<=");
      expect([...inbox, ...continuation].some((node) => node["Node Type"].includes("Sort"))).toBe(
        false,
      );

      const counts = await explain(queries[2]!);
      expect(counts.some((node) => node["Parent Relationship"] === "SubPlan")).toBe(false);
      expect(
        counts
          .find((node) => node["Join Type"] === "Left" || node["Join Type"] === "Right")
          ?.Plans?.flatMap(nodes)
          .some((node) => node["Node Type"] === "Aggregate"),
      ).toBe(true);
      const comments = await explain(
        queries.find(({ statement }) => statement.includes('from "issue_comments"'))!,
      );
      expect(comments.some((node) => node["Join Type"] === "Anti")).toBe(false);
      const commentScan = comments.find(
        (node) => node["Alias"] === "issue_comments" && node["Node Type"].includes("Index"),
      );
      expect(commentScan?.["Index Cond"]).toMatch(new RegExp(`issue_id = .*${issueId}`));
    } finally {
      await drop();
    }
  },
);
