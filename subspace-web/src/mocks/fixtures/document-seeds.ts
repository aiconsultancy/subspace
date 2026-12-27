/** What a sample document holds, for the document fixtures of every project. */
import { organisationId, people, personOf } from "./people.ts";

import type { SavedRevision } from "./document-revisions.ts";
import type { FixturePerson } from "./people.ts";
import type {
  DocumentReviewStatus,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

/**
 * A project's or an initiative's document. The mock adds its home, and its
 * place among the pages there.
 */
export interface FixtureSavedDocument extends Omit<
  ProjectDocument,
  "home" | "path" | "childCount"
> {
  /** The projects that link to it, besides its home. */
  readonly linkedProjectKeys?: readonly string[];
  /** The revisions before the latest, newest first. */
  readonly earlier: readonly SavedRevision[];
}

export interface FixtureProjectDocument extends FixtureSavedDocument {
  readonly projectKey: string;
  readonly initiativeId?: never;
}

/** A document that an initiative holds. */
export interface FixtureInitiativeDocument extends FixtureSavedDocument {
  readonly initiativeId: string;
  readonly projectKey?: never;
}

export type FixtureHeldDocument =
  | FixtureInitiativeDocument
  | FixtureProjectDocument;

const saved = "2026-11-15T10:00:00Z";

/** The fields of a project document saved once, whose author was not recorded. */
export const savedOnce = {
  orgId: organisationId,
  version: 1,
  revisionNumber: 1,
  createdAt: saved,
  createdBy: personOf(people.ada),
  lastSavedAt: saved,
  lastSavedBy: null,
  archivedAt: null,
  archivedBy: null,
  documentType: null,
  parentId: null,
  mentions: [],
  media: [],
  subscription: { subscribed: false, explicitChoice: false },
  earlier: [],
};

export interface RevisionSeed {
  readonly title: string;
  readonly author: FixturePerson;
  readonly createdAt: string;
  /** What the author says changed. */
  readonly note?: string | null;
  readonly content: string;
}

export interface FixtureRevision extends RevisionSeed {
  readonly number: number;
  readonly note: string | null;
}

export interface FixtureIssueDocument {
  readonly id: string;
  readonly reference: string;
  readonly issueId: string;
  readonly type: "spec" | "requirements" | "design" | "general";
  readonly subtype: string | null;
  /** The organisation's own type, of the `general` review kind. */
  readonly documentTypeId?: string;
  readonly archivedAt: string | null;
  /** Oldest first. */
  readonly revisions: readonly FixtureRevision[];
  /** Required reviews by revision number; missing revisions require none. */
  readonly reviews: Readonly<
    Record<number, DocumentReviewStatus["requirements"]>
  >;
}

/** Revisions in order, numbered from 1. */
export function numbered(seeds: readonly RevisionSeed[]): FixtureRevision[] {
  return seeds.map((seed, index) => ({
    ...seed,
    number: index + 1,
    note: seed.note ?? null,
  }));
}
