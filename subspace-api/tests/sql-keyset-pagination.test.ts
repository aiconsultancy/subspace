import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { listAuditWith } from "../src/audit";
import { openSqlite } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import {
  activityCursorOrder,
  cursorAfter,
  encodeInboxCursor,
  readInboxCursor,
} from "../src/paging";
import { approvalCandidateReadsSqlite } from "../src/stores/approval-approvers/sqlite";
import { sqliteAuditStore } from "../src/stores/audit/sqlite";
import { readRevisionCursor } from "../src/stores/decision-reads/contract";
import { listDeploymentStatusesWith } from "../src/stores/github-read-settings/policy";
import { githubReadSettingsSqlite } from "../src/stores/github-read-settings/sqlite";
import { issueTimelineWith } from "../src/stores/issue-comments/policy";
import { sqliteIssueCommentReadStore } from "../src/stores/issue-comments/sqlite";
import { listProjectUpdatesWith } from "../src/stores/project-updates/policy";
import { projectUpdatesSqlite } from "../src/stores/project-updates/sqlite";
import { issueViewReadsSqlite } from "../src/stores/issue-views/sqlite";
import { countIssuesSqliteInTx } from "../src/stores/issue-list/sqlite";
import { listViewsWith } from "../src/views";
import { isolatedSqliteDatabase } from "./local-sqlite";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const ORG = uuid(0x1001);
const USER = uuid(0x1002);
const PROJECT = uuid(0x1003);
const STATE = uuid(0x1004);
const ISSUE = uuid(0x1005);

const loadMember = (db: Parameters<typeof sqliteAuditStore>[0]) =>
  db
    .select()
    .from(sqlite.users)
    .where(eq(sqlite.users.id, USER))
    .pipe(Effect.map(([row]): Member => ({ ...row!, source: "rest" })));

async function withSeededDb<T>(use: (path: string) => Promise<T>) {
  const { path, drop } = await isolatedSqliteDatabase();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(path);
          yield* db.insert(sqlite.organisations).values({
            id: ORG,
            provider: "workos",
            externalId: ORG,
          });
          yield* db.insert(sqlite.users).values({
            id: USER,
            organisationId: ORG,
            subject: "alice",
            email: "alice@example.com",
            displayName: "Alice",
            role: "admin",
          });
          yield* db.insert(sqlite.projects).values({
            id: PROJECT,
            organisationId: ORG,
            key: "KEY",
            name: "Keyset",
            leadId: USER,
            createdByUserId: USER,
            defaultStateId: STATE,
          });
          yield* db.insert(sqlite.states).values({
            id: STATE,
            organisationId: ORG,
            projectId: PROJECT,
            ...workflowStateNameValues({ name: "Todo" }),
            type: "unstarted",
            position: 1,
          });
          yield* db.insert(sqlite.issues).values({
            id: ISSUE,
            organisationId: ORG,
            projectId: PROJECT,
            number: 1,
            identifier: "KEY-1",
            ...issueTextValues({ title: "Keyset issue", summary: "Summary" }),
            stateId: STATE,
            createdById: USER,
          });
          yield* db.insert(sqlite.projectRepositories).values({
            organisationId: ORG,
            projectId: PROJECT,
            repository: "acme/app",
          });
        }),
      ),
    );
    return await use(path);
  } finally {
    await drop();
  }
}

describe("SQL keyset pagination", () => {
  test("audit list bounds SQL fetches to limit + 1, breaks ties by ID, and rejects mismatched cursor scope", async () => {
    await withSeededDb(async (path) => {
      const tNew = new Date("2026-06-01T12:00:00.000Z");
      const tTie = new Date("2026-06-01T11:00:00.000Z");
      const ids = [uuid(0x2001), uuid(0x2002), uuid(0x2003), uuid(0x2004)];
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            yield* db.insert(sqlite.auditLogs).values([
              {
                id: ids[0]!,
                organisationId: ORG,
                occurredAt: tNew,
                action: "issue.created",
                actorType: "human",
                actorId: USER,
                actorDisplayName: "Alice",
                source: "rest",
                entityType: "Issue",
                entityId: ISSUE,
                projectId: PROJECT,
                summary: "Newest",
                changes: {},
              },
              {
                id: ids[2]!,
                organisationId: ORG,
                occurredAt: tTie,
                action: "issue.updated",
                actorType: "human",
                actorId: USER,
                actorDisplayName: "Alice",
                source: "rest",
                entityType: "Issue",
                entityId: ISSUE,
                projectId: PROJECT,
                summary: "Tie B",
                changes: {},
              },
              {
                id: ids[1]!,
                organisationId: ORG,
                occurredAt: tTie,
                action: "issue.updated",
                actorType: "human",
                actorId: USER,
                actorDisplayName: "Alice",
                source: "rest",
                entityType: "Issue",
                entityId: ISSUE,
                projectId: PROJECT,
                summary: "Tie A",
                changes: {},
              },
              {
                id: ids[3]!,
                organisationId: ORG,
                occurredAt: tTie,
                action: "issue.updated",
                actorType: "human",
                actorId: USER,
                actorDisplayName: "Alice",
                source: "rest",
                entityType: "Issue",
                entityId: ISSUE,
                projectId: PROJECT,
                summary: "Tie C",
                changes: {},
              },
            ]);
            const member = yield* loadMember(db);
            const base = sqliteAuditStore(db);
            const fetchedCounts: number[] = [];
            const requestedLimits: (number | undefined)[] = [];
            const spy = {
              ...base,
              select: (filter: Parameters<typeof base.select>[0]) => {
                requestedLimits.push(filter.limit);
                return base.select(filter).pipe(
                  Effect.tap((rows) =>
                    Effect.sync(() => {
                      fetchedCounts.push(rows.length);
                    }),
                  ),
                );
              },
            };

            const page1 = yield* listAuditWith(spy, member, { limit: 2 });
            expect(page1.items.map((r) => r.id)).toEqual([ids[0]!, ids[3]!]);
            expect(page1.nextCursor).not.toBeNull();

            const page2 = yield* listAuditWith(spy, member, {
              limit: 2,
              cursor: page1.nextCursor!,
            });
            expect(page2.items.map((r) => r.id)).toEqual([ids[2]!, ids[1]!]);
            expect(page2.nextCursor).toBeNull();
            expect(requestedLimits).toEqual([3, 3]);
            expect(fetchedCounts).toEqual([3, 2]);

            const wrongScope = yield* Effect.flip(
              listAuditWith(spy, member, {
                limit: 2,
                entityType: "Project",
                cursor: page1.nextCursor!,
              }),
            );
            expect(wrongScope).toMatchObject({ status: 400 });
          }),
        ),
      );
    });
  });

  test("issue timeline bounds SQL fetches to limit + 1, breaks timestamp ties by ID, and matches uppercase comment UUIDs", async () => {
    await withSeededDb(async (path) => {
      const tTie = new Date("2026-06-01T10:00:00.000Z");
      const ids = [uuid(0x3001), uuid(0x3002), uuid(0x3003), uuid(0x3004), uuid(0x3005)];
      const commentId = uuid(0x31ab);
      const upperCommentId = commentId.toUpperCase();
      expect(upperCommentId).not.toBe(commentId);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            yield* db.insert(sqlite.comments).values({
              id: commentId,
              organisationId: ORG,
              issueId: ISSUE,
              authorId: USER,
              body: "Uppercase reference test",
              createdAt: tTie,
            });
            yield* db.insert(sqlite.issueActivity).values(
              ids.map((id, idx) => ({
                id,
                organisationId: ORG,
                issueId: ISSUE,
                actorId: USER,
                source: "rest" as const,
                kind: idx === 0 ? "comment.created" : "issue.changed",
                data: idx === 0 ? { commentId: upperCommentId } : {},
                createdAt: tTie,
              })),
            );
            const member = yield* loadMember(db);
            const limits: (number | undefined)[] = [];
            const fetchedCounts: number[] = [];
            yield* db.transaction((tx) =>
              Effect.gen(function* () {
                const base = sqliteIssueCommentReadStore(tx, member);
                const spy = {
                  ...base,
                  timeline: (issueId: string, page?: Parameters<typeof base.timeline>[1]) => {
                    limits.push(page?.limit);
                    return base.timeline(issueId, page).pipe(
                      Effect.tap((rows) =>
                        Effect.sync(() => {
                          fetchedCounts.push(rows.length);
                        }),
                      ),
                    );
                  },
                };
                const first = yield* issueTimelineWith(spy, member, "KEY-1", { limit: 2 });
                expect(first.items.map((i) => i.id)).toEqual([ids[4]!, ids[3]!]);
                expect(first.nextCursor).not.toBeNull();
                const second = yield* issueTimelineWith(spy, member, "KEY-1", {
                  limit: 2,
                  cursor: first.nextCursor!,
                });
                expect(second.items.map((i) => i.id)).toEqual([ids[2]!, ids[1]!]);
                expect(second.nextCursor).not.toBeNull();
                const third = yield* issueTimelineWith(spy, member, "KEY-1", {
                  limit: 2,
                  cursor: second.nextCursor!,
                });
                expect(third.items.map((i) => i.id)).toEqual([ids[0]!]);
                expect(third.items[0]?.comment?.id).toBe(commentId);
                expect(third.nextCursor).toBeNull();
                expect(limits).toEqual([3, 3, 3]);
                expect(fetchedCounts).toEqual([3, 3, 1]);
              }),
            );
          }),
        ),
      );
    });
  });

  test("project updates preserve previousHealth across page boundaries and bound SQL fetches", async () => {
    await withSeededDb(async (path) => {
      const ids = [uuid(0x4001), uuid(0x4002), uuid(0x4003)];
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            yield* db.insert(sqlite.projectUpdates).values([
              {
                id: ids[0]!,
                organisationId: ORG,
                projectId: PROJECT,
                authorId: USER,
                body: "Newest",
                health: "onTrack",
                createdAt: new Date("2026-06-03T00:00:00.000Z"),
                updatedAt: new Date("2026-06-03T00:00:00.000Z"),
              },
              {
                id: ids[1]!,
                organisationId: ORG,
                projectId: PROJECT,
                authorId: USER,
                body: "Middle",
                health: "atRisk",
                createdAt: new Date("2026-06-02T00:00:00.000Z"),
                updatedAt: new Date("2026-06-02T00:00:00.000Z"),
              },
              {
                id: ids[2]!,
                organisationId: ORG,
                projectId: PROJECT,
                authorId: USER,
                body: "Oldest",
                health: "offTrack",
                createdAt: new Date("2026-06-01T00:00:00.000Z"),
                updatedAt: new Date("2026-06-01T00:00:00.000Z"),
              },
            ]);
            const member = yield* loadMember(db);
            const limits: (number | undefined)[] = [];
            yield* db.transaction((tx) =>
              Effect.gen(function* () {
                const base = projectUpdatesSqlite(tx);
                const spy = {
                  ...base,
                  updates: (
                    org: string,
                    projectId: string,
                    page?: Parameters<typeof base.updates>[2],
                  ) => {
                    limits.push(page?.limit);
                    return base.updates(org, projectId, page);
                  },
                };
                const page1 = yield* listProjectUpdatesWith(spy, member, "KEY", { limit: 1 });
                expect(page1.items.map((u) => [u.id, u.previousHealth])).toEqual([
                  [ids[0]!, "atRisk"],
                ]);
                expect(page1.nextCursor).not.toBeNull();

                const page2 = yield* listProjectUpdatesWith(spy, member, "KEY", {
                  limit: 1,
                  cursor: page1.nextCursor!,
                });
                expect(page2.items.map((u) => [u.id, u.previousHealth])).toEqual([
                  [ids[1]!, "offTrack"],
                ]);
                expect(page2.nextCursor).not.toBeNull();

                const single = yield* listProjectUpdatesWith(spy, member, "KEY", {
                  updateId: ids[1]!,
                });
                expect(single.items.map((u) => [u.id, u.previousHealth])).toEqual([
                  [ids[1]!, "offTrack"],
                ]);
                expect(single.nextCursor).toBeNull();
                expect(limits).toEqual([2, 2, 1, 1]);
              }),
            );
          }),
        ),
      );
    });
  });

  test("deployment statuses bound SQL fetches and preserve bytewise composite suffix ordering", async () => {
    await withSeededDb(async (path) => {
      const tTie = new Date("2026-06-01T12:00:00.000Z");
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const member = yield* loadMember(db);
            yield* db.insert(sqlite.projectRepositories).values({
              organisationId: ORG,
              projectId: PROJECT,
              repository: "acme/app2",
            });
            yield* db.insert(sqlite.githubDeploymentStatuses).values([
              {
                organisationId: ORG,
                repository: "acme/app",
                deploymentId: 2,
                statusId: 10,
                environment: "prod",
                state: "success",
                sha: "0".repeat(40),
                occurredAt: tTie,
              },
              {
                organisationId: ORG,
                repository: "acme/app",
                deploymentId: 10,
                statusId: 2,
                environment: "prod",
                state: "success",
                sha: "0".repeat(40),
                occurredAt: tTie,
              },
              {
                organisationId: ORG,
                repository: "acme/app",
                deploymentId: 10,
                statusId: 10,
                environment: "prod",
                state: "success",
                sha: "0".repeat(40),
                occurredAt: tTie,
              },
              {
                organisationId: ORG,
                repository: "acme/app2",
                deploymentId: 1,
                statusId: 1,
                environment: "prod",
                state: "success",
                sha: "0".repeat(40),
                occurredAt: tTie,
              },
              {
                organisationId: ORG,
                repository: "acme/app2",
                deploymentId: 2,
                statusId: 1,
                environment: "prod",
                state: "success",
                sha: "0".repeat(40),
                occurredAt: tTie,
              },
            ]);
            const store = githubReadSettingsSqlite(db);
            const limits: (number | undefined)[] = [];
            const fetchedCounts: number[] = [];
            const spyStore = {
              ...store,
              reads: <A, E>(
                work: (
                  reads: Parameters<Parameters<typeof store.reads>[0]>[0],
                ) => Effect.Effect<A, E>,
              ) =>
                store.reads((reads) =>
                  work({
                    ...reads,
                    deploymentStatuses: (org, projectId, page) => {
                      limits.push(page?.limit);
                      return reads.deploymentStatuses(org, projectId, page).pipe(
                        Effect.tap((rows) =>
                          Effect.sync(() => {
                            fetchedCounts.push(rows.length);
                          }),
                        ),
                      );
                    },
                  }),
                ),
            };
            // Legacy bytewise key places "acme/app2:..." before "acme/app:..." because '2' (0x32) < ':' (0x3a).
            const p1 = yield* listDeploymentStatusesWith(spyStore, member, "KEY", { limit: 2 });
            expect(p1.items.map((s) => `${s.repository}:${s.deploymentId}:${s.statusId}`)).toEqual([
              "acme/app2:1:1",
              "acme/app2:2:1",
            ]);
            expect(p1.nextCursor).not.toBeNull();
            const p2 = yield* listDeploymentStatusesWith(spyStore, member, "KEY", {
              limit: 2,
              cursor: p1.nextCursor!,
            });
            expect(p2.items.map((s) => `${s.repository}:${s.deploymentId}:${s.statusId}`)).toEqual([
              "acme/app:10:10",
              "acme/app:10:2",
            ]);
            expect(p2.nextCursor).not.toBeNull();
            const p3 = yield* listDeploymentStatusesWith(spyStore, member, "KEY", {
              limit: 2,
              cursor: p2.nextCursor!,
            });
            expect(p3.items.map((s) => `${s.repository}:${s.deploymentId}:${s.statusId}`)).toEqual([
              "acme/app:2:10",
            ]);
            expect(p3.nextCursor).toBeNull();
            expect(limits).toEqual([3, 3, 3]);
            expect(fetchedCounts).toEqual([3, 3, 1]);
          }),
        ),
      );
    });
  });

  test("listViewsWith resolves saved views with uppercase projectId references", async () => {
    await withSeededDb(async (path) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const member = yield* loadMember(db);
            const hexProjectId = uuid(0x60ab);
            const upperProjectId = hexProjectId.toUpperCase();
            expect(upperProjectId).not.toBe(hexProjectId);
            const hexStateId = uuid(0x60ac);
            const hexIssueId = uuid(0x60ad);
            yield* db.insert(sqlite.projects).values({
              id: hexProjectId,
              organisationId: ORG,
              key: "HEX",
              name: "Hex Project",
              leadId: USER,
              createdByUserId: USER,
              defaultStateId: hexStateId,
            });
            yield* db.insert(sqlite.states).values({
              id: hexStateId,
              organisationId: ORG,
              projectId: hexProjectId,
              ...workflowStateNameValues({ name: "Todo" }),
              type: "unstarted",
              position: 1,
            });
            yield* db.insert(sqlite.issues).values({
              id: hexIssueId,
              organisationId: ORG,
              projectId: hexProjectId,
              number: 1,
              identifier: "HEX-1",
              ...issueTextValues({ title: "Hex issue", summary: "Summary" }),
              stateId: hexStateId,
              createdById: USER,
            });
            yield* db.insert(sqlite.issueViews).values({
              id: uuid(0x6001),
              organisationId: ORG,
              ownerId: USER,
              visibility: "personal",
              name: "Uppercase project",
              nameKey: "uppercase project",
              definition: { version: 1, tab: "all", projectId: upperProjectId },
              version: 1,
            });
            const page = yield* db.transaction((tx) =>
              listViewsWith(issueViewReadsSqlite(tx), member, {}, (scope, filters, policy) =>
                countIssuesSqliteInTx(tx, scope, filters, policy),
              ),
            );
            expect(page.items).toHaveLength(1);
            expect(page.items[0]?.resolution.unavailable).toEqual([]);
            expect(page.items[0]?.issueCount.value).toBe(1);
          }),
        ),
      );
    });
  });

  test("SQLite PRAGMA data_version advances on a separate connection's commit", async () => {
    await withSeededDb(async (path) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* openSqlite(path);
            const [before] = yield* reader.all<{ data_version: number }>(sql`pragma data_version`);
            // Simulate an external CLI process (such as auth:member --deactivate) writing on its own connection.
            const external = yield* openSqlite(path);
            yield* external
              .update(sqlite.users)
              .set({ active: false })
              .where(eq(sqlite.users.id, USER));
            const [after] = yield* reader.all<{ data_version: number }>(sql`pragma data_version`);
            expect(after?.data_version).not.toBe(before?.data_version);
          }),
        ),
      );
    });
  });

  test("rejects out-of-range timestamp cursors and revision int4 overflows with HTTP 400", async () => {
    await withSeededDb(async (path) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const member = yield* loadMember(db);

            // 1. readInboxCursor rejects years before 0001 and after 9999 and accepts exact bounds.
            const filter = { org: ORG, scope: "bounds" };
            const prePostgresCursor = cursorAfter(filter, `9999999999999999:${ISSUE}`);
            const farFutureCursor = cursorAfter(filter, `0036719925474099:${ISSUE}`);
            expect(yield* Effect.flip(readInboxCursor(filter, prePostgresCursor))).toMatchObject({
              status: 400,
            });
            expect(yield* Effect.flip(readInboxCursor(filter, farFutureCursor))).toMatchObject({
              status: 400,
            });
            const minDate = new Date("0001-01-01T00:00:00.000Z");
            const maxDate = new Date("9999-12-31T23:59:59.999Z");
            expect(
              yield* readInboxCursor(
                filter,
                encodeInboxCursor(filter, { createdAt: minDate, id: ISSUE }),
              ),
            ).toEqual({ createdAt: minDate, id: ISSUE });
            expect(
              yield* readInboxCursor(
                filter,
                encodeInboxCursor(filter, { createdAt: maxDate, id: ISSUE }),
              ),
            ).toEqual({ createdAt: maxDate, id: ISSUE });

            // 2. Endpoint keyset readers accept valid anchors for matching scopes and fail with 400
            // before binding out-of-range dates or malformed deployment suffixes to SQL.
            const validTimeKey = String(
              BigInt(Number.MAX_SAFE_INTEGER) - BigInt(Date.parse("2026-01-01T00:00:00.000Z")),
            ).padStart(16, "0");

            const auditScope = {
              order: activityCursorOrder,
              org: ORG,
              member: member.id,
              projectId: undefined,
              entityType: undefined,
              entityId: undefined,
              action: undefined,
              actorId: undefined,
              from: undefined,
              to: undefined,
            };
            const auditGood = cursorAfter(auditScope, `${validTimeKey}:${ISSUE}`);
            const auditBad = cursorAfter(auditScope, `9999999999999999:${ISSUE}`);
            expect(
              (yield* listAuditWith(sqliteAuditStore(db), member, { cursor: auditGood })).items,
            ).toEqual([]);
            expect(
              yield* Effect.flip(listAuditWith(sqliteAuditStore(db), member, { cursor: auditBad })),
            ).toMatchObject({ status: 400 });

            const timelineScope = { order: activityCursorOrder, org: ORG, timeline: ISSUE };
            const timelineGood = cursorAfter(timelineScope, `${validTimeKey}:${ISSUE}`);
            const timelineBad = cursorAfter(timelineScope, `9999999999999999:${ISSUE}`);
            expect(
              (yield* db.transaction((tx) =>
                issueTimelineWith(sqliteIssueCommentReadStore(tx, member), member, "KEY-1", {
                  cursor: timelineGood,
                }),
              )).items,
            ).toEqual([]);
            expect(
              yield* Effect.flip(
                db.transaction((tx) =>
                  issueTimelineWith(sqliteIssueCommentReadStore(tx, member), member, "KEY-1", {
                    cursor: timelineBad,
                  }),
                ),
              ),
            ).toMatchObject({ status: 400 });

            const updatesScope = {
              org: ORG,
              projectUpdates: PROJECT,
              updateId: undefined,
            };
            const updatesGood = cursorAfter(updatesScope, `${validTimeKey}:${ISSUE}`);
            const updatesBad = cursorAfter(updatesScope, `9999999999999999:${ISSUE}`);
            expect(
              (yield* db.transaction((tx) =>
                listProjectUpdatesWith(projectUpdatesSqlite(tx), member, "KEY", {
                  cursor: updatesGood,
                }),
              )).items,
            ).toEqual([]);
            expect(
              yield* Effect.flip(
                db.transaction((tx) =>
                  listProjectUpdatesWith(projectUpdatesSqlite(tx), member, "KEY", {
                    cursor: updatesBad,
                  }),
                ),
              ),
            ).toMatchObject({ status: 400 });

            const deployScope = { org: ORG, deployments: PROJECT };
            const deployGood = cursorAfter(deployScope, `${validTimeKey}:acme/app:1:1`);
            expect(
              (yield* listDeploymentStatusesWith(githubReadSettingsSqlite(db), member, "KEY", {
                cursor: deployGood,
              })).items,
            ).toEqual([]);
            for (const malformed of [
              "9999999999999999:acme/app:1:1",
              `${validTimeKey}:acme/app\0:1:1`,
              `${validTimeKey}:invalid-repo:1:1`,
              `${validTimeKey}:acme/app:abc:1`,
              `${validTimeKey}:acme/app:1:9007199254740992`,
            ]) {
              const deployBad = cursorAfter(deployScope, malformed);
              expect(
                yield* Effect.flip(
                  listDeploymentStatusesWith(githubReadSettingsSqlite(db), member, "KEY", {
                    cursor: deployBad,
                  }),
                ),
              ).toMatchObject({ status: 400 });
            }

            // 3. readRevisionCursor enforces PostgreSQL int4 range [-2147483648, 2147483647].
            const revScope = { org: ORG, decisionId: ISSUE };
            const revUnderflow = cursorAfter(revScope, "9999999999");
            const revMinValid = cursorAfter(revScope, "4294967295");
            const revMaxValid = cursorAfter(revScope, "0000000000");
            expect(
              yield* Effect.flip(readRevisionCursor(member, ISSUE, revUnderflow)),
            ).toMatchObject({ status: 400 });
            expect(yield* readRevisionCursor(member, ISSUE, revMinValid)).toBe(-2147483648);
            expect(yield* readRevisionCursor(member, ISSUE, revMaxValid)).toBe(2147483647);
          }),
        ),
      );
    });
  });

  test("approval candidate placements stay targeted for single lookups and preload only requested initiatives", async () => {
    await withSeededDb(async (path) => {
      const rootA = uuid(0x7001);
      const childA = uuid(0x7002);
      const unrelated = uuid(0x7003);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const member = yield* loadMember(db);
            yield* db.insert(sqlite.initiatives).values([
              {
                id: rootA,
                organisationId: ORG,
                name: "Root A",
                ownerId: USER,
                archived: false,
              },
              {
                id: childA,
                organisationId: ORG,
                parentId: rootA,
                name: "Child A",
                ownerId: USER,
                archived: false,
              },
              {
                id: unrelated,
                organisationId: ORG,
                name: "Unrelated",
                ownerId: USER,
                archived: true,
              },
            ]);

            let allCalls = 0;
            let selectCalls = 0;
            const spyDb = {
              all: ((...args: Parameters<typeof db.all>) => {
                allCalls++;
                return db.all(...args);
              }) as typeof db.all,
              select: ((...args: Parameters<typeof db.select>) => {
                selectCalls++;
                return db.select(...args);
              }) as typeof db.select,
            };

            // Standalone single-project lookup uses the targeted recursive CTE, never full-org select.
            const standalone = approvalCandidateReadsSqlite(spyDb, member);
            const placed = yield* standalone.placement(childA);
            expect(placed).toEqual({ archived: false, ancestorIds: [childA, rootA] });
            expect(yield* standalone.placement(childA)).toEqual(placed);
            expect(selectCalls).toBe(0);
            expect(allCalls).toBe(1);

            // Batch preload loads only the requested subset of initiatives in one CTE call.
            const batched = approvalCandidateReadsSqlite(spyDb, member);
            yield* batched.preloadPlacements([childA]);
            expect(allCalls).toBe(2);
            expect(selectCalls).toBe(0);
            expect(yield* batched.placement(childA)).toEqual({
              archived: false,
              ancestorIds: [childA, rootA],
            });
            expect(allCalls).toBe(2);
            // Unrelated initiative was not preloaded; asking for it triggers its own targeted query.
            expect(yield* batched.placement(unrelated)).toEqual({
              archived: true,
              ancestorIds: [unrelated],
            });
            expect(allCalls).toBe(3);
          }),
        ),
      );
    });
  });
});
