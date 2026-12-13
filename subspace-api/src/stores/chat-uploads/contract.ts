import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { uploads } from "../../schema";
import type { UploadCleanup } from "../upload-cleanup/cleanup";

export type UploadRow = typeof uploads.$inferSelect;
export type UploadState = UploadRow["state"];
export type UploadIdentity = Pick<UploadRow, "id" | "organisationId">;
type Reservation = Pick<
  UploadRow,
  "organisationId" | "uploadedById" | "fileName" | "contentType" | "sizeBytes" | "sha256"
> & {
  clientId: string;
  /** The issue a shared attachment came from. Reads of the chat upload must still see that issue. */
  sourceIssueId: string | null;
  chatSourceVerified: boolean;
  expiresAt: Date;
};

export type ChatUploadStore = {
  readonly reserve: (
    input: Reservation,
  ) => Effect.Effect<UploadRow | undefined, EffectDrizzleQueryError>;
  readonly findByClientId: (
    organisationId: string,
    id: string,
    kind?: "chat",
  ) => Effect.Effect<UploadRow | undefined, EffectDrizzleQueryError>;
  readonly markReady: (
    row: UploadIdentity,
  ) => Effect.Effect<UploadRow | undefined, EffectDrizzleQueryError>;
  readonly markDeleted: (row: UploadIdentity) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly cleanup: UploadCleanup;
  /** The current state of an upload, or nothing when no row has that identity. */
  readonly stateOf: (
    row: UploadIdentity,
  ) => Effect.Effect<UploadState | undefined, EffectDrizzleQueryError>;
};
