import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Context, type Effect } from "effect";
import { memberKind, type Member } from "../../identity";
import type { ActivityCursorAnchor } from "../../paging";
import type {
  InitiativeCaller,
  InitiativeFailure,
  InitiativePolicy,
} from "../initiative-access/policy";
import type { WorkReferenceStore } from "../work-references/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The member fields an audit row attributes to its actor, and the fields its read policy needs. */
export type AuditActor = Pick<
  Member,
  | "id"
  | "organisationId"
  | "displayName"
  | "agentRank"
  | "agentFleetId"
  | "role"
  | "source"
  | "relayedCrew"
>;

/** The caller-supplied part of an audit row, before attribution and storage. */
export type AuditFields = {
  readonly action: string;
  readonly entityType: string;
  readonly entityId?: string | null;
  readonly projectId?: string | null;
  readonly summary: string;
  readonly changes: Record<string, unknown>;
};

/** An audit row ready for either backend, with its actor attribution resolved once. */
export type AuditInput = AuditFields & {
  readonly organisationId: string;
  readonly actorId: string;
  readonly actorType: "human" | "agent" | "integration";
  readonly actorDisplayName: string;
  readonly actorRank: "rearAdmiral" | "captain" | "crew" | null;
  readonly source: "rest" | "mcp" | "github" | "cli";
};

/** The rows one read asks for. The policy's scope limits them to the projects the caller may see. */
export type AuditFilter = {
  readonly organisationId: string;
  readonly agentVisibleOnly: boolean;
  readonly hiddenActions: readonly string[];
  readonly policy: InitiativePolicy | null;
  readonly projectId?: string;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly action?: readonly string[];
  readonly actorId?: string;
  readonly from?: Date;
  readonly to?: Date;
  readonly after?: ActivityCursorAnchor;
  readonly limit?: number;
};

export type AuditRow = {
  readonly id: string;
  readonly organisationId: string;
  readonly occurredAt: Date;
  readonly action: string;
  readonly actorType: "human" | "agent" | "integration";
  readonly actorId: string | null;
  readonly actorDisplayName: string | null;
  readonly actorRank: "rearAdmiral" | "captain" | "crew" | null;
  readonly source: "rest" | "mcp" | "github" | "cli";
  readonly entityType: string;
  readonly entityId: string | null;
  readonly projectId: string | null;
  readonly summary: string;
  readonly changes: Record<string, unknown>;
};

/** A project as the audit policy needs it: its ID and the initiative its visibility follows. */
export type AuditProject = { readonly id: string; readonly initiativeId: string | null };

/** The backend operations shared audit policy uses. Project lookup returns `null` when none matches. */
export type AuditStore = {
  readonly scope: (
    member: InitiativeCaller,
  ) => Effect.Effect<InitiativePolicy | null, InitiativeFailure>;
  readonly lookupProject: (organisationId: string, reference: string) => Query<AuditProject | null>;
  readonly select: (filter: AuditFilter) => Query<readonly AuditRow[]>;
  readonly workReferences: WorkReferenceStore;
};

export class AuditReader extends Context.Service<AuditReader, AuditStore>()(
  "subspace/AuditReader",
) {}

/** Resolves the actor attribution exactly once for either backend. */
export function auditInput(actor: AuditActor, fields: AuditFields): AuditInput {
  return {
    ...fields,
    changes: actor.relayedCrew
      ? { ...fields.changes, relayedCrew: actor.relayedCrew }
      : fields.changes,
    organisationId: actor.organisationId,
    actorId: actor.id.toLowerCase(),
    actorType: memberKind(actor),
    actorDisplayName: actor.displayName,
    actorRank: actor.agentRank,
    source: actor.source ?? "rest",
  };
}
