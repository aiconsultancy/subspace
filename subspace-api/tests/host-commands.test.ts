import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedDatabase, testDatabase } from "./entra-stack";

// Host commands run as separate processes, as an operator runs them, so each test exercises the real
// backend selection, exit codes and printed output.
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const rootShim = fileURLToPath(new URL("./as-root.ts", import.meta.url));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const unreachableUrl = "postgresql://nobody@127.0.0.1:1/none";

type Kind = "sqlite" | "postgres";
type Run = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

type Target = {
  /** The variables that select this backend, and nothing else from the caller's environment. */
  readonly env: Record<string, string>;
  /** A private directory for scratch files, such as a development signing key. */
  readonly scratch: string;
  readonly query: (statement: string) => Promise<Record<string, unknown>[]>;
  /** A digest of every byte or row that a read-only check could change. */
  readonly fingerprint: () => Promise<string>;
  readonly drop: () => Promise<void>;
};

/** Drizzle's ledger table, in the schema each backend keeps it. */
const ledgerOf = (kind: Kind) =>
  kind === "postgres" ? "drizzle.__drizzle_migrations" : "__drizzle_migrations";

async function run(
  script: string,
  args: readonly string[],
  env: Record<string, string>,
  options: { readonly root?: boolean; readonly stdin?: string } = {},
): Promise<Run> {
  const preload = options.root ? ["--preload", rootShim] : [];
  const child = Bun.spawn([process.execPath, ...preload, join("scripts", script), ...args], {
    cwd: packageRoot,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function openSqliteTarget(): Promise<Target> {
  const scratch = await mkdtemp(join(tmpdir(), "subspace-host-commands-"));
  const path = join(scratch, "subspace.sqlite");
  return {
    env: { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: path },
    scratch,
    async query(statement) {
      const db = new Database(path);
      try {
        return db.query(statement).all() as Record<string, unknown>[];
      } finally {
        db.close();
      }
    },
    async fingerprint() {
      const hash = createHash("sha256");
      for (const file of [path, `${path}-wal`].filter(existsSync))
        hash.update(await readFile(file));
      return hash.digest("hex");
    },
    async drop() {
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

async function openPostgresTarget(): Promise<Target> {
  const database = await isolatedDatabase("host_commands", false);
  const scratch = await mkdtemp(join(tmpdir(), "subspace-host-commands-"));
  const query = async (statement: string) => (await database.client.query(statement)).rows;
  return {
    env: { DATABASE_URL: database.url },
    scratch,
    query,
    async fingerprint() {
      return JSON.stringify(
        await query(`SELECT id, hash, name FROM ${ledgerOf("postgres")} ORDER BY id`),
      );
    },
    async drop() {
      await database.drop();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

const openTarget = (kind: Kind) => (kind === "sqlite" ? openSqliteTarget() : openPostgresTarget());

/** Runs `use` on a fresh target, and drops it afterwards whatever happens. */
async function withTarget(kind: Kind, use: (target: Target) => Promise<void>) {
  const target = await openTarget(kind);
  try {
    await use(target);
  } finally {
    await target.drop();
  }
}

const migrate = (target: Target, args: readonly string[] = []) =>
  run("migrate.ts", args, target.env);

const devEnv = (target: Target) => ({
  ...target.env,
  AUTH_PROVIDERS: "dev",
  ENABLE_DEV_AUTH: "true",
  DEV_KEY_PATH: join(target.scratch, "dev-signing-key"),
});

const pairingEnv = {
  AUTH_PROVIDERS: "pairing",
  AGENT_TOKEN_AUDIENCE: "https://api.example.com",
};

const fleetSpec = JSON.stringify({
  organisation: "example",
  owner: { name: "Aubrey Example", email: "aubrey@example.com" },
  fleet: {
    slug: "aurora",
    name: "Fleet aurora",
    ircHost: "irc.example.com",
    ircPort: 6697,
    ircTls: true,
    starbaseChannel: "#aurora-starbase",
    commandChannel: "#aurora-command",
  },
  rearAdmiral: { name: "aurora-atlas", ircNick: "aurora-atlas", model: "example-model" },
  captains: [
    {
      name: "aurora-vireo",
      ircNick: "aurora-vireo",
      model: "example-model",
      ship: "Vireo",
      channel: "#aurora-vireo",
    },
  ],
});

describe("host command refusals that need no database", () => {
  test("a SQLite selection refuses DATABASE_URL without printing it, and creates no file", async () => {
    await withTarget("sqlite", async (target) => {
      const result = await run("migrate.ts", ["--check"], {
        ...target.env,
        DATABASE_URL: "postgresql://leak-user:leak-password@127.0.0.1:1/leakdb",
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("DATABASE_URL is not valid with DATABASE_BACKEND=sqlite.");
      expect(existsSync(join(target.scratch, "subspace.sqlite"))).toBe(false);
    });
  }, 60_000);

  test("a SQLite selection needs an absolute path, and an unknown backend is refused", async () => {
    const relative = await run("migrate.ts", [], {
      DATABASE_BACKEND: "sqlite",
      SQLITE_DATABASE_PATH: "relative.sqlite",
    });
    expect(relative.exitCode).toBe(1);
    expect(relative.stderr).toBe("SQLITE_DATABASE_PATH must be an absolute file path.");

    const unknown = await run("migrate.ts", [], {
      DATABASE_BACKEND: "mysql",
      DATABASE_URL: unreachableUrl,
    });
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toBe("DATABASE_BACKEND must be postgres or sqlite.");
  }, 60_000);

  test("PostgreSQL refuses a SQLite path and creates nothing", async () => {
    await withTarget("sqlite", async (target) => {
      const path = join(target.scratch, "subspace.sqlite");
      const result = await run("migrate.ts", [], {
        DATABASE_URL: unreachableUrl,
        SQLITE_DATABASE_PATH: path,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("SQLITE_DATABASE_PATH requires DATABASE_BACKEND=sqlite.");
      expect(existsSync(path)).toBe(false);
    });
  }, 60_000);

  test("an unreachable PostgreSQL server fails the check without printing its URL", async () => {
    const result = await run("migrate.ts", ["--check"], {
      DATABASE_URL: "postgresql://leak-user:leak-password@127.0.0.1:1/leakdb",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      "Could not read the database's migration history. Check the database settings and its permissions.",
    );
  }, 60_000);

  test.skipIf(process.getuid?.() === 0)(
    "the root-only commands refuse a user who is not root before they touch the database",
    async () => {
      const root = "Run this command as root on the API host.";
      const owner = await run("pairing-owner.ts", ["example"], { DATABASE_URL: unreachableUrl });
      expect(owner.exitCode).toBe(1);
      expect(owner.stderr).toBe(root);
      const bindings = await run("provider-bindings.ts", [], { DATABASE_URL: unreachableUrl });
      expect(bindings.exitCode).toBe(1);
      expect(bindings.stderr).toBe(root);
      const fleet = await run(
        "provision-fleet.ts",
        [],
        { DATABASE_URL: unreachableUrl },
        { stdin: fleetSpec },
      );
      expect(fleet.exitCode).toBe(1);
      expect(fleet.stderr).toBe(root);
      const stargate = await run("provision-fleet.ts", ["--stargate-for"], {});
      expect(stargate.exitCode).toBe(1);
      expect(stargate.stderr).toBe(root);
    },
    60_000,
  );

  test("development sign-in is refused without AUTH_PROVIDERS=dev, and in production", async () => {
    const disabled = await run("dev-token.ts", [], { ...pairingEnv, DATABASE_URL: unreachableUrl });
    expect(disabled.exitCode).toBe(1);
    expect(disabled.stderr).toContain("Set AUTH_PROVIDERS=dev and ENABLE_DEV_AUTH=true");

    const production = await run("dev-token.ts", [], {
      DATABASE_URL: unreachableUrl,
      AUTH_PROVIDERS: "dev",
      ENABLE_DEV_AUTH: "true",
      NODE_ENV: "production",
    });
    expect(production.exitCode).not.toBe(0);
    expect(production.stderr).toContain("Dev auth is only available outside production");
  }, 60_000);

  test("provisioning refuses a configuration without pairing", async () => {
    const result = await run(
      "provision-fleet.ts",
      [],
      { AUTH_PROVIDERS: "workos", DATABASE_URL: unreachableUrl },
      { root: true, stdin: fleetSpec },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("AUTH_PROVIDERS must include pairing");
  }, 60_000);
});

for (const kind of ["sqlite", "postgres"] as const) {
  describe.skipIf(kind === "postgres" && !testDatabase)(`host commands on ${kind}`, () => {
    let target: Target;

    beforeAll(async () => {
      target = await openTarget(kind);
    });
    afterAll(async () => {
      await target?.drop();
    });

    test("a check before any migration fails or reports no history, and writes nothing", async () => {
      const result = await migrate(target, ["--check"]);
      if (kind === "sqlite") {
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("Could not read the database's migration history.");
        expect(existsSync(join(target.scratch, "subspace.sqlite"))).toBe(false);
      } else {
        expect(result.exitCode).toBe(3);
        expect(result.stdout).toContain("no migration history");
      }
    }, 60_000);

    test("applying the migrations succeeds, and the check then reports every migration", async () => {
      expect(await migrate(target)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      const checked = await migrate(target, ["--check"]);
      expect(checked.exitCode).toBe(0);
      expect(checked.stdout).toBe("The database has every migration this API needs.");
    }, 120_000);

    test("the membership and username commands save, rename, release and deactivate a member", async () => {
      const saved = await run(
        "member.ts",
        ["workos", "org_example", "user_example", "--name", "Example Operator", "--role", "admin"],
        target.env,
      );
      expect(saved).toEqual({ exitCode: 0, stdout: "Membership saved.", stderr: "" });

      const set = await run(
        "username.ts",
        ["workos", "org_example", "user_example", "example-operator"],
        target.env,
      );
      expect(set.stdout).toBe(
        "Username changed from example to example-operator; example is retired.",
      );
      const changed = await run(
        "username.ts",
        ["workos", "org_example", "user_example", "operator-one"],
        target.env,
      );
      expect(changed.stdout).toBe(
        "Username changed from example-operator to operator-one; example-operator is retired.",
      );
      const released = await run(
        "username.ts",
        ["--release", "workos", "org_example", "example-operator"],
        target.env,
      );
      expect(released).toEqual({
        exitCode: 0,
        stdout: "Released example-operator; it may be allocated or given again.",
        stderr: "",
      });
      const again = await run(
        "username.ts",
        ["--release", "workos", "org_example", "example-operator"],
        target.env,
      );
      expect(again.exitCode).toBe(1);
      expect(again.stderr).toBe("That name is not retired.");

      const deactivated = await run(
        "member.ts",
        ["workos", "org_example", "user_example", "--name", "Example Operator", "--deactivate"],
        target.env,
      );
      expect(deactivated).toEqual({ exitCode: 0, stdout: "Membership deactivated.", stderr: "" });
    }, 60_000);

    test("the owner bootstrap creates an owner, and a rerun revokes the earlier invite", async () => {
      const created = await run(
        "pairing-owner.ts",
        ["example", "--name", "Tamsin Pryor", "--email", "tamsin@example.com"],
        target.env,
        { root: true },
      );
      expect(created.exitCode).toBe(0);
      expect(created.stdout).toContain("Created organisation pairing:example.");
      expect(created.stdout).toContain("Created owner Tamsin Pryor");
      expect(created.stdout.split("\n").at(-1)).toMatch(/^spair1\./u);

      const rerun = await run("pairing-owner.ts", ["example"], target.env, { root: true });
      expect(rerun.exitCode).toBe(0);
      expect(rerun.stdout).toContain("Found organisation pairing:example.");
      expect(rerun.stdout).toContain("Revoked 1 earlier invite(s).");
    }, 60_000);

    test("the bindings command lists nothing linked, and releases an unlinked account as a no-op", async () => {
      const listed = await run("provider-bindings.ts", [], target.env, { root: true });
      expect(listed).toEqual({
        exitCode: 0,
        stdout: "No provider account is linked in any organisation.",
        stderr: "",
      });
      const released = await run(
        "provider-bindings.ts",
        ["--release", "pairing", "example", "workos", "org_missing"],
        target.env,
        { root: true },
      );
      expect(released).toEqual({
        exitCode: 0,
        stdout: "No account of workos:org_missing is linked in pairing:example.",
        stderr: "",
      });
    }, 60_000);

    test("fleet provisioning prints the enrolment grant as JSON", async () => {
      const provisioned = await run(
        "provision-fleet.ts",
        [],
        { ...target.env, ...pairingEnv },
        { root: true, stdin: fleetSpec },
      );
      expect(provisioned.exitCode).toBe(0);
      const result = JSON.parse(provisioned.stdout) as {
        fleetId: string;
        ownerId: string;
        ownerUsername: string;
        ownerCreated: boolean;
        deactivated: string[];
        grant: { token: string };
      };
      expect(result.fleetId).toMatch(uuid);
      expect(result.deactivated).toEqual([]);
      expect(result.ownerCreated).toBe(false);
      expect(result.grant.token.length).toBeGreaterThan(0);
      const [owner] = await target.query(
        `SELECT username FROM users WHERE id = '${result.ownerId}'`,
      );
      expect(result.ownerUsername).toBe(String(owner?.["username"]));

      // The real command takes deactivateMissing: the captain left out is deactivated.
      const retired = await run(
        "provision-fleet.ts",
        [],
        { ...target.env, ...pairingEnv },
        {
          root: true,
          stdin: JSON.stringify({
            ...JSON.parse(fleetSpec),
            captains: [],
            deactivateMissing: true,
          }),
        },
      );
      expect(retired.exitCode).toBe(0);
      expect(JSON.parse(retired.stdout).deactivated).toEqual(["aurora-vireo"]);
      const [vireo] = await target.query(
        "SELECT active FROM users WHERE display_name = 'aurora-vireo'",
      );
      expect(vireo).toBeDefined();
      expect(Boolean(vireo!["active"])).toBe(false);
    }, 60_000);

    test("Stargate registration preserves the rest of the catalogue and refuses replacement", async () => {
      const [fleet] = await target.query("SELECT id FROM fleets WHERE slug = 'aurora'");
      const fleetId = String(fleet?.["id"]);
      expect(fleetId).toMatch(uuid);
      const apply = (mode: string, value: unknown) =>
        run("provision-fleet.ts", [mode, fleetId], target.env, {
          root: true,
          stdin: JSON.stringify(value),
        });
      const services = { agentsview: "https://agentsview.example.com", providers: true };
      expect((await apply("--services-for", services)).exitCode).toBe(0);
      const state = () =>
        target.query(`
          SELECT stargate_origin, agentsview_origin, providers, version
          FROM fleet_service_catalogue JOIN fleet_access USING (fleet_id)
          WHERE fleet_id = '${fleetId}'
        `);
      const [before] = await state();
      const stargate = "https://stargate.example.com";
      expect((await apply("--stargate-for", { stargate: "https://localhost" })).exitCode).toBe(1);
      expect(await apply("--stargate-for", { stargate })).toEqual({
        exitCode: 0,
        stdout: JSON.stringify({ fleetId, registered: true }),
        stderr: "",
      });
      expect(await apply("--stargate-for", { stargate })).toEqual({
        exitCode: 0,
        stdout: JSON.stringify({ fleetId, registered: false }),
        stderr: "",
      });
      const conflict = await apply("--stargate-for", { stargate: "https://other.example.com" });
      expect(conflict.exitCode).toBe(1);
      expect(conflict.stderr).toBe("This fleet already has a different Stargate read origin.");
      expect(await state()).toEqual([{ ...before, stargate_origin: stargate }]);
    }, 60_000);

    test("development sign-in mints a token, and existing-only refuses a stranger", async () => {
      const minted = await run(
        "dev-token.ts",
        ["lead@example.com", "local", "Lead Example"],
        devEnv(target),
      );
      expect(minted.exitCode).toBe(0);
      expect(minted.stdout).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/u);

      const existing = await run("dev-token.ts", ["lead@example.com", "local", "Lead Example"], {
        ...devEnv(target),
        DEV_TOKEN_EXISTING_ONLY: "true",
      });
      expect(existing.exitCode).toBe(0);

      const stranger = await run(
        "dev-token.ts",
        ["stranger@example.com", "local", "Stranger Example"],
        { ...devEnv(target), DEV_TOKEN_EXISTING_ONLY: "true" },
      );
      expect(stranger.exitCode).toBe(4);
      expect(stranger.stderr).toContain("DEV_TOKEN_EXISTING_ONLY=true forbids adding one.");
    }, 60_000);

    test("existing-only admits the first sign-in to an empty tracker", async () => {
      await withTarget(kind, async (fresh) => {
        expect((await migrate(fresh)).exitCode).toBe(0);
        const admitted = await run("dev-token.ts", ["lead@example.com", "local", "Lead Example"], {
          ...devEnv(fresh),
          DEV_TOKEN_EXISTING_ONLY: "true",
        });
        expect(admitted.exitCode).toBe(0);
      });
    }, 120_000);

    test("a pending migration makes the check exit 3 and change nothing", async () => {
      await withTarget(kind, async (fresh) => {
        expect((await migrate(fresh)).exitCode).toBe(0);
        const table = ledgerOf(kind);
        await fresh.query(`DELETE FROM ${table} WHERE id = (SELECT max(id) FROM ${table})`);
        const before = await fresh.fingerprint();
        const checked = await migrate(fresh, ["--check"]);
        expect(checked.exitCode).toBe(3);
        expect(checked.stdout).toContain("lacks 1");
        expect(await fresh.fingerprint()).toBe(before);
      });
    }, 120_000);

    test("a migration the folder no longer has is reported and does not fail the check", async () => {
      await withTarget(kind, async (fresh) => {
        expect((await migrate(fresh)).exitCode).toBe(0);
        await fresh.query(
          `INSERT INTO ${ledgerOf(kind)} (hash, created_at, name) VALUES ('future', 0, 'future_migration')`,
        );
        const checked = await migrate(fresh, ["--check"]);
        expect(checked.exitCode).toBe(0);
        expect(checked.stdout).toContain("1 migration(s) this API does not know");
        expect(checked.stdout).toContain("The database has every migration this API needs.");
      });
    }, 120_000);

    test("competing apply commands record each migration once", async () => {
      await withTarget(kind, async (fresh) => {
        const [first, second] = await Promise.all([migrate(fresh), migrate(fresh)]);
        expect(first.exitCode).toBe(0);
        expect(second.exitCode).toBe(0);
        const [counts] = await fresh.query(
          `SELECT count(*) AS total, count(DISTINCT name) AS distinct_names FROM ${ledgerOf(kind)}`,
        );
        expect(counts?.total).toBe(counts?.distinct_names);
        expect((await migrate(fresh, ["--check"])).exitCode).toBe(0);
      });
    }, 120_000);
  });
}
