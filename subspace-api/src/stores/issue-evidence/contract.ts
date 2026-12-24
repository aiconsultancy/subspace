import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { issueEvidenceSources } from "../../issue-evidence-sources";
import type { ProjectEvidence } from "../../project-evidence-model";
import type { issueEvidence, uploads } from "../../schema";
import type { RelayedCrew } from "../issue-activity/activity";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { IssueScopeReads, IssueScopeWrites } from "../issue-scope/contract";
import type { evidenceWriteRetryStore } from "./retries";
import type { ProjectEvidenceFilters, ProjectEvidencePosition } from "./project-query";

/** An evidence entry as either backend returns it. */
export type IssueEvidenceRow = typeof issueEvidence.$inferSelect;
/** An evidence screenshot: an `evidence` upload that names its entry. */
export type IssueEvidenceImageRow = typeof uploads.$inferSelect;

type ProjectEvidenceResult = typeof ProjectEvidence.Type;
export type ProjectEvidencePage = Pick<ProjectEvidenceResult, "summary" | "groups"> & {
  items: readonly Omit<ProjectEvidenceResult["items"][number], "evidence">[];
  previewIds: readonly string[];
  nextAnchor: { group: ProjectEvidencePosition["group"]; time: string; id: string } | null;
  revision: string;
};

/** The fields a person or agent writes on an entry. */
export type IssueEvidenceFields = {
  readonly title: string;
  readonly note: string | null;
  readonly pullRequestUrl: string | null;
  readonly commitSha: string | null;
};

export type NewIssueEvidence = IssueEvidenceFields & {
  readonly createdById: string;
  readonly idempotencyKey?: string | undefined;
  readonly source: (typeof issueEvidenceSources)[number];
  readonly relayedCrew: RelayedCrew | null;
};

/** An entry's new version and who changed it. Only the fields given are written. */
export type IssueEvidenceChange = {
  readonly [Field in keyof IssueEvidenceFields]?: IssueEvidenceFields[Field] | undefined;
} & {
  readonly version: number;
  readonly updatedById: string;
};

/** The file metadata of a screenshot reservation. */
export type NewIssueEvidenceImage = {
  readonly id: string;
  readonly uploadedById: string;
  readonly idempotencyKey?: string | undefined;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** An entry after a screenshot transition, at its new media revision, with its ready screenshots. */
export type IssueEvidenceSnapshot = {
  readonly entry: IssueEvidenceRow;
  readonly images: readonly IssueEvidenceImageRow[];
};

/** The screenshots one transition publishes and removes on an entry. */
export type IssueEvidenceImageChange = {
  /** Pending reservations for a new entry (`reservedFor` null) or for this entry. */
  readonly publish?: { readonly reservedFor: string | null; readonly mediaIds: readonly string[] };
  readonly remove?: readonly string[];
};

/** The reads an evidence list, a served screenshot and every write's preconditions use. */
export type IssueEvidenceReadStore = IssueScopeReads & {
  /**
   * Live entries of an issue, newest first, at most `limit`. With `after`, only those older than
   * that entry, compared with its own stored creation time so no precision is lost.
   */
  readonly entries: (
    organisationId: string,
    issueId: string,
    limit: number,
    after?: string,
    pullRequestUrl?: string,
  ) => Query<readonly IssueEvidenceRow[]>;
  /** The ready screenshots of the given entries, in upload order. */
  readonly images: (
    organisationId: string,
    evidenceIds: readonly string[],
  ) => Query<readonly IssueEvidenceImageRow[]>;
  /** The project page, totals, revision and selected preview IDs. */
  readonly projectPage: (
    organisationId: string,
    projectId: string,
    policy: InitiativePolicy | null,
    filters: ProjectEvidenceFilters,
    limit: number,
    after?: ProjectEvidencePosition,
  ) => Query<ProjectEvidencePage>;
  /** Live entries selected as previews, read within the caller's page snapshot. */
  readonly projectPreviews: (
    organisationId: string,
    ids: readonly string[],
  ) => Query<readonly IssueEvidenceRow[]>;
  /** A ready screenshot and its owning entry and issue. */
  readonly servedImage: (
    organisationId: string,
    mediaId: string,
  ) => Query<IssueEvidenceImageRow | undefined>;
  /** An entry, live or removed. */
  readonly entry: (
    organisationId: string,
    issueId: string,
    evidenceId: string,
  ) => Query<IssueEvidenceRow | undefined>;
};

/** The reads and writes of one evidence operation, in a single transaction. */
export type IssueEvidenceStore = IssueEvidenceReadStore &
  IssueScopeWrites & {
    readonly writeRetries: ReturnType<typeof evidenceWriteRetryStore>;
    readonly replayEntry: (
      organisationId: string,
      creatorId: string,
      key: string,
    ) => Query<IssueEvidenceRow | undefined>;
    readonly replayImage: (
      organisationId: string,
      evidenceId: string,
      uploaderId: string,
      key: string,
    ) => Query<IssueEvidenceImageRow | undefined>;
    readonly insert: (
      organisationId: string,
      issueId: string,
      entry: NewIssueEvidence,
    ) => Query<IssueEvidenceRow | undefined>;
    readonly update: (
      organisationId: string,
      issueId: string,
      evidenceId: string,
      change: IssueEvidenceChange,
    ) => Query<IssueEvidenceRow | undefined>;
    readonly discardPendingImage: (row: IssueEvidenceImageRow) => Query<void>;
    /**
     * Removes an entry and deletes its screenshots, advancing the media revision by the ready ones
     * it held, or returns nothing if the entry is not there.
     */
    readonly removeEntry: (
      organisationId: string,
      issueId: string,
      evidenceId: string,
      change: { readonly version: number; readonly removedById: string },
    ) => Query<IssueEvidenceSnapshot | undefined>;
    /** The pending and ready screenshots of an entry, which count towards its limit. */
    readonly activeImages: (
      organisationId: string,
      evidenceId: string,
    ) => Query<readonly Pick<IssueEvidenceImageRow, "id" | "state">[]>;
    /** Reserves blobs for a new entry (null) or an existing entry. */
    readonly reserveImages: (
      organisationId: string,
      issueId: string,
      evidenceId: string | null,
      images: readonly NewIssueEvidenceImage[],
    ) => Query<readonly IssueEvidenceImageRow[]>;
    readonly renewImageLease: (
      row: Pick<IssueEvidenceImageRow, "id" | "organisationId">,
      lease: Date,
    ) => Query<boolean>;
    /**
     * Publishes pending reservations onto the entry and deletes the listed screenshots, advancing
     * the media revision by every screenshot that changed, and returns those it published.
     */
    readonly changeImages: (
      organisationId: string,
      issueId: string,
      evidenceId: string,
      change: IssueEvidenceImageChange,
    ) => Query<IssueEvidenceSnapshot & { readonly published: readonly IssueEvidenceImageRow[] }>;
  };
