import { existsSync } from "node:fs";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";

export type MigrationLockMode = "SHARE ROW EXCLUSIVE" | "ACCESS EXCLUSIVE";

/** Locks the PostgreSQL DDL needs on tables that may already be serving requests. */
const locks: Readonly<Record<string, Readonly<Record<string, MigrationLockMode>>>> = {
  "20261221131043_service_agents": {
    organisations: "SHARE ROW EXCLUSIVE",
    users: "SHARE ROW EXCLUSIVE",
    projects: "SHARE ROW EXCLUSIVE",
  },
  "20261221141231_service_credential_scope": { agent_credentials: "ACCESS EXCLUSIVE" },
  "20261221160459_service_identity_switch": {
    users: "SHARE ROW EXCLUSIVE",
    agent_credentials: "SHARE ROW EXCLUSIVE",
  },
};

/** A new database installs the baseline. An existing database reaches it through its old history. */
export function migrationLineage(folder: string) {
  const active = readMigrationFiles({ migrationsFolder: folder });
  if (!active.length) throw new Error("No migrations found.");
  const legacyFolder = join(folder, "legacy");
  const legacy = existsSync(legacyFolder)
    ? readMigrationFiles({ migrationsFolder: legacyFolder })
    : [];
  const baseline = legacy.length
    ? active.find(({ name }) => name.endsWith("_baseline"))
    : undefined;
  if (legacy.length && !baseline) throw new Error("Legacy migrations require a baseline.");
  return { active, baseline, legacy, legacyFolder };
}

export function migrationPlan(
  lineage: ReturnType<typeof migrationLineage>,
  applied: readonly string[],
) {
  const done = new Set(applied);
  const known = new Set([...lineage.active, ...lineage.legacy].map(({ name }) => name));
  const bridging =
    lineage.baseline &&
    !done.has(lineage.baseline.name) &&
    lineage.legacy.some(({ name }) => done.has(name))
      ? lineage.baseline
      : undefined;
  const pending = [...(bridging ? lineage.legacy : []), ...lineage.active].filter(
    ({ name }) => !done.has(name),
  );
  const pendingLocks = new Map<string, MigrationLockMode>();
  for (const { name } of pending) {
    for (const [table, mode] of Object.entries(locks[name] ?? {})) {
      if (pendingLocks.get(table) !== "ACCESS EXCLUSIVE") pendingLocks.set(table, mode);
    }
  }
  return {
    bridging,
    pending: pending.length,
    pendingLocks,
    unknown: [...done].filter((name) => !known.has(name)).length,
  };
}
