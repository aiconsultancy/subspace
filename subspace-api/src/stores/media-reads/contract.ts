import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { IssueForMediaRemoval } from "../../issue-media";
import type { problem } from "../../problems";
import type { issues, projects, uploads, users } from "../../schema";

export type MediaFilter = {
  readonly kind: "image" | "file" | "all";
  readonly state: "ready" | "removed";
};
export type IssueRow = typeof issues.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type UploadRow = typeof uploads.$inferSelect;
export type UploaderRow = typeof users.$inferSelect;
export type MediaRow = { readonly upload: UploadRow; readonly uploader: UploaderRow };

export type RemovalCheck = (
  issue: IssueForMediaRemoval,
  ids: readonly string[],
) => Effect.Effect<(id: string) => "archived" | "linked" | "available", EffectDrizzleQueryError>;

export type IssueMediaScope = {
  readonly issue: IssueRow | undefined;
  readonly rows: readonly (MediaRow & { projectArchivedAt: Date | null })[];
  readonly removal: RemovalCheck;
};

/** A project's ready files, optionally only those one person uploaded. */
export type ProjectMediaFilter = { readonly uploadedById?: string };

export type ProjectFile = MediaRow & { readonly project: ProjectRow };

export type ProjectMediaScope = {
  readonly project: ProjectRow | undefined;
  readonly rows: readonly MediaRow[];
};

type StoreError = EffectDrizzleQueryError | SqlError | ReturnType<typeof problem<404>>;

export type MediaReadStore = {
  /** The media of an issue the member can read. An unreadable issue gives no issue and no rows. */
  readonly issueMedia: <A, E>(
    member: Member,
    reference: string,
    filter: MediaFilter,
    read: (scope: IssueMediaScope) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | StoreError>;
  /** The ready files of a project the member can read. An unreadable project gives no project and no rows. */
  readonly projectMedia: <A, E>(
    member: Member,
    reference: string,
    filter: ProjectMediaFilter,
    read: (scope: ProjectMediaScope) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | StoreError>;
  /**
   * A ready project file by its ID, with its uploader and its project. A file whose project the
   * member cannot read under their initiative scope is not found.
   */
  readonly projectFile: (
    member: Member,
    id: string,
  ) => Effect.Effect<ProjectFile | undefined, StoreError>;
  readonly readyMedia: (
    organisationId: string,
    id: string,
    kind?: "image" | "file",
  ) => Effect.Effect<UploadRow | undefined, EffectDrizzleQueryError>;
  /** The issue the member can read under its initiative scope, or nothing. */
  readonly readableIssue: (
    member: Member,
    reference: string,
  ) => Effect.Effect<IssueRow | undefined, StoreError>;
  /** Whether the member's initiative scope limits what they see. Administrators and organisation mode are not limited. */
  readonly scopedAccess: (member: Member) => Effect.Effect<boolean, StoreError>;
};
