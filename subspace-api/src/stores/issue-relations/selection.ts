import type { SQL } from "drizzle-orm";

export type LinkedRelationKind =
  | "blocks"
  | "blockedBy"
  | "relatedTo"
  | "duplicateOf"
  | "duplicatedBy";

export type LinkedRelationRow = {
  readonly id: string;
  readonly kind: LinkedRelationKind;
  readonly key: string;
};

export type LinkedRelationQuery = {
  readonly organisationId: string;
  readonly issueId: string;
  readonly anchor?: string;
  readonly limit: number;
  /** Restricts the linked issues to the caller's readable projects. Omitted when all are readable. */
  readonly visible?: SQL;
};
