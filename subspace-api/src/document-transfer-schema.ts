import {
  foreignKey,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { documents, organisations } from "./schema";

// One receipt per source revision. Equal text may give several receipts for one published revision.
export const documentSources = pgTable(
  "document_sources",
  {
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    homeKind: text("home_kind").notNull(),
    homeId: uuid("home_id").notNull(),
    sourceSystem: text("source_system").notNull(),
    sourcePath: text("source_path").notNull(),
    sourceRevision: text("source_revision").notNull(),
    documentId: uuid("document_id").notNull(),
    sequence: integer("sequence").notNull(),
    revisionNumber: integer("revision_number"),
    draftNumber: integer("draft_number"),
    digest: text("digest").notNull(),
  },
  (t) => [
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
