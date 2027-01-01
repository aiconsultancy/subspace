import { NoRelay, OptionalRelay } from "./crew";
import {
  ApprovalRuleMode,
  HumanApprovalRules,
  humanApprovalRuleModes,
} from "./human-approval-rules";
import { inArray, sql, type SQL } from "drizzle-orm";
import { ProjectRepository, repositoryItems } from "./project-repositories";
import type { GithubReadReads } from "./stores/github-read-settings/contract";
import { readsPostgres } from "./stores/github-read-settings/postgres";
import { readsSqlite } from "./stores/github-read-settings/sqlite";
import type { ProjectUpdateReads } from "./stores/project-updates/contract";
import { projectUpdatesPostgres } from "./stores/project-updates/postgres";
import { projectUpdatesSqlite } from "./stores/project-updates/sqlite";
import { Effect, Schema } from "effect";
import type { Database } from "./db";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot, type SqliteDatabase } from "./db/sqlite";
import { cycles as sqliteCycles, projects as sqliteProjects } from "./db/sqlite-schema";
import { HumanApprovalApprovers, RequiredHumanApprovalTypes } from "./document-approval-policy";
export { stateTypes } from "./schema";
import { EstimateScale } from "./estimates";
import { AgentRank, isAdministrator, memberKind, type Member } from "./identity";
import { InitiativeMemberRole, Version } from "./initiative-contract";
import {
  readableProjectIds,
  scopedInitiativePolicy,
  visibleProjectFilter,
  waitingForInitiative,
} from "./initiative-policy";
import { ReviewRequirementsInput } from "./model-review-policy";
import { lockInitiativeWrites } from "./organisation-lock";
import { byKey, page } from "./paging";
import {
  cycleStartDays,
  cycles,
  milestones,
  projects,
  projectStatuses,
  stateTypes,
} from "./schema";
import {
  canEditProjectWork,
  canManageProject,
  projectGrant,
  type InitiativeCaller,
  type InitiativePolicy,
} from "./stores/initiative-access/policy";
import { postgresInitiativeAuthorisation } from "./stores/initiative-access/postgres";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "./stores/initiative-access/sqlite";
import { createLabelWith, listLabelsWith, type LabelQuery } from "./stores/labels/policy";
import { labelInventoryPostgres } from "./stores/labels/postgres";
import { labelInventorySqlite } from "./stores/labels/sqlite";
import {
  createMilestoneWith,
  listMilestonesWith,
  type MilestoneCreate,
  type MilestoneListQuery,
} from "./stores/milestones/policy";
import { milestonesPostgres } from "./stores/milestones/postgres";
import { createMilestoneSqlite, listMilestonesSqlite } from "./stores/milestones/sqlite";
import { readProjectForWriteWith, readProjectWith } from "./stores/project-access/policy";
import { projectAccessPostgres } from "./stores/project-access/postgres";
import { projectAccessSqlite } from "./stores/project-access/sqlite";
import {
  listCyclesWith,
  type CycleListQuery,
  listUsersInScopeWith,
  type UserListQuery,
  projectStatesWith,
} from "./stores/project-inventory/policy";
import { projectInventoryPostgres } from "./stores/project-inventory/postgres";
import { projectInventorySqlite } from "./stores/project-inventory/sqlite";
import type { ProjectLookup } from "./stores/project-lookup/lookup";
import { lookupProjectPostgres } from "./stores/project-lookup/postgres";
import { lookupProjectSqlite } from "./stores/project-lookup/sqlite";
import {
  listProjectRowsPostgres,
  takeIssueNumberPostgres,
} from "./stores/project-operations/postgres";
import { listProjectRowsSqlite } from "./stores/project-operations/sqlite";
import {
  assignProjectWith,
  createProjectWith,
  validateProjectInitiativeWith,
} from "./stores/project-writes/policy";
import { projectWritesPostgres } from "./stores/project-writes/postgres";
import { assignProjectSqlite, createProjectSqlite } from "./stores/project-writes/sqlite";
import {
  DateOnly,
  dateTime,
  dateTimeOrNull,
  Name,
  NullableString,
  PageQuery,
  pageOf,
  Paragraph,
  Priority,
  Ref,
  Timestamp,
  today,
  Uuid,
} from "./validation";

type Db = (typeof Database)["Service"];

export const ProjectHealth = Schema.Literals(["onTrack", "atRisk", "offTrack"]);
export const ProjectStatus = Schema.Literals(projectStatuses);
export const StateType = Schema.Literals(stateTypes);
export const ProjectKey = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]{1,9}$/u));

const projectInput = {
  name: Name,
  leadId: Schema.optional(Uuid),
  description: Schema.optional(Schema.NullOr(Paragraph(50_000))),
  status: Schema.optional(ProjectStatus),
  priority: Schema.optional(Priority),
  startDate: Schema.optional(Schema.NullOr(DateOnly)),
  targetDate: Schema.optional(Schema.NullOr(DateOnly)),
  initiativeId: Schema.optional(Schema.NullOr(Uuid)),
  requireFrontendDesignApproval: Schema.optional(Schema.Boolean),
  requiredHumanApprovalTypes: Schema.optional(RequiredHumanApprovalTypes),
  reviewRequirements: Schema.optional(ReviewRequirementsInput),
};

export const ProjectAssignment = Schema.Struct({
  relayedCrew: NoRelay,
  initiativeId: Schema.NullOr(Uuid),
  version: Version,
});
export const ProjectUpdate = Schema.Struct({
  humanApprovalApprovers: Schema.optional(HumanApprovalApprovers),
  humanApprovalRules: Schema.optional(HumanApprovalRules),
  ...projectInput,
  key: Schema.optional(ProjectKey),
  version: Schema.optional(Version),
});
export const ProjectInput = Schema.Struct({ ...projectInput, key: ProjectKey });
export const ProjectQuery = Schema.Struct({
  ...PageQuery,
  status: Schema.optional(ProjectStatus),
  includeArchived: Schema.optional(Schema.Boolean),
  q: Schema.optional(Paragraph(200)),
});
export const CycleSettings = Schema.Struct({
  enabled: Schema.Boolean,
  lengthWeeks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  startDay: Schema.Literals(cycleStartDays),
  cyclesAhead: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  carryOver: Schema.Boolean,
});
const ProjectAccess = Schema.Struct({
  role: Schema.NullOr(InitiativeMemberRole),
  source: Schema.Literals(["direct", "inherited", "fleet", "organisationAdmin", "organisation"]),
  fromInitiativeId: Schema.NullOr(Uuid),
  canEditWork: Schema.Boolean,
  canManageSettings: Schema.Boolean,
  canManageMembers: Schema.Boolean,
});

export const Project = Schema.Struct({
  access: Schema.optional(ProjectAccess),
  id: Uuid,
  key: ProjectKey,
  name: Name,
  leadId: Uuid,
  leadName: NullableString,
  leadAvailable: Schema.Boolean,
  status: ProjectStatus,
  priority: Priority,
  startDate: Schema.NullOr(DateOnly),
  targetDate: Schema.NullOr(DateOnly),
  description: NullableString,
  version: Version,
  createdByUserId: Uuid,
  archived: Schema.Boolean,
  archivedByUserId: Schema.NullOr(Uuid),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  archivedAt: Schema.NullOr(Timestamp),
  defaultStateId: Uuid,
  initiativeId: Schema.NullOr(Uuid),
  health: Schema.NullOr(ProjectHealth),
  estimateScale: EstimateScale,
  cycleSettings: CycleSettings,
  requireFrontendDesignApproval: Schema.Boolean,
  requiredHumanApprovalTypes: RequiredHumanApprovalTypes,
  humanApprovalApprovers: HumanApprovalApprovers,
  humanApprovalRules: HumanApprovalRules,
  humanApprovalRuleModes: Schema.optional(Schema.Array(ApprovalRuleMode)),
}).annotate({ identifier: "Project" });
const OpenIssueCounts = Schema.Struct({
  triage: Schema.Int,
  backlog: Schema.Int,
  unstarted: Schema.Int,
  started: Schema.Int,
});
export const ProjectDetail = Schema.Struct({
  ...Project.fields,
  openIssueCounts: OpenIssueCounts,
  repositories: Schema.Array(ProjectRepository),
  latestUpdateId: Schema.NullOr(Uuid),
  latestUpdateAt: Schema.NullOr(Timestamp),
}).annotate({ identifier: "ProjectDetail" });
export const ProjectState = Schema.Struct({
  id: Uuid,
  projectId: Uuid,
  name: Name,
  type: StateType,
  position: Schema.Int,
  isDefault: Schema.Boolean,
}).annotate({ identifier: "ProjectState" });
export const Person = Schema.Struct({
  userId: Uuid,
  displayName: Name,
  /** The person's handle and IRC account name; an agent's IRC nick, or null without one. */
  username: NullableString,
  isFormerMember: Schema.Boolean,
  kind: Schema.Literals(["human", "agent"]),
  agent: Schema.NullOr(
    Schema.Struct({
      rank: AgentRank,
      fleet: Schema.String,
      ship: NullableString,
      fleetId: Schema.NullOr(Uuid),
      shipId: Schema.NullOr(Uuid),
    }),
  ),
}).annotate({ identifier: "Person" });
export const UserChoice = Schema.Struct({
  id: Uuid,
  displayName: Name,
  username: NullableString,
  kind: Schema.Literals(["human", "agent"]),
  email: NullableString,
  initiativeMemberships: Schema.optional(
    Schema.Array(Schema.Struct({ initiativeId: Uuid, role: InitiativeMemberRole })),
  ),
  projectMemberships: Schema.optional(
    Schema.Array(Schema.Struct({ projectId: Uuid, role: InitiativeMemberRole })),
  ),
  ownedInitiativeIds: Schema.optional(Schema.Array(Uuid)),
  isAdmin: Schema.optional(Schema.Boolean),
  isAdminForAllSignIns: Schema.optional(Schema.Boolean),
  lastActiveAt: Schema.optional(Schema.NullOr(Timestamp)),
}).annotate({ identifier: "UserChoice" });
export const Label = Schema.Struct({
  id: Uuid,
  name: Name,
  color: Schema.String,
  state: Schema.Literals(["active", "archived"]),
}).annotate({ identifier: "Label" });
export const DirectorySearch = Schema.Struct({ ...PageQuery, q: Schema.optional(Paragraph(200)) });
export const LabelList = Schema.Struct({
  ...DirectorySearch.fields,
  includeArchived: Schema.optional(Schema.Boolean),
  state: Schema.optional(Label.fields.state),
});
export const LabelInput = Schema.Struct({
  name: Name,
  color: Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/)),
  state: Schema.optional(Label.fields.state),
});
export const MilestoneQuery = {
  ...PageQuery,
  milestoneId: Schema.optional(Uuid),
  includeContent: Schema.optional(Schema.Boolean),
  sort: Schema.optional(Schema.Literals(["order", "date"])),
  from: Schema.optional(DateOnly),
  through: Schema.optional(DateOnly),
};
export const CycleQuery = {
  ...PageQuery,
  project: Schema.optional(Ref),
  state: Schema.optional(Schema.Literals(["current", "upcoming", "closed", "finished"])),
  number: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }))),
};
export const Milestone = Schema.Struct({
  id: Uuid,
  name: Name,
  projectId: Uuid,
  description: NullableString,
  targetDate: Schema.NullOr(DateOnly),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  version: Version,
  sortOrder: Schema.Int,
  status: Schema.Literals(["unstarted", "next", "overdue", "done"]),
  completionSource: Schema.NullOr(Schema.Literals(["manual", "issues", "manualAndIssues"])),
  issueProgress: Schema.optional(
    Schema.Struct({
      total: Schema.Int,
      done: Schema.Int,
      canceled: Schema.Int,
      duplicate: Schema.Int,
    }),
  ),
  completedAt: Schema.NullOr(Timestamp),
  completedBy: Schema.NullOr(Person),
  contentIncluded: Schema.Boolean,
}).annotate({ identifier: "Milestone" });
export const MilestonePage = Schema.Struct({
  ...pageOf(Milestone).fields,
  totalCount: Schema.Int,
  doneCount: Schema.Int,
  today: DateOnly,
  timeZone: Schema.Literal("UTC"),
}).annotate({ identifier: "MilestonePage" });
export const MilestoneInput = Schema.Struct({
  relayedCrew: OptionalRelay,
  name: Name,
  description: Schema.optional(Schema.NullOr(Paragraph(50_000))),
  targetDate: Schema.optional(Schema.NullOr(DateOnly)),
  position: Schema.optional(Version),
});
export const Cycle = Schema.Struct({
  id: Uuid,
  projectId: Uuid,
  number: Schema.Int,
  state: Schema.Literals(["current", "upcoming", "closed"]),
  startDate: DateOnly,
  endDate: DateOnly,
}).annotate({ identifier: "Cycle" });

export function person(row: Member | null | undefined) {
  return row
    ? {
        userId: row.id,
        displayName: row.displayName,
        username: row.username,
        isFormerMember: !row.active,
        kind: memberKind(row),
        agent: row.agentRank
          ? {
              rank: row.agentRank,
              fleet: row.agentFleet!,
              ship: row.agentShip,
              fleetId: row.agentFleetId,
              shipId: row.agentShipId,
            }
          : null,
      }
    : null;
}

type ProjectRow = typeof projects.$inferSelect;

export function projectDto(
  project: ProjectRow,
  lead: Member,
  policy?: InitiativePolicy | null,
  member?: InitiativeCaller,
) {
  const grant = policy ? projectGrant(policy, project) : undefined;
  const admin = member !== undefined && isAdministrator(member);
  const canEditWork = canEditProjectWork(project, policy, grant);
  const from = grant?.fromInitiativeId;
  const initiativeId =
    !policy || (project.initiativeId && policy.grants.has(project.initiativeId))
      ? project.initiativeId
      : null;
  const access: typeof ProjectAccess.Type | undefined = member
    ? {
        role: grant?.role === "owner" ? "contributor" : (grant?.role ?? null),
        source: admin
          ? "organisationAdmin"
          : !policy
            ? "organisation"
            : policy.projectGrants.has(project.id)
              ? "direct"
              : grant?.source === "fleet"
                ? "fleet"
                : "inherited",
        fromInitiativeId: from && policy?.grants.has(from) ? from : null,
        canEditWork,
        canManageSettings: canManageProject(project, policy, member),
        canManageMembers: admin && !project.archivedAt && project.initiativeId !== null,
      }
    : undefined;
  const {
    organisationId: _,
    nextIssueNumber: _issues,
    nextDecisionNumber: _decisions,
    lastCycleNumber: _cycles,
    ...fields
  } = project;
  return {
    ...fields,
    ...(access ? { access } : {}),
    initiativeId,
    leadName: lead.displayName,
    leadAvailable: lead.active,
    humanApprovalRuleModes,
    archived: project.archivedAt !== null,
    archivedAt: dateTimeOrNull(project.archivedAt),
    createdAt: dateTime(project.createdAt),
    updatedAt: dateTime(project.updatedAt),
  };
}

function projectReadsPostgres(db: Db) {
  return {
    ...projectAccessPostgres(db),
    projectLookup: (
      organisationId: string,
      reference: string,
      policy: Parameters<typeof lookupProjectPostgres>[3],
    ) => lookupProjectPostgres(db, organisationId, reference, policy),
  };
}

function projectReadsSqlite(db: Pick<SqliteDatabase, "select">) {
  return {
    ...projectAccessSqlite(db),
    projectLookup: (
      organisationId: string,
      reference: string,
      policy: Parameters<typeof lookupProjectSqlite>[3],
    ) => lookupProjectSqlite(db, organisationId, reference, policy),
  };
}

export function readProject(
  db: Db,
  member: Member,
  reference: string,
  snapshotPolicy?: InitiativePolicy | null,
) {
  return readProjectWith(projectReadsPostgres(db), member, reference, snapshotPolicy);
}

export function readProjectSqlite(
  db: Pick<SqliteDatabase, "select">,
  member: Member,
  reference: string,
  snapshotPolicy?: InitiativePolicy | null,
) {
  return readProjectWith(projectReadsSqlite(db), member, reference, snapshotPolicy);
}

export function readProjectForWrite(db: Db, member: Member, reference: string) {
  return readProjectForWriteWith(projectReadsPostgres(db), member, reference);
}

export function readProjectForWriteSqlite(
  db: Pick<SqliteDatabase, "select">,
  member: Member,
  reference: string,
) {
  return readProjectForWriteWith(projectReadsSqlite(db), member, reference);
}

const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

/** The project a reference names with its lead, read from the selected database. */
export const readSelectedProject = (member: Member, reference: string) =>
  onBackend({
    postgres: (db) => db.transaction((tx) => readProject(tx, member, reference), readOnly),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(db.transaction((tx) => readProjectSqlite(tx, member, reference))),
  });

/**
 * The project list over a backend's rows: the archived, status and search filters, name order with
 * ID ties, the cursor and the DTO. Every backend lists through this, so its semantics are shared.
 */
export function projectList(
  rows: readonly ProjectLookup[],
  member: Pick<Member, "organisationId">,
  query: typeof ProjectQuery.Type,
  actor?: string,
  scope?: { policy: InitiativePolicy | null; member: Member },
) {
  return Effect.gen(function* () {
    const { limit, cursor, ...filters } = query;
    const q = filters.q?.trim().toLowerCase();
    const items = rows.filter(
      ({ project }) =>
        (filters.includeArchived || !project.archivedAt) &&
        (!filters.status || project.status === filters.status) &&
        (!q || `${project.key} ${project.name}`.toLowerCase().includes(q)),
    );
    const key = ({ project }: (typeof items)[number]) =>
      `${project.name.toLowerCase()}:${project.id}`;
    const result = yield* page(
      items.sort(byKey(key)),
      { org: member.organisationId, ...(actor ? { actor } : {}), ...filters },
      key,
      limit,
      cursor,
    );
    return {
      ...result,
      items: result.items.map(({ project, lead }) =>
        projectDto(project, lead, scope?.policy, scope?.member),
      ),
    };
  });
}

export const listProjects = (member: Member, query: typeof ProjectQuery.Type) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* scopedInitiativePolicy(tx, member);
            if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
            const rows = yield* listProjectRowsPostgres(
              tx,
              member.organisationId,
              visibleProjectFilter(policy, projects.id, projects.initiativeId),
            );
            return yield* projectList(rows, member, query, policy ? member.id : undefined, {
              policy,
              member,
            });
          }),
        readOnly,
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
            if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
            const rows = yield* listProjectRowsSqlite(
              tx,
              member.organisationId,
              visibleProjectFilter(policy, sqliteProjects.id, sqliteProjects.initiativeId),
            );
            return yield* projectList(rows, member, query, policy ? member.id : undefined, {
              policy,
              member,
            });
          }),
        ),
      ),
  });

type OpenCount = { type: keyof typeof OpenIssueCounts.Type; count: number };

// Resolve access before reading project detail. Use the same snapshot and
// ordering as the repository and update endpoints, without enriching list rows.
function projectDetail<E>(
  member: Member,
  reference: string,
  updates: ProjectUpdateReads,
  github: Pick<GithubReadReads, "repositories">,
  counts: (statement: SQL) => Effect.Effect<readonly OpenCount[], E>,
) {
  return Effect.gen(function* () {
    const { project, lead, policy } = yield* readProjectWith(updates, member, reference);
    const { organisationId, id } = project;
    const rows = yield* counts(sql`
      select s.type, cast(count(*) as integer) as count
      from issues i join workflow_states s
        on s.organisation_id = i.organisation_id and s.project_id = i.project_id and s.id = i.state_id
      where i.organisation_id = ${organisationId} and i.project_id = ${id} and i.archived_at is null
        and s.type in ('triage', 'backlog', 'unstarted', 'started')
      group by s.type`);
    const openIssueCounts = { triage: 0, backlog: 0, unstarted: 0, started: 0 };
    for (const row of rows) openIssueCounts[row.type] = row.count;
    const repositories = yield* github.repositories(organisationId, id);
    const [latest] = yield* updates.updates(organisationId, id, { limit: 1 });
    return {
      ...projectDto(project, lead, policy, member),
      openIssueCounts,
      repositories: repositoryItems(repositories),
      latestUpdateId: latest?.row.id ?? null,
      latestUpdateAt: dateTimeOrNull(latest?.row.createdAt ?? null),
    };
  });
}

export const getProject = (member: Member, reference: string) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          projectDetail(
            member,
            reference,
            projectUpdatesPostgres(tx),
            readsPostgres(tx),
            (statement) => tx.execute<OpenCount>(statement, "objects"),
          ),
        readOnly,
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          projectDetail(member, reference, projectUpdatesSqlite(tx), readsSqlite(tx), (statement) =>
            tx.all<OpenCount>(statement),
          ),
        ),
      ),
  });

export const createProject = (member: Member, payload: typeof ProjectInput.Type) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => createProjectWith(projectWritesPostgres(tx), member, payload)),
    sqlite: (activity) => createProjectSqlite(activity, member, payload),
  });

export const projectStates = (
  member: Member,
  reference: string,
  query: { cursor?: string; limit?: number },
) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* scopedInitiativePolicy(tx, member);
            return yield* projectStatesWith(
              projectInventoryPostgres(tx, { policy }),
              member.organisationId,
              reference,
              query,
            );
          }),
        readOnly,
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
            return yield* projectStatesWith(
              projectInventorySqlite(tx, { policy }),
              member.organisationId,
              reference,
              query,
            );
          }),
        ),
      ),
  });

export const listUsers = (member: Member, query: UserListQuery) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          listUsersInScopeWith(
            projectInventoryPostgres(tx),
            member,
            query,
            postgresInitiativeAuthorisation(tx),
          ),
        readOnly,
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          listUsersInScopeWith(
            projectInventorySqlite(tx),
            member,
            query,
            sqliteInitiativeAuthorisation(tx),
          ),
        ),
      ),
  });

export const listLabels = (member: Member, query: LabelQuery) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            if ((yield* scopedInitiativePolicy(tx, member))?.waiting)
              return yield* Effect.fail(waitingForInitiative());
            return yield* listLabelsWith(labelInventoryPostgres(tx), member, query);
          }),
        readOnly,
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            if ((yield* sqliteInitiativeAuthorisation(tx).scoped(member))?.waiting)
              return yield* Effect.fail(waitingForInitiative());
            return yield* listLabelsWith(labelInventorySqlite(tx), member, query);
          }),
        ),
      ),
  });

export const createLabel = (member: Member, fields: typeof LabelInput.Type) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockInitiativeWrites(tx, member.organisationId);
          yield* postgresInitiativeAuthorisation(tx).requireAdmin(member);
          return yield* createLabelWith(labelInventoryPostgres(tx), member, fields);
        }),
      ),
    sqlite: ({ db }) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* sqliteInitiativeAuthorisation(tx).requireAdmin(member);
          return yield* createLabelWith(labelInventorySqlite(tx), member, fields);
        }),
      ),
  });

export function milestoneComplete(progress?: typeof Milestone.fields.issueProgress.Type) {
  return Boolean(progress && progress.done > 0 && progress.done === progress.total);
}

export function milestoneStatus(
  row: Pick<typeof milestones.$inferSelect, "completedAt" | "targetDate">,
  complete: boolean,
  day: string,
  next: boolean,
) {
  if (row.completedAt || complete) return "done" as const;
  if (row.targetDate && row.targetDate < day) return "overdue" as const;
  return next ? ("next" as const) : ("unstarted" as const);
}

export function milestoneDto(
  row: typeof milestones.$inferSelect,
  author?: Member,
  includeContent = true,
  progress?: typeof Milestone.fields.issueProgress.Type,
  next = false,
  day = today(),
) {
  const complete = milestoneComplete(progress);
  return {
    ...row,
    createdAt: dateTime(row.createdAt),
    updatedAt: dateTime(row.updatedAt),
    completedAt: dateTimeOrNull(row.completedAt),
    completedBy: person(author),
    contentIncluded: includeContent,
    description: includeContent ? row.description : null,
    issueProgress: progress,
    status: milestoneStatus(row, complete, day, next),
    completionSource: row.completedAt
      ? complete
        ? ("manualAndIssues" as const)
        : ("manual" as const)
      : complete
        ? ("issues" as const)
        : null,
  };
}

export const listMilestones = (member: Member, reference: string, query: MilestoneListQuery) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) => listMilestonesWith(milestonesPostgres(tx), member, reference, query),
        readOnly,
      ),
    sqlite: ({ db }) => listMilestonesSqlite(db, member, reference, query),
  });

export const createMilestone = (member: Member, reference: string, fields: MilestoneCreate) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockInitiativeWrites(tx, member.organisationId),
          createMilestoneWith(milestonesPostgres(tx), member, reference, fields),
        ),
      ),
    sqlite: (activity) => createMilestoneSqlite(activity, member, reference, fields),
  });

export const listCycles = (member: Member, query: CycleListQuery) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* scopedInitiativePolicy(tx, member);
            if (!query.project && policy?.waiting)
              return yield* Effect.fail(waitingForInitiative());
            return yield* listCyclesWith(
              projectInventoryPostgres(tx, {
                policy,
                cycle: policy
                  ? inArray(cycles.projectId, readableProjectIds(member, policy))
                  : undefined,
              }),
              member.organisationId,
              query,
            );
          }),
        readOnly,
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
            if (!query.project && policy?.waiting)
              return yield* Effect.fail(waitingForInitiative());
            return yield* listCyclesWith(
              projectInventorySqlite(tx, {
                policy,
                cycle: policy
                  ? inArray(sqliteCycles.projectId, readableProjectIdsSqlite(member, policy))
                  : undefined,
              }),
              member.organisationId,
              query,
            );
          }),
        ),
      ),
  });

export const takeIssueNumber = (db: Db, member: Member, projectId: string) =>
  takeIssueNumberPostgres(db, member.organisationId, projectId);

export function validateProjectInitiative(db: Db, member: Member, id: string | null) {
  return validateProjectInitiativeWith(projectWritesPostgres(db), member, id);
}

export const assignProject = (
  member: Member,
  reference: string,
  payload: typeof ProjectAssignment.Type,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        assignProjectWith(projectWritesPostgres(tx), member, reference, payload),
      ),
    sqlite: (activity) => assignProjectSqlite(activity, member, reference, payload),
  });
