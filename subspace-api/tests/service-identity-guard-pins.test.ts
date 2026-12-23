/**
 * SUB-174 to-do 85 (D-00129-SUB condition 2): the service-identity guards, pinned as the migrated database holds them.
 * A change to a guard function's body or definition, or to a guard trigger's timing, event, table, WHEN or function,
 * fails here, on PostgreSQL and on SQLite, as does a dropped guard or a PostgreSQL trigger that is not enabled. Update a
 * pin only together with the migration that changes it, reviewed as a guard change.
 *
 * The PostgreSQL text is as pg_get_functiondef and pg_get_triggerdef print it on PostgreSQL 17, the version
 * compose.yaml pins; the SQLite text is sqlite_master.sql, the statement as its migration wrote it.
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

/** What differs from the pins: an empty list when every guard is as pinned. */
async function postgresDrift(client: pg.Client) {
  const drift: string[] = [];
  const { rows: functions } = await client.query<{ name: string; definition: string }>(
    `SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = ANY($1)`,
    [Object.keys(postgresFunctions)],
  );
  const { rows: triggers } = await client.query<{
    name: string;
    definition: string;
    enabled: string;
  }>(
    `SELECT tgname AS name, pg_get_triggerdef(oid) AS definition, tgenabled AS enabled FROM pg_trigger
       WHERE NOT tgisinternal AND tgname = ANY($1)`,
    [Object.keys(postgresTriggers)],
  );
  for (const [name, pinned] of Object.entries(postgresFunctions)) {
    const found = functions.filter((row) => row.name === name);
    if (found.length !== 1) drift.push(`function ${name}: ${found.length} definitions`);
    else if (found[0]!.definition !== pinned) drift.push(`function ${name}: changed`);
  }
  for (const [name, pinned] of Object.entries(postgresTriggers)) {
    const found = triggers.filter((row) => row.name === name);
    if (found.length !== 1) drift.push(`trigger ${name}: ${found.length} definitions`);
    else {
      if (found[0]!.definition !== pinned) drift.push(`trigger ${name}: changed`);
      if (found[0]!.enabled !== "O") drift.push(`trigger ${name}: tgenabled ${found[0]!.enabled}`);
    }
  }
  return drift;
}

function sqliteDrift(file: SqliteFile) {
  const rows = file
    .query(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'service\\_%' ESCAPE '\\'",
    )
    .all() as { name: string; sql: string }[];
  const drift = rows
    .filter((row) => !(row.name in sqliteTriggers))
    .map((row) => `trigger ${row.name}: not pinned`);
  for (const [name, pinned] of Object.entries(sqliteTriggers)) {
    const found = rows.find((row) => row.name === name);
    if (!found) drift.push(`trigger ${name}: missing`);
    else if (found.sql !== pinned) drift.push(`trigger ${name}: changed`);
  }
  return drift;
}

describe.skipIf(!testDatabase)("service-identity guard pins on PostgreSQL", () => {
  test("the migrated guards are as pinned", async () => {
    const database = await isolatedDatabase("guard_pins");
    try {
      expect(await postgresDrift(database.client)).toEqual([]);
    } finally {
      await database.drop();
    }
  }, 120000);

  test("a changed body, a changed WHEN, a disabled trigger and a dropped one each fail the pin", async () => {
    const database = await isolatedDatabase("guard_pins_drift");
    try {
      const { client } = database;
      const changed = postgresFunctions.subspace_service_credential_guard!.replace(
        "ARRAY['decisions']",
        "ARRAY['decisions', 'issues']",
      );
      expect(changed).not.toBe(postgresFunctions.subspace_service_credential_guard);
      await client.query(changed);
      const narrowed = postgresTriggers.subspace_service_credential_update!.replace(
        " OR (new.organisation_id IS DISTINCT FROM old.organisation_id)",
        "",
      );
      expect(narrowed).not.toBe(postgresTriggers.subspace_service_credential_update);
      await client.query("DROP TRIGGER subspace_service_credential_update ON agent_credentials");
      await client.query(narrowed);
      await client.query(
        "ALTER TABLE agent_credentials DISABLE TRIGGER subspace_service_credential_insert",
      );
      await client.query("DROP TRIGGER subspace_restore_service ON agent_credentials");
      expect(await postgresDrift(client)).toEqual([
        "function subspace_service_credential_guard: changed",
        "trigger subspace_restore_service: 0 definitions",
        "trigger subspace_service_credential_insert: tgenabled D",
        "trigger subspace_service_credential_update: changed",
      ]);
    } finally {
      await database.drop();
    }
  }, 120000);
});

describe("service-identity guard pins on SQLite", () => {
  test("the migrated guards are as pinned", async () => {
    const fixture = await isolatedSqliteDatabase();
    const file = new SqliteFile(fixture.path, { readonly: true });
    try {
      expect(sqliteDrift(file)).toEqual([]);
    } finally {
      file.close();
      await fixture.drop();
    }
  }, 60000);

  test("a changed WHEN, a dropped trigger and an added one each fail the pin", async () => {
    const fixture = await isolatedSqliteDatabase();
    const file = new SqliteFile(fixture.path);
    try {
      const changed = sqliteTriggers.service_credential_insert!.replace(
        "= 'decisions'",
        "IN ('decisions', 'issues')",
      );
      expect(changed).not.toBe(sqliteTriggers.service_credential_insert);
      file.run("DROP TRIGGER service_credential_insert");
      file.run(changed);
      file.run("DROP TRIGGER service_restore_insert_only");
      file.run("CREATE TRIGGER service_extra BEFORE DELETE ON users BEGIN SELECT 1; END");
      expect(sqliteDrift(file)).toEqual([
        "trigger service_extra: not pinned",
        "trigger service_credential_insert: changed",
        "trigger service_restore_insert_only: missing",
      ]);
    } finally {
      file.close();
      await fixture.drop();
    }
  }, 60000);
});
