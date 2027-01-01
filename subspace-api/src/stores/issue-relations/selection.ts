import type { SQL } from "drizzle-orm";
import type { Relation, RelationQuery } from "../../issue-contract";

export type LinkedRelationKind = typeof Relation.Type.kind;

// Keep the unfiltered cursor scope compatible with embedded and older relation pages.
export function relationFilters({ kind, includeArchived }: typeof RelationQuery.Type) {
  return { kind, includeArchived: includeArchived === false ? false : undefined };
}

export type LinkedRelationRow = {
  readonly id: string;
  readonly kind: LinkedRelationKind;
  readonly key: string;
};

export type LinkedRelationQuery = Pick<typeof RelationQuery.Type, "kind" | "includeArchived"> & {
  readonly organisationId: string;
  readonly issueId: string;
  readonly anchor?: string;
  readonly limit: number;
  /** Replaces the outgoing duplicate edge in a write reply, including when there was no edge. */
  readonly savedDuplicateId?: string | null;
  /** Restricts the linked issues to the caller's readable projects. Omitted when all are readable. */
  readonly visible?: SQL;
};
