import { OptionalRelay, withCrew } from "./crew";
import { DateTime, Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { waitingForInitiative } from "./initiative-policy";
import { Version } from "./initiative-contract";
import { IssueFilter } from "./issue-contract";
import type { IssueFilter as IssueFilters } from "./issue-filter";
import { countIssuesPostgresInTx } from "./issues";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { byKey, page } from "./paging";
import { endpointErrors, problem } from "./problems";
import { StateType } from "./projects";
import {
  type IssueViewEdits,
  type IssueViewReads,
  type IssueViewStore,
  type ReferenceFilter,
  type ReferenceOption,
  type ViewEntry,
  type ViewOwner,
  type ViewRecord,
} from "./stores/issue-views/contract";
import type { InitiativePolicy } from "./stores/initiative-access/policy";
import { sqliteReadSnapshot } from "./db/sqlite";
import { countIssuesSqliteInTx } from "./stores/issue-list/sqlite";
import { IssueCountLimit } from "./stores/issue-list/query";
import { issueViewReadsPostgres, issueViewStorePostgres } from "./stores/issue-views/postgres";
import { issueViewReadsSqlite, issueViewStoreSqlite } from "./stores/issue-views/sqlite";
import {
  dateTime,
  isUuid,
  Line,
  Name,
  PageQuery,
  pageOf,
  Priority,
  Timestamp,
  Uuid,
} from "./validation";

const Visibility = Schema.Literals(["personal", "shared"]);
const listOf = <S extends Schema.Constraint>(value: S) =>
  Schema.optional(Schema.Array(value).check(Schema.isMinLength(1), Schema.isMaxLength(50)));
const selectors = <S extends string>(names: readonly S[]) =>
  Schema.Union([Uuid, Schema.Literals(names)]);
const Filters = Schema.Struct({
  creators: listOf(selectors(["me"])),
  parent: IssueFilter.parent,
  activitySince: Schema.optional(Timestamp),
  updatedSince: Schema.optional(Timestamp),
  completedSince: Schema.optional(Timestamp),
  order: IssueFilter.order,
  stateIds: listOf(Uuid),
  stateTypes: listOf(StateType),
  assignees: listOf(selectors(["me", "none"])),
  priorities: listOf(Priority),
  labelIds: listOf(Uuid),
  projects: listOf(selectors(["none"])),
  milestones: listOf(selectors(["none"])),
  cycles: listOf(selectors(["current", "next", "previous", "none", "unplanned"])),
  type: IssueFilter.type,
  due: IssueFilter.due,
  updatedWithin: Schema.optional(Schema.Literals(["P1D", "P7D", "P30D"])),
  includeArchived: Schema.optional(Schema.Literal(true)),
});
const Definition = Schema.Struct({
  version: Schema.Literals([1, 2]),
  tab: Schema.Literals(["my", "active", "backlog", "all"]),
  mine: Schema.optional(Schema.Literals(["created", "subscribed"])),
  projectId: Schema.optional(Uuid),
  q: Schema.optional(Line(200)),
  filters: Schema.optional(Filters),
  layout: Schema.optional(Schema.Literal("board")),
  subIssues: Schema.optional(Schema.Literal("nested")),
});
export const NewView = Schema.Struct({
  relayedCrew: OptionalRelay,
  name: Name,
  visibility: Visibility,
  definition: Definition,
});
export const EditView = Schema.Struct({
  relayedCrew: OptionalRelay,
  version: Version,
  name: Schema.optional(Name),
  visibility: Schema.optional(Visibility),
  definition: Schema.optional(Definition),
});
const View = Schema.Struct({
  id: Uuid,
  name: Name,
  visibility: Visibility,
  isOwn: Schema.Boolean,
  canEdit: Schema.Boolean,
  canDelete: Schema.Boolean,
  createdBy: Schema.Struct({ userId: Uuid, name: Name }),
  definition: Definition,
  effectiveDefinition: Definition,
  resolution: Schema.Struct({
    unavailable: Schema.Array(
      Schema.Struct({
        filter: Schema.String,
        values: Schema.Array(Schema.String),
        wholeFilter: Schema.Boolean,
      }),
    ),
    labels: Schema.Array(
      Schema.Struct({
        filter: Schema.String,
        value: Schema.String,
        label: Schema.String,
        hidden: Schema.Boolean,
        formerMember: Schema.Boolean,
      }),
    ),
  }),
  version: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
const ViewListItem = Schema.Struct({
  ...View.fields,
  issueCount: Schema.Struct({ value: Schema.Int, atLeast: Schema.Boolean }),
});
type ViewDefinition = typeof Definition.Type;
const ViewLimit = 50;
const referenceFilters: ReferenceFilter[] = [
  "creators",
  "stateIds",
  "assignees",
  "labelIds",
  "projects",
  "milestones",
  "cycles",
];

/** Counts at most 201 matches using the backend that serves the request. */
export type CountIssues<E, R> = (
  member: Member,
  query: IssueFilters,
  /** The caller's access, from the snapshot the views were read in. */
  policy: InitiativePolicy | null,
) => Effect.Effect<number, E, R>;

function referenceOptions(
  reads: IssueViewReads,
  member: Member,
  policy: InitiativePolicy | null,
  filter: ReferenceFilter,
  ids: string[],
  projectId?: string,
) {
  if (!ids.length) return Effect.succeed([] as ReferenceOption[]);
  return reads.references(member, policy, filter, ids, projectId);
}

function resolveView(
  reads: IssueViewReads,
  member: Member,
  policy: InitiativePolicy | null,
  definition: ViewDefinition,
) {
  return Effect.gen(function* () {
    const unavailable: { filter: string; values: string[]; wholeFilter: boolean }[] = [];
    const labels: {
      filter: string;
      value: string;
      label: string;
      hidden: boolean;
      formerMember: boolean;
    }[] = [];
    const filters = { ...definition.filters };
    for (const filter of referenceFilters) {
      const values = filters[filter];
      if (!values) continue;
      const rows = yield* referenceOptions(
        reads,
        member,
        policy,
        filter,
        values.filter(isUuid),
        definition.projectId,
      );
      const byId = new Map<string, { label: string; hidden?: boolean; formerMember?: boolean }>(
        rows.map((row) => [row.id, row]),
      );
      const found: string[] = [];
      const missing: string[] = [];
      for (const value of values) {
        const option = byId.get(value);
        if (!option && isUuid(value)) {
          missing.push(value);
          continue;
        }
        found.push(value);
        labels.push({
          filter,
          value,
          label: option?.label ?? value,
          hidden: option?.hidden ?? false,
          formerMember: option?.formerMember ?? false,
        });
      }
      if (missing.length)
        unavailable.push({ filter, values: policy ? [] : missing, wholeFilter: !found.length });
      if (found.length) filters[filter] = found;
      else delete filters[filter];
    }
    let projectId = definition.projectId;
    if (
      projectId &&
      !(yield* referenceOptions(reads, member, policy, "projects", [projectId])).length
    ) {
      unavailable.push({
        filter: "projectId",
        values: policy ? [] : [projectId],
        wholeFilter: true,
      });
      projectId = undefined;
    }
    return {
      effectiveDefinition: {
        ...definition,
        projectId,
        filters: Object.keys(filters).length ? filters : undefined,
      },
      resolution: { unavailable, labels },
    };
  });
}

function parsedInstant(value?: string) {
  return value ? DateTime.makeUnsafe(value) : undefined;
}

function issueFilter(member: Member, definition: ViewDefinition) {
  const { filters, tab, mine } = definition;
  const baseline: readonly (typeof StateType.Type)[] | undefined =
    tab === "active"
      ? ["unstarted", "started"]
      : tab === "backlog"
        ? ["backlog", "unstarted"]
        : undefined;
  const stateType = baseline
    ? baseline.filter((state) => !filters?.stateTypes || filters.stateTypes.includes(state))
    : filters?.stateTypes;
  let updatedSince = parsedInstant(filters?.updatedSince);
  if (filters?.updatedWithin) {
    const days = Number(filters.updatedWithin.slice(1, -1));
    const relative = Date.now() - days * 86400_000;
    if (!updatedSince || updatedSince.epochMilliseconds < relative)
      updatedSince = DateTime.makeUnsafe(relative);
  }
  const ownAssigned = tab === "my" && !mine;
  const ownCreated = tab === "my" && mine === "created";
  const includesMe = (values?: readonly string[]) =>
    !values || values.includes("me") || values.includes(member.id);
  const matchesNone =
    stateType?.length === 0 ||
    (ownAssigned && !includesMe(filters?.assignees)) ||
    (ownCreated && !includesMe(filters?.creators));
  const query: IssueFilters = {
    project: definition.projectId,
    projectIds: filters?.projects?.filter(isUuid),
    q: definition.q,
    state: filters?.stateIds,
    stateType,
    creator: ownCreated ? ["me"] : filters?.creators,
    assignee: ownAssigned ? ["me"] : filters?.assignees,
    subscribed: tab === "my" && mine === "subscribed" ? true : undefined,
    priority: filters?.priorities,
    label: filters?.labelIds,
    type: filters?.type,
    due: filters?.due,
    milestone: filters?.milestones,
    cycle: filters?.cycles,
    includeArchived: filters?.includeArchived,
    parent:
      filters?.parent ?? (definition.version === 2 && !definition.subIssues ? "none" : undefined),
    order:
      filters?.order ??
      (definition.projectId && (definition.layout || tab === "backlog") ? "manual" : "priority"),
    updatedSince,
    activitySince: parsedInstant(filters?.activitySince),
    completedSince: parsedInstant(filters?.completedSince),
  };
  return { matchesNone, query };
}

function viewDto(
  reads: IssueViewReads,
  member: Member,
  policy: InitiativePolicy | null,
  row: ViewRecord,
  owner: ViewOwner,
) {
  return Effect.gen(function* () {
    const definition = yield* Schema.decodeUnknownEffect(Definition)(row.definition);
    const resolved = yield* resolveView(reads, member, policy, definition);
    const isOwn = row.ownerId === member.id;
    return {
      id: row.id,
      name: row.name,
      visibility: row.visibility,
      isOwn,
      canEdit: isOwn,
      canDelete: isOwn || (row.visibility === "shared" && !member.agentRank),
      createdBy: { userId: owner.id, name: owner.displayName },
      version: row.version,
      createdAt: dateTime(row.createdAt),
      updatedAt: dateTime(row.updatedAt),
      definition: policy ? resolved.effectiveDefinition : definition,
      ...resolved,
    };
  });
}

function preloadViewReferences(
  reads: IssueViewReads,
  member: Member,
  policy: InitiativePolicy | null,
  definitions: readonly ViewDefinition[],
) {
  return Effect.gen(function* () {
    const groups = new Map<
      string,
      {
        readonly filter: ReferenceFilter;
        readonly projectId: string | undefined;
        readonly ids: Set<string>;
      }
    >();
    const add = (filter: ReferenceFilter, projectId: string | undefined, id: string) => {
      const key = `${filter}:${projectId ?? ""}`;
      let group = groups.get(key);
      if (!group) {
        group = { filter, projectId, ids: new Set() };
        groups.set(key, group);
      }
      group.ids.add(id);
    };
    for (const definition of definitions) {
      if (definition.projectId) add("projects", undefined, definition.projectId);
      const filters = definition.filters;
      if (!filters) continue;
      for (const filter of referenceFilters) {
        const values = filters[filter];
        if (!values) continue;
        for (const value of values) {
          if (isUuid(value)) add(filter, definition.projectId, value);
        }
      }
    }
    const cache = new Map<string, Map<string, ReferenceOption>>();
    for (const [key, group] of groups) {
      const rows = yield* reads.references(
        member,
        policy,
        group.filter,
        [...group.ids],
        group.projectId,
      );
      cache.set(
        key,
        new Map(
          rows.map((row) => [group.filter === "projects" ? row.id.toLowerCase() : row.id, row]),
        ),
      );
    }
    const cachedReads: IssueViewReads = {
      ...reads,
      references: (scope, scopePolicy, filter, ids, projectId) => {
        const key = `${filter}:${projectId ?? ""}`;
        const bucket = cache.get(key);
        if (!bucket) return reads.references(scope, scopePolicy, filter, ids, projectId);
        return Effect.succeed(
          ids.flatMap((id) => {
            const found = bucket.get(filter === "projects" ? id.toLowerCase() : id);
            return found ? [found] : [];
          }),
        );
      },
    };
    return cachedReads;
  });
}

export function listViewsWith<E, R>(
  reads: IssueViewReads,
  member: Member,
  query: { limit?: number; cursor?: string },
  count: CountIssues<E, R>,
) {
  return Effect.gen(function* () {
    const policy = yield* reads.scope(member);
    if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const rows = yield* reads.entries(member, policy);
    const key = ({ row }: ViewEntry) => `${row.name.toLowerCase()}:${row.id}`;
    const result = yield* page(
      rows.sort(byKey(key)),
      { org: member.organisationId, viewer: member.id },
      key,
      query.limit,
      query.cursor,
    );
    const definitions = yield* Effect.forEach(result.items, ({ row }) =>
      Schema.decodeUnknownEffect(Definition)(row.definition),
    );
    const batchedReads = yield* preloadViewReferences(reads, member, policy, definitions);
    const items = yield* Effect.forEach(result.items, ({ row, owner }) =>
      Effect.gen(function* () {
        const view = yield* viewDto(batchedReads, member, policy, row, owner);
        const { matchesNone, query: filters } = issueFilter(member, view.effectiveDefinition);
        const empty = matchesNone || view.resolution.unavailable.some((ref) => ref.wholeFilter);
        const matches = empty ? 0 : yield* count(member, filters, policy);
        return {
          ...view,
          issueCount: {
            value: Math.min(matches, IssueCountLimit),
            atLeast: matches > IssueCountLimit,
          },
        };
      }),
    );
    return { ...result, items };
  });
}

export function getViewWith(reads: IssueViewReads, member: Member, id: string) {
  return Effect.gen(function* () {
    const policy = yield* reads.scope(member);
    if (policy?.waiting) return yield* Effect.fail(problem(404, "Issue view not found."));
    const [entry] = yield* reads.entries(member, policy, id);
    if (!entry) return yield* Effect.fail(problem(404, "Issue view not found."));
    return yield* viewDto(reads, member, policy, entry.row, entry.owner);
  });
}

function validateDefinition(
  reads: IssueViewReads,
  member: Member,
  policy: InitiativePolicy | null,
  definition: ViewDefinition,
) {
  return Effect.gen(function* () {
    const { filters } = definition;
    const times = [filters?.updatedSince, filters?.activitySince, filters?.completedSince];
    if (
      (definition.subIssues && definition.version !== 2) ||
      (definition.mine && definition.tab !== "my") ||
      (filters?.stateIds && !definition.projectId) ||
      times.some(
        (time) =>
          time !== undefined &&
          !(Number.isFinite(Date.parse(time)) && /(?:Z|[+-]\d{2}:\d{2})$/iu.test(time)),
      ) ||
      Buffer.byteLength(JSON.stringify(definition)) > 16_384
    ) {
      return yield* Effect.fail(problem(400, "The saved view definition contains invalid fields."));
    }
    const { resolution } = yield* resolveView(reads, member, policy, definition);
    if (resolution.unavailable.length)
      return yield* Effect.fail(problem(400, "Choose available filters in this organisation."));
  });
}

function viewFields<T extends typeof NewView.Type | typeof EditView.Type>(input: T) {
  const { relayedCrew: _relay, ...fields } = input;
  return fields;
}

export type ViewChange =
  | { create: typeof NewView.Type }
  | { id: string; edit: typeof EditView.Type }
  | { id: string; remove: number; relayedCrew?: Member["relayedCrew"] };
export function changeViewWith(store: IssueViewStore, caller: Member, change: ViewChange) {
  return store.transaction(
    (tx) =>
      Effect.gen(function* () {
        const input = "create" in change ? change.create : "edit" in change ? change.edit : change;
        const member = yield* withCrew(caller, input.relayedCrew);
        const policy = yield* tx.scope(member);
        if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
        const [old] = "id" in change ? yield* tx.entries(member, policy, change.id) : [];
        if ("id" in change) {
          if (!old) return yield* Effect.fail(problem(404, "Issue view not found."));
          if (old.row.ownerId !== member.id && (!("remove" in change) || member.agentRank))
            return yield* Effect.fail(problem(403, "You cannot change this view."));
          if (old.row.version !== ("remove" in change ? change.remove : change.edit.version))
            return yield* Effect.fail(
              problem(409, "The issue view version is stale.", old.row.version),
            );
        }
        if ("remove" in change) {
          yield* tx.remove(member.organisationId, change.id);
          yield* viewAudit(tx, member, old!.row, "issueViewDeleted");
          return yield* viewDto(tx, member, policy, old!.row, old!.owner);
        }
        const fields = "create" in change ? change.create : change.edit;
        if (fields.definition) yield* validateDefinition(tx, member, policy, fields.definition);
        if (
          "create" in change &&
          (yield* tx.ownedCount(member.organisationId, member.id, ViewLimit)) === ViewLimit
        )
          return yield* Effect.fail(problem(400, "A member can save at most 50 issue views."));
        if (
          fields.name &&
          (yield* tx.nameTaken(
            member.organisationId,
            member.id,
            fields.name,
            "id" in change ? change.id : undefined,
          ))
        )
          return yield* Effect.fail(problem(409, "You already have a view with that name."));
        const row =
          "create" in change
            ? yield* tx.insert(member.organisationId, member.id, viewFields(change.create))
            : yield* tx.update(member.organisationId, change.id, {
                ...viewFields(change.edit),
                version: old!.row.version + 1,
              });
        if (!row) return yield* Effect.fail(problem(500, "The issue view could not be saved."));
        yield* viewAudit(tx, member, row, old ? "issueViewUpdated" : "issueViewCreated");
        return yield* viewDto(tx, member, policy, row, {
          id: member.id,
          displayName: member.displayName,
        });
      }),
    caller.organisationId,
  );
}

function viewAudit(tx: IssueViewEdits, member: Member, row: ViewRecord, action: string) {
  return tx.audit(member, {
    action,
    entityType: "IssueView",
    entityId: row.id,
    summary: "Changed a saved issue view.",
    changes: { visibility: row.visibility },
  });
}

export const listViews = (member: Member, query: { limit?: number; cursor?: string }) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          listViewsWith(issueViewReadsPostgres(tx), member, query, (scope, filters, policy) =>
            countIssuesPostgresInTx(tx, scope, filters, policy),
          ),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          listViewsWith(issueViewReadsSqlite(tx), member, query, (scope, filters, policy) =>
            countIssuesSqliteInTx(tx, scope, filters, policy),
          ),
        ),
      ),
  });

export const getView = (member: Member, id: string) =>
  onBackend({
    postgres: (db) => getViewWith(issueViewReadsPostgres(db), member, id),
    sqlite: ({ db }) => getViewWith(issueViewReadsSqlite(db), member, id),
  });

export const changeView = (member: Member, change: ViewChange) =>
  onBackend({
    postgres: (db) => changeViewWith(issueViewStorePostgres(db), member, change),
    sqlite: ({ db }) => changeViewWith(issueViewStoreSqlite(db), member, change),
  });

const params = { id: Uuid };
export const viewGroup = HttpApiGroup.make("views")
  .add(
    HttpApiEndpoint.get("views", "/issue-views", {
      query: PageQuery,
      success: pageOf(ViewListItem),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("view", "/issue-views/:id", {
      params,
      success: View,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("create", "/issue-views", {
      payload: NewView,
      success: View.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("edit", "/issue-views/:id", {
      params,
      payload: EditView,
      success: View,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("remove", "/issue-views/:id", {
      params,
      payload: Schema.Struct({ version: Version, relayedCrew: OptionalRelay }),
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const viewHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof viewGroup>,
) =>
  handlers
    .handle("views", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listViews(member, query))),
    )
    .handle("view", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getView(member, params.id))),
    )
    .handle("create", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => changeView(member, { create: payload }))),
    )
    .handle("edit", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeView(member, { id: params.id, edit: payload }),
        ),
      ),
    )
    .handle("remove", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.asVoid(
            changeView(member, {
              id: params.id,
              remove: payload.version,
              relayedCrew: payload.relayedCrew,
            }),
          ),
        ),
      ),
    );
