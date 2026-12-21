import { existsSync } from "node:fs";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";

export interface MigrationStatus {
  readonly pending: readonly string[];
  readonly unknown: number;
}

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
  return {
    bridging,
    pending: [...(bridging ? lineage.legacy : []), ...lineage.active]
      .filter(({ name }) => !done.has(name))
      .map(({ name }) => name),
    unknown: [...done].filter((name) => !known.has(name)).length,
  };
}
