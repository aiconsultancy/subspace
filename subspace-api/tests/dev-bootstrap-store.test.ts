import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { localMember } from "../src/identity";
import * as postgres from "../src/schema";
import type { DevSignIn } from "../src/stores/dev-bootstrap/contract";
import { existingDevTokenAllowedPostgres } from "../src/stores/dev-bootstrap/postgres";
import {
  existingDevTokenAllowedSqlite,
  localMemberSqlite,
} from "../src/stores/dev-bootstrap/sqlite";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { setUsernameSqlite } from "../src/stores/usernames/sqlite";
import { setUsername } from "../src/usernames";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One development sign-in, two native stores. Each scenario runs in its own organisation, in a
// migrated SQLite file and in a fresh PostgreSQL database, so both engines must create the same
// administrator, members, workspace and usernames, and roll back the same way.

type PgDb = (typeof Database)["Service"];

const dev = { keyPath: "", channels: "#example", ircHost: "127.0.0.1", ircPort: 6667 };
const reserved: ReadonlySet<string> = new Set(["root"]);

type SignIn = { readonly email: string; readonly name?: string; readonly externalId: string };

/** The sign-in as the development route makes it: the username from the name given, else the e-mail. */
const devSignIn = (input: SignIn): DevSignIn => ({
  email: input.email,
  displayName: input.name ?? "Local Developer",
  externalId: input.externalId,
  dev,
  reserved,
  usernameFrom: { name: input.name, email: input.email },
});

type Member = {
  readonly id: string;
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role: string;
  readonly username: string | null;
  readonly active: boolean;
  readonly agentRank: string | null;
};

type Snapshot = {
  readonly organisations: number;
  readonly members: readonly Member[];
  readonly fleets: readonly {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly ircHost: string | null;
    readonly ircPort: number | null;
    readonly ircTls: boolean | null;
  }[];
  readonly initiatives: readonly {
    readonly id: string;
    readonly name: string;
    readonly channels: string;
    readonly status: string;
    readonly ownerId: string;
    readonly fleetId: string | null;
    readonly archived: boolean;
  }[];
  readonly memberships: readonly { readonly initiativeId: string; readonly userId: string }[];
};

const empty: Snapshot = {
  organisations: 0,
  members: [],
  fleets: [],
  initiatives: [],
  memberships: [],
};

const memberOf = (row: Member): Member => ({
  id: row.id,
  organisationId: row.organisationId,
  subject: row.subject,
  displayName: row.displayName,
  role: row.role,
  username: row.username,
  active: row.active,
  agentRank: row.agentRank,
});

const fleetOf = ({ id, slug, name, ircHost, ircPort, ircTls }: Snapshot["fleets"][number]) => ({
  id,
  slug,
  name,
  ircHost,
  ircPort,
  ircTls,
});

const initiativeOf = ({
  id,
  name,
  channels,
  status,
  ownerId,
  fleetId,
  archived,
}: Snapshot["initiatives"][number]) => ({ id, name, channels, status, ownerId, fleetId, archived });

const membershipOf = ({ initiativeId, userId }: Snapshot["memberships"][number]) => ({
  initiativeId,
  userId,
});

const bySubject = (a: Member, b: Member) => a.subject.localeCompare(b.subject);

interface Harness {
  readonly signIn: (input: SignIn) => Promise<Member>;
  readonly existingTokenAllowed: (org: string, email: string) => Promise<boolean>;
  /** Sign-ins that start together, each on its own connection or pool slot. */
  readonly concurrentSignIns: (inputs: readonly SignIn[]) => Promise<Member[]>;
  readonly snapshot: (externalId: string) => Promise<Snapshot>;
  /** Makes the workspace membership, the sign-in's last write, fail until the returned function undoes it. */
  readonly refuseMemberships: () => Promise<() => Promise<void>>;
  readonly deactivate: (externalId: string, email: string) => Promise<void>;
  /** Renames the member, which retires the name it held. */
  readonly rename: (externalId: string, email: string, name: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

const signInEffect = (input: SignIn) => {
  const sign = devSignIn(input);
  return localMember(
    sign.email,
    sign.displayName,
    sign.externalId,
    sign.dev,
    sign.reserved,
    sign.usernameFrom,
  ).pipe(Effect.map(memberOf));
};

const snapshotPostgres = (db: PgDb, externalId: string) =>
  Effect.gen(function* () {
    const [org] = yield* db
      .select({ id: postgres.organisations.id })
      .from(postgres.organisations)
      .where(
        and(
          eq(postgres.organisations.provider, "dev"),
          eq(postgres.organisations.externalId, externalId),
        ),
      );
    if (!org) return empty;
    const members = yield* db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.organisationId, org.id));
    const fleets = yield* db
      .select()
      .from(postgres.fleets)
      .where(eq(postgres.fleets.organisationId, org.id));
    const initiatives = yield* db
      .select()
      .from(postgres.initiatives)
      .where(eq(postgres.initiatives.organisationId, org.id));
    const memberships = yield* db
      .select()
      .from(postgres.initiativeMemberships)
      .where(eq(postgres.initiativeMemberships.organisationId, org.id));
    return {
      organisations: 1,
      members: members.map(memberOf).sort(bySubject),
      fleets: fleets.map(fleetOf),
      initiatives: initiatives.map(initiativeOf),
      memberships: memberships.map(membershipOf),
    };
  });

const snapshotSqlite = (db: SqliteDatabase, externalId: string) =>
  Effect.gen(function* () {
    const [org] = yield* db
      .select({ id: sqlite.organisations.id })
      .from(sqlite.organisations)
      .where(
        and(
          eq(sqlite.organisations.provider, "dev"),
          eq(sqlite.organisations.externalId, externalId),
        ),
      );
    if (!org) return empty;
    const members = yield* db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.organisationId, org.id));
    const fleets = yield* db
      .select()
      .from(sqlite.fleets)
      .where(eq(sqlite.fleets.organisationId, org.id));
    const initiatives = yield* db
      .select()
      .from(sqlite.initiatives)
      .where(eq(sqlite.initiatives.organisationId, org.id));
    const memberships = yield* db
      .select()
      .from(sqlite.initiativeMemberships)
      .where(eq(sqlite.initiativeMemberships.organisationId, org.id));
    return {
      organisations: 1,
      members: members.map(memberOf).sort(bySubject),
      fleets: fleets.map(fleetOf),
      initiatives: initiatives.map(initiativeOf),
      memberships: memberships.map(membershipOf),
    };
  });

async function postgresHarness(): Promise<Harness> {
  const database = await isolatedDatabase("dev_bootstrap");
  const layer = databaseLayer(database.url, 8);
  const run = <A, E>(program: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.runPromise(program.pipe(Effect.provide(layer)));
  const withDb = <A, E>(use: (db: PgDb) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(Database, use));
  const organisationIdOf = (db: PgDb, externalId: string) =>
    Effect.map(
      db
        .select({ id: postgres.organisations.id })
        .from(postgres.organisations)
        .where(
          and(
            eq(postgres.organisations.provider, "dev"),
            eq(postgres.organisations.externalId, externalId),
          ),
        ),
      ([row]) => row!.id,
    );
  return {
    signIn: (input) => run(signInEffect(input)),
    existingTokenAllowed: (org, email) =>
      withDb((db) => existingDevTokenAllowedPostgres(db, org, email)),
    concurrentSignIns: (inputs) =>
      run(Effect.all(inputs.map(signInEffect), { concurrency: "unbounded" })),
    snapshot: (externalId) => withDb((db) => snapshotPostgres(db, externalId)),
    refuseMemberships: async () => {
      await database.client.query(
        "CREATE OR REPLACE FUNCTION refuse_test_membership() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'membership refused'; END $$",
      );
      await database.client.query(
        "CREATE TRIGGER refuse_test_membership BEFORE INSERT ON initiative_memberships FOR EACH ROW EXECUTE FUNCTION refuse_test_membership()",
      );
      return async () => {
        await database.client.query(
          "DROP TRIGGER refuse_test_membership ON initiative_memberships",
        );
      };
    },
    deactivate: (externalId, email) =>
      withDb((db) =>
        Effect.flatMap(organisationIdOf(db, externalId), (organisationId) =>
          db
            .update(postgres.users)
            .set({ active: false })
            .where(
              and(
                eq(postgres.users.organisationId, organisationId),
                eq(postgres.users.subject, email),
              ),
            ),
        ).pipe(Effect.asVoid),
      ),
    rename: (externalId, email, name) =>
      withDb((db) =>
        setUsername(
          db,
          { provider: "dev", externalOrganisation: externalId, subject: email },
          name,
        ).pipe(Effect.asVoid),
      ),
    close: () => database.drop(),
  };
}

type SqliteHarness = Harness & {
  readonly path: string;
  readonly foreignKeyViolations: () => Promise<readonly unknown[]>;
};

async function sqliteHarness(): Promise<SqliteHarness> {
  const { path, drop } = await isolatedSqliteDatabase();
  const withDb = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  const signInOn = (input: SignIn) =>
    Effect.scoped(
      Effect.flatMap(openSqlite(path), (db) =>
        localMemberSqlite(
          sqliteIssueActivity(db, () => Effect.void),
          devSignIn(input),
        ).pipe(Effect.map(memberOf)),
      ),
    );
  return {
    signIn: (input) => Effect.runPromise(signInOn(input)),
    existingTokenAllowed: (org, email) =>
      withDb((db) => existingDevTokenAllowedSqlite(db, org, email)),
    concurrentSignIns: (inputs) =>
      Effect.runPromise(Effect.all(inputs.map(signInOn), { concurrency: "unbounded" })),
    snapshot: (externalId) => withDb((db) => snapshotSqlite(db, externalId)),
    refuseMemberships: async () => {
      const raw = new SqliteFile(path);
      raw.run(
        "CREATE TRIGGER refuse_test_membership BEFORE INSERT ON initiative_memberships BEGIN SELECT RAISE(ABORT, 'membership refused'); END",
      );
      raw.close();
      return async () => {
        const undo = new SqliteFile(path);
        undo.run("DROP TRIGGER refuse_test_membership");
        undo.close();
      };
    },
    deactivate: (externalId, email) =>
      withDb((db) =>
        Effect.flatMap(
          db
            .select({ id: sqlite.organisations.id })
            .from(sqlite.organisations)
            .where(
              and(
                eq(sqlite.organisations.provider, "dev"),
                eq(sqlite.organisations.externalId, externalId),
              ),
            ),
          ([row]) =>
            db
              .update(sqlite.users)
              .set({ active: false })
              .where(
                and(eq(sqlite.users.organisationId, row!.id), eq(sqlite.users.subject, email)),
              ),
        ).pipe(Effect.asVoid),
      ),
    rename: (externalId, email, name) =>
      withDb((db) =>
        setUsernameSqlite(
          db,
          { provider: "dev", externalOrganisation: externalId, subject: email },
          name,
        ).pipe(Effect.asVoid),
      ),
    foreignKeyViolations: async () => {
      const raw = new SqliteFile(path, { readonly: true });
      try {
        return raw.query("PRAGMA foreign_key_check").all();
      } finally {
        raw.close();
      }
    },
    close: drop,
    path,
  };
}

/**
 * A process that runs one sign-in on the SQLite file named in its environment, once START_AT has
 * come, so that several processes contend for the write lock as they would with separate API and
 * command processes.
 */
const signInWorker = (modules: {
  readonly effect: string;
  readonly sqlite: string;
  readonly store: string;
  readonly activity: string;
}) => `
const { Effect } = await import(${JSON.stringify(modules.effect)});
const { openSqlite } = await import(${JSON.stringify(modules.sqlite)});
const { localMemberSqlite } = await import(${JSON.stringify(modules.store)});
const { sqliteIssueActivity } = await import(${JSON.stringify(modules.activity)});
const { DB_PATH, EMAIL, EXTERNAL_ID, START_AT } = process.env;
await Bun.sleep(Math.max(0, Number(START_AT) - Date.now()));
const member = await Effect.runPromise(
  Effect.scoped(
    Effect.flatMap(openSqlite(DB_PATH), (db) =>
      localMemberSqlite(sqliteIssueActivity(db, () => Effect.void), {
        email: EMAIL,
        displayName: EMAIL.split("@")[0],
        externalId: EXTERNAL_ID,
        dev: { keyPath: "", channels: "#example", ircHost: "127.0.0.1", ircPort: 6667 },
        reserved: new Set(),
        usernameFrom: { email: EMAIL },
      }),
    ),
  ),
);
console.log(JSON.stringify({ id: member.id, role: member.role, username: member.username }));
`;

function devSignInScenarios(label: string, open: () => Promise<Harness>) {
  describe(label, () => {
    let h: Harness;
    beforeAll(async () => {
      h = await open();
    }, 60_000);
    afterAll(async () => {
      await h?.close();
    });

    test("the first sign-in makes an administrator, with the local fleet, workspace and membership", async () => {
      expect(await h.existingTokenAllowed("first-org", "dev@example.com")).toBe(true);
      const admin = await h.signIn({ email: "dev@example.com", externalId: "first-org" });
      expect(admin).toMatchObject({
        role: "admin",
        username: "dev",
        displayName: "Local Developer",
        subject: "dev@example.com",
        active: true,
        agentRank: null,
      });
      expect(await h.existingTokenAllowed("first-org", "dev@example.com")).toBe(true);
      expect(await h.existingTokenAllowed("elsewhere", "dev@example.com")).toBe(false);
      expect(await h.existingTokenAllowed("first-org", "unknown@example.com")).toBe(false);
      const after = await h.snapshot("first-org");
      expect(after).toMatchObject({ organisations: 1 });
      expect(after.members).toEqual([admin]);
      expect(after.fleets).toEqual([
        expect.objectContaining({
          slug: "local",
          name: "Local fleet",
          ircHost: "127.0.0.1",
          ircPort: 6667,
          ircTls: false,
        }),
      ]);
      expect(after.initiatives).toEqual([
        expect.objectContaining({
          name: "Local workspace",
          channels: "#example",
          status: "active",
          ownerId: admin.id,
          fleetId: after.fleets[0]!.id,
          archived: false,
        }),
      ]);
      expect(after.memberships).toEqual([
        { initiativeId: after.initiatives[0]!.id, userId: admin.id },
      ]);
    }, 30_000);

    test("a later sign-in joins the organisation as a member, with no workspace of its own", async () => {
      const admin = await h.signIn({ email: "dev@example.com", externalId: "members-org" });
      const member = await h.signIn({
        email: "mo@example.com",
        name: "Mo Member",
        externalId: "members-org",
      });
      expect(member).toMatchObject({ role: "member", username: "mo", displayName: "Mo Member" });
      const after = await h.snapshot("members-org");
      expect(after.members).toHaveLength(2);
      expect(after.fleets).toHaveLength(1);
      expect(after.initiatives).toHaveLength(1);
      expect(after.memberships).toEqual([
        { initiativeId: after.initiatives[0]!.id, userId: admin.id },
      ]);
    }, 30_000);

    test("a repeat sign-in returns the same member as it stands, and adds nothing", async () => {
      const first = await h.signIn({ email: "dev@example.com", externalId: "repeat-org" });
      const before = await h.snapshot("repeat-org");
      const again = await h.signIn({
        email: "dev@example.com",
        name: "Someone Else",
        externalId: "repeat-org",
      });
      expect(again).toEqual(first);
      expect(await h.snapshot("repeat-org")).toEqual(before);
    }, 30_000);

    test("an inactive member signs in as found, with no new member, workspace or membership", async () => {
      await h.signIn({ email: "dev@example.com", externalId: "inactive-org" });
      const bea = await h.signIn({
        email: "bea@example.com",
        name: "Bea Inactive",
        externalId: "inactive-org",
      });
      await h.deactivate("inactive-org", "bea@example.com");
      const before = await h.snapshot("inactive-org");
      expect(before.members).toContainEqual({ ...bea, active: false });
      const found = await h.signIn({
        email: "bea@example.com",
        name: "Bea Renamed",
        externalId: "inactive-org",
      });
      expect(found).toEqual({ ...bea, active: false });
      expect(await h.snapshot("inactive-org")).toEqual(before);
    }, 30_000);

    test("usernames come from the name given, else the e-mail, and skip reserved names", async () => {
      const admin = await h.signIn({ email: "root@example.com", externalId: "names-org" });
      expect(admin).toMatchObject({ role: "admin", username: "root2" });
      expect(
        await h.signIn({
          email: "tamsin@example.com",
          name: "Tamsin Quarrie",
          externalId: "names-org",
        }),
      ).toMatchObject({ role: "member", username: "tamsin" });
      expect(await h.signIn({ email: "dev@example.com", externalId: "names-org" })).toMatchObject({
        role: "member",
        username: "dev",
      });
    }, 30_000);

    test("a name retired in the organisation is not given to a new member", async () => {
      await h.signIn({ email: "dev@example.com", externalId: "retired-org" });
      await h.rename("retired-org", "dev@example.com", "devz");
      expect(
        await h.signIn({ email: "dev.two@example.com", name: "Dev", externalId: "retired-org" }),
      ).toMatchObject({ role: "member", username: "dev2" });
    }, 30_000);

    test("separate organisations each get their own administrator, workspace and usernames", async () => {
      const one = await h.signIn({ email: "dev@example.com", externalId: "org-one" });
      const two = await h.signIn({ email: "dev@example.com", externalId: "org-two" });
      expect(one).toMatchObject({ role: "admin", username: "dev" });
      expect(two).toMatchObject({ role: "admin", username: "dev" });
      expect(one.organisationId).not.toBe(two.organisationId);
      for (const externalId of ["org-one", "org-two"]) {
        const after = await h.snapshot(externalId);
        expect(after.members).toHaveLength(1);
        expect(after.fleets).toHaveLength(1);
        expect(after.initiatives).toHaveLength(1);
        expect(after.memberships).toHaveLength(1);
      }
    }, 30_000);

    test("competing first sign-ins for one person make one administrator, workspace and member", async () => {
      const results = await h.concurrentSignIns(
        Array.from({ length: 4 }, () => ({ email: "dev@example.com", externalId: "race-same" })),
      );
      expect(new Set(results.map((member) => member.id)).size).toBe(1);
      expect(results.every((member) => member.role === "admin" && member.username === "dev")).toBe(
        true,
      );
      const admin = results[0]!;
      const after = await h.snapshot("race-same");
      expect(after.members).toEqual([admin]);
      expect(after.fleets).toHaveLength(1);
      expect(after.initiatives).toHaveLength(1);
      expect(after.memberships).toEqual([
        { initiativeId: after.initiatives[0]!.id, userId: admin.id },
      ]);
    }, 30_000);

    test("competing first sign-ins for different people keep one administrator and distinct usernames", async () => {
      const results = await h.concurrentSignIns([
        { email: "first@example.com", externalId: "race-two" },
        { email: "second@example.com", externalId: "race-two" },
      ]);
      expect(results.map((member) => member.role).sort()).toEqual(["admin", "member"]);
      expect(results.map((member) => member.username).sort()).toEqual(["first", "second"]);
      const after = await h.snapshot("race-two");
      const admin = after.members.find((member) => member.role === "admin")!;
      expect(after.members).toHaveLength(2);
      expect(after.fleets).toHaveLength(1);
      expect(after.initiatives).toEqual([expect.objectContaining({ ownerId: admin.id })]);
      expect(after.memberships).toEqual([
        { initiativeId: after.initiatives[0]!.id, userId: admin.id },
      ]);
    }, 30_000);

    test("competing sign-ins that would take the same name take distinct usernames", async () => {
      const results = await h.concurrentSignIns([
        { email: "dev@example.com", externalId: "race-names" },
        { email: "dev@second.example.com", externalId: "race-names" },
      ]);
      expect(results.map((member) => member.username).sort()).toEqual(["dev", "dev2"]);
      expect((await h.snapshot("race-names")).members).toHaveLength(2);
    }, 30_000);

    test("a failure after the member is written rolls back the whole first sign-in", async () => {
      const restore = await h.refuseMemberships();
      try {
        await expect(
          h.signIn({ email: "dev@example.com", externalId: "late-org" }),
        ).rejects.toThrow('insert into "initiative_memberships"');
        expect(await h.snapshot("late-org")).toEqual(empty);
      } finally {
        await restore();
      }
      const admin = await h.signIn({ email: "dev@example.com", externalId: "late-org" });
      expect(admin).toMatchObject({ role: "admin", username: "dev" });
      expect((await h.snapshot("late-org")).members).toEqual([admin]);
    }, 30_000);
  });
}

devSignInScenarios("development sign-in on a migrated SQLite file", sqliteHarness);

describe.skipIf(!testDatabase)("development sign-in on a fresh PostgreSQL database", () => {
  devSignInScenarios("development sign-in on PostgreSQL", postgresHarness);
});

describe("the first sign-in on one SQLite file", () => {
  let h: SqliteHarness;
  beforeAll(async () => {
    h = await sqliteHarness();
  }, 60_000);
  afterAll(async () => {
    await h?.close();
  });

  test("competing first sign-ins from separate processes make one administrator and distinct usernames", async () => {
    const names = ["amber", "birch", "cedar", "dune"];
    const modules = {
      effect: "effect",
      sqlite: new URL("../src/db/sqlite.ts", import.meta.url).href,
      store: new URL("../src/stores/dev-bootstrap/sqlite.ts", import.meta.url).href,
      activity: new URL("../src/stores/issue-activity/sqlite.ts", import.meta.url).href,
    };
    const startAt = Date.now() + 4_000;
    const workers = names.map((name) =>
      Bun.spawn([process.execPath, "-e", signInWorker(modules)], {
        env: {
          DB_PATH: h.path,
          EMAIL: `${name}@example.com`,
          EXTERNAL_ID: "processes-org",
          START_AT: String(startAt),
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(
      workers.map(async (worker) => {
        const [code, out, err] = await Promise.all([
          worker.exited,
          new Response(worker.stdout).text(),
          new Response(worker.stderr).text(),
        ]);
        if (code !== 0) throw new Error(err);
        return JSON.parse(out.trim()) as { id: string; role: string; username: string };
      }),
    );
    expect(results.map((member) => member.role).sort()).toEqual([
      "admin",
      "member",
      "member",
      "member",
    ]);
    expect(results.map((member) => member.username).sort()).toEqual(names);
    const admin = results.find((member) => member.role === "admin")!;
    const after = await h.snapshot("processes-org");
    expect(after.members).toHaveLength(4);
    expect(after.fleets).toHaveLength(1);
    expect(after.initiatives).toHaveLength(1);
    expect(after.memberships).toEqual([
      { initiativeId: after.initiatives[0]!.id, userId: admin.id },
    ]);
    expect(await h.foreignKeyViolations()).toEqual([]);
  }, 60_000);

  test("a rolled-back first sign-in leaves no foreign-key violations, and neither does a success", async () => {
    await h.signIn({ email: "dev@example.com", externalId: "keys-org" });
    const restore = await h.refuseMemberships();
    try {
      await expect(
        h.signIn({ email: "dev@example.com", externalId: "keys-late" }),
      ).rejects.toThrow();
    } finally {
      await restore();
    }
    expect(await h.foreignKeyViolations()).toEqual([]);
    expect(await h.snapshot("keys-late")).toEqual(empty);
  }, 30_000);
});
