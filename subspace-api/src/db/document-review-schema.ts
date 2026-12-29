import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  integer,
  sqliteTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { canonicalUuids, documents, organisations, users } from "./sqlite-schema";

const home = () => ({
  organisationId: text("organisation_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  homeKind: text("home_kind").notNull(),
  homeId: text("home_id").notNull(),
});

export const documentReviewPolicies = sqliteTable(
  "document_review_policies",
  {
    ...home(),
    version: integer().notNull(),
    mode: text().notNull(),
    reviewerIds: text("reviewer_ids").notNull(),
  },
  (t) => [
    ...canonicalUuids("document_review_policies", t.organisationId, t.homeId),
    primaryKey({ columns: [t.organisationId, t.homeKind, t.homeId] }),
    check("document_review_home", sql`${t.homeKind} in ('project', 'initiative')`),
    check("document_review_mode", sql`${t.mode} in ('off', 'home-managers', 'named')`),
  ],
);

// A request belongs to exactly one immutable draft. Only its decision fields change.
export const documentReviewDrafts = sqliteTable(
  "document_review_drafts",
  {
    ...home(),
    documentId: text("document_id").notNull(),
    number: integer().notNull(),
    policyVersion: integer("policy_version").notNull(),
    baseVersion: integer("base_version").notNull(),
    baseRevisionNumber: integer("base_revision_number").notNull(),
    title: text().notNull(),
    content: text().notNull(),
    restoredFromNumber: integer("restored_from_number"),
    authorId: text("author_id").notNull(),
    status: text().notNull(),
    requesterId: text("requester_id"),
    reviewerId: text("reviewer_id"),
    feedback: text(),
    passage: text(),
    publishedRevisionNumber: integer("published_revision_number"),
  },
  (t) => [
    ...canonicalUuids(
      "document_review_drafts",
      t.organisationId,
      t.homeId,
      t.documentId,
      t.authorId,
      t.requesterId,
      t.reviewerId,
    ),
    primaryKey({ columns: [t.organisationId, t.documentId, t.number] }),
    uniqueIndex("one_document_review_request")
      .on(t.organisationId, t.documentId)
      .where(sql`${t.status} = 'in-review'`),
    check(
      "document_review_status",
      sql`${t.status} in ('draft', 'in-review', 'changes-requested', 'approved', 'superseded')`,
    ),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
    ...[t.authorId, t.requesterId, t.reviewerId].map((column) =>
      foreignKey({
        columns: [t.organisationId, column],
        foreignColumns: [users.organisationId, users.id],
      }),
    ),
  ],
);
