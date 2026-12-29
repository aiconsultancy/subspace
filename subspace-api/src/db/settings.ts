import { isAbsolute } from "node:path";
import { apiApplicationName, commitRevision } from "./api-revision";

type PostgresSelection = { readonly backend: "postgres"; readonly url: string };
type SqliteSelection = { readonly backend: "sqlite"; readonly path: string };
export type DatabaseSelection = PostgresSelection | SqliteSelection;
export type DatabaseSettings =
  | (PostgresSelection & { readonly poolSize: number; readonly applicationName?: string })
  | SqliteSelection;

/** Validate one backend's settings without opening a connection or file. */
export function databaseSelection(env: NodeJS.ProcessEnv): DatabaseSelection {
  const backend = env.DATABASE_BACKEND ?? "postgres";
  if (backend === "sqlite") {
    if (env.DATABASE_URL !== undefined)
      throw new Error("DATABASE_URL is not valid with DATABASE_BACKEND=sqlite.");
    if (env.DATABASE_POOL_SIZE !== undefined)
      throw new Error("DATABASE_POOL_SIZE is not valid with DATABASE_BACKEND=sqlite.");
    const path = env.SQLITE_DATABASE_PATH;
    if (!path || !isAbsolute(path) || path.includes("\0"))
      throw new Error("SQLITE_DATABASE_PATH must be an absolute file path.");
    return { backend, path };
  }
  if (backend !== "postgres") throw new Error("DATABASE_BACKEND must be postgres or sqlite.");
  if (env.SQLITE_DATABASE_PATH !== undefined)
    throw new Error("SQLITE_DATABASE_PATH requires DATABASE_BACKEND=sqlite.");
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  return { backend, url: env.DATABASE_URL };
}

/** The API's pool is configurable; commands use their own existing pool sizes. */
export function databaseSettings(env: NodeJS.ProcessEnv): DatabaseSettings {
  const selection = databaseSelection(env);
  if (selection.backend === "sqlite") return selection;
  const poolSize = Number(env.DATABASE_POOL_SIZE ?? 10);
  if (!Number.isInteger(poolSize) || poolSize < 2 || poolSize > 1000)
    throw new Error("DATABASE_POOL_SIZE must be an integer between 2 and 1000");
  const revision = env.SUBSPACE_API_REVISION;
  if (revision === undefined) return { ...selection, poolSize };
  if (!commitRevision.test(revision))
    throw new Error("SUBSPACE_API_REVISION must be a full lowercase commit SHA.");
  return { ...selection, poolSize, applicationName: apiApplicationName(revision) };
}
