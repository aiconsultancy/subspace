import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { seedHistory } from "../scripts/demo/history";
import { openSqlite } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { isolatedSqliteDatabase } from "./local-sqlite";

const org = "00000000-0000-4000-8000-000000000001";
const admin = "00000000-0000-4000-8000-000000000002";
const project = "00000000-0000-4000-8000-000000000003";
const state = "00000000-0000-4000-8000-000000000004";
const issue = "00000000-0000-4000-8000-000000000005";
const comment = "00000000-0000-4000-8000-000000000006";
const later = "00000000-0000-4000-8000-000000000007";
const written = new Date("2026-12-01T09:00:00.000Z");

async function withIssue(use: (path: string) => Promise<void>) {
  const fixture = await isolatedSqliteDatabase();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(fixture.path);
          yield* db
            .insert(sqlite.organisations)
            .values({ id: org, provider: "dev", externalId: "history" });
          yield* db.insert(sqlite.users).values({
            id: admin,
            organisationId: org,
            subject: "admin@example.com",
            displayName: "Ada Admin",
          });
          yield* db.insert(sqlite.projects).values({
            id: project,
            organisationId: org,
            key: "NAV",
            name: "NAV",
            leadId: admin,
            createdByUserId: admin,
            defaultStateId: state,
          });
          yield* db.insert(sqlite.states).values({
            id: state,
            organisationId: org,
            projectId: project,
            type: "unstarted",
            position: 0,
            isDefault: true,
            ...workflowStateNameValues({ name: "Todo" }),
          });
          yield* db.insert(sqlite.issues).values({
            id: issue,
            organisationId: org,
            projectId: project,
            number: 1,
            identifier: "NAV-1",
            stateId: state,
            createdById: admin,
            startedAt: written,
            createdAt: written,
            updatedAt: written,
            lastActivityAt: written,
            ...issueTextValues({ title: "Chart the reach", summary: "Chart the reach" }),
          });
          yield* db.insert(sqlite.comments).values(
            [comment, later].map((id) => ({
              id,
              organisationId: org,
              issueId: issue,
              authorId: admin,
              body: "Noted.",
              createdAt: written,
            })),
          );
          yield* db.insert(sqlite.issueActivity).values([
            { organisationId: org, issueId: issue, kind: "issue.created", data: {} },
            ...[comment, later].map((commentId) => ({
              organisationId: org,
              issueId: issue,
              kind: "comment.created",
              data: { commentId },
              createdAt: written,
            })),
          ]);
        }),
      ),
    );
    await use(fixture.path);
  } finally {
    await fixture.drop();
  }
}

const env = (path: string) => ({ DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: path });

test("the root seed backdates new issues and comments in SQLite", async () => {
  await withIssue(async (path) => {
    const history = await seedHistory(env(path), "local");
    try {
      await history.issue(issue, "2026-11-16T10:00:00Z");
      await history.comment(issue, comment, "2026-11-17T10:00:00Z");
      await history.comment(issue, later, "2026-11-18T10:00:00Z");
    } finally {
      await history.close();
    }
    const db = new Database(path, { readonly: true });
    try {
      const at = (iso: string) => Date.parse(iso);
      expect(
        db
          .query(
            "select created_at, updated_at, started_at, completed_at, last_activity_at from issues",
          )
          .get(),
      ).toEqual({
        created_at: at("2026-11-16T10:00:00Z"),
        updated_at: at("2026-11-16T10:00:00Z"),
        started_at: at("2026-11-16T10:00:00Z"),
        completed_at: null,
        last_activity_at: at("2026-11-18T10:00:00Z"),
      });
      expect(db.query("select id, created_at from issue_comments order by id").all()).toEqual([
        { id: comment, created_at: at("2026-11-17T10:00:00Z") },
        { id: later, created_at: at("2026-11-18T10:00:00Z") },
      ]);
      expect(
        db
          .query(
            "select kind, json_extract(data, '$.commentId') as comment, created_at from issue_activity order by created_at",
          )
          .all(),
      ).toEqual([
        { kind: "issue.created", comment: null, created_at: at("2026-11-16T10:00:00Z") },
        { kind: "comment.created", comment, created_at: at("2026-11-17T10:00:00Z") },
        { kind: "comment.created", comment: later, created_at: at("2026-11-18T10:00:00Z") },
      ]);
    } finally {
      db.close();
    }
  });
});

test("a second SQLite seed waits until the first closes", async () => {
  await withIssue(async (path) => {
    const first = await seedHistory(env(path), "local");
    const module = new URL("../scripts/demo/history.ts", import.meta.url).pathname;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { seedHistory } = await import(${JSON.stringify(module)});
         console.log("started");
         const history = await seedHistory(${JSON.stringify(env(path))}, "local");
         console.log("locked");
         await history.close();`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let output = "";
    let released = false;
    try {
      while (!output.includes("started\n")) {
        const { done, value } = await lines.read();
        if (done) break;
        output += value;
      }
      expect(output).toBe("started\n");
      const early = await Promise.race([lines.read(), Bun.sleep(500).then(() => null)]);
      expect(early).toBeNull();
      await first.close();
      released = true;
      expect(await child.exited).toBe(0);
    } finally {
      if (!released) await first.close();
      child.kill();
    }
  });
});
