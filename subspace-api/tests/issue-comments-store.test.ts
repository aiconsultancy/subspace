import type { ActivityQuery, ActivityReferences } from "../src/issue-contract";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Client, type Notification } from "pg";
import { changeComment, getComment, locateComment } from "../src/comment-mutations";
import { createComment, issueComments, issueTimeline, setStatusComment } from "../src/issues";
import { Database, databaseLayer } from "../src/db";
import type { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { cursorAfter } from "../src/paging";
import type { CommentInput, StatusComment } from "../src/issue-contract";
import * as postgres from "../src/schema";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import {
  changeCommentSqlite,
  createCommentSqlite,
  getCommentSqlite,
  issueCommentsSqlite,
  issueTimelineSqlite,
  locateCommentSqlite,
  setStatusCommentSqlite,
} from "../src/stores/issue-comments/sqlite";
import { classifyComment } from "../src/stores/comment-lifecycle";
import type { CommentChange, CommentQuery } from "../src/stores/issue-comments/policy";
import { acrossOrganisationLock, isolatedDatabase, testDatabase } from "./entra-stack";
import { isIssueChange } from "./issue-channel";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One set of comment scenarios, run against a migrated SQLite file and a migrated PostgreSQL
// database with the same fixture. Both engines must scope, page, version, link, notify, publish
// and roll back alike.

type CommentPayload = typeof CommentInput.Type;
type Who = "admin" | "captain" | "crew" | "guest" | "mentioned" | "inactive" | "foreign";
type IssueName = "subject" | "archived" | "elsewhere" | "retired" | "foreign";

type Fixture = ReturnType<typeof plan>;

type Dto = {
  readonly kind: string;
  readonly needsAttention: boolean;
  readonly id: string;
  readonly issueId: string;
  readonly parentCommentId: string | null;
  readonly body: string;
  readonly version: number;
  readonly createdAt: string;
  readonly actualAuthor: { readonly userId: string };
  readonly editedAt: string | null;
  readonly deletedAt: string | null;
  readonly archivedAt?: string | null;
  readonly resolved: boolean;
  readonly resolvedBy: { readonly userId: string } | null;
  readonly resolvedAt: string | null;
  readonly replyCount: number;
  readonly hasReplies: boolean;
  readonly relayedCrew: { readonly name: string; readonly model: string } | null;
  readonly media: readonly {
    readonly mediaId: string;
    readonly kind: string;
    readonly url: string;
  }[];
  readonly mentions: readonly { readonly userId: string; readonly status: string }[];
};

type Page = { readonly items: readonly Dto[]; readonly nextCursor: string | null };

type Location = {
  readonly issueId: string;
  readonly requestedCommentId: string;
  readonly root: Dto;
  readonly replies: readonly Dto[];
  readonly beforeCursor: string | null;
  readonly afterCursor: string | null;
};

type TimelineItem = {
  readonly actor: { readonly userId: string | null };
  readonly id: string;
  readonly kind: string;
  readonly comment: Dto | null;
  readonly data: Record<string, unknown>;
};

type Timeline = {
  readonly items: readonly TimelineItem[];
  readonly nextCursor: string | null;
  readonly references: typeof ActivityReferences.Type;
};

type Counts = {
  readonly comments: number;
  readonly activity: number;
  readonly audits: number;
  readonly notifications: number;
};

type Audit = { readonly action: string; readonly changes: Record<string, unknown> };

type CommentState = {
  readonly version: number;
  readonly body: string;
  readonly deleted: boolean;
  readonly editedAt: Date | null;
  readonly resolvedById: string | null;
};

type Outcome<A> =
  | { readonly kind: "saved"; readonly value: A }
  | { readonly kind: "refused"; readonly error: unknown };

type Harness = {
  readonly fx: Fixture;
  readonly status: (
    who: Who,
    issue: IssueName,
    payload: typeof StatusComment.Type,
    otherConnection?: boolean,
  ) => Effect.Effect<Dto, unknown>;
  readonly create: (
    who: Who,
    issue: IssueName,
    payload: CommentPayload,
  ) => Effect.Effect<Dto, unknown>;
  readonly change: (
    who: Who,
    issue: IssueName,
    id: string,
    change: CommentChange,
  ) => Effect.Effect<Dto, unknown>;
  /** Two changes under the same version, started together. */
  readonly race: (
    who: Who,
    issue: IssueName,
    id: string,
    changes: readonly [CommentChange, CommentChange],
  ) => Effect.Effect<readonly Outcome<Dto>[], unknown>;
  readonly get: (who: Who, issue: IssueName, id: string) => Effect.Effect<Dto, unknown>;
  readonly list: (
    who: Who,
    issue: IssueName,
    query: CommentQuery,
    root?: string,
  ) => Effect.Effect<Page, unknown>;
  readonly locate: (who: Who, id: string) => Effect.Effect<Location, unknown>;
  readonly timeline: (
    who: Who,
    issue: IssueName,
    query: typeof ActivityQuery.Type,
  ) => Effect.Effect<Timeline, unknown>;
  /** Inserts a decision row, which a timeline reference names. */
  readonly insertDecision: (decisionId: string) => Effect.Effect<void, unknown>;
  /** Seeds a historical activity payload in the backend's native format. */
  readonly recordActivity: (
    issue: IssueName,
    kind: "decision.logged" | "issue.created" | "issue.moved",
    data: Record<string, unknown>,
  ) => Effect.Effect<void, unknown>;
  readonly scopeGuestToMain: () => Effect.Effect<void, unknown>;
  /** Makes every audit row of the given action fail, so a change rolls back after writing. */
  readonly failEditAudit: () => Effect.Effect<void, unknown>;
  readonly counts: () => Effect.Effect<Counts, unknown>;
  readonly notices: () => Effect.Effect<readonly string[], unknown>;
  readonly audits: () => Effect.Effect<readonly Audit[], unknown>;
  readonly events: () => Effect.Effect<readonly string[], unknown>;
  readonly state: (id: string) => Effect.Effect<CommentState, unknown>;
  readonly lastActivity: (issue: IssueName) => Effect.Effect<Date, unknown>;
  readonly foreignKeyViolations: () => Effect.Effect<readonly unknown[], unknown>;
};

type Body = (h: Harness) => Effect.Effect<void, unknown>;
type Engine = {
  readonly name: string;
  readonly skip: boolean;
  readonly run: (body: Body) => Promise<void>;
};

const id = () => crypto.randomUUID();

test("keeps an agent reply visible when the parent author is outside the lookup scope", async () => {
  const parent = id();
  const kind = await Effect.runPromise(
    classifyComment(
      (ids) => {
        expect(ids).toEqual([parent]);
        return Effect.succeed([]);
      },
      { agentRank: "crew" },
      "Ready to proceed.",
      false,
      parent,
    ),
  );
  expect(kind).toBe("comment");
});

function plan() {
  const org = id();
  const otherOrg = id();
  const fleet = id();
  const people = {
    admin: id(),
    captain: id(),
    crew: id(),
    guest: id(),
    mentioned: id(),
    inactive: id(),
    foreign: id(),
  } as const;
  const projects = { main: id(), retired: id(), foreign: id() } as const;
  const states = { main: id(), retired: id(), foreign: id() } as const;
  const issues = {
    subject: { id: id(), identifier: "MAIN-1", project: "main", number: 1 },
    archived: { id: id(), identifier: "MAIN-2", project: "main", number: 2 },
    elsewhere: { id: id(), identifier: "MAIN-3", project: "main", number: 3 },
    retired: { id: id(), identifier: "OLD-1", project: "retired", number: 1 },
    foreign: { id: id(), identifier: "FOR-1", project: "foreign", number: 1 },
  } as const;
  const uploads = { image: id(), file: id(), pending: id(), elsewhere: id() } as const;
  return { org, otherOrg, fleet, people, projects, states, issues, uploads, decision: id() };
}

const refusal = (error: unknown, status: number, detail: string) =>
  expect(error).toMatchObject({ status, detail });

/** Audit records in a fixed order, since the trail has no time that orders two rows in one millisecond. */
const sortedAudits = (list: readonly Audit[]) =>
  list
    .map(({ action, changes }) => ({ action, changes }))
    .sort((a, b) => {
      const left = JSON.stringify(a);
      const right = JSON.stringify(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });

const eventOf = (payload: string) => {
  const change = JSON.parse(payload) as { identifier: string; action: string };
  return `${change.identifier} ${change.action}`;
};

const comment = (body: string, extra: Partial<CommentPayload> = {}): CommentPayload => ({
  body,
  ...extra,
});

const edit = (version: number, body: string): CommentChange => ({ action: "edit", body, version });

const settle = <A>(effect: Effect.Effect<A, unknown>): Effect.Effect<Outcome<A>> =>
  effect.pipe(
    Effect.map((value): Outcome<A> => ({ kind: "saved", value })),
    Effect.catch((error) => Effect.succeed<Outcome<A>>({ kind: "refused", error })),
  );

function rows(fx: Fixture) {
  const user = (organisationId: string, userId: string, displayName: string) => ({
    id: userId,
    organisationId,
    subject: `${userId}@example.com`,
    displayName,
  });
  const agent = (userId: string, displayName: string, agentRank: "captain" | "crew") => ({
    ...user(fx.org, userId, displayName),
    ...agentNameValues({ name: displayName }),
    agentRank,
    agentFleet: "alpha",
    agentFleetId: fx.fleet,
    agentModel: "example-model",
    registeredById: fx.people.admin,
  });
  const project = (
    name: "main" | "retired" | "foreign",
    key: string,
    organisationId: string,
    leadId: string,
  ) => ({
    id: fx.projects[name],
    organisationId,
    key,
    name: key,
    leadId,
    createdByUserId: leadId,
    defaultStateId: fx.states[name],
    ...(name === "retired"
      ? { archivedAt: new Date("2026-11-01T00:00:00.000Z"), archivedByUserId: leadId }
      : {}),
  });
  const state = (name: "main" | "retired" | "foreign", organisationId: string) => ({
    id: fx.states[name],
    organisationId,
    projectId: fx.projects[name],
    name: "Todo",
    type: "unstarted" as const,
    position: 0,
    isDefault: true,
  });
  const issue = (name: IssueName) => {
    const row = fx.issues[name];
    const archived = name === "archived" || name === "retired";
    const organisationId = name === "foreign" ? fx.otherOrg : fx.org;
    const createdById = name === "foreign" ? fx.people.foreign : fx.people.admin;
    return {
      id: row.id,
      organisationId,
      projectId: fx.projects[row.project],
      number: row.number,
      identifier: row.identifier,
      type: "issue" as const,
      title: name,
      summary: `${name} summary`,
      stateId: fx.states[row.project],
      createdById,
      archivedAt: archived ? new Date("2026-11-02T00:00:00.000Z") : null,
      archivedById: archived ? createdById : null,
    };
  };
  const upload = (
    name: keyof Fixture["uploads"],
    kind: "image" | "file",
    issueName: IssueName,
    state: "ready" | "pending",
  ) => ({
    id: fx.uploads[name],
    organisationId: fx.org,
    issueId: fx.issues[issueName].id,
    uploadedById: fx.people.admin,
    kind,
    state,
    fileName: kind === "image" ? "example.png" : "notes.txt",
    contentType: kind === "image" ? "image/png" : "text/plain",
    sizeBytes: 12,
    sha256: "01".repeat(32),
  });
  return {
    organisations: [
      { id: fx.org, provider: "dev" as const, externalId: `comments-${fx.org}` },
      { id: fx.otherOrg, provider: "dev" as const, externalId: `comments-${fx.otherOrg}` },
    ],
    fleets: [{ id: fx.fleet, organisationId: fx.org, slug: "alpha", name: "Alpha fleet" }],
    users: [
      { ...user(fx.org, fx.people.admin, "Ada Admin"), role: "admin" as const },
      agent(fx.people.captain, "Alpha captain", "captain"),
      agent(fx.people.crew, "Alpha crew", "crew"),
      user(fx.org, fx.people.guest, "Gus Guest"),
      user(fx.org, fx.people.mentioned, "Cleo Mentioned"),
      { ...user(fx.org, fx.people.inactive, "Ian Inactive"), active: false },
      user(fx.otherOrg, fx.people.foreign, "Sam Stranger"),
    ],
    projects: [
      project("main", "MAIN", fx.org, fx.people.admin),
      project("retired", "OLD", fx.org, fx.people.admin),
      project("foreign", "FOR", fx.otherOrg, fx.people.foreign),
    ],
    states: [state("main", fx.org), state("retired", fx.org), state("foreign", fx.otherOrg)],
    issues: [
      issue("subject"),
      issue("archived"),
      issue("elsewhere"),
      issue("retired"),
      issue("foreign"),
    ],
    uploads: [
      upload("image", "image", "subject", "ready"),
      upload("file", "file", "subject", "ready"),
      upload("pending", "file", "subject", "pending"),
      upload("elsewhere", "file", "elsewhere", "ready"),
    ],
  };
}

function seedSqlite(db: SqliteDatabase, fx: Fixture) {
  const data = rows(fx);
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.fleets).values(data.fleets);
    yield* db.insert(sqlite.users).values(data.users);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(
        data.states.map((row) => ({ ...row, ...workflowStateNameValues({ name: row.name }) })),
      );
    yield* db.insert(sqlite.issues).values(
      data.issues.map((row) => ({
        ...row,
        ...issueTextValues({ title: row.title, summary: row.summary }),
      })),
    );
    yield* db.insert(sqlite.uploads).values(data.uploads);
  });
}

function seedPostgres(fx: Fixture) {
  const data = rows(fx);
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.insert(postgres.organisations).values(data.organisations);
    yield* db.insert(postgres.fleets).values(data.fleets);
    yield* db.insert(postgres.users).values(data.users);
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.issues).values(data.issues);
    yield* db.insert(postgres.uploads).values(data.uploads);
  });
}

function sqliteHarness(
  fx: Fixture,
  db: SqliteDatabase,
  other: SqliteDatabase,
  events: string[],
): Harness {
  const publish: IssueActivityPublisher = (payload) =>
    Effect.sync(() => {
      if (isIssueChange(payload)) events.push(eventOf(payload));
    });
  const activity = sqliteIssueActivity(db, publish);
  const otherActivity = sqliteIssueActivity(other, publish);
  const memberOf = (who: Who) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, fx.people[who]))
      .pipe(Effect.map(([row]) => row as Member));
  const reference = (issue: IssueName) => fx.issues[issue].identifier;
  const countRows = (table: "comments" | "activity" | "audits" | "notifications") => {
    const count = (list: readonly unknown[]) => list.length;
    switch (table) {
      case "comments":
        return db
          .select()
          .from(sqlite.comments)
          .where(eq(sqlite.comments.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "activity":
        return db
          .select()
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "audits":
        return db
          .select()
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "notifications":
        return db
          .select()
          .from(sqlite.issueNotifications)
          .where(eq(sqlite.issueNotifications.organisationId, fx.org))
          .pipe(Effect.map(count));
    }
  };
  return {
    fx,
    status: (who, issue, payload, otherConnection) =>
      Effect.flatMap(memberOf(who), (member) =>
        setStatusCommentSqlite(
          otherConnection ? otherActivity : activity,
          { ...member, source: "mcp" },
          reference(issue),
          payload,
        ),
      ),
    create: (who, issue, payload) =>
      Effect.flatMap(memberOf(who), (member) =>
        createCommentSqlite(activity, member, reference(issue), payload),
      ),
    change: (who, issue, commentId, change) =>
      Effect.flatMap(memberOf(who), (member) =>
        changeCommentSqlite(activity, member, reference(issue), commentId, change),
      ),
    race: (who, issue, commentId, [first, second]) =>
      Effect.all(
        [
          settle(
            Effect.flatMap(memberOf(who), (member) =>
              changeCommentSqlite(activity, member, reference(issue), commentId, first),
            ),
          ),
          settle(
            Effect.flatMap(memberOf(who), (member) =>
              changeCommentSqlite(otherActivity, member, reference(issue), commentId, second),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      ),
    get: (who, issue, commentId) =>
      Effect.flatMap(memberOf(who), (member) =>
        getCommentSqlite(db, member, reference(issue), commentId),
      ),
    list: (who, issue, query, root) =>
      Effect.flatMap(memberOf(who), (member) =>
        issueCommentsSqlite(db, member, reference(issue), query, root),
      ),
    locate: (who, commentId) =>
      Effect.flatMap(memberOf(who), (member) => locateCommentSqlite(db, member, commentId)),
    timeline: (who, issue, query) =>
      Effect.flatMap(memberOf(who), (member) =>
        issueTimelineSqlite(db, member, reference(issue), query),
      ),
    insertDecision: (decisionId) => {
      const text = { title: "Use threads", decision: "Keep replies in threads." };
      return db
        .insert(sqlite.decisions)
        .values({
          id: decisionId,
          organisationId: fx.org,
          identifier: "MAIN-D1",
          projectId: fx.projects.main,
          recordedById: fx.people.admin,
          ...text,
          ...decisionTextValues(text),
          decidedOn: "2026-12-01",
          status: "proposed",
          madeByType: "human",
          madeByUserId: fx.people.admin,
        })
        .pipe(Effect.asVoid);
    },
    recordActivity: (issue, kind, data) =>
      db
        .insert(sqlite.issueActivity)
        .values({
          organisationId: fx.org,
          issueId: fx.issues[issue].id,
          actorId: fx.people.admin,
          source: "rest",
          kind,
          data,
        })
        .pipe(Effect.asVoid),
    scopeGuestToMain: () =>
      Effect.gen(function* () {
        const initiativeId = id();
        yield* db.insert(sqlite.initiatives).values({
          id: initiativeId,
          name: "Main initiative",
          organisationId: fx.org,
          ownerId: fx.people.admin,
        });
        yield* db
          .update(sqlite.projects)
          .set({ initiativeId })
          .where(eq(sqlite.projects.id, fx.projects.main));
        yield* db.insert(sqlite.initiativeMemberships).values({
          organisationId: fx.org,
          initiativeId,
          userId: fx.people.guest,
          role: "viewer",
        });
        yield* db
          .update(sqlite.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(sqlite.organisations.id, fx.org));
      }),
    failEditAudit: () =>
      db.$client`CREATE TRIGGER fail_comment_edit_audit BEFORE INSERT ON audit_logs WHEN NEW.action = 'issueCommentEdited' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`.pipe(
        Effect.asVoid,
      ),
    counts: () =>
      Effect.all({
        comments: countRows("comments"),
        activity: countRows("activity"),
        audits: countRows("audits"),
        notifications: countRows("notifications"),
      }),
    notices: () =>
      db
        .select()
        .from(sqlite.issueNotifications)
        .where(eq(sqlite.issueNotifications.organisationId, fx.org))
        .pipe(Effect.map((list) => list.map(({ userId, type }) => `${userId}:${type}`).sort())),
    audits: () =>
      db
        .select({ action: sqlite.auditLogs.action, changes: sqlite.auditLogs.changes })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.organisationId, fx.org))
        .pipe(Effect.map(sortedAudits)),
    events: () => Effect.succeed([...events]),
    state: (commentId) =>
      db
        .select()
        .from(sqlite.comments)
        .where(eq(sqlite.comments.id, commentId))
        .pipe(
          Effect.map(([row]) => ({
            version: row!.version,
            body: row!.body,
            deleted: row!.deletedAt !== null,
            editedAt: row!.editedAt,
            resolvedById: row!.resolvedById,
          })),
        ),
    lastActivity: (issue) =>
      db
        .select({ at: sqlite.issues.lastActivityAt })
        .from(sqlite.issues)
        .where(eq(sqlite.issues.id, fx.issues[issue].id))
        .pipe(Effect.map(([row]) => row!.at)),
    foreignKeyViolations: () => db.$client<{ table: string }>`PRAGMA foreign_key_check`,
  };
}

function postgresHarness(fx: Fixture, url: string, readEvents: Harness["events"]): Harness {
  const provided = <A, E>(effect: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.scoped(effect.pipe(Effect.provide(databaseLayer(url))));
  const onDb = <A, E>(read: (db: (typeof Database)["Service"]) => Effect.Effect<A, E>) =>
    provided(Effect.flatMap(Database, read));
  const memberOf = (db: (typeof Database)["Service"], who: Who) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, fx.people[who]))
      .pipe(Effect.map(([row]) => row as Member));
  const reference = (issue: IssueName) => fx.issues[issue].identifier;
  const withMember = <A, E>(
    who: Who,
    use: (member: Member) => Effect.Effect<A, E, Database | SelectedDatabase>,
  ) =>
    provided(
      Effect.flatMap(Database, (db) => Effect.flatMap(memberOf(db, who), (member) => use(member))),
    );
  const countRows = (table: "comments" | "activity" | "audits" | "notifications") =>
    onDb((db) => {
      const count = (list: readonly unknown[]) => list.length;
      switch (table) {
        case "comments":
          return db
            .select()
            .from(postgres.comments)
            .where(eq(postgres.comments.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "activity":
          return db
            .select()
            .from(postgres.issueActivity)
            .where(eq(postgres.issueActivity.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "audits":
          return db
            .select()
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "notifications":
          return db
            .select()
            .from(postgres.issueNotifications)
            .where(eq(postgres.issueNotifications.organisationId, fx.org))
            .pipe(Effect.map(count));
      }
    });
  return {
    fx,
    status: (who, issue, payload) =>
      withMember(who, (member) =>
        setStatusComment({ ...member, source: "mcp" }, reference(issue), payload),
      ),
    create: (who, issue, payload) =>
      withMember(who, (member) => createComment(member, reference(issue), payload)),
    change: (who, issue, commentId, change) =>
      withMember(who, (member) => changeComment(member, reference(issue), commentId, change)),
    race: (who, issue, commentId, [first, second]) =>
      Effect.all(
        [
          settle(
            withMember(who, (member) => changeComment(member, reference(issue), commentId, first)),
          ),
          settle(
            withMember(who, (member) => changeComment(member, reference(issue), commentId, second)),
          ),
        ],
        { concurrency: "unbounded" },
      ),
    get: (who, issue, commentId) =>
      withMember(who, (member) => getComment(member, reference(issue), commentId)),
    list: (who, issue, query, root) =>
      withMember(who, (member) => issueComments(member, reference(issue), query, root)),
    locate: (who, commentId) => withMember(who, (member) => locateComment(member, commentId)),
    timeline: (who, issue, query) =>
      withMember(who, (member) => issueTimeline(member, reference(issue), query)),
    insertDecision: (decisionId) =>
      onDb((db) =>
        db
          .insert(postgres.decisions)
          .values({
            id: decisionId,
            organisationId: fx.org,
            identifier: "MAIN-D1",
            projectId: fx.projects.main,
            recordedById: fx.people.admin,
            title: "Use threads",
            decidedOn: "2026-12-01",
            status: "proposed",
            decision: "Keep replies in threads.",
            madeByType: "human",
            madeByUserId: fx.people.admin,
          })
          .pipe(Effect.asVoid),
      ),
    recordActivity: (issue, kind, data) =>
      onDb((db) =>
        db
          .insert(postgres.issueActivity)
          .values({
            organisationId: fx.org,
            issueId: fx.issues[issue].id,
            actorId: fx.people.admin,
            source: "rest",
            kind,
            data,
          })
          .pipe(Effect.asVoid),
      ),
    scopeGuestToMain: () =>
      onDb((db) =>
        Effect.gen(function* () {
          const initiativeId = id();
          yield* db.insert(postgres.initiatives).values({
            id: initiativeId,
            name: "Main initiative",
            organisationId: fx.org,
            ownerId: fx.people.admin,
          });
          yield* db
            .update(postgres.projects)
            .set({ initiativeId })
            .where(eq(postgres.projects.id, fx.projects.main));
          yield* db.insert(postgres.initiativeMemberships).values({
            organisationId: fx.org,
            initiativeId,
            userId: fx.people.guest,
            role: "viewer",
          });
          yield* db
            .update(postgres.organisations)
            .set({ initiativeAccessMode: "scoped" })
            .where(eq(postgres.organisations.id, fx.org));
        }),
      ),
    failEditAudit: () =>
      onDb((db) =>
        Effect.gen(function* () {
          yield* db.execute(
            sql.raw(
              `CREATE OR REPLACE FUNCTION fail_comment_edit_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced audit failure'; END $$`,
            ),
          );
          yield* db.execute(
            sql.raw(
              `CREATE TRIGGER fail_comment_edit_audit BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = 'issueCommentEdited') EXECUTE FUNCTION fail_comment_edit_audit()`,
            ),
          );
        }),
      ),
    counts: () =>
      Effect.all({
        comments: countRows("comments"),
        activity: countRows("activity"),
        audits: countRows("audits"),
        notifications: countRows("notifications"),
      }),
    notices: () =>
      onDb((db) =>
        db
          .select()
          .from(postgres.issueNotifications)
          .where(eq(postgres.issueNotifications.organisationId, fx.org))
          .pipe(Effect.map((list) => list.map(({ userId, type }) => `${userId}:${type}`).sort())),
      ),
    audits: () =>
      onDb((db) =>
        db
          .select({ action: postgres.auditLogs.action, changes: postgres.auditLogs.changes })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, fx.org))
          .pipe(Effect.map(sortedAudits)),
      ),
    events: readEvents,
    state: (commentId) =>
      onDb((db) =>
        db
          .select()
          .from(postgres.comments)
          .where(eq(postgres.comments.id, commentId))
          .pipe(
            Effect.map(([row]) => ({
              version: row!.version,
              body: row!.body,
              deleted: row!.deletedAt !== null,
              editedAt: row!.editedAt,
              resolvedById: row!.resolvedById,
            })),
          ),
      ),
    lastActivity: (issue) =>
      onDb((db) =>
        db
          .select({ at: postgres.issues.lastActivityAt })
          .from(postgres.issues)
          .where(eq(postgres.issues.id, fx.issues[issue].id))
          .pipe(Effect.map(([row]) => row!.at)),
      ),
    foreignKeyViolations: () => Effect.succeed([]),
  };
}

async function withSqlite(body: Body) {
  const file = await isolatedSqliteDatabase();
  const events: string[] = [];
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(file.path);
          const other = yield* openSqlite(file.path);
          const fx = plan();
          yield* seedSqlite(db, fx);
          return yield* body(sqliteHarness(fx, db, other, events));
        }),
      ),
    );
  } finally {
    await file.drop();
  }
}

async function withPostgres(body: Body) {
  const fixture = await isolatedDatabase("issue_comments");
  const events: string[] = [];
  const listener = new Client({ connectionString: fixture.url });
  await listener.connect();
  await listener.query("LISTEN subspace_issues; LISTEN subspace_issue_test_barrier");
  listener.on("notification", (message) => {
    if (message.channel === "subspace_issues" && message.payload && isIssueChange(message.payload))
      events.push(eventOf(message.payload));
  });
  const readEvents = () =>
    Effect.promise(async () => {
      const token = crypto.randomUUID();
      const delivered = Promise.withResolvers<void>();
      const onBarrier = (message: Notification) => {
        if (message.channel === "subspace_issue_test_barrier" && message.payload === token)
          delivered.resolve();
      };
      listener.on("notification", onBarrier);
      try {
        // PostgreSQL delivers notifications in commit order. The marker follows the writes.
        await listener.query("select pg_notify('subspace_issue_test_barrier', $1)", [token]);
        await delivered.promise;
        return [...events];
      } finally {
        listener.off("notification", onBarrier);
      }
    }).pipe(Effect.timeout("2 seconds"));
  try {
    const fx = plan();
    await Effect.runPromise(
      Effect.scoped(seedPostgres(fx).pipe(Effect.provide(databaseLayer(fixture.url)))),
    );
    await Effect.runPromise(body(postgresHarness(fx, fixture.url, readEvents)));
  } finally {
    await listener.end();
    await fixture.drop();
  }
}

const engines: readonly Engine[] = [
  { name: "SQLite", skip: false, run: withSqlite },
  { name: "PostgreSQL", skip: !testDatabase, run: withPostgres },
];

test.skipIf(!testDatabase)(
  "PostgreSQL comment creation waits for the organisation lock before validating the thread",
  async () => {
    const database = await isolatedDatabase("issue_comment_lock");
    const fx = plan();
    try {
      await Effect.runPromise(seedPostgres(fx).pipe(Effect.provide(databaseLayer(database.url))));
      const h = postgresHarness(fx, database.url, () => Effect.succeed([]));
      const result = await acrossOrganisationLock(
        database.url,
        fx.org,
        () =>
          Effect.runPromise(
            Effect.flip(h.create("admin", "subject", comment("Reply", { parentCommentId: id() }))),
          ),
        async () => {},
      );
      refusal(result, 404, "Comment thread not found.");
      expect((await Effect.runPromise(h.counts())).comments).toBe(0);
    } finally {
      await database.drop();
    }
  },
);

/** Every count and record a refused change must leave as it was. */
function untouched(h: Harness) {
  return Effect.gen(function* () {
    return {
      counts: yield* h.counts(),
      notices: yield* h.notices(),
      audits: yield* h.audits(),
      events: yield* h.events(),
    };
  });
}

for (const engine of engines)
  describe.skipIf(engine.skip)(`issue comments on ${engine.name}`, () => {
    const scenario = (title: string, body: Body) => test(title, () => engine.run(body), 60000);

    scenario("serialises concurrent status writes and rejects stale versions", (h) =>
      Effect.gen(function* () {
        const [left, right] = yield* Effect.all(
          [
            h.status("captain", "subject", { body: "First" }),
            h.status("captain", "subject", { body: "Second" }, true),
          ],
          { concurrency: "unbounded" },
        );
        expect(left.id).toBe(right.id);
        expect([left.version, right.version].sort()).toEqual([1, 2]);
        const outcomes = yield* Effect.all(
          [
            settle(h.status("captain", "subject", { body: "A", version: 2 })),
            settle(h.status("captain", "subject", { body: "B", version: 2 }, true)),
          ],
          { concurrency: "unbounded" },
        );
        expect(outcomes.find((result) => result.kind === "refused")).toMatchObject({
          error: { status: 409, currentVersion: 3 },
        });
        expect(outcomes.find((result) => result.kind === "saved")).toMatchObject({
          value: { id: left.id, version: 3 },
        });
        const other = yield* h.status("crew", "subject", { body: "Other author" });
        const elsewhere = yield* h.status("captain", "elsewhere", { body: "Other issue" });
        expect(new Set([left.id, other.id, elsewhere.id]).size).toBe(3);
        expect((yield* h.list("guest", "subject", { kind: ["status"] })).items).toHaveLength(2);
      }),
    );

    scenario(
      "keeps replies, resolution and relay attribution without notifying on status writes",
      (h) =>
        Effect.gen(function* () {
          yield* h.create("guest", "subject", comment("Follow this issue"));
          const relayedCrew = { name: "Test crew", model: "local" };
          const body = `Started @[Cleo](member:${h.fx.people.mentioned})`;
          const first = yield* h.status("captain", "subject", { body, relayedCrew });
          expect(first).toMatchObject({
            kind: "status",
            version: 1,
            needsAttention: false,
            relayedCrew,
            actualAuthor: { userId: h.fx.people.captain },
            mentions: [{ userId: h.fx.people.mentioned }],
          });
          expect(yield* h.notices()).toEqual([]);
          const before = yield* untouched(h);
          expect(yield* h.status("captain", "subject", { body, version: 1, relayedCrew })).toEqual(
            first,
          );
          expect(yield* untouched(h)).toEqual(before);
          const reply = yield* h.create(
            "guest",
            "subject",
            comment("Please keep this", { parentCommentId: first.id }),
          );
          const notices = yield* h.notices();
          const resolved = yield* h.change("admin", "subject", first.id, {
            action: "resolve",
            resolved: true,
            version: 1,
          });
          expect(yield* h.notices()).toEqual(notices);
          const latest = { name: "New crew", model: "local" };
          const updated = yield* h.status("captain", "subject", {
            body: `Completed @[Alex](member:${h.fx.people.admin})`,
            version: resolved.version,
            relayedCrew: latest,
          });
          expect(updated).toMatchObject({
            id: first.id,
            version: 3,
            kind: "status",
            replyCount: 1,
            relayedCrew: latest,
            resolved: true,
            resolvedBy: { userId: h.fx.people.admin },
          });
          expect((yield* h.list("guest", "subject", {}, first.id)).items).toEqual([reply]);
          expect(yield* h.audits()).toContainEqual(
            expect.objectContaining({
              action: "issueCommentEdited",
              changes: expect.objectContaining({
                commentId: first.id,
                commentKind: "status",
                relayedCrew: latest,
              }),
            }),
          );
          const edited = yield* h.change("captain", "subject", first.id, edit(3, body));
          expect(edited).toMatchObject({ kind: "status", relayedCrew: latest });
          expect(yield* h.notices()).toEqual(notices);
          refusal(
            yield* Effect.flip(
              h.change("captain", "subject", first.id, {
                action: "edit",
                body,
                version: 4,
                needsAttention: true,
              }),
            ),
            400,
            "A status cannot request attention.",
          );
        }),
    );

    scenario("publishes progress without inbox notices and hides its activity on archive", (h) =>
      Effect.gen(function* () {
        yield* h.create("guest", "subject", comment("Follow"));
        const update = yield* h.create("captain", "subject", comment("Started"));
        const status = yield* h.status("captain", "subject", { body: "First" });
        yield* h.change(
          "captain",
          "subject",
          update.id.toUpperCase(),
          edit(1, `Running @[Crew](member:${h.fx.people.crew})`),
        );
        yield* h.status("captain", "subject", { body: "Second" });
        expect(yield* h.notices()).toEqual([]);
        expect(yield* h.events()).toEqual([
          "MAIN-1 commentCreated",
          "MAIN-1 commentCreated",
          "MAIN-1 commentCreated",
          "MAIN-1 commentEdited",
          "MAIN-1 commentEdited",
        ]);
        const progress = () =>
          h
            .timeline("guest", "subject", {})
            .pipe(
              Effect.map(({ items }) =>
                items.filter(
                  ({ data }) => data.commentKind === "update" || data.commentKind === "status",
                ),
              ),
            );
        expect(yield* progress()).toHaveLength(4);
        const referencedPeople = () =>
          h
            .timeline("guest", "subject", {})
            .pipe(Effect.map(({ references }) => references.people.map(({ userId }) => userId)));
        expect(yield* referencedPeople()).toContain(h.fx.people.crew);
        for (const root of [update, status])
          yield* h.change("admin", "subject", root.id, {
            action: "archive",
            version: 2,
            archived: true,
          });
        expect(yield* progress()).toEqual([]);
        expect(yield* referencedPeople()).not.toContain(h.fx.people.crew);
        const filtered = yield* h.timeline("guest", "subject", { kind: "comment.edited" });
        expect(filtered.items).toEqual([]);
        expect(filtered.references.people).toEqual([]);
        yield* h.create("captain", "subject", comment("Review?", { needsAttention: true }));
        expect(yield* h.notices()).toEqual([`${h.fx.people.guest}:issueCommentAdded`]);
      }),
    );

    scenario(
      "keeps resolution and deletion silent while delivering human replies to progress",
      (h) =>
        Effect.gen(function* () {
          yield* h.create("guest", "subject", comment("Follow"));
          const update = yield* h.create("captain", "subject", comment("Started"));
          const status = yield* h.status("captain", "subject", { body: "Working" });
          for (const root of [update, status]) {
            const notices = yield* h.notices();
            yield* h.change("admin", "subject", root.id, {
              action: "resolve",
              resolved: true,
              version: 1,
            });
            expect(yield* h.notices()).toEqual(notices);
            yield* h.create(
              "admin",
              "subject",
              comment("I can help", { parentCommentId: root.id }),
            );
            const afterReply = [...notices, `${h.fx.people.guest}:issueCommentAdded`];
            expect(yield* h.notices()).toEqual(afterReply);
            yield* h.change("admin", "subject", root.id, { action: "remove", version: 2 });
            expect(yield* h.notices()).toEqual(afterReply);
          }
        }),
    );

    scenario("preserves archived status threads and refuses conflicting restores", (h) =>
      Effect.gen(function* () {
        const initial = yield* h.status("captain", "subject", { body: "Initial" });
        const reply = yield* h.create(
          "guest",
          "subject",
          comment("Question", { parentCommentId: initial.id }),
        );
        const archive = { action: "archive", archived: true, version: 1 } as const;
        yield* h.change("admin", "subject", initial.id, archive);
        refusal(
          yield* Effect.flip(h.status("captain", "subject", { body: "Stale", version: 1 })),
          409,
          "There is no active status comment to update.",
        );
        const current = yield* h.status("captain", "subject", { body: "New" });
        expect(current.id).not.toBe(initial.id);
        const restore = { ...archive, archived: false, version: 2 };
        refusal(
          yield* Effect.flip(h.change("admin", "subject", initial.id, restore)),
          409,
          "Archive the current status before restoring this thread.",
        );
        expect(
          (yield* h.list("guest", "subject", { archived: true, kind: ["status"], from: "agents" }))
            .items,
        ).toMatchObject([{ id: initial.id, body: "Initial", replyCount: 1 }]);
        expect(
          (yield* h.timeline("guest", "subject", {})).items.some(
            ({ comment }) => comment?.id === initial.id,
          ),
        ).toBe(false);
        yield* h.change("admin", "subject", current.id, archive);
        yield* h.change("admin", "subject", initial.id, restore);
        expect((yield* h.list("guest", "subject", {}, initial.id)).items).toEqual([reply]);
        yield* h.change("admin", "subject", initial.id, { action: "remove", version: 3 });
        expect((yield* h.status("captain", "subject", { body: "Fresh" })).id).not.toBe(initial.id);
      }),
    );

    scenario(
      "checks access, media, mentions and relay permissions before committing status writes",
      (h) =>
        Effect.gen(function* () {
          const first = yield* h.status("captain", "subject", { body: "First" });
          const before = yield* untouched(h);
          for (const [issue, status] of [
            ["archived", 409],
            ["retired", 409],
            ["foreign", 404],
          ] as const)
            expect(
              yield* Effect.flip(h.status("captain", issue, { body: "Hidden" })),
            ).toMatchObject({ status });
          for (const body of [
            `@[Invalid](member:${h.fx.people.foreign})`,
            `[Other](/api/v1/issues/attachments/${h.fx.uploads.elsewhere})`,
          ])
            expect(yield* Effect.flip(h.status("captain", "subject", { body }))).toMatchObject({
              status: 400,
            });
          refusal(
            yield* Effect.flip(
              h.status("guest", "subject", {
                body: "Relay",
                relayedCrew: { name: "Relay", model: "local" },
              }),
            ),
            400,
            "Only a captain or rear admiral may relay crew work.",
          );
          expect(yield* h.get("captain", "subject", first.id)).toEqual(first);
          expect(yield* untouched(h)).toEqual(before);
        }),
    );

    scenario("classifies agent requests and pages matching roots with complete replies", (h) =>
      Effect.gen(function* () {
        const person = yield* h.create("guest", "subject", comment("Discussion"));
        const update = yield* h.create("captain", "subject", comment("Progress"));
        const status = yield* h.status("captain", "subject", { body: "Current" });
        expect(update).toMatchObject({ kind: "update", needsAttention: false });
        expect(person).toMatchObject({ kind: "comment", needsAttention: false });
        const reply = yield* h.create(
          "guest",
          "subject",
          comment("Reply", { parentCommentId: update.id }),
        );
        expect(
          yield* h.create(
            "captain",
            "subject",
            comment("To a person", { parentCommentId: person.id }),
          ),
        ).toMatchObject({ kind: "comment" });
        const mention = yield* h.create(
          "captain",
          "subject",
          comment(`@[Cleo](member:${h.fx.people.mentioned})`),
        );
        expect(mention.kind).toBe("comment");
        const request = yield* h.create(
          "captain",
          "subject",
          comment("Review?", { needsAttention: true }),
        );
        expect(request).toMatchObject({ kind: "comment", needsAttention: true });
        expect((yield* h.list("guest", "subject", { from: "people" })).items).toMatchObject([
          { id: person.id },
        ]);
        const agent = { from: "agents", kind: ["status", "update"], limit: 1 } as const;
        const first = yield* h.list("guest", "subject", agent);
        const cursor = first.nextCursor!;
        expect(cursor).not.toBeNull();
        const second = yield* h.list("guest", "subject", {
          ...agent,
          kind: ["update", "status", "update"],
          cursor,
        });
        expect(second.nextCursor).toBeNull();
        const roots = [...first.items, ...second.items];
        expect(new Set(roots.map((item) => item.id))).toEqual(new Set([update.id, status.id]));
        expect(roots.find((item) => item.id === update.id)?.replyCount).toBe(1);
        expect((yield* h.list("guest", "subject", {}, update.id)).items).toEqual([reply]);
        for (const filters of [
          { from: "people" },
          { kind: ["update"] },
          { archived: true },
        ] as const)
          refusal(
            yield* Effect.flip(h.list("guest", "subject", { ...agent, ...filters, cursor })),
            400,
            "The cursor is invalid for these filters.",
          );
        expect(
          yield* h.change("captain", "subject", request.id, {
            action: "edit",
            version: 1,
            body: request.body,
            needsAttention: false,
          }),
        ).toMatchObject({ version: 2, kind: "update", needsAttention: false });
        expect(
          yield* h.change("captain", "subject", mention.id, edit(1, "No mention")),
        ).toMatchObject({ kind: "update" });
      }),
    );

    scenario("imports without subscribing, notifying or displacing the latest work", (h) =>
      Effect.gen(function* () {
        const input = comment(`@[Cleo](member:${h.fx.people.mentioned})`, {
          isImport: true,
          provenance: { sourceSystem: "Archive", originalAuthorDisplayName: "Historical author" },
        });
        const before = yield* untouched(h);
        expect(yield* Effect.flip(h.create("captain", "subject", input))).toMatchObject({
          status: 403,
        });
        expect(yield* untouched(h)).toEqual(before);
        yield* h.create("guest", "subject", comment("Following"));
        const latest = yield* h.lastActivity("subject");
        const imported = yield* h.create("admin", "subject", input);
        expect(imported).toMatchObject({
          actualAuthor: { userId: h.fx.people.admin },
          provenance: input.provenance,
        });
        expect(yield* h.lastActivity("subject")).toEqual(latest);
        expect(yield* h.notices()).toEqual([]);
        expect(yield* h.audits()).toContainEqual(
          expect.objectContaining({
            action: "issueCommentAdded",
            changes: expect.objectContaining({ imported: true, commentId: imported.id }),
          }),
        );
        yield* h.create("guest", "subject", comment("New work"));
        expect(yield* h.notices()).toEqual([]);
      }),
    );

    scenario("creates a root comment, its mention, audit, notice and event", (h) =>
      Effect.gen(function* () {
        const before = yield* h.counts();
        const started = Date.now();
        const root = yield* h.create(
          "admin",
          "subject",
          comment(`  Review @[Cleo](member:${h.fx.people.mentioned})  `),
        );
        expect(root).toMatchObject({
          body: `Review @[Cleo](member:${h.fx.people.mentioned})`,
          version: 1,
          parentCommentId: null,
          replyCount: 0,
          hasReplies: false,
          actualAuthor: { userId: h.fx.people.admin },
          mentions: [{ userId: h.fx.people.mentioned, status: "canRead" }],
          media: [],
          relayedCrew: null,
          resolved: false,
          editedAt: null,
          deletedAt: null,
        });
        const after = yield* h.counts();
        expect(after.comments).toBe(before.comments + 1);
        expect(after.activity).toBe(before.activity + 1);
        expect(after.audits).toBe(before.audits + 1);
        expect((yield* h.lastActivity("subject")).getTime()).toBeGreaterThanOrEqual(started);
        expect(yield* h.notices()).toEqual([`${h.fx.people.mentioned}:mentioned`]);
        expect(yield* h.events()).toEqual(["MAIN-1 commentCreated"]);
        const audit = (yield* h.audits()).find(({ action }) => action === "issueCommentAdded");
        expect(audit?.changes).toMatchObject({
          commentId: root.id,
          mentionUserIds: [h.fx.people.mentioned],
        });
      }),
    );

    scenario("replies under a root, which counts them", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Root"));
        const reply = yield* h.create(
          "captain",
          "subject",
          comment("Reply", { parentCommentId: root.id }),
        );
        expect(reply).toMatchObject({
          parentCommentId: root.id,
          replyCount: 0,
          actualAuthor: { userId: h.fx.people.captain },
        });
        expect(yield* h.get("guest", "subject", root.id)).toMatchObject({
          replyCount: 1,
          hasReplies: true,
        });
      }),
    );

    scenario("refuses a reply to a reply and writes nothing", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Root"));
        const reply = yield* h.create(
          "admin",
          "subject",
          comment("Reply", { parentCommentId: root.id }),
        );
        const before = yield* untouched(h);
        const refused = yield* Effect.flip(
          h.create("admin", "subject", comment("Nested", { parentCommentId: reply.id })),
        );
        refusal(refused, 404, "Comment thread not found.");
        expect(yield* untouched(h)).toEqual(before);
      }),
    );

    scenario("refuses archived, foreign and mis-scoped threads and writes nothing", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Root"));
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(h.create("admin", "archived", comment("Late"))),
          409,
          "Unarchive the issue and project before commenting.",
        );
        refusal(
          yield* Effect.flip(h.create("admin", "retired", comment("Late"))),
          409,
          "Unarchive the issue and project before commenting.",
        );
        refusal(
          yield* Effect.flip(h.create("admin", "foreign", comment("Hi"))),
          404,
          "Issue not found.",
        );
        refusal(
          yield* Effect.flip(h.create("foreign", "subject", comment("Hi"))),
          404,
          "Issue not found.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", "elsewhere", comment("Cross", { parentCommentId: root.id })),
          ),
          404,
          "Comment thread not found.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", "subject", comment("Orphan", { parentCommentId: id() })),
          ),
          404,
          "Comment thread not found.",
        );
        expect(yield* untouched(h)).toEqual(before);
      }),
    );

    scenario("lets only captains and rear admirals relay crew work", (h) =>
      Effect.gen(function* () {
        const relay = { name: "Relay crew", model: "example-model" };
        refusal(
          yield* Effect.flip(
            h.create("admin", "subject", comment("Relay", { relayedCrew: relay })),
          ),
          400,
          "Only a captain or rear admiral may relay crew work.",
        );
        refusal(
          yield* Effect.flip(h.create("crew", "subject", comment("Relay", { relayedCrew: relay }))),
          400,
          "Only a captain or rear admiral may relay crew work.",
        );
        expect(
          yield* h.create("captain", "subject", comment("Relayed", { relayedCrew: relay })),
        ).toMatchObject({ relayedCrew: relay });
      }),
    );

    scenario("refuses unready, foreign and inactive references and rolls back what it wrote", (h) =>
      Effect.gen(function* () {
        const before = yield* untouched(h);
        const pending = yield* settle(
          h.create(
            "admin",
            "subject",
            comment(`[Pending](/api/v1/issues/attachments/${h.fx.uploads.pending})`),
          ),
        );
        expect(pending).toMatchObject({ kind: "refused", error: { status: 400 } });
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              "subject",
              comment(
                `@[Cleo](member:${h.fx.people.mentioned}) [Pending](/api/v1/issues/attachments/${h.fx.uploads.pending})`,
              ),
            ),
          ),
          400,
          "A referenced file does not belong to this issue or is unavailable.",
        );
        refusal(
          yield* Effect.flip(
            h.create(
              "admin",
              "subject",
              comment(`[Elsewhere](/api/v1/issues/attachments/${h.fx.uploads.elsewhere})`),
            ),
          ),
          400,
          "A referenced file does not belong to this issue or is unavailable.",
        );
        refusal(
          yield* Effect.flip(
            h.create("admin", "subject", comment(`@[Ian](member:${h.fx.people.inactive})`)),
          ),
          400,
          "Mention existing active members of this organisation.",
        );
        expect(yield* untouched(h)).toEqual(before);
      }),
    );

    scenario("accepts existing root cursors for active and archived threads", (h) =>
      Effect.gen(function* () {
        const scope = { org: h.fx.org, issue: h.fx.issues.subject.id, root: undefined };
        const roots = [];
        for (const body of ["One", "Two", "Three"])
          roots.push(yield* h.create("admin", "subject", comment(body)));
        for (const archived of [false, true]) {
          if (archived)
            for (const root of roots)
              yield* h.change("admin", "subject", root.id, {
                action: "archive",
                archived: true,
                version: 1,
              });
          const { items } = yield* h.list("guest", "subject", { archived });
          const first = items[0]!;
          const legacy = cursorAfter(
            { ...scope, ...(archived ? { archived: true } : {}) },
            `${first.createdAt}:${first.id}`,
          );
          expect((yield* h.list("guest", "subject", { archived, cursor: legacy })).items).toEqual(
            items.slice(1),
          );
          refusal(
            yield* Effect.flip(h.list("guest", "subject", { archived: !archived, cursor: legacy })),
            400,
            "The cursor is invalid for these filters.",
          );
        }
      }),
    );

    scenario("pages threads, with cursors bound to their filters", (h) =>
      Effect.gen(function* () {
        const roots = [];
        for (const number of [1, 2, 3, 4, 5])
          roots.push(yield* h.create("admin", "subject", comment(`Thread ${number}`)));
        const first = yield* h.list("guest", "subject", { limit: 2 });
        expect(first.items).toHaveLength(2);
        expect(first.nextCursor).not.toBeNull();
        const second = yield* h.list("guest", "subject", { limit: 2, cursor: first.nextCursor! });
        expect(second.items).toHaveLength(2);
        const third = yield* h.list("guest", "subject", { limit: 2, cursor: second.nextCursor! });
        expect(third.items).toHaveLength(1);
        expect(third.nextCursor).toBeNull();
        const scope = { org: h.fx.org, issue: h.fx.issues.subject.id };
        for (const key of ["", "not-a-date", `0000-01-01T00:00:00.000Z:${id()}`])
          refusal(
            yield* Effect.flip(h.list("guest", "subject", { cursor: cursorAfter(scope, key) })),
            400,
            "The cursor is invalid for these filters.",
          );
        const seen = [...first.items, ...second.items, ...third.items].map(({ id }) => id);
        expect(new Set(seen)).toEqual(new Set(roots.map(({ id }) => id)));
        expect(new Set(seen).size).toBe(5);

        const reply = yield* h.create(
          "admin",
          "subject",
          comment("Reply", { parentCommentId: roots[0]!.id }),
        );
        expect(reply.parentCommentId).toBe(roots[0]!.id);
        refusal(
          yield* Effect.flip(
            h.list("guest", "subject", { limit: 2, cursor: first.nextCursor! }, roots[0]!.id),
          ),
          400,
          "The cursor is invalid for these filters.",
        );
        refusal(
          yield* Effect.flip(h.list("guest", "subject", { cursor: "not a cursor!" })),
          400,
          "The cursor is invalid for these filters.",
        );
        refusal(
          yield* Effect.flip(h.list("guest", "subject", {}, id())),
          404,
          "Comment thread not found.",
        );
        refusal(
          yield* Effect.flip(h.list("guest", "subject", {}, reply.id)),
          404,
          "Comment thread not found.",
        );
      }),
    );

    scenario("pages replies both ways and rejects cursors from another thread", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Root"));
        const other = yield* h.create("admin", "subject", comment("Other root"));
        const replies = [];
        for (const number of [1, 2, 3, 4, 5])
          replies.push(
            yield* h.create(
              "guest",
              "subject",
              comment(`Reply ${number}`, { parentCommentId: root.id }),
            ),
          );
        yield* h.create("guest", "subject", comment("Other reply", { parentCommentId: other.id }));
        const forward = yield* h.list("guest", "subject", { limit: 2 }, root.id);
        expect(forward.items).toHaveLength(2);
        const next = yield* h.list(
          "guest",
          "subject",
          { limit: 2, cursor: forward.nextCursor! },
          root.id,
        );
        const last = yield* h.list(
          "guest",
          "subject",
          { limit: 2, cursor: next.nextCursor! },
          root.id,
        );
        expect(last.items).toHaveLength(1);
        expect(last.nextCursor).toBeNull();
        const order = [...forward.items, ...next.items, ...last.items].map(({ id }) => id);
        expect(order).toEqual(expect.arrayContaining(replies.map(({ id }) => id)));
        expect(order).toHaveLength(5);

        const back = yield* h.list(
          "guest",
          "subject",
          { limit: 2, cursor: `before:${order[3]!}` },
          root.id,
        );
        expect(back.items.map(({ id }) => id)).toEqual([order[1]!, order[2]!]);
        expect(back.nextCursor).toBe(`before:${order[1]!}`);
        const oldest = yield* h.list(
          "guest",
          "subject",
          { limit: 2, cursor: back.nextCursor! },
          root.id,
        );
        expect(oldest.items.map(({ id }) => id)).toEqual([order[0]!]);
        expect(oldest.nextCursor).toBeNull();

        refusal(
          yield* Effect.flip(
            h.list("guest", "subject", { limit: 2, cursor: forward.nextCursor! }, other.id),
          ),
          400,
          "The cursor is invalid for these filters.",
        );
        refusal(
          yield* Effect.flip(h.list("guest", "subject", { cursor: `before:${id()}` }, root.id)),
          400,
          "The reply cursor is invalid for this thread.",
        );
      }),
    );

    scenario("edits by the author, returns the new version and notifies only new mentions", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Hello"));
        const requestedId = root.id.toUpperCase();
        const edited = yield* h.change(
          "admin",
          "subject",
          requestedId,
          edit(
            1,
            `Hello @[Cleo](member:${h.fx.people.mentioned}) see [notes](/api/v1/issues/attachments/${h.fx.uploads.file})`,
          ),
        );
        expect(edited).toMatchObject({
          version: 2,
          mentions: [{ userId: h.fx.people.mentioned, status: "canRead" }],
          media: [
            {
              mediaId: h.fx.uploads.file,
              kind: "file",
              url: `/api/v1/issues/attachments/${h.fx.uploads.file}`,
            },
          ],
        });
        expect(edited.editedAt).not.toBeNull();
        expect(yield* h.notices()).toEqual([`${h.fx.people.mentioned}:mentioned`]);
        expect(yield* h.events()).toEqual(["MAIN-1 commentCreated", "MAIN-1 commentEdited"]);
        const trail = (yield* h.audits()).filter(({ action }) => action === "issueCommentEdited");
        expect(trail).toHaveLength(1);
        expect(trail[0]!.changes).toMatchObject({
          commentId: requestedId,
          mentionUserIds: [h.fx.people.mentioned],
        });

        const before = yield* untouched(h);
        expect(
          yield* h.change(
            "admin",
            "subject",
            root.id,
            edit(
              2,
              `Hello @[Cleo](member:${h.fx.people.mentioned}) see [notes](/api/v1/issues/attachments/${h.fx.uploads.file})`,
            ),
          ),
        ).toMatchObject({ version: 2 });
        expect(yield* untouched(h)).toEqual(before);

        const again = yield* h.change(
          "admin",
          "subject",
          root.id,
          edit(2, `Again @[Cleo](member:${h.fx.people.mentioned})`),
        );
        expect(again.version).toBe(3);
        const latest = (yield* h.audits()).filter(({ action }) => action === "issueCommentEdited");
        expect(latest).toHaveLength(2);
        expect(latest.map(({ changes }) => changes.mentionUserIds)).toEqual(
          expect.arrayContaining([[h.fx.people.mentioned], []]),
        );
      }),
    );

    scenario("refuses other people's edits, agent removals and changes to removed comments", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Keep it"));
        refusal(
          yield* Effect.flip(h.change("captain", "subject", root.id, edit(1, "Mine now"))),
          403,
          "You cannot change this comment.",
        );
        refusal(
          yield* Effect.flip(
            h.change("crew", "subject", root.id, { action: "remove", version: 1 }),
          ),
          403,
          "You cannot change this comment.",
        );
        refusal(
          yield* Effect.flip(h.change("foreign", "subject", root.id, edit(1, "Wrong org"))),
          404,
          "Issue not found.",
        );
        const removed = yield* h.change("admin", "subject", root.id, {
          action: "remove",
          version: 1,
        });
        expect(removed).toMatchObject({ body: "", version: 2, mentions: [], media: [] });
        expect(removed.deletedAt).not.toBeNull();
        const before = yield* untouched(h);
        expect(
          yield* h.change("admin", "subject", root.id, { action: "remove", version: 2 }),
        ).toMatchObject({
          version: 2,
        });
        expect(yield* untouched(h)).toEqual(before);
        refusal(
          yield* Effect.flip(h.change("admin", "subject", root.id, edit(2, "Back"))),
          409,
          "The comment has been deleted.",
        );
      }),
    );

    scenario("resolves root threads only and leaves an unchanged resolution alone", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Question"));
        const reply = yield* h.create(
          "guest",
          "subject",
          comment("Answer", { parentCommentId: root.id }),
        );
        refusal(
          yield* Effect.flip(
            h.change("admin", "subject", reply.id, {
              action: "resolve",
              resolved: true,
              version: 1,
            }),
          ),
          400,
          "Resolution applies to root threads.",
        );
        const resolved = yield* h.change("captain", "subject", root.id, {
          action: "resolve",
          resolved: true,
          version: 1,
        });
        expect(resolved).toMatchObject({
          version: 2,
          resolved: true,
          resolvedBy: { userId: h.fx.people.captain },
        });
        expect(resolved.resolvedAt).not.toBeNull();
        expect(yield* h.audits()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ action: "issueCommentResolutionChanged" }),
          ]),
        );
        const before = yield* untouched(h);
        expect(
          yield* h.change("admin", "subject", root.id, {
            action: "resolve",
            resolved: true,
            version: 2,
          }),
        ).toMatchObject({ version: 2, resolved: true });
        expect(yield* untouched(h)).toEqual(before);
        expect(
          yield* h.change("admin", "subject", root.id, {
            action: "resolve",
            resolved: false,
            version: 2,
          }),
        ).toMatchObject({ version: 3, resolved: false, resolvedBy: null, resolvedAt: null });
      }),
    );

    scenario("archives and restores a discussion without losing its replies", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Repeated notifications"));
        const reply = yield* h.create(
          "guest",
          "subject",
          comment("One receipt", { parentCommentId: root.id }),
        );
        const visible = yield* h.create("admin", "subject", comment("Delivery update"));
        const archive = { action: "archive", archived: true, version: 1 } as const;

        refusal(
          yield* Effect.flip(h.change("captain", "subject", root.id, archive)),
          403,
          "Only a person may archive or restore a thread.",
        );
        refusal(
          yield* Effect.flip(h.change("admin", "subject", reply.id, archive)),
          400,
          "Archiving applies to root threads.",
        );

        const saved = yield* h.change("admin", "subject", root.id, archive);
        expect(saved.archivedAt).not.toBeNull();
        expect(saved).toMatchObject({ version: 2, replyCount: 1, body: root.body });
        expect((yield* h.list("admin", "subject", {})).items.map(({ id }) => id)).toEqual([
          visible.id,
        ]);
        expect(
          (yield* h.list("admin", "subject", { archived: true })).items.map(({ id }) => id),
        ).toEqual([root.id]);
        expect((yield* h.list("admin", "subject", {}, root.id)).items).toMatchObject([
          { id: reply.id, body: reply.body, archivedAt: saved.archivedAt },
        ]);
        expect((yield* h.locate("admin", reply.id)).root.archivedAt).toBe(saved.archivedAt);
        const activity = yield* h.timeline("admin", "subject", {});
        expect(activity.items.some(({ kind }) => kind === "comment.archived")).toBe(true);
        expect(
          activity.items.some(
            ({ data, kind }) => kind === "comment.created" && data.commentId === reply.id,
          ),
        ).toBe(false);

        refusal(
          yield* Effect.flip(
            h.create("guest", "subject", comment("Another receipt", { parentCommentId: root.id })),
          ),
          409,
          "Restore this thread before replying.",
        );
        refusal(
          yield* Effect.flip(h.change("guest", "subject", reply.id, edit(1, "Changed"))),
          409,
          "Restore this thread before changing it.",
        );
        expect(
          yield* h.change("admin", "subject", root.id, { ...archive, archived: false, version: 2 }),
        ).toMatchObject({ id: root.id, archivedAt: null, version: 3 });
        expect((yield* h.list("admin", "subject", {}, root.id)).items).toEqual([
          expect.objectContaining({ id: reply.id, body: reply.body, archivedAt: null }),
        ]);
      }),
    );

    scenario("refuses a stale version and lets one of two racing changes commit", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Start"));
        yield* h.change("admin", "subject", root.id, edit(1, "First"));
        const stale = yield* Effect.flip(h.change("admin", "subject", root.id, edit(1, "Stale")));
        refusal(stale, 409, "The comment version is stale.");
        expect(stale).toMatchObject({ currentVersion: 2 });
        expect(yield* h.state(root.id)).toMatchObject({ version: 2, body: "First" });

        const outcomes = yield* h.race("admin", "subject", root.id, [
          edit(2, "Racer A"),
          edit(2, "Racer B"),
        ]);
        const winners = outcomes.flatMap((outcome) =>
          outcome.kind === "saved" ? [outcome.value] : [],
        );
        const losers = outcomes.flatMap((outcome) =>
          outcome.kind === "refused" ? [outcome.error] : [],
        );
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]).toMatchObject({
          status: 409,
          detail: "The comment version is stale.",
          currentVersion: 3,
        });
        expect(yield* h.state(root.id)).toMatchObject({ version: 3 });
      }),
    );

    scenario("locates a root or reply with a bounded window, then pages on from it", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Long thread"));
        for (let number = 1; number <= 30; number++)
          yield* h.create(
            "guest",
            "subject",
            comment(`Reply ${number}`, { parentCommentId: root.id }),
          );
        const listed = yield* h.list("guest", "subject", { limit: 50 }, root.id);
        const order = listed.items.map(({ id }) => id);
        expect(order).toHaveLength(30);
        for (let number = 0; number < 40; number++) {
          const unrelated = yield* h.create("admin", "subject", comment(`Unrelated ${number}`));
          yield* h.create(
            "guest",
            "subject",
            comment("Other reply", { parentCommentId: unrelated.id }),
          );
        }

        const reply = yield* h.locate("guest", order[15]!);
        expect(reply).toMatchObject({
          issueId: h.fx.issues.subject.id,
          requestedCommentId: order[15],
          root: { id: root.id, replyCount: 30 },
        });
        expect(reply.replies.map(({ id }) => id)).toEqual(order.slice(5, 25));
        expect(reply.root).toMatchObject({
          body: "Long thread",
          actualAuthor: { userId: h.fx.people.admin },
        });
        expect(reply.replies).toEqual(listed.items.slice(5, 25));
        expect(reply.beforeCursor).toBe(`before:${order[5]}`);
        expect(reply.afterCursor).not.toBeNull();
        const rest = yield* h.list(
          "guest",
          "subject",
          { limit: 50, cursor: reply.afterCursor! },
          root.id,
        );
        expect(rest.items.map(({ id }) => id)).toEqual(order.slice(25));

        const top = yield* h.locate("guest", root.id);
        expect(top).toMatchObject({ requestedCommentId: root.id, beforeCursor: null });
        expect(top.replies.map(({ id }) => id)).toEqual(order.slice(0, 20));
        expect(top.afterCursor).not.toBeNull();

        refusal(yield* Effect.flip(h.locate("guest", id())), 404, "Comment not found.");
        const foreign = yield* h.create("foreign", "foreign", comment("Foreign thread"));
        refusal(yield* Effect.flip(h.locate("guest", foreign.id)), 404, "Comment not found.");
        refusal(yield* Effect.flip(h.locate("foreign", root.id)), 404, "Comment not found.");
        refusal(yield* Effect.flip(h.get("foreign", "subject", root.id)), 404, "Issue not found.");
        const removedReply = yield* h.change("guest", "subject", order[15]!, {
          action: "remove",
          version: 1,
        });
        const removedRoot = yield* h.change("admin", "subject", root.id, {
          action: "remove",
          version: 1,
        });
        const tombstone = yield* h.locate("guest", removedReply.id);
        expect(tombstone.replies.map(({ id }) => id)).toEqual(order.slice(5, 25));
        expect(tombstone.beforeCursor).toBe(reply.beforeCursor);
        expect(tombstone.afterCursor).toBe(reply.afterCursor);
        expect(removedReply.deletedAt).not.toBeNull();
        expect(removedRoot.deletedAt).not.toBeNull();
        expect(tombstone.root).toMatchObject({
          id: root.id,
          deletedAt: removedRoot.deletedAt,
          replyCount: 30,
        });
        expect(tombstone.replies.find(({ id }) => id === removedReply.id)).toMatchObject({
          deletedAt: removedReply.deletedAt,
        });
      }),
    );

    scenario("lists the timeline with comment payloads and decision references", (h) =>
      Effect.gen(function* () {
        const decision = h.fx.decision;
        yield* h.insertDecision(decision);
        const root = yield* h.create("admin", "subject", comment("Timeline root"));
        const reply = yield* h.create(
          "guest",
          "subject",
          comment("Timeline reply", { parentCommentId: root.id }),
        );
        yield* h.change("admin", "subject", root.id, edit(1, "Timeline root, edited"));
        yield* h.change("guest", "subject", reply.id, { action: "remove", version: 1 });
        yield* h.recordActivity("subject", "decision.logged", { decisionId: decision });
        yield* h.recordActivity("subject", "decision.logged", { decisionId: id() });

        const all = yield* h.timeline("guest", "subject", { limit: 50 });
        expect(all.references.decisions).toEqual([
          { id: decision, identifier: "MAIN-D1", title: "Use threads", status: "proposed" },
        ]);
        expect(all.references.issues).toEqual([]);
        expect(all.references.projects).toEqual([]);
        expect(all.references.people.map(({ userId }) => userId).sort()).toEqual(
          [h.fx.people.admin, h.fx.people.guest].sort(),
        );
        expect(all.references.labels).toEqual([]);
        const kinds = all.items.map(({ kind }) => kind).sort();
        expect(kinds).toEqual(
          [
            "comment.created",
            "comment.created",
            "comment.edited",
            "comment.deleted",
            "decision.logged",
            "decision.logged",
          ].sort(),
        );
        const created = all.items.find(({ comment }) => comment?.id === root.id);
        expect(created?.comment).toMatchObject({ body: "Timeline root, edited", version: 2 });
        const removed = all.items.find(({ kind }) => kind === "comment.deleted");
        expect(removed?.comment).toMatchObject({
          id: reply.id,
          body: "",
          deletedAt: expect.any(String),
        });
        expect(
          all.items.some(
            ({ kind, data }) => kind === "decision.logged" && data.decisionId === decision,
          ),
        ).toBe(true);

        const paged: string[] = [];
        let cursor: string | undefined;
        do {
          const page = yield* h.timeline("guest", "subject", { limit: 2, cursor });
          const actors = new Set(
            page.items.flatMap(({ actor }) => (actor.userId ? [actor.userId] : [])),
          );
          expect(page.references.people.map(({ userId }) => userId).sort()).toEqual(
            [...actors].sort(),
          );
          expect(page.references.decisions).toEqual(
            page.items.some(({ data }) => data.decisionId === decision)
              ? all.references.decisions
              : [],
          );
          paged.push(...page.items.map(({ id }) => id));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(paged).toEqual(all.items.map(({ id }) => id));
        expect(yield* h.foreignKeyViolations()).toEqual([]);
      }),
    );

    scenario("activity only enriches references to readable work and people", (h) =>
      Effect.gen(function* () {
        yield* h.scopeGuestToMain();
        yield* h.recordActivity("subject", "issue.created", {
          projectId: h.fx.projects.retired,
          relatedIssueIds: [h.fx.issues.retired.id],
          mentionUserIds: [h.fx.people.guest, h.fx.people.mentioned],
        });
        yield* h.recordActivity("subject", "issue.moved", {
          sourceProjectId: h.fx.projects.retired,
        });
        const admin = yield* h.timeline("admin", "subject", {});
        expect(admin.references.issues.map(({ id }) => id)).toEqual([h.fx.issues.retired.id]);
        expect(admin.references.projects.map(({ id }) => id)).toEqual([h.fx.projects.retired]);
        const guest = yield* h.timeline("guest", "subject", {});
        expect(guest.references.issues).toEqual([]);
        expect(guest.references.projects).toEqual([]);
        const move = guest.items.find(({ kind }) => kind === "issue.moved");
        expect(move?.data).not.toHaveProperty("sourceProjectId");
        const creation = guest.items.find(({ kind }) => kind === "issue.created");
        expect(creation?.data).not.toHaveProperty("projectId");
        expect(creation?.data).toMatchObject({ relatedIssueIds: [] });
        expect(guest.references.people.map(({ userId }) => userId).sort()).toEqual(
          [h.fx.people.admin, h.fx.people.guest].sort(),
        );
      }),
    );

    scenario("rolls back the edit, its audit, notice and event when a later write fails", (h) =>
      Effect.gen(function* () {
        const root = yield* h.create("admin", "subject", comment("Stable"));
        const before = yield* untouched(h);
        yield* h.failEditAudit();
        const outcome = yield* settle(
          h.change(
            "admin",
            "subject",
            root.id,
            edit(1, `Changed @[Cleo](member:${h.fx.people.mentioned})`),
          ),
        );
        expect(outcome.kind).toBe("refused");
        expect(yield* h.state(root.id)).toMatchObject({ version: 1, body: "Stable" });
        expect(yield* untouched(h)).toEqual(before);
      }),
    );
  });
