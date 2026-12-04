import { and, eq } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type OwnershipTable =
  | typeof postgres.users
  | typeof sqlite.users
  | typeof postgres.projects
  | typeof sqlite.projects
  | typeof postgres.initiatives
  | typeof sqlite.initiatives;

// Bind UUIDs through the native columns, including SQLite's canonical UUID codec.
export const ownershipRowScope = (table: OwnershipTable, organisationId: string, id: string) =>
  and(eq(table.organisationId, organisationId), eq(table.id, id));
