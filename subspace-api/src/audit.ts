import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { RelayedCrew } from "./crew";
import { Database } from "./db";
import { auditChangesWithoutQuotedEvidence } from "./decision-provenance";
import { AgentRank, CurrentMember, isAdministrator } from "./identity";
import {
  type InitiativePolicy,
  visibleProject,
  waitingForInitiative,
} from "./stores/initiative-access/policy";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { activityCursorOrder, encodeInboxCursor, readActivityCursor } from "./paging";
import { endpointErrors, problem } from "./problems";
import {
  type AuditActor,
  type AuditFields,
  type AuditFilter,
  AuditReader,
  type AuditRow,
  type AuditStore,
} from "./stores/audit/contract";
import { recordAuditPostgres } from "./stores/audit/postgres";
import { scopeWorkReferencesWith } from "./work-references";
import {
  dateTime,
  Line,
  NullableString,
  PageQuery,
  pageOf,
  Ref,
  Timestamp,
  Uuid,
} from "./validation";

export type { AuditFields } from "./stores/audit/contract";

type Db = (typeof Database)["Service"];

/** Records one explicit audit row through the PostgreSQL store, in the caller's transaction. */
export function recordAudit(db: Db, member: AuditActor, fields: AuditFields) {
  return recordAuditPostgres(db, member, fields);
}

export const AuditQuery = Schema.Struct({
  ...PageQuery,
  project: Schema.optional(Ref),
  entityType: Schema.optional(Line(80)),
  entityId: Schema.optional(Ref),
  action: Schema.optional(Schema.Array(Line(80)).check(Schema.isMaxLength(30))),
  actorId: Schema.optional(Uuid),
  from: Schema.optional(Schema.DateTimeUtcFromString),
  to: Schema.optional(Schema.DateTimeUtcFromString),
});
const Audit = Schema.Struct({
  id: Uuid,
  occurredAt: Timestamp,
  action: Schema.String,
  actorType: Schema.Literals(["human", "agent", "integration"]),
  actorId: Schema.NullOr(Uuid),
  actorDisplayName: NullableString,
  actorRank: Schema.NullOr(AgentRank),
  relayedCrewName: NullableString,
  relayedCrewModel: NullableString,
  source: Schema.Literals(["rest", "mcp", "github", "cli"]),
  entityType: Schema.String,
  entityId: NullableString,
  projectId: Schema.NullOr(Uuid),
  correlationId: Schema.String,
  summary: Schema.String,
  changes: Schema.Record(Schema.String, Schema.Unknown),
});

/** Membership changes are visible to administrators only. */
const membershipActions = [
  "project.memberAdded",
  "project.memberRoleChanged",
  "project.memberRemoved",
  "initiative.memberAdded",
  "initiative.memberRoleChanged",
  "initiative.memberRemoved",
  "initiative.ownerChanged",
  "fleetAccessChanged",
  "fleetServicesChanged",
];

/** The backend-neutral audit read policy: validation, visibility, cursor scope and DTO enrichment. */
export function listAuditWith(
  store: AuditStore,
  member: AuditActor,
  input: typeof AuditQuery.Type,
) {
  return Effect.gen(function* () {
    const { project, entityType, entityId, action, actorId, from, to } = input;
    if (from && to && from.epochMilliseconds > to.epochMilliseconds)
      return yield* Effect.fail(problem(400, "The audit start must be on or before its end."));
    const policy = yield* store.scope(member);
    const projectId = project ? yield* readAuditProject(store, member, policy, project) : undefined;
    if (!projectId && policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const scope = {
      order: activityCursorOrder,
      org: member.organisationId,
      member: member.id,
      projectId,
      entityType: input.entityType,
      entityId: input.entityId,
      action: input.action,
      actorId: input.actorId,
      from: input.from?.epochMilliseconds,
      to: input.to?.epochMilliseconds,
    };
    const after = yield* readActivityCursor(scope, input.cursor);
    const limit = input.limit ?? 50;
    const rows = yield* store.select({
      organisationId: member.organisationId,
      agentVisibleOnly: Boolean(member.agentRank),
      hiddenActions: isAdministrator(member) ? [] : membershipActions,
      policy,
      projectId,
      entityType,
      entityId,
      action: action?.length ? action : undefined,
      actorId: actorId?.toLowerCase(),
      from: from ? new Date(from.epochMilliseconds) : undefined,
      to: to ? new Date(to.epochMilliseconds) : undefined,
      after,
      limit: limit + 1,
    } satisfies AuditFilter);
    return yield* auditPage(store, member, policy, rows, scope, limit);
  });
}

/** The project a reference names, when the caller's scope shows it; a missing project and a hidden one look alike. */
function readAuditProject(
  store: AuditStore,
  member: AuditActor,
  policy: InitiativePolicy | null,
  reference: string,
) {
  return Effect.gen(function* () {
    const row = yield* store.lookupProject(member.organisationId, reference);
    if (!row || !visibleProject(policy, row))
      return yield* Effect.fail(problem(404, "Project not found."));
    return row.id;
  });
}

function auditPage(
  store: AuditStore,
  member: AuditActor,
  policy: InitiativePolicy | null,
  rows: readonly AuditRow[],
  scope: object,
  limit: number,
) {
  return Effect.gen(function* () {
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const nextCursor =
      last !== undefined && rows.length > limit
        ? encodeInboxCursor(scope, { createdAt: last.occurredAt, id: last.id })
        : null;
    const changes = yield* scopeWorkReferencesWith(
      store.workReferences,
      member,
      policy,
      items.map(({ changes, projectId }) => ({ data: changes, projectId })),
    );
    return {
      nextCursor,
      items: items.map((row, index) => {
        const attribution = row.changes.relayedCrew;
        const crew = Schema.is(RelayedCrew)(attribution) ? attribution : null;
        return {
          ...row,
          changes: auditChangesWithoutQuotedEvidence(changes[index]!),
          occurredAt: dateTime(row.occurredAt),
          correlationId: row.id,
          relayedCrewName: crew?.name ?? null,
          relayedCrewModel: crew?.model ?? null,
        };
      }),
    };
  });
}

export function listAudit(member: AuditActor, input: typeof AuditQuery.Type) {
  return Effect.flatMap(AuditReader, (store) => listAuditWith(store, member, input));
}

export const auditGroup = HttpApiGroup.make("audit")
  .add(
    HttpApiEndpoint.get("listAudit", "/audit", {
      query: AuditQuery,
      success: pageOf(Audit),
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const auditHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof auditGroup>,
) =>
  handlers.handle("listAudit", ({ query }) =>
    handleDb(Effect.flatMap(CurrentMember, (member) => listAudit(member, query))),
  );
