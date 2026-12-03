import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { EditType, TypeQuery } from "../../project-documents/types";
import type { projectDocumentTypes } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";

export type DocumentType = typeof projectDocumentTypes.$inferSelect;
export type DocumentTypeQuery = typeof TypeQuery.Type;
export type ChangeDocumentType = { name: string } | { id: string; input: typeof EditType.Type };
type ProblemError = ReturnType<typeof problem>;
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type DocumentTypeLookup = (
  organisationId: string,
  id: string,
) => Query<DocumentType | undefined>;

export type DocumentTypeEdits = {
  readonly find: DocumentTypeLookup;
  readonly nameTaken: (organisationId: string, name: string, except?: string) => Query<boolean>;
  readonly create: (organisationId: string, name: string) => Query<DocumentType | undefined>;
  readonly update: (
    organisationId: string,
    id: string,
    values: { name?: string; isActive?: boolean; version: number },
  ) => Query<DocumentType | undefined>;
  /** Re-reads the caller in this transaction and fails unless it may administer the organisation. */
  readonly requireScopedAdmin: (
    member: Member,
  ) => Effect.Effect<void, EffectDrizzleQueryError | ProblemError>;
};

export type DocumentTypeStore = {
  readonly list: (organisationId: string, includeRetired: boolean) => Query<DocumentType[]>;
  /** The caller's initiative scope, or null where the organisation is not scoped for them. */
  readonly scope: (
    member: Member,
  ) => Effect.Effect<InitiativePolicy | null, EffectDrizzleQueryError | ProblemError>;
  readonly transaction: <A, E>(
    work: (tx: DocumentTypeEdits) => Effect.Effect<A, E>,
    organisationId: string,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
};
