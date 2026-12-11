import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { Database as PostgresDatabase, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { problem, problemTypes, typedProblem } from "../src/problems";
import * as postgres from "../src/schema";
import type { DecisionDto } from "../src/stores/decision-reads/contract";
import { decisionNotFound } from "../src/stores/decision-reads/contract";
import { decisionWritesPostgres } from "../src/stores/decision-writes/postgres";
import { createDecisionWith, type NewDecisionInput } from "../src/stores/decision-writes/creation";
import { createDecisionSqlite } from "../src/stores/decision-writes/sqlite";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import type {
  SlackActor,
  SlackAnswer,
  SlackDecisionStore,
  SlackRelay,
} from "../src/stores/slack-decision-relay/contract";
import {
  answerSlackQuestion,
  readSlackQuestion,
  secretDigest,
} from "../src/stores/slack-decision-relay/policy";
import { slackDecisionStorePostgres } from "../src/stores/slack-decision-relay/postgres";
import { slackDecisionStoreSqlite } from "../src/stores/slack-decision-relay/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One set of relay scenarios, run against a migrated SQLite file and a migrated PostgreSQL database
// with the same fixture. Credentials and Slack identifiers are synthetic.

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xe00000 + n).toString(16).padStart(12, "0")}`;
const at = new Date(Date.UTC(2026, 11, 1, 9, 0, 0));

const ids = {
  org: id(1),
  foreignOrg: id(2),
  owner: id(10),
  ada: id(11),
  former: id(12),
  foreignAdmin: id(13),
  captain: id(20),
  rival: id(21),
  alpha: id(40),
  nav: id(50),
  old: id(51),
  foreignProject: id(52),
  navState: id(60),
  oldState: id(61),
  foreignState: id(62),
};

const secret = "synthetic-slack-relay-credential-for-store-tests";
const actor: SlackActor = { team: "TTEST", bot: "UBOT", user: "UREVIEWER" };
const relay: SlackRelay = {
  organisationId: ids.org,
  workspace: "TTEST",
  people: { UREVIEWER: ids.ada, UFORMER: ids.former, UAGENT: ids.captain },
  captains: { UBOT: ids.captain, UOTHER: ids.rival },
  roleSource: "provisioned",
  secretHash: secretDigest(secret),
};
const answer = (patch: Partial<SlackAnswer> = {}): SlackAnswer => ({
  ...actor,
  channel: "CTEST",
  message: "123.456789",
  status: "accepted",
  selectedOptionId: "all",
  version: 1,
  ...patch,
});

const organisationRows = [
  { id: ids.org, provider: "dev" as const, externalId: "slack-decision-relay-store" },
  { id: ids.foreignOrg, provider: "dev" as const, externalId: "slack-decision-relay-foreign" },
];
const fleetRows = [{ id: ids.alpha, organisationId: ids.org, slug: "alpha", name: "Alpha" }];
const agent = (userId: string, displayName: string) => ({
  id: userId,
  organisationId: ids.org,
  subject: `${displayName.toLowerCase()}@example.com`,
  ...agentNameValues({ name: displayName }),
  agentRank: "captain" as const,
  agentFleet: "alpha",
  agentFleetId: ids.alpha,
  agentModel: "example-model",
  agentIrcNick: displayName,
  username: displayName,
  registeredById: ids.owner,
});
const userRows = [
  {
    id: ids.owner,
    organisationId: ids.org,
    subject: "owner@example.com",
    displayName: "Owner",
    role: "admin" as const,
  },
  { id: ids.ada, organisationId: ids.org, subject: "ada@example.com", displayName: "Ada" },
  {
    id: ids.former,
    organisationId: ids.org,
    subject: "former@example.com",
    displayName: "Former",
    active: false,
  },
  agent(ids.captain, "Pioneer"),
  agent(ids.rival, "Ember"),
  {
    id: ids.foreignAdmin,
    organisationId: ids.foreignOrg,
    subject: "foreign@example.com",
    displayName: "Foreign",
    role: "admin" as const,
  },
];
const projectRows = [
  {
    id: ids.nav,
    organisationId: ids.org,
    key: "NAV",
    name: "Navigation",
    leadId: ids.owner,
    createdByUserId: ids.owner,
    defaultStateId: ids.navState,
  },
  {
    id: ids.old,
    organisationId: ids.org,
    key: "OLD",
    name: "Old board",
    leadId: ids.owner,
    createdByUserId: ids.owner,
    defaultStateId: ids.oldState,
  },
  {
    id: ids.foreignProject,
    organisationId: ids.foreignOrg,
    key: "FOR",
    name: "Foreign",
    leadId: ids.foreignAdmin,
    createdByUserId: ids.foreignAdmin,
    defaultStateId: ids.foreignState,
  },
];
const stateRows = [
  [ids.navState, ids.org, ids.nav],
  [ids.oldState, ids.org, ids.old],
  [ids.foreignState, ids.foreignOrg, ids.foreignProject],
].map(([stateId, organisationId, projectId]) => ({
  id: stateId!,
  organisationId: organisationId!,
  projectId: projectId!,
  name: "Todo",
  type: "unstarted" as const,
  position: 1,
  isDefault: true,
}));

const question = (projectId: string, title: string) => ({
  projectId,
  title,
  decidedOn: "2026-12-01",
  decision: "Choose the route.",
  chatAnswerWindowMinutes: 15,
  choices: {
    recommendedOptionId: "pilot",
    options: [
      { id: "pilot", label: "Pilot" },
      { id: "all", label: "All routes" },
    ],
  },
});
const statement = (projectId: string, title: string): NewDecisionInput => ({
  projectId,
  title,
  decidedOn: "2026-12-01",
  decision: "Keep the kiosk open late.",
});

type Decisions = {
  readonly chat: DecisionDto;
  readonly plain: DecisionDto;
  readonly rival: DecisionDto;
  readonly archived: DecisionDto;
  readonly foreign: DecisionDto;
};
type Ops = {
  readonly store: SlackDecisionStore;
  readonly create: (
    captainId: string,
    input: NewDecisionInput,
  ) => Effect.Effect<DecisionDto, unknown>;
  readonly archive: (projectId: string) => Effect.Effect<void, unknown>;
  readonly deactivate: (userId: string) => Effect.Effect<void, unknown>;
  readonly audits: () => Effect.Effect<number, unknown>;
  readonly decision: (decisionId: string) => Effect.Effect<DecisionDto, unknown>;
};
type Backend = {
  readonly decisions: Decisions;
  readonly run: <A>(use: (ops: Ops) => Effect.Effect<A, unknown>) => Promise<A>;
  readonly close: () => Promise<void>;
};

/** The effect's outcome as a value, so each refusal can be compared with the problem it raises. */
const outcome = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.match(effect, {
    onFailure: (error) => ({ refused: error }),
    onSuccess: (value) => ({ value }),
  });

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(organisationRows);
    yield* db.insert(sqlite.fleets).values(fleetRows);
    yield* db.insert(sqlite.users).values(userRows);
    yield* db.insert(sqlite.projects).values(projectRows);
    yield* db
      .insert(sqlite.states)
      .values(stateRows.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
  });
}

function seedPostgres(db: EffectPgDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(organisationRows);
    yield* db.insert(postgres.fleets).values(fleetRows);
    yield* db.insert(postgres.users).values(userRows);
    yield* db.insert(postgres.projects).values(projectRows);
    yield* db.insert(postgres.states).values(stateRows);
  });
}

function sqliteOps(db: SqliteDatabase): Ops {
  const activity = sqliteIssueActivity(db, () => Effect.void);
  const load = (userId: string) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, userId))
      .pipe(Effect.map(([row]) => row!));
  return {
    store: slackDecisionStoreSqlite(activity),
    create: (captainId, input) =>
      Effect.flatMap(load(captainId), (member) => createDecisionSqlite(activity, member, input)),
    archive: (projectId) =>
      db
        .update(sqlite.projects)
        .set({ archivedAt: at })
        .where(eq(sqlite.projects.id, projectId))
        .pipe(Effect.asVoid),
    deactivate: (userId) =>
      db
        .update(sqlite.users)
        .set({ active: false })
        .where(eq(sqlite.users.id, userId))
        .pipe(Effect.asVoid),
    audits: () =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.entityType, "Decision"))
        .pipe(Effect.map(([row]) => row!.n)),
    decision: (decisionId) =>
      Effect.flatMap(load(ids.owner), (member) =>
        slackDecisionStoreSqlite(activity).decision(member, decisionId),
      ),
  };
}

function postgresOps(db: EffectPgDatabase): Ops {
  const load = (userId: string) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, userId))
      .pipe(Effect.map(([row]) => row!));
  return {
    store: slackDecisionStorePostgres(db),
    create: (captainId, input) =>
      Effect.flatMap(load(captainId), (member) =>
        db.transaction((tx) =>
          createDecisionWith(decisionWritesPostgres(tx, member), member, input),
        ),
      ),
    archive: (projectId) =>
      db
        .update(postgres.projects)
        .set({ archivedAt: at })
        .where(eq(postgres.projects.id, projectId))
        .pipe(Effect.asVoid),
    deactivate: (userId) =>
      db
        .update(postgres.users)
        .set({ active: false })
        .where(eq(postgres.users.id, userId))
        .pipe(Effect.asVoid),
    audits: () =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(postgres.auditLogs)
        .where(eq(postgres.auditLogs.entityType, "Decision"))
        .pipe(Effect.map(([row]) => Number(row!.n))),
    decision: (decisionId) =>
      Effect.flatMap(load(ids.owner), (member) =>
        slackDecisionStorePostgres(db).decision(member, decisionId),
      ),
  };
}

/** Seeds the fixture: a chat question, a plain statement, a rival's question, an archived one and a foreign one. */
function seedDecisions(ops: Ops) {
  return Effect.gen(function* () {
    const chat = yield* ops.create(ids.captain, question(ids.nav, "Pick a route"));
    const plain = yield* ops.create(ids.captain, statement(ids.nav, "Keep the kiosk"));
    const rival = yield* ops.create(ids.rival, question(ids.nav, "Rival question"));
    const archived = yield* ops.create(ids.captain, question(ids.old, "Archived question"));
    const foreign = yield* ops.create(ids.foreignAdmin, statement(ids.foreignProject, "Foreign"));
    yield* ops.archive(ids.old);
    return { chat, plain, rival, archived, foreign };
  });
}

async function openSqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const run = <A>(use: (ops: Ops) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), (db) => use(sqliteOps(db)))));
  const seeded = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openSqlite(path), (db) =>
        seedSqlite(db).pipe(Effect.andThen(seedDecisions(sqliteOps(db)))),
      ),
    ),
  );
  return { decisions: seeded, run, close: drop };
}

async function openPostgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("slack_decision_relay");
  const layer = databaseLayer(database.url, 2);
  const run = <A>(use: (ops: Ops) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(PostgresDatabase, (db) => use(postgresOps(db))).pipe(Effect.provide(layer)),
    );
  const seeded = await Effect.runPromise(
    Effect.flatMap(PostgresDatabase, (db) =>
      seedPostgres(db).pipe(Effect.andThen(seedDecisions(postgresOps(db)))),
    ).pipe(Effect.provide(layer)),
  );
  return { decisions: seeded, run, close: () => database.drop() };
}

function scenarios(backend: () => Backend) {
  const readAs = (
    reference: string,
    who: SlackActor,
    credential: string | undefined,
    config: SlackRelay | null,
  ) =>
    backend().run((ops) =>
      outcome(readSlackQuestion(ops.store, config, credential, reference, who)),
    );
  const read = (reference: string, who: SlackActor = actor) =>
    readAs(reference, who, secret, relay);
  const answerWith = (reference: string, change: SlackAnswer, credential = secret) =>
    backend().run((ops) =>
      outcome(answerSlackQuestion(ops.store, relay, credential, reference, change)),
    );
  const statusOf = (reference: string) =>
    backend()
      .run((ops) => ops.decision(reference))
      .then(({ status, version }) => ({ status, version }));
  const refused = (
    status: 400 | 401 | 403 | 404 | 409,
    detail: string,
    currentVersion?: number,
  ) => ({ refused: problem(status, detail, currentVersion) });

  test("a disabled relay refuses every request", async () => {
    const { chat } = backend().decisions;
    expect(await readAs(chat.id, actor, secret, null)).toEqual(
      refused(404, "Slack decision relay is unavailable."),
    );
  });

  test("a missing or wrong relay credential is refused", async () => {
    const { chat } = backend().decisions;
    expect(await readAs(chat.id, actor, undefined, relay)).toEqual(
      refused(401, "Slack decision relay credential is invalid."),
    );
    expect(await readAs(chat.id, actor, "synthetic-wrong-credential", relay)).toEqual(
      refused(401, "Slack decision relay credential is invalid."),
    );
  });

  test("a Slack account outside the mapping or workspace is refused", async () => {
    const { chat } = backend().decisions;
    const cannot = refused(403, "This Slack account cannot review this proposal.");
    expect(await read(chat.id, { ...actor, team: "TOTHER" })).toEqual(cannot);
    expect(await read(chat.id, { ...actor, user: "UUNKNOWN" })).toEqual(cannot);
    expect(await read(chat.id, { ...actor, bot: "UUNMAPPED" })).toEqual(cannot);
  });

  test("an inactive or agent-ranked linked member is refused", async () => {
    const { chat } = backend().decisions;
    const unavailable = refused(403, "The linked member is unavailable.");
    expect(await read(chat.id, { ...actor, user: "UFORMER" })).toEqual(unavailable);
    expect(await read(chat.id, { ...actor, user: "UAGENT" })).toEqual(unavailable);
  });

  test("a decision that another captain recorded, or one on an archived project, is out of scope", async () => {
    const { rival, archived, foreign, chat } = backend().decisions;
    const notOwned = refused(404, "This bot does not own that chat proposal.");
    expect(await read(rival.id)).toEqual(notOwned);
    expect(await read(chat.id, { ...actor, bot: "UOTHER" })).toEqual(notOwned);
    expect(await read(archived.id)).toEqual(notOwned);
    const missing = {
      refused: typedProblem(404, problemTypes.legacyDecisionMissing, decisionNotFound),
    };
    expect(await read(foreign.id)).toEqual(missing);
    expect(await answerWith(foreign.id, answer())).toEqual(missing);
  });

  test("a decision that is not a chat question is not shown or answered", async () => {
    const { plain } = backend().decisions;
    expect(await read(plain.id)).toEqual(refused(404, "This decision is not a chat question."));
    expect(await answerWith(plain.id, answer({ version: 1 }))).toEqual(
      refused(400, "This decision does not have selectable options."),
    );
    expect(await statusOf(plain.id)).toEqual({ status: "proposed", version: 1 });
  });

  test("the relay reads the question card for the bound captain's chat question", async () => {
    const { chat } = backend().decisions;
    const card = await read(chat.id);
    expect(card).toMatchObject({
      value: {
        identifier: chat.identifier,
        title: "Pick a route",
        status: "proposed",
        selectedOptionId: null,
        version: 1,
        choices: chat.choices,
        chatExpiresAt: expect.any(String),
        canAnswer: true,
      },
    });
  });

  test("a valid answer is recorded for the bound member with the Slack message as evidence", async () => {
    const { chat } = backend().decisions;
    const before = await backend().run((ops) => ops.audits());
    const result = await answerWith(chat.id, answer());
    expect(result).toMatchObject({
      value: { status: "accepted", selectedOptionId: "all", version: 2, canAnswer: false },
    });
    expect(await backend().run((ops) => ops.decision(chat.id))).toMatchObject({
      status: "accepted",
      acceptedByUserId: ids.ada,
      chatAnswerSource: {
        kind: "slackMessage",
        reference: "https://app.slack.com/archives/CTEST/p123456789",
      },
      answerProvenance: {
        channel: "slack",
        agentModel: null,
        evidenceKind: null,
        evidenceReference: null,
        evidenceExcerpt: null,
      },
    });
    expect(await backend().run((ops) => ops.audits())).toBe(before + 1);
  });

  test("a linked member must still be active when the answer transaction begins", async () => {
    const { chat } = backend().decisions;
    const result = await backend().run((ops) =>
      outcome(
        answerSlackQuestion(
          {
            ...ops.store,
            answer: (member, decisionId, change) =>
              ops
                .deactivate(member.id)
                .pipe(Effect.orDie, Effect.andThen(ops.store.answer(member, decisionId, change))),
          },
          relay,
          secret,
          chat.id,
          answer(),
        ),
      ),
    );
    expect(result).toMatchObject({
      refused: { status: 403, detail: "This membership is inactive." },
    });
    expect(await statusOf(chat.id)).toEqual({ status: "proposed", version: 1 });
  });

  test("stale versions are refused, and an answer on the current version is accepted once", async () => {
    const { chat } = backend().decisions;
    expect(await answerWith(chat.id, answer({ version: 0 }))).toEqual(
      refused(409, "The decision version is stale.", 1),
    );
    expect(await statusOf(chat.id)).toEqual({ status: "proposed", version: 1 });
    expect(await answerWith(chat.id, answer({ version: 1 }))).toMatchObject({
      value: { status: "accepted", version: 2 },
    });
    expect(await answerWith(chat.id, answer({ version: 1 }))).toEqual(
      refused(409, "The decision version is stale.", 2),
    );
  });
}

describe("SQLite Slack decision relay", () => {
  let backend: Backend | undefined;
  beforeEach(async () => {
    backend = await openSqliteBackend();
  });
  afterEach(async () => {
    await backend?.close();
  });

  scenarios(() => backend!);
});

describe.skipIf(!testDatabase)("PostgreSQL Slack decision relay", () => {
  let backend: Backend | undefined;
  beforeEach(async () => {
    backend = await openPostgresBackend();
  }, 60_000);
  afterEach(async () => {
    await backend?.close();
  });

  scenarios(() => backend!);
});
