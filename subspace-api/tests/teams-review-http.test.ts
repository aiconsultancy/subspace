import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import { uploadObjectKey, type Storage } from "../src/storage";
import { postgresRows, sqliteRows } from "../src/stores/fleet-reads/queries";
import type { TeamsReply } from "../src/stores/teams-reviews/reply";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";
import {
  author,
  changes,
  first,
  image,
  organisationId,
  projectId,
  reply,
  second,
  seedPostgres,
  seedSqlite,
} from "./teams-review-reply-fixture";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const screenshot = {
  ...image,
  sizeBytes: png.length,
  sha256: new Bun.CryptoHasher("sha256").update(png).digest("hex"),
};
const unexpected = async () => {
  throw new Error("Unexpected storage operation");
};
const storage: typeof Storage.Service = {
  get: async (key) => {
    expect(key).toBe(uploadObjectKey(image));
    return png;
  },
  put: unexpected,
  range: unexpected,
  delete: unexpected,
};

function setup(
  rows: ReturnType<typeof postgresRows>,
  local: boolean,
  tenantId: string,
  fleetId: string,
  officerId: string,
) {
  return Effect.gen(function* () {
    const initiative = randomUUID();
    yield* rows(
      sql`update organisations set external_id=${tenantId} where id=${organisationId} returning id`,
    );
    yield* rows(sql`insert into fleets(id,organisation_id,slug,name)
      values(${fleetId},${organisationId},'example','Example') returning id`);
    yield* rows(sql`insert into users(id,organisation_id,subject,display_name,agent_rank,agent_fleet_id,
      agent_fleet,agent_model,registered_by_id${local ? sql`,agent_name_key` : sql.empty()})
      values(${officerId},${organisationId},${randomUUID()},'Admiral','rearAdmiral',${fleetId},
        'example','example',${author.id}${local ? sql`,'admiral'` : sql.empty()}) returning id`);
    yield* rows(sql`insert into agent_credentials(organisation_id,user_id,fingerprint,algorithm,certificate,public_key,scopes)
      values(${organisationId},${officerId},${"b".repeat(64)},'ES256','example','example',${local ? '["api"]' : "{api}"}) returning id`);
    yield* rows(sql`insert into initiatives(id,organisation_id,name,owner_id,fleet_id)
      values(${initiative},${organisationId},'Launch',${author.id},${fleetId}) returning id`);
    yield* rows(sql`insert into initiative_memberships(organisation_id,initiative_id,user_id,role) values
      (${organisationId},${initiative},${first.id},'contributor'),
      (${organisationId},${initiative},${second.id},'contributor') returning user_id`);
    yield* rows(
      sql`update projects set initiative_id=${initiative} where id=${projectId} returning id`,
    );
  });
}

for (const engine of ["sqlite", "postgres"]) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `Teams design reviews via the fleet API on ${engine}`,
    async () => {
      const tenant = await entraTenant();
      const fleetId = randomUUID(),
        officerId = randomUUID(),
        secret = randomUUID();
      const { tenant: tenantId } = tenant;
      const settings = {
        secret,
        organisationId,
        projectId,
        fleetId,
        officerId,
        tenantId,
        conversationId: reply.conversationId,
      };
      const db =
        engine === "sqlite" ? await isolatedSqliteDatabase() : await isolatedDatabase("teams_http");
      let api: Awaited<ReturnType<typeof startApi>> | undefined;
      try {
        if ("path" in db) {
          await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const connection = yield* openSqlite(db.path);
                yield* seedSqlite(connection);
                yield* connection.insert(sqlite.uploads).values(screenshot);
                yield* setup(sqliteRows(connection), true, tenantId, fleetId, officerId);
              }),
            ),
          );
        } else {
          await Effect.runPromise(
            Effect.gen(function* () {
              const connection = yield* Database;
              yield* seedPostgres(connection);
              yield* connection.insert(postgres.uploads).values(screenshot);
              yield* setup(postgresRows(connection), false, tenantId, fleetId, officerId);
            }).pipe(Effect.provide(databaseLayer(db.url, 2))),
          );
        }
        api = await startApi(
          "url" in db ? db.url : undefined,
          {
            ...tenant.env,
            ...("path" in db && { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: db.path }),
            TEAMS_DESIGN_RELAY: JSON.stringify(settings),
          },
          tenant.fetchRemote,
          storage,
        );
        const call = async (
          status: number,
          path: string,
          body?: unknown,
          token: string = secret,
          fleet: string = fleetId,
        ) => {
          const response = await api!.call(
            `/api/v1/fleets/${fleet}/${path}`,
            token,
            body ? "POST" : "GET",
            body,
          );
          const text = await response.text();
          expect(response.status, text.slice(0, 200)).toBe(status);
          if (status === 200) expect(response.headers.get("cache-control")).toContain("no-store");
          if (status === 204) expect(text).toBe("");
          return text ? JSON.parse(text) : null;
        };
        const list = "teams-design-requests?offset=0";
        const evidence = (proposal: TeamsReply) =>
          `teams-design-requests/${proposal.decisionId}/evidence?version=${proposal.decisionVersion}`;
        const send = (status: number, input: TeamsReply) =>
          call(status, "teams-design-replies", input);
        const observedAt = Math.floor(Date.now() / 1000);
        const approval = { ...reply, tenantId, observedAt };
        const feedback = {
          ...changes,
          tenantId,
          observedAt,
          requestMessageId: "request-changes",
          replyMessageId: "feedback",
        };
        await call(401, list, undefined, randomUUID());
        await call(401, list, undefined, await tenant.sign(first.subject));
        await call(404, list, undefined, secret, randomUUID());
        expect(await call(200, list)).toMatchObject({
          items: expect.arrayContaining(
            [approval, feedback].map(({ decisionId, documentId }) =>
              expect.objectContaining({
                projectId,
                decisionId,
                decisionVersion: 1,
                documentId,
                designRevision: 1,
              }),
            ),
          ),
          nextOffset: null,
        });
        await send(409, approval);
        expect(await call(200, evidence(approval))).toEqual({
          screenshots: [{ mime: "image/png", base64: png.toString("base64") }],
        });
        for (const field of [
          { tenantId: randomUUID() },
          { conversationId: "another" },
          { observedAt: observedAt - 601 },
          { approverObjectId: author.subject },
        ]) {
          await send(403, { ...approval, ...field });
        }
        await send(204, approval);
        await send(409, approval);
        const finalApproval = {
          ...approval,
          approverObjectId: second.subject,
          decisionVersion: 2,
          requestMessageId: "second",
          replyMessageId: "second-reply",
        };
        await send(409, finalApproval);
        await call(200, evidence(finalApproval));
        await send(204, finalApproval);
        await call(200, evidence(feedback));
        await send(409, { ...feedback, replyMessageId: approval.replyMessageId });
        await send(204, feedback);
        expect(await call(200, list)).toEqual({ items: [], nextOffset: null });
        const decisions =
          "path" in db
            ? await Effect.runPromise(
                Effect.scoped(
                  Effect.flatMap(openSqlite(db.path), (connection) =>
                    connection.select().from(sqlite.decisions).orderBy(sqlite.decisions.identifier),
                  ),
                ),
              )
            : await Effect.runPromise(
                Effect.flatMap(Database, (connection) =>
                  connection
                    .select()
                    .from(postgres.decisions)
                    .orderBy(postgres.decisions.identifier),
                ).pipe(Effect.provide(databaseLayer(db.url, 2))),
              );
        expect(decisions).toMatchObject([
          {
            status: "accepted",
            version: 3,
            acceptedByUserId: second.id,
            approvalProgress: { approvedBy: [first.id, second.id] },
            answerProvenance: { channel: "teams" },
          },
          {
            status: "rejected",
            version: 2,
            rejectedByUserId: first.id,
            choices: { designApproval: { revisionNotes: changes.revisionNotes } },
            answerProvenance: { channel: "teams" },
          },
        ]);
      } finally {
        await api?.close();
        await db.drop();
      }
    },
    30000,
  );
}
