import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { InboxCursorAnchor } from "../../paging";
import type { projectUpdates, users } from "../../schema";
import type { AuditFields } from "../audit/contract";
import type { ProjectReads } from "../project-access/contract";

export type UpdateRow = typeof projectUpdates.$inferSelect;
export type UpdateHealth = UpdateRow["health"];
/** An update with its author, as either backend returns them. */
export type UpdateEntry = { readonly row: UpdateRow; readonly author: typeof users.$inferSelect };

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type ProjectUpdatePage = {
  readonly updateId?: string;
  readonly after?: InboxCursorAnchor;
  readonly limit?: number;
};

/** The reads that listing and mention validation make. */
export type ProjectUpdateReads = ProjectReads & {
  readonly updates: (
    organisationId: string,
    projectId: string,
    page?: ProjectUpdatePage,
  ) => Query<readonly UpdateEntry[]>;
  readonly mentionPeople: (member: Member, ids: string[]) => Query<readonly Member[]>;
};

/**
 * The reads and writes one update change makes in one transaction. The caller holds the write
 * lock for the whole change: PostgreSQL's organisation row lock, or SQLite's BEGIN IMMEDIATE.
 */
export type ProjectUpdateStore = ProjectUpdateReads & {
  readonly insert: (
    organisationId: string,
    projectId: string,
    authorId: string,
    fields: { readonly body: string; readonly health: UpdateHealth },
  ) => Query<UpdateRow | undefined>;
  readonly save: (
    organisationId: string,
    projectId: string,
    id: string,
    change: { readonly body: string; readonly health: UpdateHealth; readonly version: number },
  ) => Query<UpdateRow | undefined>;
  readonly remove: (organisationId: string, projectId: string, id: string) => Query<void>;
  readonly setProjectHealth: (
    organisationId: string,
    projectId: string,
    health: UpdateHealth | null,
  ) => Query<void>;
  readonly audit: (member: Member, fields: AuditFields) => Query<unknown>;
};
