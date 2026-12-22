import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { and, eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import type { OrganisationRef, UsernameEdits } from "../src/stores/usernames/contract";
import {
  allocateUsernameWith,
  setUsernameWith,
  validateSetUsername,
} from "../src/stores/usernames/policy";
import { usernameEditsPostgres } from "../src/stores/usernames/postgres";
import { type NameSource, UsernameRefused } from "../src/stores/usernames/rules";
import {
  releaseUsernameSqlite,
  setUsernameSqlite,
  usernameEditsSqlite,
} from "../src/stores/usernames/sqlite";
import { releaseUsername, setUsername } from "../src/usernames";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";

// One username store, two native backends. Each scenario runs in its own organisation, in a
// migrated SQLite file and in a fresh PostgreSQL database, so both engines must give the same
// names, refusals and audit rows.

type Db = (typeof Database)["Service"];

type Organisation = { readonly id: string; readonly ref: OrganisationRef };
type Outcome<A> = { readonly value: A } | { readonly refused: string };
type PersonInput = {
  readonly subject: string;
  readonly displayName: string;
  readonly username?: string | null;
};
type AgentInput = {
  readonly subject: string;
  readonly name: string;
  readonly nick: string;
  readonly registeredBy: string;
};
type AuditRow = {
  readonly actorType: string;
  readonly actorId: string | null;
  readonly actorDisplayName: string | null;
  readonly source: string;
  readonly entityType: string;
  readonly changes: Record<string, unknown>;
};

interface Harness {
  readonly organisation: () => Promise<Organisation>;
  /** The person's user ID. */
  readonly person: (organisation: Organisation, input: PersonInput) => Promise<string>;
  /** An agent whose username is its IRC nick, with the subject, name and nick it is given. */
  readonly agent: (organisation: Organisation, input: AgentInput) => Promise<string>;
  readonly allocate: (
    organisation: Organisation,
    source: NameSource,
    reserved?: ReadonlySet<string>,
  ) => Promise<string>;
  readonly set: (
    organisation: Organisation,
    subject: string,
    name: string,
    options?: { reuseRetired?: boolean },
  ) => Promise<Outcome<string>>;
  readonly release: (
    organisation: Organisation,
    name: string,
  ) => Promise<Outcome<{ name: string; releasedFrom: string }>>;
  readonly retiredHolder: (
    organisation: Organisation,
    name: string,
    userId: string | undefined,
  ) => Promise<unknown>;
  readonly inTransaction: <A>(
    work: (edits: UsernameEdits) => Effect.Effect<A, unknown>,
  ) => Promise<A>;
  readonly usernameOf: (userId: string) => Promise<string | null>;
  readonly retiredNames: (organisation: Organisation, userId: string) => Promise<string[]>;
  readonly audits: (entityId: string, action: string) => Promise<AuditRow[]>;
  /** Makes every audit row of `action` fail until the returned function removes the failure. */
  readonly failAudits: (action: string) => Promise<() => Promise<void>>;
  readonly close: () => Promise<void>;
}

const settle = <A>(effect: Effect.Effect<A, unknown>): Promise<Outcome<A>> =>
  Effect.runPromise(Effect.result(effect)).then((result): Outcome<A> => {
    if (Result.isSuccess(result)) return { value: result.success };
    if (result.failure instanceof UsernameRefused) return { refused: result.failure.message };
    throw result.failure;
  });

/** The name a set produced, as the outcome of setting it names it. */
const namedOutcome = (outcome: Promise<Outcome<{ readonly username: string }>>) =>
  outcome.then((result): Outcome<string> =>
    "value" in result ? { value: result.value.username } : result,
  );

const agentFleet = "alpha";
const agentModel = "example-model";

const auditRow = (row: {
  readonly actorType: string;
  readonly actorId: string | null;
  readonly actorDisplayName: string | null;
  readonly source: string;
  readonly entityType: string;
  readonly changes: Record<string, unknown>;
}): AuditRow => ({
  actorType: row.actorType,
  actorId: row.actorId,
  actorDisplayName: row.actorDisplayName,
  source: row.source,
  entityType: row.entityType,
  changes: row.changes,
});

async function postgresHarness(): Promise<Harness> {
  const database = await isolatedDatabase("usernames_store");
  const layer = databaseLayer(database.url, 4);
  const withDb = <A>(use: (db: Db) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.flatMap(Database, use).pipe(Effect.provide(layer)));
  const inTransaction = <A>(work: (edits: UsernameEdits) => Effect.Effect<A, unknown>) =>
    withDb((db) => db.transaction((tx) => work(usernameEditsPostgres(tx))));
  const runSet = (
    organisation: Organisation,
    subject: string,
    name: string,
    options?: { reuseRetired?: boolean },
  ) =>
    namedOutcome(
      settle(
        Effect.flatMap(Database, (db) =>
          setUsername(db, { ...organisation.ref, subject }, name, options),
        ).pipe(Effect.provide(layer)),
      ),
    );
  return {
    organisation: async () => {
      const id = crypto.randomUUID();
      const externalOrganisation = crypto.randomUUID();
      await withDb((db) =>
        Effect.map(
          db
            .insert(postgres.organisations)
            .values({ id, provider: "entra", externalId: externalOrganisation }),
          () => undefined,
        ),
      );
      return { id, ref: { provider: "entra", externalOrganisation } };
    },
    person: (organisation, input) => {
      const id = crypto.randomUUID();
      return withDb((db) =>
        Effect.map(
          db.insert(postgres.users).values({
            id,
            organisationId: organisation.id,
            subject: input.subject,
            displayName: input.displayName,
            username: input.username ?? null,
          }),
          () => id,
        ),
      );
    },
    agent: (organisation, input) => {
      const id = crypto.randomUUID();
      return withDb((db) =>
        Effect.map(
          db.insert(postgres.users).values({
            id,
            organisationId: organisation.id,
            subject: input.subject,
            ...agentNameValues({ name: input.name }),
            agentRank: "crew",
            agentFleet,
            agentModel,
            registeredById: input.registeredBy,
            agentIrcNick: input.nick,
            username: input.nick,
          }),
          () => id,
        ),
      );
    },
    allocate: (organisation, source, reserved = new Set()) =>
      inTransaction((edits) =>
        Effect.gen(function* () {
          const id = (yield* edits.organisation(organisation.ref))!;
          yield* edits.lockOrganisation(id);
          return yield* allocateUsernameWith(edits, id, source, reserved);
        }),
      ),
    set: runSet,
    release: (organisation, name) =>
      settle(
        Effect.flatMap(Database, (db) => releaseUsername(db, organisation.ref, name)).pipe(
          Effect.provide(layer),
        ),
      ),
    retiredHolder: (organisation, name, userId) =>
      inTransaction((edits) => edits.retiredHolder(organisation.id, name, userId)),
    inTransaction,
    usernameOf: (userId) =>
      withDb((db) =>
        Effect.map(
          db
            .select({ username: postgres.users.username })
            .from(postgres.users)
            .where(eq(postgres.users.id, userId)),
          (rows) => rows[0]?.username ?? null,
        ),
      ),
    retiredNames: (organisation, userId) =>
      withDb((db) =>
        Effect.map(
          db
            .select({ name: postgres.retiredUsernames.name })
            .from(postgres.retiredUsernames)
            .where(
              and(
                eq(postgres.retiredUsernames.organisationId, organisation.id),
                eq(postgres.retiredUsernames.userId, userId),
              ),
            ),
          (rows) => rows.map((row) => row.name).sort(),
        ),
      ),
    audits: (entityId, action) =>
      withDb((db) =>
        Effect.map(
          db
            .select()
            .from(postgres.auditLogs)
            .where(
              and(eq(postgres.auditLogs.entityId, entityId), eq(postgres.auditLogs.action, action)),
            ),
          (rows) => rows.map(auditRow),
        ),
      ),
    failAudits: async (action) => {
      await database.client.query(
        "CREATE OR REPLACE FUNCTION refuse_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$",
      );
      await database.client.query(
        `CREATE TRIGGER refuse_test_audit BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = '${action}') EXECUTE FUNCTION refuse_test_audit()`,
      );
      return async () => {
        await database.client.query("DROP TRIGGER refuse_test_audit ON audit_logs");
      };
    },
    close: () => database.drop(),
  };
}

async function sqliteHarness(): Promise<Harness> {
  const { path, drop } = await isolatedSqliteDatabase();
  const withDb = <A>(use: (db: SqliteDatabase) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  const inTransaction = <A>(work: (edits: UsernameEdits) => Effect.Effect<A, unknown>) =>
    withDb((db) => db.transaction((tx) => work(usernameEditsSqlite(tx))));
  const runSet = (
    organisation: Organisation,
    subject: string,
    name: string,
    options?: { reuseRetired?: boolean },
  ) =>
    namedOutcome(
      settle(
        Effect.scoped(
          Effect.flatMap(openSqlite(path), (db) =>
            setUsernameSqlite(db, { ...organisation.ref, subject }, name, options),
          ),
        ),
      ),
    );
  return {
    organisation: async () => {
      const id = crypto.randomUUID();
      const externalOrganisation = crypto.randomUUID();
      await withDb((db) =>
        Effect.map(
          db
            .insert(sqlite.organisations)
            .values({ id, provider: "entra", externalId: externalOrganisation }),
          () => undefined,
        ),
      );
      return { id, ref: { provider: "entra", externalOrganisation } };
    },
    person: (organisation, input) => {
      const id = crypto.randomUUID();
      return withDb((db) =>
        Effect.map(
          db.insert(sqlite.users).values({
            id,
            organisationId: organisation.id,
            subject: input.subject,
            displayName: input.displayName,
            username: input.username ?? null,
          }),
          () => id,
        ),
      );
    },
    agent: (organisation, input) => {
      const id = crypto.randomUUID();
      return withDb((db) =>
        Effect.map(
          db.insert(sqlite.users).values({
            id,
            organisationId: organisation.id,
            subject: input.subject,
            ...agentNameValues({ name: input.name }),
            agentRank: "crew",
            agentFleet,
            agentModel,
            registeredById: input.registeredBy,
            agentIrcNick: input.nick,
            username: input.nick,
          }),
          () => id,
        ),
      );
    },
    allocate: (organisation, source, reserved = new Set()) =>
      inTransaction((edits) =>
        Effect.gen(function* () {
          const id = (yield* edits.organisation(organisation.ref))!;
          yield* edits.lockOrganisation(id);
          return yield* allocateUsernameWith(edits, id, source, reserved);
        }),
      ),
    set: runSet,
    release: (organisation, name) =>
      settle(
        Effect.scoped(
          Effect.flatMap(openSqlite(path), (db) =>
            releaseUsernameSqlite(db, organisation.ref, name),
          ),
        ),
      ),
    retiredHolder: (organisation, name, userId) =>
      inTransaction((edits) => edits.retiredHolder(organisation.id, name, userId)),
    inTransaction,
    usernameOf: (userId) =>
      withDb((db) =>
        Effect.map(
          db
            .select({ username: sqlite.users.username })
            .from(sqlite.users)
            .where(eq(sqlite.users.id, userId)),
          (rows) => rows[0]?.username ?? null,
        ),
      ),
    retiredNames: (organisation, userId) =>
      withDb((db) =>
        Effect.map(
          db
            .select({ name: sqlite.retiredUsernames.name })
            .from(sqlite.retiredUsernames)
            .where(
              and(
                eq(sqlite.retiredUsernames.organisationId, organisation.id),
                eq(sqlite.retiredUsernames.userId, userId),
              ),
            ),
          (rows) => rows.map((row) => row.name).sort(),
        ),
      ),
    audits: (entityId, action) =>
      withDb((db) =>
        Effect.map(
          db
            .select()
            .from(sqlite.auditLogs)
            .where(
              and(eq(sqlite.auditLogs.entityId, entityId), eq(sqlite.auditLogs.action, action)),
            ),
          (rows) => rows.map(auditRow),
        ),
      ),
    failAudits: async (action) => {
      const raw = new SqliteFile(path);
      raw.run(
        `CREATE TRIGGER refuse_test_audit BEFORE INSERT ON audit_logs WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'audit refused'); END`,
      );
      raw.close();
      return async () => {
        const drop = new SqliteFile(path);
        drop.run("DROP TRIGGER refuse_test_audit");
        drop.close();
      };
    },
    close: drop,
  };
}

const taken = { refused: "Another member or agent has that name." };
const staysRetired = {
  refused:
    "That name was issued to someone else before and stays retired. Pass --retired to give it to this member or agent.",
};
const notSettable = {
  refused: "Use a letter, then letters, digits, - or _, at most 32 characters in all.",
};
const serviceName = { refused: "That name belongs to the IRC server's services or guests." };
const unknownSubject = { refused: "No member or agent has that organisation and subject." };

function usernameStoreScenarios(label: string, open: () => Promise<Harness>) {
  describe(label, () => {
    let h: Harness;
    beforeAll(async () => {
      h = await open();
    }, 60_000);
    afterAll(async () => {
      await h?.close();
    });

    test("allocates the first free name in order, skipping reserved names and names held", async () => {
      const org = await h.organisation();
      const tamsin = { givenName: "Tamsin", familyName: "Quarrie" };
      expect(await h.allocate(org, tamsin)).toBe("tamsin");
      await h.person(org, {
        subject: "tamsin-1",
        displayName: "Tamsin Quarrie",
        username: "tamsin",
      });
      // Until a record takes the candidate, every allocation gives the same answer.
      expect(await h.allocate(org, tamsin)).toBe("tamsinq");
      expect(await h.allocate(org, tamsin)).toBe("tamsinq");
      await h.person(org, {
        subject: "tamsin-2",
        displayName: "Tamsin Quarrie",
        username: "tamsinq",
      });
      expect(await h.allocate(org, tamsin)).toBe("tamsinqu");
      expect(await h.allocate(org, { name: "Global Smith" })).toBe("globals");
      expect(await h.allocate(org, { name: "Root Beer" }, new Set(["root"]))).toBe("rootb");
      // Another organisation holds nothing here.
      const other = await h.organisation();
      expect(await h.allocate(other, tamsin)).toBe("tamsin");
    }, 30_000);

    test("an agent's name and IRC nick are taken in the shared namespace, whatever their case", async () => {
      const org = await h.organisation();
      const owner = await h.person(org, {
        subject: "owner",
        displayName: "Owner Person",
        username: "owner",
      });
      await h.agent(org, {
        subject: "bryony-agent",
        name: "Bryony-agent",
        nick: "Bryony",
        registeredBy: owner,
      });
      expect(await h.allocate(org, { givenName: "Bryony", familyName: "Lisle" })).toBe("bryonyl");
      await h.agent(org, {
        subject: "vireo-agent",
        name: "Vireo",
        nick: "vireo-one",
        registeredBy: owner,
      });
      // "vireo" is the agent's name, which an agent holds as well as its nick.
      expect(await h.allocate(org, { givenName: "Vireo", familyName: "Lark" })).toBe("vireol");
    }, 30_000);

    test("a person and an agent never take each other's name, whatever the case", async () => {
      const org = await h.organisation();
      const owner = await h.person(org, {
        subject: "owner",
        displayName: "Owner Person",
        username: "owner",
      });
      await h.agent(org, {
        subject: "tegen-agent",
        name: "Tegen",
        nick: "alpha-tegen",
        registeredBy: owner,
      });
      await h.person(org, { subject: "lowena", displayName: "Lowena Carne", username: "lowena" });
      expect(await h.set(org, "owner", "TEGEN")).toEqual(taken);
      expect(await h.set(org, "owner", "Alpha-Tegen")).toEqual(taken);
      expect(await h.set(org, "tegen-agent", "lowena")).toEqual(taken);
      // An agent's name held a person's username from before the clash: the person keeps it.
      await h.agent(org, {
        subject: "lowena-agent",
        name: "Lowena",
        nick: "alpha-lowena",
        registeredBy: owner,
      });
      expect(await h.set(org, "lowena", "Lowena")).toEqual({ value: "Lowena" });
    }, 30_000);

    test("a name a record gives up is retired to it, and only that record may take it back", async () => {
      const org = await h.organisation();
      const kerra = await h.person(org, {
        subject: "kerra",
        displayName: "Kerra Jago",
        username: "kerra",
      });
      const other = await h.person(org, { subject: "other", displayName: "Other Person" });
      expect(await h.set(org, "kerra", "Root")).toEqual({ value: "Root" });
      expect(await h.usernameOf(kerra)).toBe("Root");
      expect(await h.retiredNames(org, kerra)).toEqual(["kerra"]);
      expect(await h.retiredHolder(org, "kerra", other)).toEqual({
        displayName: "Kerra Jago",
        agentRank: null,
        active: true,
        fleet: null,
      });
      expect(await h.retiredHolder(org, "kerra", kerra)).toBeUndefined();
      expect(await h.set(org, "other", "kerra")).toEqual(staysRetired);
      expect(await h.allocate(org, { givenName: "Kerra", familyName: "Polkinghorne" })).toBe(
        "kerrap",
      );
      expect(await h.set(org, "kerra", "kerra")).toEqual({ value: "kerra" });
      expect(await h.retiredNames(org, kerra)).toEqual(["kerra", "root"]);
    }, 30_000);

    test("an agent's nick change retires its old nick, which the agent may take back", async () => {
      const org = await h.organisation();
      const owner = await h.person(org, {
        subject: "owner",
        displayName: "Owner Person",
        username: "owner",
      });
      const pellam = await h.agent(org, {
        subject: "pellam-agent",
        name: "Pellam-agent",
        nick: "Pellam",
        registeredBy: owner,
      });
      expect(await h.set(org, "pellam-agent", "Pellam-two")).toEqual({ value: "Pellam-two" });
      expect(await h.retiredNames(org, pellam)).toEqual(["pellam"]);
      expect(await h.allocate(org, { givenName: "Pellam", familyName: "Rook" })).toBe("pellamr");
      expect(await h.set(org, "owner", "pellam")).toEqual(staysRetired);
      expect(await h.set(org, "pellam-agent", "PELLAM")).toEqual({ value: "PELLAM" });
      expect(await h.usernameOf(pellam)).toBe("PELLAM");
      expect(await h.retiredNames(org, pellam)).toEqual(["pellam", "pellam-two"]);
    }, 30_000);

    test("setting a record's own name in another case changes only its case and retires nothing", async () => {
      const org = await h.organisation();
      const kerra = await h.person(org, {
        subject: "kerra",
        displayName: "Kerra Jago",
        username: "kerra",
      });
      expect(await h.set(org, "kerra", "KERRA")).toEqual({ value: "KERRA" });
      expect(await h.usernameOf(kerra)).toBe("KERRA");
      expect(await h.retiredNames(org, kerra)).toEqual([]);
    }, 30_000);

    test("a retired name is released only by an explicit release, and reuse hands it on with audit rows", async () => {
      const org = await h.organisation();
      const first = await h.person(org, {
        subject: "first",
        displayName: "Kerra Jago",
        username: "kerra",
      });
      const second = await h.person(org, {
        subject: "second",
        displayName: "Kerra Polkinghorne",
        username: "kerrap",
      });
      expect(await h.set(org, "first", "Root")).toEqual({ value: "Root" });
      expect(await h.release(org, "KERRA")).toEqual({
        value: { name: "kerra", releasedFrom: first },
      });
      expect(await h.release(org, "kerra")).toEqual({ refused: "That name is not retired." });
      expect(await h.set(org, "second", "kerra")).toEqual({ value: "kerra" });
      // The name second gave up is retired to it; first may have it only by reuse.
      expect(await h.set(org, "first", "kerrap")).toEqual(staysRetired);
      expect(await h.set(org, "first", "kerrap", { reuseRetired: true })).toEqual({
        value: "kerrap",
      });
      expect(await h.retiredNames(org, second)).toEqual([]);
      expect(await h.audits(first, "usernameReleased")).toEqual([
        expect.objectContaining({ changes: { name: "kerra" } }),
      ]);
      expect(await h.audits(second, "usernameReleased")).toEqual([
        expect.objectContaining({ changes: { name: "kerrap", to: first } }),
      ]);
      expect(await h.audits(first, "usernameSet")).toContainEqual(
        expect.objectContaining({
          changes: { from: "Root", to: "kerrap", releasedFrom: second },
        }),
      );
    }, 30_000);

    test("the username command writes its audit rows in the integration shape", async () => {
      const org = await h.organisation();
      const kerra = await h.person(org, {
        subject: "kerra",
        displayName: "Kerra Jago",
        username: "kerra",
      });
      expect(await h.set(org, "kerra", "Root")).toEqual({ value: "Root" });
      expect(await h.audits(kerra, "usernameSet")).toEqual([
        {
          actorType: "integration",
          actorId: null,
          actorDisplayName: "Username command",
          source: "cli",
          entityType: "Member",
          changes: { from: "kerra", to: "Root" },
        },
      ]);
    }, 30_000);

    test("names are ASCII and settable, and IRC services and guests are refused", async () => {
      const org = await h.organisation();
      await h.person(org, { subject: "emilie", displayName: "Emilie Ferris", username: "emilie" });
      expect(await h.set(org, "emilie", "Émilie")).toEqual(notSettable);
      expect(await h.set(org, "emilie", "two words")).toEqual(notSettable);
      expect(await h.set(org, "emilie", `k${"x".repeat(32)}`)).toEqual(notSettable);
      for (const name of ["NickServ", "global", "guest", "Guest-7"])
        expect(await h.set(org, "emilie", name)).toEqual(serviceName);
      // An operator's reserved name may be given deliberately.
      expect(await h.set(org, "emilie", "Root")).toEqual({ value: "Root" });
      expect(await h.set(org, "nobody", "x")).toEqual(unknownSubject);
    }, 30_000);

    test("a refused audit undoes the change, its retirement and any release", async () => {
      const org = await h.organisation();
      const holder = await h.person(org, {
        subject: "holder",
        displayName: "Gwen Hosking",
        username: "gwen",
      });
      const other = await h.person(org, {
        subject: "other",
        displayName: "Other Person",
        username: "other",
      });
      expect(await h.set(org, "holder", "Gwendolen")).toEqual({ value: "Gwendolen" });
      const restore = await h.failAudits("usernameSet");
      try {
        // The release of gwen happens before the audit fails; the release must roll back too.
        await expect(h.set(org, "other", "gwen", { reuseRetired: true })).rejects.toThrow(
          'insert into "audit_logs"',
        );
        expect(await h.usernameOf(other)).toBe("other");
        expect(await h.retiredNames(org, holder)).toEqual(["gwen"]);
        // The retirement of Gwendolen does not happen either.
        await expect(h.set(org, "holder", "Gwen2")).rejects.toThrow('insert into "audit_logs"');
        expect(await h.usernameOf(holder)).toBe("Gwendolen");
        expect(await h.retiredNames(org, holder)).toEqual(["gwen"]);
      } finally {
        await restore();
      }
    }, 30_000);

    test("a caller's own transaction allocates, changes and allocates again without a second transaction", async () => {
      const org = await h.organisation();
      const kerra = await h.person(org, {
        subject: "kerra",
        displayName: "Kerra Jago",
        username: "kerra",
      });
      const outcome = await h.inTransaction((edits) =>
        Effect.gen(function* () {
          const id = (yield* edits.organisation(org.ref))!;
          yield* edits.lockOrganisation(id);
          const source = { givenName: "Kerra", familyName: "Polkinghorne" };
          const first = yield* allocateUsernameWith(edits, id, source, new Set());
          const changed = yield* setUsernameWith(
            edits,
            { ...org.ref, subject: "kerra" },
            yield* validateSetUsername("Kerra-new"),
          );
          const again = yield* allocateUsernameWith(edits, id, source, new Set());
          return { first, changed, again };
        }),
      );
      expect(outcome).toEqual({
        first: "kerrap",
        changed: { userId: kerra, previous: "kerra", username: "Kerra-new" },
        again: "kerrap",
      });
      expect(await h.usernameOf(kerra)).toBe("Kerra-new");
    }, 30_000);

    test("the database refuses a second username that differs only in case", async () => {
      const org = await h.organisation();
      await h.person(org, { subject: "demelza", displayName: "Demelza", username: "demelza" });
      await expect(
        h.person(org, { subject: "copy", displayName: "Copy", username: "DEMELZA" }),
      ).rejects.toThrow();
    }, 30_000);
  });
}

usernameStoreScenarios("the username store on a migrated SQLite file", sqliteHarness);

describe.skipIf(!testDatabase)("the username store on a fresh PostgreSQL database", () => {
  usernameStoreScenarios("the username store on PostgreSQL", postgresHarness);
});

describe("the SQLite write path", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await sqliteHarness();
  }, 60_000);
  afterAll(async () => {
    await h?.close();
  });

  test("the write refuses a name another record retired, since there is no trigger to do it", async () => {
    const org = await h.organisation();
    const kerra = await h.person(org, {
      subject: "kerra",
      displayName: "Kerra Jago",
      username: "kerra",
    });
    const other = await h.person(org, {
      subject: "other",
      displayName: "Other Person",
      username: "otherguy",
    });
    expect(await h.set(org, "kerra", "Root")).toEqual({ value: "Root" });
    const written = await h.inTransaction((edits) =>
      edits.changeUsername(
        org.id,
        { id: other, version: 1, username: "otherguy", agentRank: null, service: false },
        "kerra",
      ),
    );
    // Nothing is written on refusal, not even the retirement of the name it held.
    expect(written).toBe(false);
    expect(await h.usernameOf(other)).toBe("otherguy");
    expect(await h.retiredNames(org, other)).toEqual([]);
    expect(await h.retiredNames(org, kerra)).toEqual(["kerra"]);
  }, 30_000);

  test("the write refuses a record from another organisation", async () => {
    const org = await h.organisation();
    const foreign = await h.organisation();
    const user = await h.person(foreign, {
      subject: "foreign",
      displayName: "Foreign member",
      username: null,
    });
    const written = await h.inTransaction((edits) =>
      edits.changeUsername(
        org.id,
        { id: user, version: 1, username: null, agentRank: null, service: false },
        "new",
      ),
    );
    expect(written).toBe(false);
    expect(await h.usernameOf(user)).toBeNull();
  }, 30_000);
});

test("only one of two SQLite connections can claim the same username", () =>
  withSqlite((db, path) =>
    Effect.gen(function* () {
      const other = yield* openSqlite(path);
      const org = { provider: "dev" as const, externalOrganisation: "username-claim" };
      const organisationId = crypto.randomUUID();
      yield* db.insert(sqlite.organisations).values({
        id: organisationId,
        provider: org.provider,
        externalId: org.externalOrganisation,
      });
      yield* db.insert(sqlite.users).values([
        { organisationId, subject: "first", displayName: "First", username: "first" },
        { organisationId, subject: "second", displayName: "Second", username: "second" },
      ]);
      const results = yield* Effect.all(
        [
          setUsernameSqlite(db, { ...org, subject: "first" }, "Claimed").pipe(Effect.result),
          setUsernameSqlite(other, { ...org, subject: "second" }, "claimed").pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.filter(Result.isSuccess)).toHaveLength(1);
      const [refusal] = results.filter(Result.isFailure);
      expect(refusal?.failure).toMatchObject({ message: "Another member or agent has that name." });
      expect(yield* db.select().from(sqlite.retiredUsernames)).toHaveLength(1);
      expect(yield* db.select().from(sqlite.auditLogs)).toHaveLength(1);
    }),
  ));
