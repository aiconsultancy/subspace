import { Database as SqliteFile } from "bun:sqlite";
import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { Database as PostgresDatabase, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import type { TokenClaim, TokenClaimOutcome } from "../src/stores/token-replay/claim";
import { claimTokenPostgres } from "../src/stores/token-replay/postgres";
import { claimTokenSqlite } from "../src/stores/token-replay/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

interface Store {
  claim(claim: TokenClaim): Promise<TokenClaimOutcome>;
  race(claims: readonly TokenClaim[]): Promise<TokenClaimOutcome[]>;
  expiries(credentialId: string, jti: string): Promise<number[]>;
  close(): Promise<void>;
}

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const sqliteModule = fileURLToPath(new URL("../src/db/sqlite.ts", import.meta.url));
const sqliteClaimModule = fileURLToPath(
  new URL("../src/stores/token-replay/sqlite.ts", import.meta.url),
);

async function runChild(program: string) {
  const child = Bun.spawn([process.execPath, "-e", program], {
    cwd: packageRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${stderr.trim()}`);
  return stdout.trim() as TokenClaimOutcome;
}

function sqliteClaimProgram(path: string, claim: TokenClaim, startAt: number) {
  return `
import { Effect } from "effect";
import { openSqlite } from ${JSON.stringify(sqliteModule)};
import { claimTokenSqlite } from ${JSON.stringify(sqliteClaimModule)};
await Bun.sleep(Math.max(0, ${startAt} - Date.now()));
const outcome = await Effect.runPromise(
  Effect.scoped(
    Effect.flatMap(openSqlite(${JSON.stringify(path)}), (db) =>
      claimTokenSqlite(db, {
        credentialId: ${JSON.stringify(claim.credentialId)},
        jti: ${JSON.stringify(claim.jti)},
        expiresAt: new Date(${claim.expiresAt.getTime()}),
      }),
    ),
  ),
);
console.log(outcome);
`;
}

function inspectSqlite(path: string, credentialId: string, jti: string): number[] {
  const file = new SqliteFile(path, { readonly: true });
  try {
    return file
      .query<{ expires_at: number }, [string, string]>(
        "SELECT expires_at FROM agent_token_ids WHERE credential_id = ? AND jti = ?",
      )
      .all(credentialId, jti)
      .map((row) => row.expires_at);
  } finally {
    file.close();
  }
}

async function sqliteStore(): Promise<Store> {
  const { path, drop } = await isolatedSqliteDatabase();
  return {
    claim: (claim) =>
      Effect.runPromise(
        Effect.scoped(Effect.flatMap(openSqlite(path), (db) => claimTokenSqlite(db, claim))),
      ),
    race: async (claims) => {
      // Separate processes, so the writers contend for the database file as real rivals do.
      const startAt = Date.now() + 2000;
      return Promise.all(claims.map((claim) => runChild(sqliteClaimProgram(path, claim, startAt))));
    },
    expiries: async (credentialId, jti) => inspectSqlite(path, credentialId, jti),
    close: drop,
  };
}

async function postgresStore(): Promise<Store> {
  const database = await isolatedDatabase("token_replay");
  const run = (claim: TokenClaim) =>
    Effect.runPromise(
      Effect.flatMap(PostgresDatabase, (db) => claimTokenPostgres(db, claim)).pipe(
        Effect.provide(databaseLayer(database.url, 8)),
      ),
    );
  return {
    claim: run,
    race: (claims) => Promise.all(claims.map(run)),
    expiries: async (credentialId, jti) =>
      (
        await database.client.query<{ expires_at: Date }>(
          "SELECT expires_at FROM agent_token_ids WHERE credential_id = $1 AND jti = $2",
          [credentialId, jti],
        )
      ).rows.map((row) => row.expires_at.getTime()),
    close: () => database.drop(),
  };
}

const credential = crypto.randomUUID();
const otherCredential = crypto.randomUUID();
const jti = "a-token-id";
const expiresAt = new Date("2031-06-01T12:00:00.123Z");
const claim = (overrides: Partial<TokenClaim> = {}): TokenClaim => ({
  credentialId: credential,
  jti,
  expiresAt,
  ...overrides,
});

function replayStoreTests(open: () => Promise<Store>) {
  let store: Store;
  beforeEach(async () => {
    store = await open();
  });
  afterEach(async () => {
    await store.close();
  });

  test("a new token ID is accepted, and its one record keeps the expiry given", async () => {
    expect(await store.claim(claim())).toBe("accepted");
    expect(await store.expiries(credential, jti)).toEqual([expiresAt.getTime()]);
  });

  test("a replay of the same credential and token ID is refused, and the first expiry stands", async () => {
    expect(await store.claim(claim())).toBe("accepted");
    const later = new Date(expiresAt.getTime() + 60_000);
    expect(await store.claim(claim({ expiresAt: later }))).toBe("replayed");
    expect(await store.expiries(credential, jti)).toEqual([expiresAt.getTime()]);
  });

  test("distinct token IDs on one credential are each accepted", async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    expect([
      await store.claim(claim({ jti: first })),
      await store.claim(claim({ jti: second })),
    ]).toEqual(["accepted", "accepted"]);
    expect(await store.expiries(credential, first)).toEqual([expiresAt.getTime()]);
    expect(await store.expiries(credential, second)).toEqual([expiresAt.getTime()]);
  });

  test("the same token ID on another credential is another token", async () => {
    expect([
      await store.claim(claim()),
      await store.claim(claim({ credentialId: otherCredential })),
    ]).toEqual(["accepted", "accepted"]);
    expect(await store.expiries(credential, jti)).toHaveLength(1);
    expect(await store.expiries(otherCredential, jti)).toHaveLength(1);
  });

  test("racing writers for one credential and token ID: exactly one is accepted and one record remains", async () => {
    const outcomes = await store.race(Array.from({ length: 6 }, () => claim()));
    expect(outcomes.filter((outcome) => outcome === "accepted")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "replayed")).toHaveLength(5);
    expect(await store.expiries(credential, jti)).toEqual([expiresAt.getTime()]);
  });

  test("a failed write is an error, not a replay", async () => {
    const failed = await store.claim(claim({ credentialId: "not-a-uuid" })).then(
      () => "resolved",
      () => "failed",
    );
    expect(failed).toBe("failed");
    expect(await store.claim(claim())).toBe("accepted");
  });
}

describe("SQLite token replay store, on a migrated file", () => {
  replayStoreTests(sqliteStore);
});

describe.skipIf(!testDatabase)("PostgreSQL token replay store, on a fresh database", () => {
  replayStoreTests(postgresStore);
});
