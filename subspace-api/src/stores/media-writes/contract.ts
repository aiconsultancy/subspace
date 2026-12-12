import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { AuditFields } from "../audit/contract";
import type { ChatUploadStore, UploadIdentity } from "../chat-uploads/contract";
import type { IssueRow, ProjectRow, RemovalCheck, UploadRow } from "../media-reads/contract";
import type { ProjectLookup } from "../project-lookup/lookup";
import type { MediaOwnerType } from "../uploads/query";

export type MediaKind = "image" | "file";

type Problem = ReturnType<typeof problem>;
type StoreError = EffectDrizzleQueryError | SqlError;

/** The facts of a file the caller has checked and hashed before anything is written. */
export type ReservedFile = {
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
};

/** A pending or ready upload, found by its organisation, ID, kind and owner, and optionally its issue or project. */
export type UploadScope = {
  readonly organisationId: string;
  readonly id: string;
  readonly kind: MediaKind;
  readonly owner: MediaOwnerType;
  readonly issueId?: string;
  readonly projectId?: string;
};

/** A new image or file. Exactly one of `issueId` and `projectId` names its owner. */
export type NewUpload = {
  readonly organisationId: string;
  readonly kind: MediaKind;
  readonly uploadedById: string;
  readonly issueId: string | null;
  readonly projectId: string | null;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
};

/**
 * The statements of one media write, run on the connection or transaction the caller opened.
 * Whether a statement locks the upload row is the engine's choice: PostgreSQL's `FOR UPDATE`, or
 * SQLite's `BEGIN IMMEDIATE` write lock that the transaction already holds.
 */
export type MediaWriteOps = {
  /** Takes the organisation's issue write lock first: PostgreSQL's row lock, or nothing under BEGIN IMMEDIATE. */
  readonly lockIssues: (organisationId: string) => Effect.Effect<void, StoreError>;
  /** The issue the member can read, as the read path resolves it. */
  readonly readableIssue: (
    member: Member,
    reference: string,
  ) => Effect.Effect<IssueRow | undefined, StoreError | ReturnType<typeof problem<404>>>;
  /** The project the member can read under its initiative scope, as the project reads resolve it. */
  readonly readableProject: (
    member: Member,
    reference: string,
  ) => Effect.Effect<ProjectRow | undefined, StoreError | Problem>;
  readonly projectByReference: (
    organisationId: string,
    reference: string,
  ) => Effect.Effect<ProjectLookup | null, StoreError>;
  /** Refuses the write unless the member may change the project under its initiative scope. */
  readonly requireProjectWrite: (
    member: Member,
    project: ProjectLookup["project"],
  ) => Effect.Effect<void, StoreError | Problem>;
  readonly lockUpload: (scope: UploadScope) => Effect.Effect<UploadRow | undefined, StoreError>;
  readonly insertPending: (upload: NewUpload) => Effect.Effect<UploadRow | undefined, StoreError>;
  readonly findOriginal: (upload: NewUpload) => Effect.Effect<UploadRow | undefined, StoreError>;
  readonly markReady: ChatUploadStore["markReady"];
  readonly setState: (
    scope: UploadScope,
    state: "ready" | "removed" | "deleted",
  ) => Effect.Effect<void, StoreError>;
  readonly removal: RemovalCheck;
  /** Records an audit row in the same transaction as the change. */
  readonly audit: (member: Member, fields: AuditFields) => Effect.Effect<void, StoreError>;
};

/** The media writes of one engine. Each method opens the transaction its engine needs, if any. */
export type MediaWriteStore = {
  readonly reserve: (
    member: Member,
    reference: string,
    kind: MediaKind,
    file: ReservedFile,
    reuseOriginal?: boolean,
  ) => Effect.Effect<UploadRow, StoreError | Problem>;
  /** Reserves a project's file. Only a member who may write the project can reserve one. */
  readonly reserveProject: (
    member: Member,
    reference: string,
    file: ReservedFile,
  ) => Effect.Effect<UploadRow, StoreError | Problem>;
  /**
   * Makes a reserved issue or project file ready. The owner's checks run in the same transaction as
   * the change, so an archive or access change after the reservation is refused.
   */
  readonly publish: (
    member: Member,
    row: UploadRow,
  ) => Effect.Effect<UploadRow | undefined, StoreError | Problem>;
  readonly stateOf: ChatUploadStore["stateOf"];
  readonly discardPending: (row: UploadIdentity) => Effect.Effect<void, StoreError>;
  readonly remove: (
    member: Member,
    id: string,
    kind: MediaKind,
    recoverable: boolean,
  ) => Effect.Effect<boolean, StoreError | Problem>;
  /** Deletes a project's file. Its bytes go with the next upload cleanup. */
  readonly removeProject: (
    member: Member,
    reference: string,
    id: string,
  ) => Effect.Effect<boolean, StoreError | Problem>;
  readonly restore: (
    member: Member,
    reference: string,
    id: string,
  ) => Effect.Effect<boolean, StoreError | Problem>;
};
