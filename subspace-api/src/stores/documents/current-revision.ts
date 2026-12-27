import { getTableName } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import * as postgres from "../../schema";
import { currentDocumentRevision } from "./query";

/**
 * Each document's current revision, for a lateral join on PostgreSQL. A plain join scans every
 * revision of every document, those of issues included. It takes the table's name, so a query
 * reads the same columns on both engines.
 */
export const currentRevisionPostgres = new QueryBuilder()
  .select()
  .from(postgres.documentRevisions)
  .where(currentDocumentRevision(postgres))
  .limit(1)
  .as(getTableName(postgres.documentRevisions));
