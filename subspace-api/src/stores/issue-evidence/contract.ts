import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { issueEvidenceSources } from "../../issue-evidence-sources";
import type { ProjectEvidence } from "../../project-evidence-model";
import type { issueEvidence, uploads } from "../../schema";
import type { RelayedCrew } from "../issue-activity/activity";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { IssueScopeReads, IssueScopeWrites } from "../issue-scope/contract";
import type { ProjectEvidenceFilters, ProjectEvidencePosition } from "./project-query";

/** An evidence entry as either backend returns it. */
export type IssueEvidenceRow = typeof issueEvidence.$inferSelect;
/** An evidence screenshot: an `evidence` upload that names its entry. */
export type IssueEvidenceImageRow = typeof uploads.$inferSelect;

type ProjectEvidenceResult = typeof ProjectEvidence.Type;
export type ProjectEvidencePage = Pick<ProjectEvidenceResult, "summary" | "groups"> & {
  items: readonly Omit<ProjectEvidenceResult["items"][number], "evidence">[];
  previewEntries: readonly IssueEvidenceRow[];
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

/** The upload row of a checked and hashed screenshot, and the entry it belongs to. */
export type NewIssueEvidenceImage = {
  readonly evidenceId: string;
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
  ) => Query<readonly IssueEvidenceRow[]>;
  /** The ready screenshots of the given entries, in upload order. */
  readonly images: (
    organisationId: string,
    evidenceIds: readonly string[],
  ) => Query<readonly IssueEvidenceImageRow[]>;
  /** The project page, totals, revision and selected previews from the same read snapshot. */
  readonly projectPage: (
    organisationId: string,
    projectId: string,
    policy: InitiativePolicy | null,
    filters: ProjectEvidenceFilters,
    limit: number,
    after?: ProjectEvidencePosition,
  ) => Query<ProjectEvidencePage>;
  /** A ready screenshot of the entry on the issue. */
  readonly servedImage: (
    organisationId: string,
    issueId: string,
    evidenceId: string,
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
    readonly imageCount: (organisationId: string, evidenceId: string) => Query<number>;
    readonly insertPendingImage: (
      organisationId: string,
      issueId: string,
      image: NewIssueEvidenceImage,
    ) => Query<IssueEvidenceImageRow | undefined>;
    /**
     * Makes a pending screenshot of the entry ready and advances the media revision, or returns
     * nothing if it is no longer pending.
     */
    readonly publishImage: (
      organisationId: string,
      issueId: string,
      evidenceId: string,
      mediaId: string,
    ) => Query<(IssueEvidenceSnapshot & { readonly image: IssueEvidenceImageRow }) | undefined>;
    /**
     * Deletes a ready screenshot of the entry, so it is no longer listed or served and the cleanup
     * removes its bytes, and advances the media revision. Returns nothing if it is not ready.
     */
    readonly removeImage: (
      organisationId: string,
      issueId: string,
      evidenceId: string,
      mediaId: string,
    ) => Query<IssueEvidenceSnapshot | undefined>;
  };
