/**
 * SUB-174 to-dos 85 and 87 (D-00129-SUB condition 2): the service-identity guards, pinned as the migrated database
 * holds them. Each engine's inventory is read from the guarded tables, service_agents and agent_credentials (every
 * trigger on them), plus the named guards on users and their functions, and the effective agent_credentials_scopes
 * CHECK. One comparator reports what differs by name: a changed guard function, trigger or CHECK, a dropped one, an
 * overloaded or shadowing function, a PostgreSQL trigger that is not enabled, and any trigger on a guarded table that
 * is not pinned. Update a pin only together with the migration that changes it, reviewed as a guard change.
 *
 * The PostgreSQL text is as pg_get_functiondef, pg_get_triggerdef and pg_get_constraintdef print it on PostgreSQL
 * 17, the version compose.yaml pins, read with search_path set to public so the session's own path cannot change it;
 * the SQLite text is sqlite_master.sql, the statement as its migration wrote it.
 */
import { describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import type pg from "pg";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const lines = (...text: string[]) => text.join("\n");

const postgresFunctions: Record<string, string> = {
  subspace_restore_service: lines(
    "CREATE OR REPLACE FUNCTION public.subspace_restore_service()",
    " RETURNS trigger",
    " LANGUAGE plpgsql",
    "AS $function$",
    "BEGIN",
    "  IF TG_OP <> 'INSERT' OR NEW.revoked_at IS NOT NULL",
    "     OR NOT EXISTS (SELECT 1 FROM service_identity_switch WHERE id = 1 AND enabled)",
    "     OR NOT EXISTS (SELECT 1 FROM service_agents WHERE user_id = NEW.user_id AND organisation_id = NEW.organisation_id)",
    "     OR EXISTS (SELECT 1 FROM agent_credentials WHERE user_id = NEW.user_id AND id <> NEW.id AND revoked_at IS NULL) THEN",
    "    RAISE EXCEPTION 'Invalid service credential restore' USING ERRCODE = 'insufficient_privilege';",
    "  END IF;",
    "  UPDATE users SET active = true, deactivated_at = NULL, deactivated_by_id = NULL,",
    "    version = version + 1, updated_at = now()",
    "    WHERE id = NEW.user_id AND organisation_id = NEW.organisation_id AND NOT active;",
    "  IF NOT FOUND THEN",
    "    RAISE EXCEPTION 'Service identity must be retired' USING ERRCODE = 'insufficient_privilege';",
    "  END IF;",
    "  UPDATE agent_credentials SET restore_service = false WHERE id = NEW.id;",
    "  RETURN NULL;",
    "END;",
    "$function$",
    "",
  ),
  subspace_service_agent_guard: lines(
    "CREATE OR REPLACE FUNCTION public.subspace_service_agent_guard()",
    " RETURNS trigger",
    " LANGUAGE plpgsql",
    "AS $function$",
    "BEGIN",
    "  IF NOT EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.id) THEN",
    "    RETURN NEW;",
    "  END IF;",
    "  IF NEW.agent_rank IS DISTINCT FROM OLD.agent_rank OR NEW.agent_fleet IS DISTINCT FROM OLD.agent_fleet",
    "     OR NEW.agent_fleet_id IS DISTINCT FROM OLD.agent_fleet_id OR NEW.agent_ship IS DISTINCT FROM OLD.agent_ship",
    "     OR NEW.agent_ship_id IS DISTINCT FROM OLD.agent_ship_id OR NEW.agent_irc_nick IS DISTINCT FROM OLD.agent_irc_nick",
    "     OR NEW.username IS DISTINCT FROM OLD.username OR NEW.role IS DISTINCT FROM OLD.role",
    "     OR NEW.subject IS DISTINCT FROM OLD.subject OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id THEN",
    "    RAISE EXCEPTION 'A service identity''s rank, fleet, ship, IRC nick, username, role and subject cannot change.'",
    "      USING ERRCODE = 'insufficient_privilege';",
    "  END IF;",
    "  IF NEW.active AND NOT OLD.active AND NOT EXISTS (",
    "    SELECT 1 FROM agent_credentials c WHERE c.user_id = OLD.id AND c.organisation_id = OLD.organisation_id",
    "      AND c.restore_service AND c.revoked_at IS NULL",
    "  ) THEN",
    "    RAISE EXCEPTION 'A service identity cannot be reactivated without a new guarded key.'",
    "      USING ERRCODE = 'insufficient_privilege';",
    "  END IF;",
    "  RETURN NEW;",
    "END;",
    "$function$",
    "",
  ),
  subspace_service_credential_guard: lines(
    "CREATE OR REPLACE FUNCTION public.subspace_service_credential_guard()",
    " RETURNS trigger",
    " LANGUAGE plpgsql",
    "AS $function$",
    "BEGIN",
    "  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id)",
    "     AND (EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.user_id)",
    "          OR EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)) THEN",
    "    RAISE EXCEPTION 'A key cannot move to or from a service identity.' USING ERRCODE = 'insufficient_privilege';",
    "  END IF;",
    "  IF EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)",
    "     IS DISTINCT FROM (NEW.scopes = ARRAY['decisions']::text[]) THEN",
    "    RAISE EXCEPTION 'A service identity''s keys have the scope decisions alone, and no other key has it.'",
    "      USING ERRCODE = 'insufficient_privilege';",
    "  END IF;",
    "  RETURN NEW;",
    "END;",
    "$function$",
    "",
  ),
};

/** Each enabled (tgenabled 'O'). */
const postgresTriggers: Record<string, string> = {
  subspace_restore_service: lines(
    "CREATE TRIGGER subspace_restore_service AFTER INSERT OR UPDATE OF restore_service ON public.agent_credentials FOR EACH ROW WHEN (new.restore_service) EXECUTE FUNCTION subspace_restore_service()",
  ),
  subspace_service_agent_guard: lines(
    "CREATE TRIGGER subspace_service_agent_guard BEFORE UPDATE ON public.users FOR EACH ROW WHEN (((new.agent_rank IS DISTINCT FROM old.agent_rank) OR (new.agent_fleet IS DISTINCT FROM old.agent_fleet) OR (new.agent_fleet_id IS DISTINCT FROM old.agent_fleet_id) OR (new.agent_ship IS DISTINCT FROM old.agent_ship) OR (new.agent_ship_id IS DISTINCT FROM old.agent_ship_id) OR (new.agent_irc_nick IS DISTINCT FROM old.agent_irc_nick) OR (new.username IS DISTINCT FROM old.username) OR (new.role IS DISTINCT FROM old.role) OR (new.subject IS DISTINCT FROM old.subject) OR (new.organisation_id IS DISTINCT FROM old.organisation_id) OR (new.active AND (NOT old.active)))) EXECUTE FUNCTION subspace_service_agent_guard()",
  ),
  subspace_service_credential_insert: lines(
    "CREATE TRIGGER subspace_service_credential_insert BEFORE INSERT ON public.agent_credentials FOR EACH ROW EXECUTE FUNCTION subspace_service_credential_guard()",
  ),
  subspace_service_credential_update: lines(
    "CREATE TRIGGER subspace_service_credential_update BEFORE UPDATE OF scopes, user_id, organisation_id ON public.agent_credentials FOR EACH ROW WHEN (((new.scopes IS DISTINCT FROM old.scopes) OR (new.user_id IS DISTINCT FROM old.user_id) OR (new.organisation_id IS DISTINCT FROM old.organisation_id))) EXECUTE FUNCTION subspace_service_credential_guard()",
  ),
};

const sqliteTriggers: Record<string, string> = {
  service_agent_placement: lines(
    "CREATE TRIGGER `service_agent_placement` BEFORE UPDATE ON `users`",
    "FOR EACH ROW WHEN (NEW.agent_rank IS NOT OLD.agent_rank OR NEW.agent_fleet IS NOT OLD.agent_fleet",
    "  OR NEW.agent_fleet_id IS NOT OLD.agent_fleet_id OR NEW.agent_ship IS NOT OLD.agent_ship",
    "  OR NEW.agent_ship_id IS NOT OLD.agent_ship_id OR NEW.agent_irc_nick IS NOT OLD.agent_irc_nick",
    "  OR NEW.username IS NOT OLD.username OR NEW.role IS NOT OLD.role OR NEW.subject IS NOT OLD.subject",
    "  OR NEW.organisation_id IS NOT OLD.organisation_id)",
    "  AND EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.id)",
    "BEGIN",
    "  SELECT RAISE(ABORT, 'A service identity''s rank, fleet, ship, IRC nick, username, role and subject cannot change.');",
    "END",
  ),
  service_agent_reactivation: lines(
    "CREATE TRIGGER service_agent_reactivation BEFORE UPDATE OF active ON users",
    "FOR EACH ROW WHEN NEW.active = 1 AND OLD.active = 0",
    "  AND EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.id)",
    "  AND NOT EXISTS (SELECT 1 FROM agent_credentials c WHERE c.user_id = OLD.id AND c.organisation_id = OLD.organisation_id",
    "                  AND c.restore_service = 1 AND c.revoked_at IS NULL)",
    "BEGIN",
    "  SELECT RAISE(ABORT, 'A service identity cannot be reactivated without a new guarded key.');",
    "END",
  ),
  service_credential_insert: lines(
    "CREATE TRIGGER `service_credential_insert` BEFORE INSERT ON `agent_credentials`",
    "FOR EACH ROW WHEN EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)",
    "  IS NOT (json_array_length(NEW.scopes) = 1 AND json_extract(NEW.scopes, '$[0]') = 'decisions')",
    "BEGIN",
    "  SELECT RAISE(ABORT, 'A service identity''s keys have the scope decisions alone, and no other key has it.');",
    "END",
  ),
  service_credential_update: lines(
    "CREATE TRIGGER `service_credential_update` BEFORE UPDATE OF `scopes`, `user_id`, `organisation_id` ON `agent_credentials`",
    "FOR EACH ROW WHEN (NEW.user_id IS NOT OLD.user_id OR NEW.organisation_id IS NOT OLD.organisation_id",
    "    OR json(NEW.scopes) IS NOT json(OLD.scopes))",
    "  AND (EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.user_id)",
    "    OR EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)",
    "    OR EXISTS (SELECT 1 FROM json_each(NEW.scopes) WHERE value = 'decisions'))",
    "BEGIN",
    "  SELECT RAISE(ABORT, 'A service identity''s keys keep their agent and the scope decisions alone.');",
    "END",
  ),
  service_restore: lines(
    "CREATE TRIGGER service_restore AFTER INSERT ON agent_credentials",
    "FOR EACH ROW WHEN NEW.restore_service <> 0",
    "BEGIN",
    "  SELECT RAISE(ABORT, 'Invalid service credential restore')",
    "    WHERE NEW.restore_service <> 1 OR NEW.revoked_at IS NOT NULL",
    "       OR NOT EXISTS (SELECT 1 FROM service_identity_switch WHERE id = 1 AND enabled = 1)",
    "       OR NOT EXISTS (SELECT 1 FROM service_agents WHERE user_id = NEW.user_id AND organisation_id = NEW.organisation_id)",
    "       OR EXISTS (SELECT 1 FROM agent_credentials WHERE user_id = NEW.user_id AND id <> NEW.id AND revoked_at IS NULL);",
    "  UPDATE users SET active = 1, deactivated_at = NULL, deactivated_by_id = NULL,",
    "    version = version + 1, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)",
    "    WHERE id = NEW.user_id AND organisation_id = NEW.organisation_id AND active = 0;",
    "  SELECT RAISE(ABORT, 'Service identity must be retired') WHERE changes() <> 1;",
    "  UPDATE agent_credentials SET restore_service = 0 WHERE id = NEW.id;",
    "END",
  ),
  service_restore_insert_only: lines(
    "CREATE TRIGGER service_restore_insert_only BEFORE UPDATE OF restore_service ON agent_credentials",
    "FOR EACH ROW WHEN NEW.restore_service <> 0",
    "BEGIN",
    "  SELECT RAISE(ABORT, 'Only a new service key may restore the identity.');",
    "END",
  ),
};

/** The effective scope CHECK: decisions alone, or one or two of api and irc; never decisions with another. */
const postgresChecks: Record<string, string> = {
  agent_credentials_scopes:
    "CHECK ((((cardinality(scopes) >= 1) AND (cardinality(scopes) <= 2)) AND (scopes <@ ARRAY['api'::text, 'irc'::text, 'decisions'::text]) AND ((cardinality(scopes) = 1) OR (NOT ('decisions'::text = ANY (scopes))))))",
};

const sqliteChecks: Record<string, string> = {
  agent_credentials_scopes: `CONSTRAINT "agent_credentials_scopes" CHECK(json_valid("scopes") and json_type("scopes") = 'array' and json_array_length("scopes") between 1 and 2 and json_type("scopes", '$[0]') = 'text' and json_extract("scopes", '$[0]') in ('api', 'irc', 'decisions') and (json_array_length("scopes") < 2 or (json_type("scopes", '$[1]') = 'text' and json_extract("scopes", '$[0]') <> 'decisions' and json_extract("scopes", '$[1]') in ('api', 'irc'))))`,
};

const guardedTables = ["service_agents", "agent_credentials"];

type Found = { name: string; definition: string };

/** The one comparator: each pin found exactly once and unchanged, and nothing found that is not pinned. */
function compare(kind: string, pinned: Record<string, string>, found: Found[]) {
  const drift = found
    .filter((row) => !Object.hasOwn(pinned, row.name))
    .map((row) => `${kind} ${row.name}: not pinned`);
  for (const [name, definition] of Object.entries(pinned)) {
    const matches = found.filter((row) => row.name === name);
    if (matches.length === 0) drift.push(`${kind} ${name}: missing`);
    else if (matches.length > 1) drift.push(`${kind} ${name}: ${matches.length} definitions`);
    else if (matches[0]?.definition !== definition) drift.push(`${kind} ${name}: changed`);
  }
  return drift.toSorted();
}

/** What differs from the pins on PostgreSQL: an empty list when every guard is as pinned. */
async function postgresDrift(client: pg.Client) {
  await client.query("BEGIN READ ONLY");
  try {
    await client.query("SET LOCAL search_path = public");
    // Every function named like a guard, in any user schema: an overload or a shadowing copy shows as a second one.
    const functions = await client.query<Found>(
      `SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE p.proname = ANY($1) AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
      [Object.keys(postgresFunctions)],
    );
    // Every trigger on a guarded table, and the pinned guards on users.
    const triggers = await client.query<Found & { enabled: string }>(
      `SELECT t.tgname AS name, pg_get_triggerdef(t.oid) AS definition, t.tgenabled AS enabled
         FROM pg_catalog.pg_trigger t
         JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND n.nspname = 'public'
          AND (c.relname = ANY($1) OR (c.relname = 'users' AND t.tgname = ANY($2)))`,
      [guardedTables, Object.keys(postgresTriggers)],
    );
    const checks = await client.query<Found & { validated: boolean }>(
      `SELECT k.conname AS name, pg_get_constraintdef(k.oid) AS definition, k.convalidated AS validated
         FROM pg_catalog.pg_constraint k
        WHERE k.conrelid = 'public.agent_credentials'::regclass AND k.contype = 'c' AND k.conname = ANY($1)`,
      [Object.keys(postgresChecks)],
    );
    return [
      ...compare("function", postgresFunctions, functions.rows),
      ...compare("trigger", postgresTriggers, triggers.rows),
      ...triggers.rows
        .filter((row) => row.enabled !== "O")
        .map((row) => `trigger ${row.name}: tgenabled ${row.enabled}`),
      ...compare("check", postgresChecks, checks.rows),
      ...checks.rows
        .filter((row) => !row.validated)
        .map((row) => `check ${row.name}: not validated`),
    ].toSorted();
  } finally {
    await client.query("ROLLBACK");
  }
}

/** Each named CHECK clause in a CREATE TABLE statement, up to its balancing parenthesis. */
function sqliteCheckClauses(statement: string): Found[] {
  const found: Found[] = [];
  for (const match of statement.matchAll(/CONSTRAINT "([a-z_]+)" CHECK\(/g)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < statement.length; end += 1) {
      if (statement[end] === "(") depth += 1;
      else if (statement[end] === ")" && --depth === 0) break;
    }
    found.push({ name: match[1] ?? "", definition: statement.slice(match.index, end + 1) });
  }
  return found;
}

/** What differs from the pins on SQLite: an empty list when every guard is as pinned. */
function sqliteDrift(file: SqliteFile) {
  const triggers = file
    .query(
      `SELECT name, sql AS definition FROM sqlite_master
        WHERE type = 'trigger'
          AND (tbl_name IN ('service_agents', 'agent_credentials') OR name LIKE 'service!_%' ESCAPE '!')`,
    )
    .all() as Found[];
  const table = file
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_credentials'")
    .all() as { sql: string }[];
  const checks = table
    .flatMap((row) => sqliteCheckClauses(row.sql))
    .filter((check) => Object.hasOwn(sqliteChecks, check.name));
  return [
    ...compare("trigger", sqliteTriggers, triggers),
    ...compare("check", sqliteChecks, checks),
  ].toSorted();
}

async function withPostgres(prefix: string, use: (client: pg.Client) => Promise<void>) {
  const database = await isolatedDatabase(prefix);
  try {
    await use(database.client);
  } finally {
    await database.drop();
  }
}

async function withSqliteFile(use: (file: SqliteFile) => void | Promise<void>, readonly = false) {
  const fixture = await isolatedSqliteDatabase();
  try {
    const file = new SqliteFile(fixture.path, { readonly });
    try {
      await use(file);
    } finally {
      file.close();
    }
  } finally {
    await fixture.drop();
  }
}

/** Each scope list, and whether the effective CHECK accepts it. */
const scopeCases: [string[], boolean][] = [
  [["decisions"], true],
  [["api"], true],
  [["irc"], true],
  [["api", "irc"], true],
  [["irc", "api"], true],
  [["decisions", "api"], false],
  [["api", "decisions"], false],
  [["decisions", "irc"], false],
  [["irc", "decisions"], false],
  [["decisions", "decisions"], false],
];

describe.skipIf(!testDatabase)("service-identity guard pins on PostgreSQL", () => {
  test("the migrated guards are as pinned, whatever the session's search_path", async () => {
    await withPostgres("guard_pins", async (client) => {
      expect(await postgresDrift(client)).toEqual([]);
      await client.query("SET search_path = pg_catalog");
      expect(await postgresDrift(client)).toEqual([]);
    });
  }, 120000);

  test("a changed body or WHEN, a disabled or dropped trigger and an unexpected one each fail by name", async () => {
    await withPostgres("guard_pins_drift", async (client) => {
      await client.query(`
        CREATE OR REPLACE FUNCTION public.subspace_service_credential_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RETURN NEW;
        END;
        $$`);
      await client.query("DROP TRIGGER subspace_service_credential_update ON agent_credentials");
      await client.query(`
        CREATE TRIGGER subspace_service_credential_update BEFORE UPDATE OF scopes ON agent_credentials
          FOR EACH ROW EXECUTE FUNCTION subspace_service_credential_guard()`);
      await client.query(
        "ALTER TABLE agent_credentials DISABLE TRIGGER subspace_service_credential_insert",
      );
      await client.query("DROP TRIGGER subspace_restore_service ON agent_credentials");
      await client.query(`
        CREATE FUNCTION public.fixture_noop() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RETURN NEW;
        END;
        $$`);
      await client.query(`
        CREATE TRIGGER fixture_agents_extra BEFORE UPDATE ON service_agents
          FOR EACH ROW EXECUTE FUNCTION fixture_noop()`);
      await client.query(`
        CREATE TRIGGER fixture_credentials_extra BEFORE DELETE ON agent_credentials
          FOR EACH ROW EXECUTE FUNCTION fixture_noop()`);
      expect(await postgresDrift(client)).toEqual([
        "function subspace_service_credential_guard: changed",
        "trigger fixture_agents_extra: not pinned",
        "trigger fixture_credentials_extra: not pinned",
        "trigger subspace_restore_service: missing",
        "trigger subspace_service_credential_insert: tgenabled D",
        "trigger subspace_service_credential_update: changed",
      ]);
    });
  }, 120000);

  test("a dropped guard function, an overload and a shadowing copy each fail by name", async () => {
    await withPostgres("guard_pins_functions", async (client) => {
      await client.query("DROP TRIGGER subspace_restore_service ON agent_credentials");
      await client.query("DROP FUNCTION public.subspace_restore_service()");
      await client.query(
        "CREATE FUNCTION public.subspace_service_agent_guard(example integer) RETURNS integer LANGUAGE sql AS 'SELECT example'",
      );
      await client.query("CREATE SCHEMA fixture_shadow");
      await client.query(`
        CREATE FUNCTION fixture_shadow.subspace_service_credential_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RETURN NEW;
        END;
        $$`);
      expect(await postgresDrift(client)).toEqual([
        "function subspace_restore_service: missing",
        "function subspace_service_agent_guard: 2 definitions",
        "function subspace_service_credential_guard: 2 definitions",
        "trigger subspace_restore_service: missing",
      ]);
    });
  }, 120000);

  test("a dropped scope CHECK and a changed one each fail by name", async () => {
    await withPostgres("guard_pins_check", async (client) => {
      await client.query("ALTER TABLE agent_credentials DROP CONSTRAINT agent_credentials_scopes");
      expect(await postgresDrift(client)).toEqual(["check agent_credentials_scopes: missing"]);
      await client.query(`
        ALTER TABLE agent_credentials ADD CONSTRAINT agent_credentials_scopes
          CHECK (cardinality(scopes) BETWEEN 1 AND 2 AND scopes <@ ARRAY['api', 'irc', 'decisions']::text[])`);
      expect(await postgresDrift(client)).toEqual(["check agent_credentials_scopes: changed"]);
    });
  }, 120000);

  test("the scope CHECK alone accepts decisions alone and api or irc, and refuses decisions with either", async () => {
    await withPostgres("guard_pins_scopes", async (client) => {
      // Only the CHECK decides here: the guard triggers, which also tie decisions to service identities, are off.
      await client.query("ALTER TABLE agent_credentials DISABLE TRIGGER USER");
      const organisation = await client.query<{ id: string }>(
        "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'guard-pins') RETURNING id",
      );
      const user = await client.query<{ id: string }>(
        `INSERT INTO users (organisation_id, subject, display_name, role)
         VALUES ($1, 'owner@example.com', 'Owner', 'admin') RETURNING id`,
        [organisation.rows[0]?.id],
      );
      const ids = [organisation.rows[0]?.id, user.rows[0]?.id];
      expect(ids.every((id) => typeof id === "string")).toBe(true);
      const outcome = async (statement: string, values: unknown[]) => {
        await client.query("SAVEPOINT attempt");
        try {
          await client.query(statement, values);
          return "accepted";
        } catch (error) {
          return (error as { constraint?: string }).constraint ?? String(error);
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT attempt");
        }
      };
      await client.query("BEGIN");
      try {
        for (const [index, [scopes, accepted]] of scopeCases.entries()) {
          const expected = accepted ? "accepted" : "agent_credentials_scopes";
          const inserted = await outcome(
            `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
             VALUES ($1, $2, $3, 'EdDSA', 'certificate', 'key', $4)`,
            [...ids, index.toString(16).padStart(64, "a"), scopes],
          );
          expect([scopes, inserted]).toEqual([scopes, expected]);
          const fingerprint = index.toString(16).padStart(64, "b");
          await client.query(
            `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
             VALUES ($1, $2, $3, 'EdDSA', 'certificate', 'key', '{api}')`,
            [...ids, fingerprint],
          );
          const updated = await outcome(
            "UPDATE agent_credentials SET scopes = $1 WHERE fingerprint = $2",
            [scopes, fingerprint],
          );
          expect([scopes, updated]).toEqual([scopes, expected]);
        }
      } finally {
        await client.query("ROLLBACK");
      }
    });
  }, 120000);
});

describe("service-identity guard pins on SQLite", () => {
  test("the migrated guards are as pinned", async () => {
    await withSqliteFile((file) => {
      expect(sqliteDrift(file)).toEqual([]);
    }, true);
  }, 60000);

  test("a changed WHEN, a dropped trigger and unexpected ones each fail by name", async () => {
    await withSqliteFile((file) => {
      file.run("DROP TRIGGER service_credential_insert");
      file.run(`
        CREATE TRIGGER service_credential_insert BEFORE INSERT ON agent_credentials
        FOR EACH ROW WHEN json_extract(NEW.scopes, '$[0]') = 'decisions'
        BEGIN
          SELECT RAISE(ABORT, 'changed');
        END`);
      file.run("DROP TRIGGER service_restore_insert_only");
      file.run("CREATE TRIGGER service_extra BEFORE DELETE ON users BEGIN SELECT 1; END");
      file.run(
        "CREATE TRIGGER fixture_agents_extra BEFORE DELETE ON service_agents BEGIN SELECT 1; END",
      );
      file.run(
        "CREATE TRIGGER fixture_credentials_extra BEFORE DELETE ON agent_credentials BEGIN SELECT 1; END",
      );
      expect(sqliteDrift(file)).toEqual([
        "trigger fixture_agents_extra: not pinned",
        "trigger fixture_credentials_extra: not pinned",
        "trigger service_credential_insert: changed",
        "trigger service_extra: not pinned",
        "trigger service_restore_insert_only: missing",
      ]);
    });
  }, 60000);

  test("a dropped scope CHECK and a changed one each fail by name", async () => {
    await withSqliteFile((file) => {
      // SQLite cannot drop or alter a CHECK in place: rebuild the table, as a migration would, from its own statement.
      // Dropping the table drops its triggers too, so only the CHECK lines are compared here.
      const rebuild = (from: string, to: string) => {
        const [table] = file
          .query(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_credentials'",
          )
          .all() as { sql: string }[];
        const statement = table?.sql.replace(
          'CREATE TABLE "agent_credentials"',
          'CREATE TABLE "agent_credentials_new"',
        );
        expect(statement?.includes(from)).toBe(true);
        file.run("PRAGMA foreign_keys = OFF");
        file.run("PRAGMA legacy_alter_table = ON"); // the rename leaves other tables' triggers unparsed
        file.run(statement?.replace(from, to) ?? "");
        file.run("INSERT INTO agent_credentials_new SELECT * FROM agent_credentials");
        file.run("DROP TABLE agent_credentials");
        file.run("ALTER TABLE agent_credentials_new RENAME TO agent_credentials");
      };
      const checkDrift = () => sqliteDrift(file).filter((line) => line.startsWith("check "));
      rebuild(
        `CONSTRAINT "agent_credentials_scopes" CHECK(`,
        `CONSTRAINT "agent_credentials_scope_list" CHECK(`,
      );
      expect(checkDrift()).toEqual(["check agent_credentials_scopes: missing"]);
      rebuild(
        `CONSTRAINT "agent_credentials_scope_list" CHECK(`,
        `CONSTRAINT "agent_credentials_scopes" CHECK(`,
      );
      expect(checkDrift()).toEqual([]);
      rebuild(`json_extract("scopes", '$[0]') <> 'decisions' and `, "");
      expect(checkDrift()).toEqual(["check agent_credentials_scopes: changed"]);
    });
  }, 60000);

  test("the scope CHECK alone accepts decisions alone and api or irc, and refuses decisions with either", async () => {
    await withSqliteFile((file) => {
      // Only the CHECK decides here: the guard triggers, which also tie decisions to service identities, are dropped.
      for (const { name } of file
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'agent_credentials'",
        )
        .all() as { name: string }[]) {
        file.run(`DROP TRIGGER "${name}"`);
      }
      const organisation = file
        .query(
          "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'guard-pins') RETURNING id",
        )
        .get() as { id: string } | null;
      const user = file
        .query(
          `INSERT INTO users (organisation_id, subject, display_name, role)
           VALUES (?, 'owner@example.com', 'Owner', 'admin') RETURNING id`,
        )
        .get(organisation?.id ?? null) as { id: string } | null;
      expect([typeof organisation?.id, typeof user?.id]).toEqual(["string", "string"]);
      const outcome = (statement: string, values: (string | null)[]) => {
        file.run("SAVEPOINT attempt");
        try {
          file.run(statement, values);
          return "accepted";
        } catch (error) {
          const found = /CHECK constraint failed: (\w+)/.exec(String(error));
          return found?.[1] ?? String(error);
        } finally {
          file.run("ROLLBACK TO attempt");
          file.run("RELEASE attempt");
        }
      };
      const ids = [organisation?.id ?? null, user?.id ?? null];
      for (const [index, [scopes, accepted]] of scopeCases.entries()) {
        const expected = accepted ? "accepted" : "agent_credentials_scopes";
        const inserted = outcome(
          `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
           VALUES (?, ?, ?, 'EdDSA', 'certificate', 'key', ?)`,
          [...ids, index.toString(16).padStart(64, "a"), JSON.stringify(scopes)],
        );
        expect([scopes, inserted]).toEqual([scopes, expected]);
        file.run(
          `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
           VALUES (?, ?, ?, 'EdDSA', 'certificate', 'key', '["api"]')`,
          [...ids, index.toString(16).padStart(64, "b")],
        );
        const updated = outcome("UPDATE agent_credentials SET scopes = ? WHERE fingerprint = ?", [
          JSON.stringify(scopes),
          index.toString(16).padStart(64, "b"),
        ]);
        expect([scopes, updated]).toEqual([scopes, expected]);
      }
    });
  }, 60000);
});
