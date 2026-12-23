import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { lockInitiativeWrites } from "../src/organisation-lock";
import * as pg from "../src/schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { TeamsReply, votePostgres, voteSqlite } from "../src/stores/teams-reviews/reply";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

import {
  author,
  changes,
  designs,
  first,
  image,
  organisationId,
  reply,
  second,
  seedPostgres,
  seedSqlite,
} from "./teams-review-reply-fixture";
test("Teams design replies bind the option to its feedback and distinct message IDs", () => {
  const decode = Schema.decodeUnknownSync(TeamsReply, { onExcessProperty: "error" });
  expect(decode(reply)).toEqual(reply);
  expect(decode(changes)).toEqual(changes);
  for (const invalid of [
    { ...changes, revisionNotes: " " },
    { ...changes, revisionNotes: "x".repeat(2001) },
    { ...reply, revisionNotes: "not approval" },
    { ...reply, optionId: "approve-document" },
    { ...reply, replyMessageId: reply.requestMessageId },
    { ...reply, decisionVersion: 0 },
    { ...reply, memberId: first.id },
  ]) {
    expect(() => decode(invalid)).toThrow();
  }
});

type Decision = typeof pg.decisions.$inferSelect;
function cases(
  users: Member[],
  vote: (member: Member, input: TeamsReply) => Effect.Effect<void, unknown>,
  ready: Effect.Effect<unknown, unknown>,
  decisions: Effect.Effect<Decision[], unknown>,
) {
  return Effect.gen(function* () {
    const send = (person: typeof first, input: TeamsReply) =>
      vote(
        users.find((u) => u.id === person.id)!,
        { ...input, approverObjectId: person.subject },
      );
    expect(yield* Effect.flip(send(first, reply))).toMatchObject({ status: 409 });
    yield* ready;
    for (const override of [
      { designRevision: 2 },
      { documentId: designs[1]!.id },
      { decisionVersion: 2 },
    ]) {
      expect(yield* Effect.flip(send(first, { ...reply, ...override }))).toMatchObject({
        status: 409,
      });
    }
    expect(yield* Effect.flip(send(first, { ...reply, projectId: randomUUID() }))).toMatchObject({
      status: 404,
    });
    expect(yield* Effect.flip(send(author, reply))).toMatchObject({ status: 403 });
    yield* send(first, reply);
    expect((yield* decisions)[0]).toMatchObject({
      status: "proposed",
      version: 2,
      approvalProgress: { approvedBy: [first.id] },
    });
    expect(yield* Effect.flip(send(second, reply))).toMatchObject({ status: 409 });
    const updated = { ...reply, decisionVersion: 2 };
    expect(yield* Effect.flip(send(first, updated))).toMatchObject({ status: 403 });
    yield* send(second, updated);
    yield* send(first, changes);
    expect(yield* decisions).toMatchObject([
      {
        status: "accepted",
        version: 3,
        acceptedByUserId: second.id,
        answerProvenance: { channel: "teams" },
        approvalProgress: { approvedBy: [first.id, second.id] },
      },
      {
        status: "rejected",
        version: 2,
        rejectedByUserId: first.id,
        answerProvenance: { channel: "teams" },
        choices: { designApproval: { revisionNotes: changes.revisionNotes } },
      },
    ]);
  });
}

test("SQLite checks the exact design and current reviewer on each Teams vote", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      yield* seedSqlite(db);
      const activity = sqliteIssueActivity(db, () => Effect.void);
      yield* cases(
        yield* db.select().from(sqlite.users),
        (member, input) =>
          activity.withIssueActivity((tx, append) =>
            voteSqlite(tx, append, activity.publishAfterCommit, member, input),
          ),
        db.insert(sqlite.uploads).values(image),
        db.select().from(sqlite.decisions).orderBy(sqlite.decisions.identifier),
      );
    }),
  ));

test.skipIf(!testDatabase)(
  "PostgreSQL checks the exact design and current reviewer on each Teams vote",
  async () => {
    const fixture = await isolatedDatabase("teams_reply");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* Database;
            yield* seedPostgres(db);
            yield* cases(
              yield* db.select().from(pg.users),
              (member, input) =>
                db.transaction((tx) =>
                  Effect.andThen(
                    lockInitiativeWrites(tx, organisationId),
                    votePostgres(tx, member, input),
                  ),
                ),
              db.insert(pg.uploads).values(image),
              db.select().from(pg.decisions).orderBy(pg.decisions.identifier),
            );
          }).pipe(Effect.provide(databaseLayer(fixture.url))),
        ),
      );
    } finally {
      await fixture.drop();
    }
  },
);
