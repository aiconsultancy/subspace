import {
  foreignKey,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { canonicalUuids, documents, organisations } from "./sqlite-schema";

// One receipt per source revision. Equal text may give several receipts for one published revision.
export const documentSources = sqliteTable(
  "document_sources",
  {
    organisationId: text("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    homeKind: text("home_kind").notNull(),
    homeId: text("home_id").notNull(),
    sourceSystem: text("source_system").notNull(),
    sourcePath: text("source_path").notNull(),
    sourceRevision: text("source_revision").notNull(),
    documentId: text("document_id").notNull(),
    sequence: integer("sequence").notNull(),
    revisionNumber: integer("revision_number"),
    draftNumber: integer("draft_number"),
    digest: text("digest").notNull(),
  },
  (t) => [
    ...canonicalUuids("document_sources", t.organisationId, t.homeId, t.documentId),
    primaryKey({
      columns: [
        t.organisationId,
        t.homeKind,
        t.homeId,
        t.sourceSystem,
        t.sourcePath,
        t.sourceRevision,
      ],
    }),
    uniqueIndex("document_sources_history").on(t.organisationId, t.documentId, t.sequence),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
  ],
);
