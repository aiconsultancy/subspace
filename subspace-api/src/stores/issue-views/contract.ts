import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { AuditFields } from "../audit/contract";
import type { InitiativePolicy } from "../initiative-access/policy";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
type ScopedQuery<A> = Effect.Effect<A, EffectDrizzleQueryError | ReturnType<typeof problem>>;

export type ViewVisibility = "personal" | "shared";
export type ViewRecord = {
  readonly id: string;
  readonly organisationId: string;
  readonly ownerId: string;
  readonly name: string;
  readonly visibility: ViewVisibility;
  readonly definition: unknown;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};
export type ViewOwner = { readonly id: string; readonly displayName: string };
export type ViewEntry = { readonly row: ViewRecord; readonly owner: ViewOwner };
export type ReferenceFilter =
  | "creators"
  | "stateIds"
  | "assignees"
  | "labelIds"
  | "projects"
  | "milestones"
  | "cycles";
export type ReferenceOption = {
  readonly id: string;
  readonly label: string;
  readonly hidden?: boolean;
  readonly formerMember?: boolean;
};
export type NewViewRecord = {
  readonly name: string;
  readonly visibility: ViewVisibility;
  readonly definition: unknown;
};
export type ViewChanges = {
  readonly name?: string;
  readonly visibility?: ViewVisibility;
  readonly definition?: unknown;
  readonly version: number;
};

export type IssueViewReads = {
  /** The member's initiative scope, or null when every project is theirs to read. */
  readonly scope: (member: Member) => ScopedQuery<InitiativePolicy | null>;
  readonly entries: (
    member: Member,
    policy: InitiativePolicy | null,
    id?: string,
  ) => Query<ViewEntry[]>;
  readonly references: (
    member: Member,
    policy: InitiativePolicy | null,
    filter: ReferenceFilter,
    ids: string[],
    projectId?: string,
  ) => Query<ReferenceOption[]>;
};

/** Writes take their organisation's lock or write transaction first, through `transaction`. */
export type IssueViewEdits = IssueViewReads & {
  readonly ownedCount: (organisationId: string, ownerId: string, limit: number) => Query<number>;
  readonly nameTaken: (
    organisationId: string,
    ownerId: string,
    name: string,
    except?: string,
  ) => Query<boolean>;
  readonly insert: (
    organisationId: string,
    ownerId: string,
    fields: NewViewRecord,
  ) => Query<ViewRecord | undefined>;
  readonly update: (
    organisationId: string,
    id: string,
    changes: ViewChanges,
  ) => Query<ViewRecord | undefined>;
  readonly remove: (organisationId: string, id: string) => Query<void>;
  readonly audit: (member: Member, fields: AuditFields) => Query<unknown>;
};

export type IssueViewStore = IssueViewReads & {
  readonly transaction: <A, E>(
    work: (tx: IssueViewEdits) => Effect.Effect<A, E>,
    organisationId: string,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
};
