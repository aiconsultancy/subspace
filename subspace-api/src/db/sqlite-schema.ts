import { issueDueOrderSqlite, rankStep } from "../issue-order";
import { commentKinds, discussionKinds } from "../comment-kinds";
import type { ApprovalProgress, HumanApprovalRules } from "../human-approval-rules";
import { desc, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  customType,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  type SQLiteTableExtraConfigValue,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { ChatAnswerSource, DecisionChoices } from "../decision-choices";
import type { AnswerProvenance } from "../decision-provenance";
import type { Passage } from "../document-comments";
import { issueEvidenceSources } from "../issue-evidence-sources";
import { notificationTypes } from "../notification-types";
import type { CodeReview } from "../schema";

// SQLite declarations of the final PostgreSQL schema, for the baseline in drizzle-sqlite/. Names
// match PostgreSQL so tests/sqlite-schema.test.ts can compare them. The
// GitHub observation triggers preserve pull request history on insert and relevant updates. Other
// stores must make these writes in the same transaction as the change that causes them:
// - issue_activity: the audit_logs row; the issue_subscriptions and issue_notifications rows that
//   subspace_issue_inbox writes; the post-commit issue change that pg_notify sends.
// - issues: clear ready_for_agents when an assignee is set. The CHECK refuses the write instead.
// - issues and workflow_states: write title_key, summary_key, description_key and name_key with
//   their source text, from sqliteComparisonKey (src/db/sqlite-issue-text.ts).
// - ships: write name_key with the name, from shipNameValues (src/db/sqlite-ship-name.ts).
// - project_decisions: write the title, decision, context, why, implications and alternatives keys
//   with their source text (src/db/sqlite-decision-text.ts).
// - users: an agent's username is its agent_irc_nick. The CHECK refuses otherwise. Retire the old
//   username when it changes, and refuse a username retired by another user (a lookup, not a CHECK).
// - users: an agent has an agent_name_key, written with its display name from agentNameValues
//   (src/db/sqlite-agent-name.ts). A person has none, and the CHECK refuses a mismatch.
// - retired_usernames: change or delete rows only through the username command.
// - project_decisions: an accepted or rejected decision also writes its decision_outcomes row.
// lower() here folds ASCII only. Agent display names, ship, document type, saved view, issue and
// workflow state stores persist their comparison keys using the reference image's mapping, because
// PostgreSQL's lower() on those names follows the database locale. Issue identifiers are ASCII, so
// they compare with lower() directly.
// Usernames and IRC nicks use COLLATE "C" in PostgreSQL, which is ASCII too.

const literal = (value: string) => sql.raw(`'${value}'`);
const list = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(", "));

const uuidPattern = [8, 4, 4, 4, 12].map((count) => "[0-9a-f]".repeat(count)).join("-");
export const epochMilliseconds = sql<number>`(cast(round(unixepoch('subsec') * 1000) as integer))`;
const randomUuid = sql`(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`;
const timeDescending = (column: AnySQLiteColumn) => sql`(-${column})`;
const priorityOrder = (column: AnySQLiteColumn) => sql`coalesce(nullif(${column}, 0), 5)`;

// Column-bound UUIDs use their stored case. Raw SQL and text comparisons bypass the codec.
const uuidText = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => value.toLowerCase(),
});
const uuid = (name: string) => uuidText(name);
const timestamp = (name: string) => integer(name, { mode: "timestamp_ms" });
const calendarDate = (name: string) => text(name);
const bool = (name: string) => integer(name, { mode: "boolean" });
const json = <T = unknown>(name: string) => text(name, { mode: "json" }).$type<T>();

const id = () => uuid("id").notNull().default(randomUuid);
const organisationId = () =>
  uuid("organisation_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at").notNull().default(epochMilliseconds);
const updatedAt = () => timestamp("updated_at").notNull().default(epochMilliseconds);

export const canonicalUuids = (table: string, ...columns: AnySQLiteColumn[]) =>
  columns.map((column) =>
    check(`${table}_${column.name}_uuid`, sql`${column} glob ${literal(uuidPattern)}`),
  );

export const openCodePairings = sqliteTable(
  "opencode_fleet_pairings",
  {
    id: uuid("id").primaryKey().notNull(),
    fleetId: uuid("fleet_id")
      .notNull()
      .references(() => fleets.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => agentCredentials.id, { onDelete: "cascade" }),
    codeDigest: text("code_digest").notNull().unique(),
    inviteExpiresAt: integer("invite_expires_at").notNull(),
    accessExpiresAt: integer("access_expires_at"),
    serverGrants: text("server_grants"),
  },
  (table) =>
    canonicalUuids(
      "opencode_fleet_pairings",
      table.id,
      table.fleetId,
      table.userId,
      table.deviceId,
    ),
);
const enumCheck = (
  table: string,
  column: AnySQLiteColumn,
  values: readonly string[],
  name = `${table}_${column.name}_enum`,
) => check(name, sql`${column} in (${list(values)})`);
const boolCheck = (table: string, column: AnySQLiteColumn) =>
  check(`${table}_${column.name}_bool`, sql`${column} in (0, 1)`);
// `is`, not `=`: date() returns NULL for malformed text and a CHECK passes on NULL, while `is`
// still accepts a NULL column.
const dateCheck = (table: string, column: AnySQLiteColumn) =>
  check(`${table}_${column.name}_date`, sql`${column} is date(${column})`);
const jsonCheck = (table: string, column: AnySQLiteColumn, kind: "object" | "array") =>
  check(
    `${table}_${column.name}_json`,
    sql`json_valid(${column}) and json_type(${column}) = ${literal(kind)}`,
  );
const hexDigestCheck = (name: string, column: AnySQLiteColumn) =>
  check(name, sql`length(${column}) = 64 and ${column} not glob '*[^0-9a-f]*'`);

const organisationProviders = ["workos", "entra", "dev", "pairing"] as const;
const initiativeAccessModes = ["organisation", "scoped"] as const;
const initiativeMembershipRoles = ["viewer", "contributor"] as const;
const userRoles = ["admin", "member"] as const;
const agentRanks = ["rearAdmiral", "captain", "crew"] as const;
const identityProviders = ["workos", "entra"] as const;
const credentialAlgorithms = ["EdDSA", "ES256"] as const;
const issuerAuthorities = ["entraAppRole", "provisioned"] as const;
const initiativeStatuses = ["planned", "active", "completed", "canceled"] as const;
export const projectStatuses = [
  "backlog",
  "planned",
  "started",
  "paused",
  "completed",
  "canceled",
] as const;
export const stateTypes = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
] as const;
export const issueTypes = ["issue", "tracker"] as const;
export const estimateScales = ["notUsed", "fibonacci", "exponential", "linear", "tShirt"] as const;
const projectHealth = ["onTrack", "atRisk", "offTrack"] as const;
const labelStates = ["active", "archived"] as const;
const cycleStates = ["current", "upcoming", "closed"] as const;
const cycleOutcomes = ["completed", "canceled", "carriedOver", "notCompleted"] as const;
const activitySources = ["rest", "mcp", "github"] as const;
const auditSources = ["rest", "mcp", "github", "cli"] as const;
const actorTypes = ["human", "agent", "integration"] as const;
const uploadKinds = ["chat", "image", "file", "evidence", "project"] as const;
const uploadStates = ["pending", "ready", "removed", "deleted"] as const;
const relationKinds = ["blocks", "relatedTo", "duplicateOf"] as const;
export const decisionStatuses = [
  "proposed",
  "accepted",
  "rejected",
  "superseded",
  "withdrawn",
] as const;
export const evidenceKinds = [
  "ircMessage",
  "teamsMessage",
  "subspaceComment",
  "documentOrUrl",
  "meeting",
  "other",
] as const;
const decisionMakers = ["human", "agent"] as const;
const outcomeStatuses = ["accepted", "rejected"] as const;
const outcomeRecorderRanks = ["captain", "rearAdmiral"] as const;
const pullRequestStates = ["open", "closed", "merged"] as const;
const pullRequestLinkKinds = ["closes", "mentions"] as const;
const pullRequestCompletions = [
  "none",
  "completed",
  "skippedTracker",
  "skippedArchived",
  "skippedTerminal",
  "skippedNoState",
] as const;
export const reviewKinds = ["spec", "requirements", "design", "general"] as const;
export const reviewReasoning = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const reviewVerdicts = ["approved", "changesRequested", "commented"] as const;
const issueViewVisibilities = ["personal", "shared"] as const;

type CycleSchedule = {
  enabled: boolean;
  lengthWeeks: number;
  startDay: string;
  cyclesAhead: number;
  carryOver: boolean;
};
const defaultCycleSchedule: CycleSchedule = {
  enabled: false,
  lengthWeeks: 2,
  startDay: "monday",
  cyclesAhead: 2,
  carryOver: true,
};

export const organisations = sqliteTable(
  "organisations",
  {
    id: id(),
    provider: text({ enum: organisationProviders }).notNull(),
    externalId: text("external_id").notNull(),
    initiativeAccessMode: text("initiative_access_mode", { enum: initiativeAccessModes })
      .notNull()
      .default("organisation"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("organisations", t.id),
    enumCheck("organisations", t.provider, organisationProviders),
    enumCheck(
      "organisations",
      t.initiativeAccessMode,
      initiativeAccessModes,
      "organisations_initiative_access_mode",
    ),
    unique().on(t.provider, t.externalId),
  ],
);

export const fleets = sqliteTable(
  "fleets",
  {
    id: id(),
    organisationId: organisationId(),
    slug: text().notNull(),
    name: text().notNull(),
    ircHost: text("irc_host"),
    ircPort: integer("irc_port"),
    ircTls: bool("irc_tls"),
    ircWebsocketUrl: text("irc_websocket_url"),
    starbaseChannel: text("starbase_channel"),
    commandChannel: text("command_channel"),
    fleetApiUrl: text("fleet_api_url"),
    agentsViewUrl: text("agents_view_url"),
    legacyRearAdmiralName: text("rear_admiral_name"),
    legacyCaptainNames: json<readonly string[]>("captain_names"),
    vmHost: text("vm_host"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("fleets", t.id, t.organisationId),
    unique("fleets_organisation_slug").on(t.organisationId, t.slug),
    unique().on(t.organisationId, t.id),
    check("fleets_irc_port", sql`${t.ircPort} between 1 and 65535`),
    boolCheck("fleets", t.ircTls),
    jsonCheck("fleets", t.legacyCaptainNames, "array"),
  ],
);

export const fleetAccess = sqliteTable(
  "fleet_access",
  {
    fleetId: uuid("fleet_id")
      .primaryKey()
      .notNull()
      .references(() => fleets.id, { onDelete: "cascade" }),
    version: integer().notNull().default(0),
    grantsInitialised: bool("grants_initialised").notNull().default(false),
    allMembersObserver: bool("all_members_observer").notNull().default(false),
  },
  (t) => [
    ...canonicalUuids("fleet_access", t.fleetId),
    boolCheck("fleet_access", t.allMembersObserver),
    boolCheck("fleet_access", t.grantsInitialised),
  ],
);

export const fleetAccessGrants = sqliteTable(
  "fleet_access_grants",
  {
    organisationId: uuid("organisation_id").notNull(),
    fleetId: uuid("fleet_id").notNull(),
    userId: uuid("user_id").notNull(),
    preferredOfficer: text("preferred_officer"),
    preferredCrew: text("preferred_crew"),
    role: text().notNull(),
    pairing: bool("pairing").notNull().default(false),
    officerCode: bool("officer_code").notNull().default(false),
    providers: bool("providers").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.fleetId, t.userId] }),
    foreignKey({
      columns: [t.organisationId, t.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    check("fleet_access_grants_role", sql`${t.role} in ('observer', 'admiral', 'fleetAdmin')`),
    check(
      "fleet_access_grants_opt_ins",
      sql`${t.role} <> 'observer' or (not ${t.pairing} and not ${t.providers} and not ${t.officerCode})`,
    ),
    ...canonicalUuids("fleet_access_grants", t.organisationId, t.fleetId, t.userId),
    boolCheck("fleet_access_grants", t.pairing),
    boolCheck("fleet_access_grants", t.providers),
    boolCheck("fleet_access_grants", t.officerCode),
  ],
);

export const fleetServiceCatalogue = sqliteTable(
  "fleet_service_catalogue",
  {
    fleetId: uuid("fleet_id")
      .primaryKey()
      .notNull()
      .references(() => fleets.id, { onDelete: "cascade" }),
    stargateOrigin: text("stargate_origin"),
    agentsviewOrigin: text("agentsview_origin"),
    officerCode: bool("officer_code").notNull().default(false),
    providers: bool("providers").notNull().default(false),
    openCodeRoster: text("opencode_roster").notNull().default("[]"),
  },
  (t) => [
    ...canonicalUuids("fleet_service_catalogue", t.fleetId),
    boolCheck("fleet_service_catalogue", t.officerCode),
    boolCheck("fleet_service_catalogue", t.providers),
  ],
);

export const fleetActivity = sqliteTable(
  "fleet_activity",
  {
    organisationId: organisationId(),
    fleetId: uuid("fleet_id").notNull(),
    id: uuid("id").notNull(),
    actorId: uuid("actor_id").notNull(),
    actorName: text("actor_name").notNull(),
    kind: text().notNull(),
    outcome: text({ enum: ["ready", "waiting", "failed", "info"] }).notNull(),
    subject: text(),
    summary: text().notNull(),
    occurredAtMs: integer("occurred_at_ms").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.fleetId, table.id] }),
    ...canonicalUuids(
      "fleet_activity",
      table.organisationId,
      table.fleetId,
      table.id,
      table.actorId,
    ),
    foreignKey({
      columns: [table.organisationId, table.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }).onDelete("cascade"),
    check(
      "fleet_activity_outcome",
      sql`${table.outcome} in ('ready', 'waiting', 'failed', 'info')`,
    ),
    index("fleet_activity_timeline").on(
      table.organisationId,
      table.fleetId,
      table.occurredAtMs,
      table.id,
    ),
  ],
);

export const ships = sqliteTable(
  "ships",
  {
    id: id(),
    organisationId: organisationId(),
    fleetId: uuid("fleet_id").notNull(),
    name: text().notNull(),
    nameKey: text("name_key").notNull(),
    channel: text(),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("ships", t.id, t.organisationId, t.fleetId),
    unique("ships_scope_id").on(t.organisationId, t.fleetId, t.id),
    uniqueIndex("ships_fleet_name").on(t.fleetId, t.nameKey),
    foreignKey({
      columns: [t.organisationId, t.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
  ],
);

export const users = sqliteTable(
  "users",
  {
    id: id(),
    organisationId: organisationId(),
    subject: text().notNull(),
    email: text(),
    displayName: text("display_name").notNull(),
    role: text({ enum: userRoles }).notNull().default("member"),
    tokenRole: text("token_role", { enum: userRoles }),
    active: bool("active").notNull().default(true),
    agentRank: text("agent_rank", { enum: agentRanks }),
    agentFleet: text("agent_fleet"),
    agentShip: text("agent_ship"),
    agentFleetId: uuid("agent_fleet_id"),
    agentShipId: uuid("agent_ship_id"),
    agentModel: text("agent_model"),
    agentNameKey: text("agent_name_key"),
    agentIrcNick: text("agent_irc_nick"),
    username: text(),
    registeredById: uuid("registered_by_id"),
    deactivatedById: uuid("deactivated_by_id"),
    deactivatedAt: timestamp("deactivated_at"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "users",
      t.id,
      t.organisationId,
      t.agentFleetId,
      t.agentShipId,
      t.registeredById,
      t.deactivatedById,
    ),
    unique().on(t.organisationId, t.subject),
    unique().on(t.organisationId, t.id),
    check("users_role", sql`${t.role} in ('admin', 'member')`),
    check(
      "users_token_role",
      sql`${t.tokenRole} is null or (${t.tokenRole} in ('admin', 'member') and ${t.agentRank} is null)`,
    ),
    enumCheck("users", t.agentRank, agentRanks),
    boolCheck("users", t.active),
    check(
      "agent_members",
      sql`${t.agentRank} is null or (
      ${t.role} = 'member' and ${t.agentRank} in ('rearAdmiral', 'captain', 'crew') and
      ${t.agentFleet} is not null and ${t.agentModel} is not null and ${t.registeredById} is not null
    )`,
    ),
    check(
      "agent_ship_requires_fleet",
      sql`${t.agentShipId} is null or ${t.agentFleetId} is not null`,
    ),
    check(
      "users_agent_username",
      sql`${t.agentRank} is null or ${t.username} is ${t.agentIrcNick}`,
    ),
    check("users_agent_name_key", sql`(${t.agentRank} is null) = (${t.agentNameKey} is null)`),
    foreignKey({
      columns: [t.organisationId, t.agentFleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.agentFleetId, t.agentShipId],
      foreignColumns: [ships.organisationId, ships.fleetId, ships.id],
    }),
    index("users_agent_fleet").on(t.agentFleetId),
    uniqueIndex("user_agent_name")
      .on(t.organisationId, t.agentNameKey)
      .where(sql`${t.agentNameKey} is not null`),
    uniqueIndex("user_agent_irc_nick")
      .on(t.organisationId, sql`lower(${t.agentIrcNick})`)
      .where(sql`${t.agentIrcNick} is not null`),
    uniqueIndex("users_username")
      .on(t.organisationId, sql`lower(${t.username})`)
      .where(sql`${t.username} is not null`),
    foreignKey({
      columns: [t.organisationId, t.registeredById],
      foreignColumns: [t.organisationId, t.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.deactivatedById],
      foreignColumns: [t.organisationId, t.id],
    }),
  ],
);

export const retiredUsernames = sqliteTable(
  "retired_usernames",
  {
    organisationId: organisationId(),
    name: text().notNull(),
    userId: uuid("user_id").notNull(),
    retiredAt: timestamp("retired_at").notNull().default(epochMilliseconds),
  },
  (t) => [
    ...canonicalUuids("retired_usernames", t.organisationId, t.userId),
    primaryKey({ columns: [t.organisationId, t.name] }),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    check("retired_usernames_canonical", sql`${t.name} = lower(${t.name})`),
  ],
);

export const enrolmentTokens = sqliteTable(
  "enrolment_tokens",
  {
    id: id(),
    organisationId: organisationId(),
    fleetId: uuid("fleet_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    maxUses: integer("max_uses").notNull(),
    uses: integer().notNull().default(0),
    createdById: uuid("created_by_id").notNull(),
    createdAt: createdAt(),
    revokedAt: timestamp("revoked_at"),
    revokedById: uuid("revoked_by_id"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "enrolment_tokens",
      t.id,
      t.organisationId,
      t.fleetId,
      t.createdById,
      t.revokedById,
    ),
    unique("enrolment_tokens_scope_id").on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.revokedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }).onDelete("cascade"),
    index("enrolment_tokens_fleet").on(t.organisationId, t.fleetId),
    hexDigestCheck("enrolment_tokens_hash", t.tokenHash),
    check(
      "enrolment_tokens_uses",
      sql`${t.maxUses} between 1 and 100 and ${t.uses} between 0 and ${t.maxUses}`,
    ),
  ],
);

// Typed, as it names agent_credentials, whose own constraints name this table.
export const pairingInvites = sqliteTable(
  "pairing_invites",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    headscaleCoordinator: text("headscale_coordinator"),
    headscaleKeyId: text("headscale_key_id"),
    headscaleOperator: bool("headscale_operator").notNull().default(false),
    headscaleRemovedAt: timestamp("headscale_removed_at"),
    createdById: uuid("created_by_id"),
    createdByCredentialId: uuid("created_by_credential_id"),
    issuerAuthority: text("issuer_authority", { enum: issuerAuthorities }),
    createdAt: createdAt(),
    redeemedAt: timestamp("redeemed_at"),
    revokedAt: timestamp("revoked_at"),
  },
  (t): SQLiteTableExtraConfigValue[] => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "pairing_invites",
      t.id,
      t.organisationId,
      t.userId,
      t.createdById,
      t.createdByCredentialId,
    ),
    unique("pairing_invites_scope_id").on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.createdByCredentialId],
      foreignColumns: [agentCredentials.organisationId, agentCredentials.id],
    }),
    index("pairing_invites_member").on(t.organisationId, t.userId),
    index("pairing_invites_issuing_device").on(t.createdByCredentialId),
    hexDigestCheck("pairing_invites_hash", t.tokenHash),
    enumCheck("pairing_invites", t.issuerAuthority, issuerAuthorities),
    boolCheck("pairing_invites", t.headscaleOperator),
  ],
);

export const agentCredentials = sqliteTable(
  "agent_credentials",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    restoreService: bool("restore_service").notNull().default(false),
    fingerprint: text().notNull(),
    algorithm: text({ enum: credentialAlgorithms }).notNull(),
    certificate: text().notNull(),
    publicKey: text("public_key").notNull(),
    /** `decisions` is a service identity's, alone (`CredentialScope`). */
    scopes: json<("api" | "irc" | "decisions")[]>("scopes").notNull(),
    label: text(),
    createdById: uuid("created_by_id"),
    enrolmentTokenId: uuid("enrolment_token_id"),
    pairingInviteId: uuid("pairing_invite_id"),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at"),
    revokedAt: timestamp("revoked_at"),
    revokedById: uuid("revoked_by_id"),
  },
  (t): SQLiteTableExtraConfigValue[] => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "agent_credentials",
      t.id,
      t.organisationId,
      t.userId,
      t.createdById,
      t.enrolmentTokenId,
      t.pairingInviteId,
      t.revokedById,
    ),
    boolCheck("agent_credentials", t.restoreService),
    unique("agent_credentials_scope_id").on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.revokedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.enrolmentTokenId],
      foreignColumns: [enrolmentTokens.organisationId, enrolmentTokens.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.pairingInviteId],
      foreignColumns: [pairingInvites.organisationId, pairingInvites.id],
    }),
    uniqueIndex("agent_credentials_pairing_invite").on(t.pairingInviteId),
    uniqueIndex("agent_credentials_active_fingerprint")
      .on(t.fingerprint)
      .where(sql`${t.revokedAt} is null`),
    index("agent_credentials_revoked_fingerprint")
      .on(t.fingerprint)
      .where(sql`${t.revokedAt} is not null`),
    index("agent_credentials_agent").on(t.organisationId, t.userId),
    index("agent_credentials_fingerprint").on(t.organisationId, t.fingerprint),
    hexDigestCheck("agent_credentials_fingerprint_hex", t.fingerprint),
    enumCheck(
      "agent_credentials",
      t.algorithm,
      credentialAlgorithms,
      "agent_credentials_algorithm",
    ),
    check(
      "agent_credentials_scopes",
      sql`json_valid(${t.scopes}) and json_type(${t.scopes}) = 'array' and json_array_length(${t.scopes}) between 1 and 2 and json_type(${t.scopes}, '$[0]') = 'text' and json_extract(${t.scopes}, '$[0]') in ('api', 'irc', 'decisions') and (json_array_length(${t.scopes}) < 2 or (json_type(${t.scopes}, '$[1]') = 'text' and json_extract(${t.scopes}, '$[0]') <> 'decisions' and json_extract(${t.scopes}, '$[1]') in ('api', 'irc')))`,
    ),
  ],
);

export const memberIdentities = sqliteTable(
  "member_identities",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    provider: text({ enum: identityProviders }).notNull(),
    externalOrganisation: text("external_organisation").notNull(),
    subject: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("member_identities", t.id, t.organisationId, t.userId),
    unique("member_identities_scope_id").on(t.organisationId, t.id),
    unique("member_identities_account").on(t.provider, t.externalOrganisation, t.subject),
    unique("member_identities_one_per_provider").on(t.organisationId, t.userId, t.provider),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    enumCheck("member_identities", t.provider, identityProviders, "member_identities_provider"),
  ],
);

export const agentTokenIds = sqliteTable(
  "agent_token_ids",
  {
    credentialId: uuid("credential_id").notNull(),
    jti: text().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [
    ...canonicalUuids("agent_token_ids", t.credentialId),
    primaryKey({ columns: [t.credentialId, t.jti] }),
    index("agent_token_ids_expiry").on(t.expiresAt),
  ],
);

export const initiatives = sqliteTable(
  "initiatives",
  {
    id: id(),
    organisationId: organisationId(),
    name: text().notNull(),
    channels: text().notNull().default(""),
    description: text(),
    ownerId: uuid("owner_id").notNull(),
    parentId: uuid("parent_id"),
    fleetId: uuid("fleet_id"),
    version: integer().notNull().default(1),
    status: text({ enum: initiativeStatuses }).notNull().default("planned"),
    targetDate: calendarDate("target_date"),
    archived: bool("archived").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("initiatives", t.id, t.organisationId, t.ownerId, t.parentId, t.fleetId),
    unique().on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.ownerId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.parentId],
      foreignColumns: [t.organisationId, t.id],
    }),
    enumCheck("initiatives", t.status, initiativeStatuses, "initiatives_status"),
    check("initiatives_version", sql`${t.version} > 0`),
    boolCheck("initiatives", t.archived),
    dateCheck("initiatives", t.targetDate),
  ],
);

export const memberActivity = sqliteTable(
  "member_activity",
  {
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    lastActiveAt: timestamp("last_active_at").notNull(),
  },
  (t) => [
    ...canonicalUuids("member_activity", t.organisationId, t.userId),
    primaryKey({ columns: [t.organisationId, t.userId] }),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

// The primary assignment stays on initiatives.fleet_id for existing clients and single-recipient jobs.
// This relation holds the initiative's further assigned fleets.
export const initiativeFleets = sqliteTable(
  "initiative_fleets",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    fleetId: uuid("fleet_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.initiativeId, table.fleetId] }),
    ...canonicalUuids("initiative_fleets", table.organisationId, table.initiativeId, table.fleetId),
    index("initiative_fleets_by_fleet").on(table.organisationId, table.fleetId),
    foreignKey({
      columns: [table.organisationId, table.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }).onDelete("cascade"),
  ],
);

export const initiativeRepositories = sqliteTable(
  "initiative_repositories",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    repository: text().notNull(),
    fleetCheckoutEnabled: bool("fleet_checkout_enabled").notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.initiativeId, table.repository] }),
    ...canonicalUuids("initiative_repositories", table.organisationId, table.initiativeId),
    boolCheck("initiative_repositories", table.fleetCheckoutEnabled),
    foreignKey({
      columns: [table.organisationId, table.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }).onDelete("cascade"),
  ],
);

export const initiativeMemberships = sqliteTable(
  "initiative_memberships",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text({ enum: initiativeMembershipRoles }).notNull().default("contributor"),
  },
  (t) => [
    ...canonicalUuids("initiative_memberships", t.organisationId, t.initiativeId, t.userId),
    primaryKey({ columns: [t.organisationId, t.initiativeId, t.userId] }),
    enumCheck(
      "initiative_memberships",
      t.role,
      initiativeMembershipRoles,
      "initiative_memberships_role",
    ),
    foreignKey({
      columns: [t.organisationId, t.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    index("initiative_memberships_organisation_id_user_id_index").on(t.organisationId, t.userId),
  ],
);

export const projects = sqliteTable(
  "projects",
  {
    id: id(),
    organisationId: organisationId(),
    key: text().notNull(),
    name: text().notNull(),
    description: text(),
    leadId: uuid("lead_id").notNull(),
    createdByUserId: uuid("created_by_user_id").notNull(),
    status: text({ enum: projectStatuses }).notNull().default("backlog"),
    priority: integer().notNull().default(0),
    health: text({ enum: projectHealth }),
    estimateScale: text("estimate_scale", { enum: estimateScales }).notNull().default("notUsed"),
    startDate: calendarDate("start_date"),
    targetDate: calendarDate("target_date"),
    initiativeId: uuid("initiative_id"),
    defaultStateId: uuid("default_state_id").notNull(),
    archivedAt: timestamp("archived_at"),
    archivedByUserId: uuid("archived_by_user_id"),
    version: integer().notNull().default(1),
    nextIssueNumber: integer("next_issue_number").notNull().default(1),
    nextDecisionNumber: integer("next_decision_number").notNull().default(1),
    lastCycleNumber: integer("last_cycle_number").notNull().default(0),
    requireFrontendDesignApproval: bool("require_frontend_design_approval")
      .notNull()
      .default(false),
    requiredHumanApprovalTypes: json<string[]>("required_human_approval_types")
      .notNull()
      .default([]),
    humanApprovalRules: json<HumanApprovalRules>("human_approval_rules").notNull().default({}),
    humanApprovalApprovers: json<Record<string, string>>("human_approval_approvers")
      .notNull()
      .default({}),
    cycleSettings: json<CycleSchedule>("cycle_settings").notNull().default(defaultCycleSchedule),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "projects",
      t.id,
      t.organisationId,
      t.leadId,
      t.createdByUserId,
      t.initiativeId,
      t.defaultStateId,
      t.archivedByUserId,
    ),
    unique().on(t.organisationId, t.id),
    unique().on(t.organisationId, t.key),
    enumCheck("projects", t.status, projectStatuses),
    enumCheck("projects", t.health, projectHealth),
    enumCheck("projects", t.estimateScale, estimateScales),
    dateCheck("projects", t.startDate),
    dateCheck("projects", t.targetDate),
    boolCheck("projects", t.requireFrontendDesignApproval),
    jsonCheck("projects", t.requiredHumanApprovalTypes, "array"),
    jsonCheck("projects", t.humanApprovalApprovers, "object"),
    jsonCheck("projects", t.humanApprovalRules, "object"),
    jsonCheck("projects", t.cycleSettings, "object"),
    foreignKey({
      columns: [t.organisationId, t.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.leadId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.createdByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const projectMemberships = sqliteTable(
  "project_memberships",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text({ enum: initiativeMembershipRoles }).notNull().default("contributor"),
  },
  (t) => [
    ...canonicalUuids("project_memberships", t.organisationId, t.projectId, t.userId),
    primaryKey({ columns: [t.organisationId, t.projectId, t.userId] }),
    enumCheck("project_memberships", t.role, initiativeMembershipRoles, "project_memberships_role"),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    index("project_memberships_organisation_id_user_id_index").on(t.organisationId, t.userId),
  ],
);

export const projectChatLinks = sqliteTable(
  "project_chat_links",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    platform: text({ enum: ["slack", "teams"] }).notNull(),
    tenantId: text("tenant_id").notNull(),
    actorId: text("actor_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("project_chat_links", t.id, t.organisationId, t.userId),
    unique("project_chat_links_actor").on(t.organisationId, t.platform, t.tenantId, t.actorId),
    unique("project_chat_links_user").on(t.organisationId, t.platform, t.tenantId, t.userId),
    check("project_chat_links_platform", sql`${t.platform} in ('slack','teams')`),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const projectChatChallenges = sqliteTable(
  "project_chat_challenges",
  {
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    workspace: text().notNull(),
    digest: text().notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    ...canonicalUuids("project_chat_challenges", t.organisationId, t.userId),
    primaryKey({ columns: [t.organisationId, t.userId] }),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const projectChatQuestions = sqliteTable(
  "project_chat_questions",
  {
    organisationId: organisationId(),
    id: uuid("id").notNull(),
    routeId: uuid("route_id").notNull(),
    generation: uuid("generation").notNull(),
    projectId: uuid("project_id").notNull(),
    operatorId: uuid("operator_id").notNull(),
    officerId: uuid("officer_id").notNull(),
    recipientId: uuid("recipient_id").notNull(),
    actorId: text("actor_id").notNull(),
    bindingId: text("binding_id").notNull(),
    topic: text(),
    text: text().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    claimId: text("claim_id"),
    deliveryChecked: bool("delivery_checked").notNull().default(false),
    messageId: text("message_id"),
    admissionId: uuid("admission_id"),
    answer: text(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.id] }),
    ...canonicalUuids(
      "project_chat_questions",
      t.organisationId,
      t.id,
      t.routeId,
      t.generation,
      t.projectId,
      t.operatorId,
      t.officerId,
      t.recipientId,
      t.admissionId,
    ),
    boolCheck("project_chat_questions", t.deliveryChecked),
    uniqueIndex("project_chat_questions_message").on(
      t.organisationId,
      t.routeId,
      t.generation,
      t.messageId,
    ),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    ...[t.operatorId, t.officerId, t.recipientId].map((column) =>
      foreignKey({
        columns: [t.organisationId, column],
        foreignColumns: [users.organisationId, users.id],
      }).onDelete("cascade"),
    ),
  ],
);

export const projectChatRoutes = sqliteTable(
  "project_chat_routes",
  {
    organisationId: organisationId().primaryKey(),
    routes: json<unknown[]>("routes").notNull(),
  },
  (t) => [
    ...canonicalUuids("project_chat_routes", t.organisationId),
    jsonCheck("project_chat_routes", t.routes, "array"),
  ],
);

export const projectChatAdmissions = sqliteTable(
  "project_chat_admissions",
  {
    organisationId: organisationId(),
    id: uuid("id").notNull(),
    eventKey: text("event_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    receipt: text(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [
    ...canonicalUuids("project_chat_admissions", t.organisationId, t.id),
    primaryKey({ columns: [t.organisationId, t.id] }),
    uniqueIndex("chat_admissions_event").on(t.organisationId, t.eventKey),
    index("chat_admissions_expiry").on(t.organisationId, t.expiresAt),
  ],
);

export const projectChatTopics = sqliteTable(
  "project_chat_topics",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    userId: uuid("user_id").notNull(),
    topics: json<string[]>("topics").notNull(),
  },
  (t) => [
    ...canonicalUuids("project_chat_topics", t.organisationId, t.projectId, t.userId),
    primaryKey({ columns: [t.organisationId, t.projectId, t.userId] }),
    jsonCheck("project_chat_topics", t.topics, "array"),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const states = sqliteTable(
  "workflow_states",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    name: text().notNull(),
    nameKey: text("name_key").notNull(),
    type: text({ enum: stateTypes }).notNull(),
    position: integer().notNull(),
    isDefault: bool("is_default").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("workflow_states", t.id, t.organisationId, t.projectId),
    unique().on(t.organisationId, t.projectId, t.id),
    unique().on(t.organisationId, t.projectId, t.type, t.position),
    enumCheck("workflow_states", t.type, stateTypes),
    boolCheck("workflow_states", t.isDefault),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
  ],
);

export const labels = sqliteTable(
  "labels",
  {
    id: id(),
    organisationId: organisationId(),
    name: text().notNull(),
    color: text().notNull(),
    state: text({ enum: labelStates }).notNull().default("active"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("labels", t.id, t.organisationId),
    unique().on(t.organisationId, t.id),
    unique().on(t.organisationId, t.name),
    enumCheck("labels", t.state, labelStates),
  ],
);

export const milestones = sqliteTable(
  "project_milestones",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    name: text().notNull(),
    description: text(),
    targetDate: calendarDate("target_date"),
    sortOrder: integer("sort_order").notNull().default(0),
    completedAt: timestamp("completed_at"),
    completedById: uuid("completed_by_id"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("project_milestones", t.id, t.organisationId, t.projectId, t.completedById),
    unique().on(t.organisationId, t.projectId, t.id),
    dateCheck("project_milestones", t.targetDate),
    foreignKey({
      columns: [t.organisationId, t.completedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
  ],
);

export const cycles = sqliteTable(
  "issue_cycles",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    number: integer().notNull(),
    state: text({ enum: cycleStates }).notNull(),
    startDate: calendarDate("start_date").notNull(),
    endDate: calendarDate("end_date").notNull(),
    finishedAt: timestamp("finished_at"),
    finishedEarly: bool("finished_early").notNull().default(false),
    carriedToNumber: integer("carried_to_number"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("issue_cycles", t.id, t.organisationId, t.projectId),
    unique().on(t.organisationId, t.projectId, t.id),
    unique().on(t.organisationId, t.projectId, t.number),
    enumCheck("issue_cycles", t.state, cycleStates),
    boolCheck("issue_cycles", t.finishedEarly),
    dateCheck("issue_cycles", t.startDate),
    dateCheck("issue_cycles", t.endDate),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
  ],
);

export const issues = sqliteTable(
  "issues",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    number: integer().notNull(),
    projectRank: integer("project_rank").notNull().default(rankStep),
    subIssueRank: integer("sub_issue_rank"),
    identifier: text().notNull(),
    type: text({ enum: issueTypes }).notNull().default("issue"),
    title: text().notNull(),
    titleKey: text("title_key").notNull(),
    summary: text().notNull(),
    summaryKey: text("summary_key").notNull(),
    description: text(),
    descriptionKey: text("description_key"),
    stateId: uuid("state_id").notNull(),
    assigneeId: uuid("assignee_id"),
    readyForAgents: bool("ready_for_agents").notNull().default(false),
    provenance: json<import("../issue-provenance").IssueProvenance>("provenance"),
    fleetOffer: json<import("../issue-contract").FleetOfferTurn>("fleet_offer"),
    ownerId: uuid("owner_id"),
    createdById: uuid("created_by_id").notNull(),
    idempotencyKey: text("idempotency_key"),
    parentId: uuid("parent_id"),
    milestoneId: uuid("milestone_id"),
    cycleId: uuid("cycle_id"),
    cycleJoinedAt: timestamp("cycle_joined_at"),
    priority: integer().notNull().default(0),
    estimate: real(),
    dueDate: calendarDate("due_date"),
    relayedCrew: json<{ name: string; model: string }>("relayed_crew"),
    version: integer().notNull().default(1),
    archivedById: uuid("archived_by_id"),
    archivedAt: timestamp("archived_at"),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    canceledAt: timestamp("canceled_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    lastActivityAt: timestamp("last_activity_at").notNull().default(epochMilliseconds),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "issues",
      t.id,
      t.organisationId,
      t.projectId,
      t.stateId,
      t.assigneeId,
      t.ownerId,
      t.createdById,
      t.parentId,
      t.milestoneId,
      t.cycleId,
      t.archivedById,
    ),
    unique().on(t.organisationId, t.id),
    unique().on(t.organisationId, t.identifier),
    uniqueIndex("issues_creation_key_idx")
      .on(t.organisationId, t.createdById, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    index("issues_organisation_id_project_id_index").on(t.organisationId, t.projectId),
    index("issues_organisation_cycle_idx").on(t.organisationId, t.cycleId),
    index("issues_created_order_idx").on(t.organisationId, timeDescending(t.createdAt), t.id),
    index("issues_priority_order_idx").on(
      t.organisationId,
      priorityOrder(t.priority),
      issueDueOrderSqlite(t.dueDate),
      t.createdAt,
      t.id,
    ),
    index("issues_activity_order_idx").on(
      t.organisationId,
      timeDescending(t.lastActivityAt),
      timeDescending(t.createdAt),
      t.id,
    ),
    index("issues_activity_since_idx").on(t.organisationId, t.lastActivityAt),
    index("issues_manual_order_idx").on(t.organisationId, t.projectRank, t.id),
    index("issues_project_order_idx").on(t.organisationId, t.projectId, t.projectRank, t.id),
    index("issues_ready_for_agents_idx")
      .on(t.organisationId)
      .where(sql`${t.readyForAgents} and ${t.assigneeId} is null and ${t.archivedAt} is null`),
    index("issues_parent_order_idx").on(t.organisationId, t.parentId, t.subIssueRank, t.id),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.parentId],
      foreignColumns: [t.organisationId, t.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.projectId, t.stateId],
      foreignColumns: [states.organisationId, states.projectId, states.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.projectId, t.milestoneId],
      foreignColumns: [milestones.organisationId, milestones.projectId, milestones.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.projectId, t.cycleId],
      foreignColumns: [cycles.organisationId, cycles.projectId, cycles.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.assigneeId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.ownerId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.archivedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    enumCheck("issues", t.type, issueTypes),
    boolCheck("issues", t.readyForAgents),
    check("issue_priority", sql`${t.priority} between 0 and 4`),
    check("issues_ready_unassigned", sql`${t.readyForAgents} = 0 or ${t.assigneeId} is null`),
    check(
      "issues_description_key",
      sql`(${t.description} is null) = (${t.descriptionKey} is null)`,
    ),
    dateCheck("issues", t.dueDate),
    jsonCheck("issues", t.fleetOffer, "object"),
    jsonCheck("issues", t.relayedCrew, "object"),
    jsonCheck("issues", t.provenance, "object"),
  ],
);

export const issueWorkedBy = sqliteTable(
  "issue_worked_by",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    userId: uuid("user_id").notNull(),
    createdAt: createdAt(),
    reason: text("reason", { enum: ["assigned", "backfilled"] }).notNull(),
  },
  (t) => [
    check("issue_worked_by_reason", sql`${t.reason} in ('assigned','backfilled')`),
    ...canonicalUuids("issue_worked_by", t.organisationId, t.issueId, t.userId),
    primaryKey({ columns: [t.organisationId, t.issueId, t.userId] }),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const issueLabels = sqliteTable(
  "issue_labels",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    labelId: uuid("label_id").notNull(),
  },
  (t) => [
    ...canonicalUuids("issue_labels", t.organisationId, t.issueId, t.labelId),
    primaryKey({ columns: [t.organisationId, t.issueId, t.labelId] }),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.labelId],
      foreignColumns: [labels.organisationId, labels.id],
    }),
  ],
);

export const comments = sqliteTable(
  "issue_comments",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    provenance: json<import("../issue-provenance").CommentProvenance>("provenance"),
    originalCreatedAt: timestamp("original_created_at"),
    parentCommentId: uuid("parent_comment_id"),
    authorId: uuid("author_id").notNull(),
    kind: text("kind", { enum: commentKinds }).notNull().default("comment"),
    needsAttention: bool("needs_attention").notNull().default(false),
    body: text().notNull(),
    relayedCrew: json<{ name: string; model: string }>("relayed_crew"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    editedAt: timestamp("edited_at"),
    deletedAt: timestamp("deleted_at"),
    resolvedAt: timestamp("resolved_at"),
    resolvedById: uuid("resolved_by_id"),
    archivedAt: timestamp("archived_at"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "issue_comments",
      t.id,
      t.organisationId,
      t.issueId,
      t.parentCommentId,
      t.authorId,
      t.resolvedById,
    ),
    uniqueIndex("issue_comments_active_status")
      .on(t.organisationId, t.issueId, t.authorId)
      .where(sql`${t.kind} = 'status' and ${t.deletedAt} is null and ${t.archivedAt} is null`),
    check(
      "issue_comments_kind",
      sql`${t.kind} in ('comment','update','status') and (${t.kind} <> 'status' or (${t.parentCommentId} is null and not ${t.needsAttention}))`,
    ),
    unique().on(t.organisationId, t.issueId, t.id),
    boolCheck("issue_comments", t.needsAttention),
    jsonCheck("issue_comments", t.relayedCrew, "object"),
    jsonCheck("issue_comments", t.provenance, "object"),
    foreignKey({
      columns: [t.organisationId, t.resolvedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.issueId, t.parentCommentId],
      foreignColumns: [t.organisationId, t.issueId, t.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const issueActivity = sqliteTable(
  "issue_activity",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    actorId: uuid("actor_id"),
    source: text({ enum: activitySources }).notNull().default("rest"),
    kind: text().notNull(),
    data: json<Record<string, unknown>>("data").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("issue_activity", t.id, t.organisationId, t.issueId, t.actorId),
    enumCheck("issue_activity", t.source, activitySources),
    jsonCheck("issue_activity", t.data, "object"),
    index("issue_activity_head_idx").on(t.organisationId, t.issueId, t.createdAt, t.id),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.actorId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/** The SQLite mirror of `issue_evidence`: see the PostgreSQL schema. */
export const issueEvidence = sqliteTable(
  "issue_evidence",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    title: text().notNull(),
    note: text(),
    pullRequestUrl: text("pull_request_url"),
    commitSha: text("commit_sha"),
    createdById: uuid("created_by_id").notNull(),
    idempotencyKey: text("idempotency_key"),
    updatedById: uuid("updated_by_id"),
    removedById: uuid("removed_by_id"),
    source: text({ enum: issueEvidenceSources }).notNull().default("rest"),
    relayedCrew: json<{ name: string; model: string }>("relayed_crew"),
    version: integer().notNull().default(1),
    mediaRevision: integer("media_revision").notNull().default(0),
    removedAt: timestamp("removed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "issue_evidence",
      t.id,
      t.organisationId,
      t.issueId,
      t.createdById,
      t.updatedById,
      t.removedById,
    ),
    unique().on(t.organisationId, t.issueId, t.id),
    index("issue_evidence_organisation_id_issue_id_created_at_index").on(
      t.organisationId,
      t.issueId,
      t.createdAt,
    ),
    index("issue_evidence_live_issue_created_idx")
      .on(t.organisationId, t.issueId, t.createdAt, t.id)
      .where(sql`${t.removedAt} is null`),
    uniqueIndex("issue_evidence_creator_key_unique")
      .on(t.organisationId, t.createdById, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    enumCheck("issue_evidence", t.source, issueEvidenceSources, "issue_evidence_source"),
    jsonCheck("issue_evidence", t.relayedCrew, "object"),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.updatedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.removedById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/** One idempotent MCP screenshot write. Its ID is the first of its reserved upload UUIDs. */
export const evidenceWriteRetries = sqliteTable(
  "evidence_write_retries",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    key: text().notNull(),
    targetId: uuid("target_id"),
    resultId: uuid("result_id"),
    mediaIds: json<string[]>("media_ids").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "evidence_write_retries",
      t.id,
      t.organisationId,
      t.issueId,
      t.actorId,
      t.targetId,
      t.resultId,
    ),
    jsonCheck("evidence_write_retries", t.mediaIds, "array"),
    uniqueIndex("evidence_write_retries_add_key")
      .on(t.organisationId, t.actorId, t.key)
      .where(sql`${t.targetId} is null`),
    uniqueIndex("evidence_write_retries_edit_key")
      .on(t.organisationId, t.targetId, t.actorId, t.key)
      .where(sql`${t.targetId} is not null`),
    index("evidence_write_retries_pending_target")
      .on(t.organisationId, t.targetId)
      .where(sql`${t.resultId} is null`),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
  ],
);

export const uploads = sqliteTable(
  "uploads",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id"),
    projectId: uuid("project_id"),
    evidenceId: uuid("evidence_id"),
    sourceIssueId: uuid("source_issue_id"),
    chatSourceVerified: bool("chat_source_verified").notNull().default(false),
    clientId: uuid("client_id"),
    uploadedById: uuid("uploaded_by_id").notNull(),
    relayedCrew: json<{ name: string; model: string }>("relayed_crew"),
    idempotencyKey: text("idempotency_key"),
    kind: text({ enum: uploadKinds }).notNull(),
    state: text({ enum: uploadStates }).notNull().default("pending"),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text().notNull(),
    expiresAt: timestamp("expires_at"),
    purgedAt: timestamp("purged_at"),
    writeLeaseUntil: timestamp("write_lease_until"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "uploads",
      t.id,
      t.organisationId,
      t.issueId,
      t.projectId,
      t.evidenceId,
      t.sourceIssueId,
      t.clientId,
      t.uploadedById,
    ),
    unique().on(t.organisationId, t.clientId),
    index("uploads_organisation_id_issue_id_kind_index").on(t.organisationId, t.issueId, t.kind),
    index("uploads_organisation_id_evidence_id_index").on(t.organisationId, t.evidenceId),
    index("uploads_organisation_id_project_id_state_index").on(
      t.organisationId,
      t.projectId,
      t.state,
    ),
    uniqueIndex("uploads_evidence_uploader_key_unique")
      .on(t.organisationId, t.evidenceId, t.uploadedById, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.issueId, t.evidenceId],
      foreignColumns: [issueEvidence.organisationId, issueEvidence.issueId, issueEvidence.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.sourceIssueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.uploadedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    enumCheck("uploads", t.kind, uploadKinds),
    enumCheck("uploads", t.state, uploadStates),
    boolCheck("uploads", t.chatSourceVerified),
    jsonCheck("uploads", t.relayedCrew, "object"),
    check(
      "upload_ownership",
      sql`(
    (${t.kind} = 'chat' and ${t.issueId} is null and ${t.projectId} is null and (${t.clientId} is not null or ${t.state} = 'deleted') and ${t.expiresAt} is not null and ${t.evidenceId} is null)
    or
    (${t.kind} in ('image', 'file') and ${t.issueId} is not null and ${t.projectId} is null and ${t.clientId} is null and ${t.expiresAt} is null and ${t.evidenceId} is null)
    or
    (${t.kind} = 'project' and ${t.issueId} is null and ${t.projectId} is not null and ${t.clientId} is null and ${t.expiresAt} is null and ${t.evidenceId} is null)
    or
    (${t.kind} = 'evidence' and ${t.issueId} is not null and ${t.projectId} is null and (${t.evidenceId} is not null or ${t.state} in ('pending', 'deleted')) and ${t.clientId} is null and ${t.expiresAt} is null)
  )`,
    ),
    check("upload_size", sql`${t.sizeBytes} between 1 and 25000000`),
  ],
);

export const issueAliases = sqliteTable(
  "issue_identifier_aliases",
  {
    organisationId: organisationId(),
    identifier: text().notNull(),
    issueId: uuid("issue_id").notNull(),
  },
  (t) => [
    ...canonicalUuids("issue_identifier_aliases", t.organisationId, t.issueId),
    primaryKey({ columns: [t.organisationId, t.identifier] }),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
  ],
);

export const issueRelations = sqliteTable(
  "issue_relations",
  {
    organisationId: organisationId(),
    sourceId: uuid("source_id").notNull(),
    targetId: uuid("target_id").notNull(),
    kind: text({ enum: relationKinds }).notNull(),
  },
  (t) => [
    ...canonicalUuids("issue_relations", t.organisationId, t.sourceId, t.targetId),
    primaryKey({ columns: [t.organisationId, t.kind, t.sourceId, t.targetId] }),
    enumCheck("issue_relations", t.kind, relationKinds),
    foreignKey({
      columns: [t.organisationId, t.sourceId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.targetId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    index("issue_relations_organisation_id_target_id_index").on(t.organisationId, t.targetId),
    check("issue_relations_distinct", sql`${t.sourceId} <> ${t.targetId}`),
  ],
);

export const decisions = sqliteTable(
  "project_decisions",
  {
    id: id(),
    organisationId: organisationId(),
    identifier: text().notNull(),
    projectId: uuid("project_id").notNull(),
    recordedById: uuid("recorded_by_id").notNull(),
    title: text().notNull(),
    titleKey: text("title_key").notNull(),
    supersedesId: uuid("supersedes_id"),
    supersededById: uuid("superseded_by_id"),
    decidedOn: calendarDate("decided_on").notNull(),
    status: text({ enum: decisionStatuses }).notNull().default("proposed"),
    decision: text().notNull(),
    decisionKey: text("decision_key").notNull(),
    context: text().notNull().default(""),
    contextKey: text("context_key").notNull(),
    why: text().notNull().default(""),
    whyKey: text("why_key").notNull(),
    implications: text().notNull().default(""),
    implicationsKey: text("implications_key").notNull(),
    alternatives: text().notNull().default(""),
    alternativesKey: text("alternatives_key").notNull(),
    choices: json<typeof DecisionChoices.Type>("choices"),
    approvalProgress: json<ApprovalProgress>("approval_progress"),
    selectedOptionId: text("selected_option_id"),
    answerNotes: text("answer_notes"),
    customAnswer: text("custom_answer"),
    assigneeId: uuid("assignee_id"),
    primaryIssueId: uuid("primary_issue_id"),
    humanResponseRequired: bool("human_response_required").notNull().default(false),
    withdrawalReason: text("withdrawal_reason"),
    withdrawnAt: timestamp("withdrawn_at"),
    withdrawnByUserId: uuid("withdrawn_by_user_id"),
    chatExpiresAt: timestamp("chat_expires_at"),
    chatAnswerSource: json<typeof ChatAnswerSource.Type>("chat_answer_source"),
    answerProvenance: json<AnswerProvenance>("answer_provenance"),
    tags: json<readonly string[]>("tags").notNull().default([]),
    madeByType: text("made_by_type", { enum: decisionMakers }).notNull(),
    madeByUserId: uuid("made_by_user_id"),
    madeByAgentName: text("made_by_agent_name"),
    madeByAgentRank: text("made_by_agent_rank", { enum: agentRanks }),
    madeByAgentModel: text("made_by_agent_model"),
    evidenceKind: text("evidence_kind", { enum: evidenceKinds }),
    evidenceReference: text("evidence_reference"),
    evidenceExcerpt: text("evidence_excerpt"),
    acceptedAt: timestamp("accepted_at"),
    acceptedByUserId: uuid("accepted_by_user_id"),
    rejectedAt: timestamp("rejected_at"),
    rejectedByUserId: uuid("rejected_by_user_id"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "project_decisions",
      t.id,
      t.organisationId,
      t.projectId,
      t.recordedById,
      t.supersedesId,
      t.supersededById,
      t.madeByUserId,
      t.acceptedByUserId,
      t.rejectedByUserId,
      t.assigneeId,
      t.primaryIssueId,
      t.withdrawnByUserId,
    ),
    unique().on(t.organisationId, t.id),
    unique().on(t.organisationId, t.identifier),
    index("project_decisions_organisation_id_project_id_decided_on_index").on(
      t.organisationId,
      t.projectId,
      t.decidedOn,
    ),
    enumCheck("project_decisions", t.status, decisionStatuses),
    boolCheck("project_decisions", t.humanResponseRequired),
    enumCheck("project_decisions", t.madeByType, decisionMakers),
    enumCheck("project_decisions", t.madeByAgentRank, agentRanks),
    enumCheck("project_decisions", t.evidenceKind, evidenceKinds),
    dateCheck("project_decisions", t.decidedOn),
    jsonCheck("project_decisions", t.choices, "object"),
    jsonCheck("project_decisions", t.approvalProgress, "object"),
    jsonCheck("project_decisions", t.chatAnswerSource, "object"),
    jsonCheck("project_decisions", t.answerProvenance, "object"),
    jsonCheck("project_decisions", t.tags, "array"),
    foreignKey({
      columns: [t.organisationId, t.supersedesId],
      foreignColumns: [t.organisationId, t.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.supersededById],
      foreignColumns: [t.organisationId, t.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.assigneeId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.primaryIssueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.withdrawnByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.madeByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.recordedById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const decisionOutcomes = sqliteTable(
  "decision_outcomes",
  {
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    fleetId: uuid("fleet_id").notNull(),
    recordedById: uuid("recorded_by_id").notNull(),
    recordedByRank: text("recorded_by_rank", { enum: outcomeRecorderRanks }).notNull(),
    status: text({ enum: outcomeStatuses }).notNull(),
    version: integer("version").default(1).notNull(),
    createdAt: createdAt(),
    deliveredAt: timestamp("delivered_at"),
  },
  (t) => [
    ...canonicalUuids(
      "decision_outcomes",
      t.organisationId,
      t.decisionId,
      t.fleetId,
      t.recordedById,
    ),
    primaryKey({ columns: [t.organisationId, t.decisionId] }),
    foreignKey({
      columns: [t.organisationId, t.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.recordedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    check("decision_outcomes_status", sql`${t.status} IN ('accepted', 'rejected')`),
    check(
      "decision_outcomes_recorder_rank",
      sql`${t.recordedByRank} IN ('captain', 'rearAdmiral')`,
    ),
    index("decision_outcomes_pending")
      .on(t.organisationId, t.fleetId, t.createdAt, t.decisionId)
      .where(sql`${t.deliveredAt} IS NULL`),
  ],
);

export const decisionIssues = sqliteTable(
  "project_decision_issues",
  {
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    issueId: uuid("issue_id").notNull(),
  },
  (t) => [
    ...canonicalUuids("project_decision_issues", t.organisationId, t.decisionId, t.issueId),
    primaryKey({ columns: [t.organisationId, t.decisionId, t.issueId] }),
    index("project_decision_issues_organisation_id_issue_id_index").on(t.organisationId, t.issueId),
    foreignKey({
      columns: [t.organisationId, t.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
  ],
);

export const projectRepositories = sqliteTable(
  "project_repositories",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    repository: text().notNull(),
    fleetCheckoutEnabled: bool("fleet_checkout_enabled").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    ...canonicalUuids("project_repositories", t.organisationId, t.projectId),
    boolCheck("project_repositories", t.fleetCheckoutEnabled),
    primaryKey({ columns: [t.organisationId, t.projectId, t.repository] }),
    index("project_repositories_repository_index").on(t.repository),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const pullRequests = sqliteTable(
  "github_pull_requests",
  {
    id: id(),
    organisationId: organisationId(),
    repository: text().notNull(),
    number: integer().notNull(),
    title: text().notNull(),
    authorLogin: text("author_login"),
    state: text({ enum: pullRequestStates }).notNull(),
    isDraft: bool("is_draft").notNull(),
    headBranch: text("head_branch").notNull(),
    headSha: text("head_sha"),
    closureVerifiedAt: integer("closure_verified_at"),
    baseBranch: text("base_branch").notNull(),
    mergedAt: timestamp("merged_at"),
    closedAt: timestamp("closed_at"),
    githubUpdatedAt: timestamp("github_updated_at").notNull(),
    lastObservedAt: timestamp("last_observed_at").notNull().default(epochMilliseconds),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("github_pull_requests", t.id, t.organisationId),
    unique().on(t.organisationId, t.id),
    unique().on(t.organisationId, t.repository, t.number),
    enumCheck("github_pull_requests", t.state, pullRequestStates),
    boolCheck("github_pull_requests", t.isDraft),
  ],
);

export const pullReviews = sqliteTable(
  "github_pull_reviews",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    number: integer().notNull(),
    login: text().notNull(),
    headSha: text("head_sha").notNull(),
    verdict: text().notNull(),
    observedAt: integer("observed_at").notNull(),
    submittedAt: text("submitted_at").notNull(),
    reviewId: text("review_id").notNull(),
  },
  (t) => [
    ...canonicalUuids("github_pull_reviews", t.organisationId),
    primaryKey({ columns: [t.organisationId, t.repository, t.number, t.login, t.headSha] }),
  ],
);

export const pullRequestLinks = sqliteTable(
  "issue_pull_request_links",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    pullRequestId: uuid("pull_request_id").notNull(),
    kind: text({ enum: pullRequestLinkKinds }).notNull(),
    sources: json<readonly string[]>("sources").notNull(),
    active: bool("active").notNull().default(true),
    completion: text({ enum: pullRequestCompletions }).notNull().default("none"),
  },
  (t) => [
    ...canonicalUuids("issue_pull_request_links", t.organisationId, t.issueId, t.pullRequestId),
    primaryKey({ columns: [t.organisationId, t.issueId, t.pullRequestId] }),
    index("issue_pull_request_links_organisation_id_pull_request_id_index").on(
      t.organisationId,
      t.pullRequestId,
    ),
    enumCheck("issue_pull_request_links", t.kind, pullRequestLinkKinds),
    enumCheck("issue_pull_request_links", t.completion, pullRequestCompletions),
    boolCheck("issue_pull_request_links", t.active),
    jsonCheck("issue_pull_request_links", t.sources, "array"),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.pullRequestId],
      foreignColumns: [pullRequests.organisationId, pullRequests.id],
    }).onDelete("cascade"),
  ],
);

export const todos = sqliteTable(
  "issue_todos",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    text: text().notNull(),
    position: integer().notNull(),
    doneAt: timestamp("done_at"),
    doneById: uuid("done_by_id"),
    createdById: uuid("created_by_id").notNull(),
    updatedById: uuid("updated_by_id"),
    relayedCrew: json<{ name: string; model: string }>("relayed_crew"),
    updatedRelayedCrew: json<{ name: string; model: string }>("updated_relayed_crew"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "issue_todos",
      t.id,
      t.organisationId,
      t.issueId,
      t.createdById,
      t.updatedById,
      t.doneById,
    ),
    jsonCheck("issue_todos", t.relayedCrew, "object"),
    jsonCheck("issue_todos", t.updatedRelayedCrew, "object"),
    unique().on(t.organisationId, t.issueId, t.position),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.updatedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.doneById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const githubDeploymentStatuses = sqliteTable(
  "github_deployment_statuses",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    deploymentId: integer("deployment_id").notNull(),
    statusId: integer("status_id").notNull(),
    sha: text().notNull(),
    environment: text().notNull(),
    state: text().notNull(),
    occurredAt: timestamp("occurred_at").notNull(),
  },
  (t) => [
    ...canonicalUuids("github_deployment_statuses", t.organisationId),
    primaryKey({
      columns: [t.organisationId, t.repository, t.deploymentId, t.statusId],
    }),
    index("github_deployment_statuses_organisation_id_repository_occurred_at_index").on(
      t.organisationId,
      t.repository,
      t.occurredAt,
    ),
  ],
);

export const githubPollFailures = sqliteTable(
  "github_poll_failures",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    failure: text().notNull(),
  },
  (t) => [
    ...canonicalUuids("github_poll_failures", t.organisationId),
    primaryKey({ columns: [t.organisationId, t.repository] }),
  ],
);

export const githubPollCheckpoints = sqliteTable(
  "github_poll_checkpoints",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    observedThrough: timestamp("observed_through").notNull(),
  },
  (t) => [
    ...canonicalUuids("github_poll_checkpoints", t.organisationId),
    primaryKey({ columns: [t.organisationId, t.repository] }),
  ],
);

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: id(),
    organisationId: organisationId(),
    occurredAt: timestamp("occurred_at").notNull().default(epochMilliseconds),
    action: text().notNull(),
    actorType: text({ enum: actorTypes }).notNull(),
    actorId: uuid("actor_id"),
    actorDisplayName: text("actor_display_name"),
    actorRank: text("actor_rank", { enum: agentRanks }),
    source: text({ enum: auditSources }).notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    projectId: uuid("project_id"),
    summary: text().notNull(),
    changes: json<Record<string, unknown>>("changes").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("audit_logs", t.id, t.organisationId, t.actorId, t.projectId),
    enumCheck("audit_logs", t.actorType, actorTypes),
    enumCheck("audit_logs", t.actorRank, agentRanks),
    enumCheck("audit_logs", t.source, auditSources),
    jsonCheck("audit_logs", t.changes, "object"),
    index("audit_logs_organisation_id_occurred_at_id_index").on(
      t.organisationId,
      t.occurredAt,
      t.id,
    ),
  ],
);

export const issueSubscriptions = sqliteTable(
  "issue_subscriptions",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    userId: uuid("user_id").notNull(),
    subscribed: bool("subscribed").notNull().default(true),
    explicitChoice: bool("explicit_choice").notNull().default(false),
  },
  (t) => [
    ...canonicalUuids("issue_subscriptions", t.organisationId, t.issueId, t.userId),
    primaryKey({ columns: [t.organisationId, t.issueId, t.userId] }),
    boolCheck("issue_subscriptions", t.subscribed),
    boolCheck("issue_subscriptions", t.explicitChoice),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const issueNotifications = sqliteTable(
  "issue_notifications",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    issueId: uuid("issue_id"),
    decisionId: uuid("decision_id"),
    documentId: uuid("document_id"),
    projectId: uuid("project_id"),
    commentId: uuid("comment_id"),
    actorUserId: uuid("actor_user_id"),
    changeId: uuid("change_id").notNull(),
    type: text({ enum: notificationTypes }).notNull(),
    title: text().notNull(),
    body: text().notNull(),
    readAt: timestamp("read_at"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "issue_notifications",
      t.id,
      t.organisationId,
      t.userId,
      t.issueId,
      t.decisionId,
      t.documentId,
      t.projectId,
      t.commentId,
      t.actorUserId,
      t.changeId,
    ),
    unique().on(t.organisationId, t.userId, t.changeId),
    index("issue_notifications_inbox_order_idx").on(
      t.organisationId,
      t.userId,
      desc(t.createdAt),
      t.id,
    ),
    index("issue_notifications_unread_order_idx")
      .on(t.organisationId, t.userId, desc(t.createdAt), t.id)
      .where(sql`${t.readAt} is null`),
    enumCheck("issue_notifications", t.type, notificationTypes),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
    check(
      "issue_notifications_target",
      sql`${t.documentId} is not null or
          (${t.projectId} is not null and (${t.issueId} is not null or ${t.decisionId} is not null))`,
    ),
  ],
);

export const decisionAnswerChanges = sqliteTable(
  "decision_answer_changes",
  {
    id: id(),
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    fromStatus: text("from_status", { enum: ["accepted", "rejected"] }).notNull(),
    fromOptionId: text("from_option_id"),
    fromOptionLabel: text("from_option_label"),
    fromAnswerNotes: text("from_answer_notes"),
    fromCustomAnswer: text("from_custom_answer"),
    toStatus: text("to_status", { enum: ["proposed", "accepted", "rejected"] }).notNull(),
    toOptionId: text("to_option_id"),
    toOptionLabel: text("to_option_label"),
    toAnswerNotes: text("to_answer_notes"),
    toCustomAnswer: text("to_custom_answer"),
    decisionVersion: integer("decision_version").notNull(),
    reason: text("reason").notNull(),
    changedByUserId: uuid("changed_by_user_id").notNull(),
    changedAt: timestamp("changed_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "decision_answer_changes",
      t.id,
      t.organisationId,
      t.decisionId,
      t.changedByUserId,
    ),
    check("decision_answer_changes_from_status", sql`${t.fromStatus} IN ('accepted', 'rejected')`),
    check(
      "decision_answer_changes_to_status",
      sql`${t.toStatus} IN ('proposed', 'accepted', 'rejected')`,
    ),
    unique("decision_answer_changes_version").on(t.organisationId, t.decisionId, t.decisionVersion),
    foreignKey({
      columns: [t.organisationId, t.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.changedByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const decisionComments = sqliteTable(
  "decision_comments",
  {
    id: id(),
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    parentCommentId: uuid("parent_comment_id"),
    authorUserId: uuid("author_user_id").notNull(),
    kind: text("kind", { enum: discussionKinds }).notNull().default("comment"),
    needsAttention: bool("needs_attention").notNull().default(false),
    body: text("body").notNull(),
    version: integer("version").default(1).notNull(),
    createdAt: createdAt(),
    editedAt: timestamp("edited_at"),
    deletedAt: timestamp("deleted_at"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "decision_comments",
      t.id,
      t.organisationId,
      t.decisionId,
      t.authorUserId,
      t.parentCommentId,
    ),
    boolCheck("decision_comments", t.needsAttention),
    check(
      "decision_comments_kind",
      sql`${t.kind} in ('comment','update') and (${t.kind} <> 'update' or not ${t.needsAttention})`,
    ),
    unique().on(t.organisationId, t.decisionId, t.id),
    foreignKey({
      columns: [t.organisationId, t.decisionId, t.parentCommentId],
      foreignColumns: [t.organisationId, t.decisionId, t.id],
    }),
    index("decision_comments_page").on(
      t.organisationId,
      t.decisionId,
      t.parentCommentId,
      t.createdAt,
      t.id,
    ),
    foreignKey({
      columns: [t.organisationId, t.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.authorUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const decisionRevisions = sqliteTable(
  "project_decision_revisions",
  {
    id: id(),
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    number: integer().notNull(),
    snapshot: json("snapshot").notNull(),
    savedAt: timestamp("saved_at").notNull().default(epochMilliseconds),
    savedBy: json("saved_by").notNull(),
    changedFields: json<readonly string[]>("changed_fields").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("project_decision_revisions", t.id, t.organisationId, t.decisionId),
    unique().on(t.organisationId, t.decisionId, t.number),
    jsonCheck("project_decision_revisions", t.snapshot, "object"),
    jsonCheck("project_decision_revisions", t.savedBy, "object"),
    jsonCheck("project_decision_revisions", t.changedFields, "array"),
    foreignKey({
      columns: [t.organisationId, t.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
  ],
);

export const projectDocumentTypes = sqliteTable(
  "project_document_types",
  {
    id: id(),
    organisationId: organisationId(),
    name: text().notNull(),
    nameKey: text("name_key").notNull(),
    isActive: bool("is_active").notNull().default(true),
    version: integer().notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("project_document_types", t.id, t.organisationId),
    unique().on(t.organisationId, t.id),
    uniqueIndex("project_document_type_name").on(t.organisationId, t.nameKey),
    boolCheck("project_document_types", t.isActive),
  ],
);

export const documents = sqliteTable(
  "project_documents",
  {
    id: id(),
    organisationId: organisationId(),
    sourceProjectIds: json<string[]>("source_project_ids").notNull().default([]),
    homeProjectId: uuid("home_project_id"),
    homeInitiativeId: uuid("home_initiative_id"),
    homeIssueId: uuid("home_issue_id"),
    parentId: uuid("parent_id").references((): AnySQLiteColumn => documents.id),
    rank: integer("rank").notNull().default(0),
    typeId: uuid("type_id"),
    authorId: uuid("author_id").notNull(),
    version: integer().notNull().default(1),
    revisionNumber: integer("revision_number").notNull().default(1),
    archivedAt: timestamp("archived_at"),
    archivedById: uuid("archived_by_id"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "project_documents",
      t.id,
      t.organisationId,
      t.typeId,
      t.authorId,
      t.homeProjectId,
      t.homeInitiativeId,
      t.homeIssueId,
      t.archivedById,
      t.parentId,
    ),
    unique().on(t.organisationId, t.id),
    jsonCheck("project_documents", t.sourceProjectIds, "array"),
    check(
      "project_documents_one_home",
      sql`(case when ${t.homeProjectId} is null then 0 else 1 end) +
          (case when ${t.homeInitiativeId} is null then 0 else 1 end) +
          (case when ${t.homeIssueId} is null then 0 else 1 end) <= 1`,
    ),
    index("project_documents_home_project_idx").on(t.organisationId, t.homeProjectId),
    index("project_documents_home_initiative_idx").on(t.organisationId, t.homeInitiativeId),
    index("project_documents_home_issue_idx")
      .on(t.organisationId, t.homeIssueId)
      .where(sql`${t.homeIssueId} is not null`),
    index("project_documents_sibling_idx").on(t.organisationId, t.parentId, t.rank, t.id),
    index("project_documents_core_idx")
      .on(t.organisationId, t.id)
      .where(sql`${t.homeIssueId} is null`),
    foreignKey({
      columns: [t.organisationId, t.homeIssueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.homeProjectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.homeInitiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.typeId],
      foreignColumns: [projectDocumentTypes.organisationId, projectDocumentTypes.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.archivedById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const documentRevisions = sqliteTable(
  "project_document_revisions",
  {
    id: id(),
    organisationId: organisationId(),
    documentId: uuid("document_id").notNull(),
    number: integer().notNull(),
    title: text().notNull(),
    content: text().notNull(),
    note: text(),
    authorId: uuid("author_id"),
    restoredFromNumber: integer("restored_from_number"),
    createdAt: createdAt(),
  },
  (t) => [
    ...canonicalUuids(
      "project_document_revisions",
      t.id,
      t.organisationId,
      t.documentId,
      t.authorId,
    ),
    primaryKey({ columns: [t.organisationId, t.documentId, t.number] }),
    unique().on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
  ],
);

export const documentComments = sqliteTable(
  "document_comments",
  {
    id: id(),
    organisationId: organisationId(),
    documentId: uuid("document_id").notNull(),
    parentCommentId: uuid("parent_comment_id"),
    authorId: uuid("author_id").notNull(),
    body: text("body").notNull(),
    passage: json<Passage>("passage"),
    version: integer("version").default(1).notNull(),
    createdAt: createdAt(),
    editedAt: timestamp("edited_at"),
    deletedAt: timestamp("deleted_at"),
    resolvedAt: timestamp("resolved_at"),
    resolvedById: uuid("resolved_by_id"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "document_comments",
      t.id,
      t.organisationId,
      t.documentId,
      t.parentCommentId,
      t.authorId,
      t.resolvedById,
    ),
    jsonCheck("document_comments", t.passage, "object"),
    unique().on(t.organisationId, t.documentId, t.id),
    index("document_comments_thread_idx").on(t.organisationId, t.documentId, t.parentCommentId),
    foreignKey({
      columns: [t.organisationId, t.documentId, t.parentCommentId],
      foreignColumns: [t.organisationId, t.documentId, t.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.resolvedById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const documentSubscriptions = sqliteTable(
  "document_subscriptions",
  {
    organisationId: organisationId(),
    documentId: uuid("document_id").notNull(),
    userId: uuid("user_id").notNull(),
    subscribed: bool("subscribed").notNull().default(true),
    explicitChoice: bool("explicit_choice").notNull().default(false),
  },
  (t) => [
    ...canonicalUuids("document_subscriptions", t.organisationId, t.documentId, t.userId),
    primaryKey({ columns: [t.organisationId, t.documentId, t.userId] }),
    boolCheck("document_subscriptions", t.subscribed),
    boolCheck("document_subscriptions", t.explicitChoice),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const documentLinks = sqliteTable(
  "project_document_references",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    documentId: uuid("document_id").notNull(),
  },
  (t) => [
    ...canonicalUuids("project_document_references", t.organisationId, t.projectId, t.documentId),
    primaryKey({ columns: [t.organisationId, t.projectId, t.documentId] }),
    index("project_document_references_document_idx").on(t.organisationId, t.documentId),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
  ],
);

export const issueDocumentReferences = sqliteTable(
  "issue_document_references",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    documentId: uuid("document_id").notNull(),
  },
  (t) => [
    ...canonicalUuids("issue_document_references", t.organisationId, t.issueId, t.documentId),
    primaryKey({ columns: [t.organisationId, t.issueId, t.documentId] }),
    index("issue_document_references_document_idx").on(t.organisationId, t.documentId),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
  ],
);

export const documentTemplates = sqliteTable(
  "document_templates",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id"),
    typeId: uuid("type_id"),
    title: text().notNull(),
    content: text().notNull(),
    version: integer().notNull().default(1),
    updatedAt: updatedAt(),
    archivedAt: timestamp("archived_at"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("document_templates", t.id, t.organisationId, t.projectId, t.typeId),
    index("document_templates_home_idx").on(t.organisationId, t.projectId, t.id),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.typeId],
      foreignColumns: [projectDocumentTypes.organisationId, projectDocumentTypes.id],
    }),
  ],
);

export const documentFavourites = sqliteTable(
  "document_favourites",
  {
    documentId: uuid("document_id").notNull(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    rank: integer("rank").notNull(),
  },
  (t) => [
    ...canonicalUuids("document_favourites", t.documentId, t.organisationId, t.userId),
    primaryKey({ columns: [t.organisationId, t.userId, t.documentId] }),
    index("document_favourites_rank_idx").on(t.organisationId, t.userId, t.rank, t.documentId),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const issueDocuments = sqliteTable(
  "issue_documents",
  {
    id: uuid("id").notNull(),
    organisationId: organisationId(),
    originalProjectId: uuid("original_project_id").notNull(),
    reference: text().notNull(),
    type: text({ enum: reviewKinds }).notNull(),
    subtype: text(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("issue_documents", t.id, t.organisationId, t.originalProjectId),
    unique().on(t.organisationId, t.id),
    unique().on(t.organisationId, t.reference),
    enumCheck("issue_documents", t.type, reviewKinds),
    foreignKey({
      columns: [t.organisationId, t.id],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.originalProjectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
  ],
);

export const documentDrafts = sqliteTable(
  "document_drafts",
  {
    organisationId: organisationId(),
    authorId: uuid("author_id").notNull(),
    documentId: uuid("document_id").notNull(),
    token: uuid("token").notNull(),
    baseRevision: integer("base_revision").notNull(),
    title: text().notNull(),
    content: text().notNull(),
  },
  (t) => [
    ...canonicalUuids("document_drafts", t.organisationId, t.authorId, t.documentId, t.token),
    unique().on(t.organisationId, t.documentId, t.authorId),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
  ],
);

export const documentCounters = sqliteTable(
  "project_document_counters",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    number: integer().notNull(),
  },
  (t) => [
    ...canonicalUuids("project_document_counters", t.organisationId, t.projectId),
    primaryKey({ columns: [t.organisationId, t.projectId] }),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const projectReviewRequirements = sqliteTable(
  "project_review_requirements",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    kinds:
      json<
        Record<
          (typeof reviewKinds)[number],
          { model: string; reasoning: (typeof reviewReasoning)[number] | null }[]
        >
      >("kinds").notNull(),
    codeReviews: json<readonly CodeReview[]>("code_reviews").notNull().default([]),
  },
  (t) => [
    ...canonicalUuids("project_review_requirements", t.organisationId, t.projectId),
    primaryKey({ columns: [t.organisationId, t.projectId] }),
    jsonCheck("project_review_requirements", t.kinds, "object"),
    jsonCheck("project_review_requirements", t.codeReviews, "array"),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const issueReviews = sqliteTable(
  "issue_reviews",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    kind: text({ enum: reviewKinds }).notNull(),
    model: text().notNull(),
    reasoning: text({ enum: reviewReasoning }),
    verdict: text({ enum: reviewVerdicts }).notNull(),
    subject: text(),
    revision: text(),
    documentId: uuid("document_id"),
    documentRevision: integer("document_revision"),
    notes: text(),
    recordedById: uuid("recorded_by_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids(
      "issue_reviews",
      t.id,
      t.organisationId,
      t.issueId,
      t.documentId,
      t.recordedById,
    ),
    index("issue_reviews_organisation_id_issue_id_created_at_index").on(
      t.organisationId,
      t.issueId,
      t.createdAt,
    ),
    enumCheck("issue_reviews", t.kind, reviewKinds),
    enumCheck("issue_reviews", t.reasoning, reviewReasoning),
    enumCheck("issue_reviews", t.verdict, reviewVerdicts),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.recordedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.documentId, t.documentRevision],
      foreignColumns: [
        documentRevisions.organisationId,
        documentRevisions.documentId,
        documentRevisions.number,
      ],
    }).onDelete("cascade"),
    check(
      "review_document_revision",
      sql`(${t.documentId} is null) = (${t.documentRevision} is null)`,
    ),
  ],
);

export const initiativeStakeholders = sqliteTable(
  "initiative_stakeholders",
  {
    id: id(),
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    name: text().notNull(),
    role: text().notNull(),
    slackHandle: text("slack_handle"),
    teamsHandle: text("teams_handle"),
    userId: uuid("user_id"),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("initiative_stakeholders", t.id, t.organisationId, t.initiativeId, t.userId),
    index("initiative_stakeholders_organisation_id_initiative_id_index").on(
      t.organisationId,
      t.initiativeId,
    ),
    foreignKey({
      columns: [t.organisationId, t.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    check("stakeholder_contact", sql`${t.slackHandle} is not null or ${t.teamsHandle} is not null`),
  ],
);

export const projectUpdates = sqliteTable(
  "project_updates",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    authorId: uuid("author_id").notNull(),
    body: text().notNull(),
    health: text({ enum: projectHealth }).notNull(),
    version: integer().notNull().default(1),
    editedAt: timestamp("edited_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("project_updates", t.id, t.organisationId, t.projectId, t.authorId),
    index("project_updates_organisation_id_project_id_created_at_id_index").on(
      t.organisationId,
      t.projectId,
      t.createdAt,
      t.id,
    ),
    enumCheck("project_updates", t.health, projectHealth),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const issueViews = sqliteTable(
  "issue_views",
  {
    id: id(),
    organisationId: organisationId(),
    ownerId: uuid("owner_id").notNull(),
    name: text().notNull(),
    nameKey: text("name_key").notNull(),
    visibility: text({ enum: issueViewVisibilities }).notNull(),
    definition: json("definition").notNull(),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    ...canonicalUuids("issue_views", t.id, t.organisationId, t.ownerId),
    uniqueIndex("issue_views_owner_name").on(t.organisationId, t.ownerId, t.nameKey),
    index("issue_views_organisation_id_visibility_index").on(t.organisationId, t.visibility),
    enumCheck("issue_views", t.visibility, issueViewVisibilities),
    jsonCheck("issue_views", t.definition, "object"),
    foreignKey({
      columns: [t.organisationId, t.ownerId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const channelAssignments = sqliteTable(
  "channel_assignments",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    generation: integer().notNull(),
  },
  (t) => [...canonicalUuids("channel_assignments", t.userId)],
);

export const channelRequests = sqliteTable(
  "channel_requests",
  {
    organisationId: organisationId(),
    fleetId: uuid("fleet_id").notNull(),
    shipId: uuid("ship_id"),
    channelKey: text("channel_key").notNull(),
    requests: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.fleetId, t.channelKey] }),
    ...canonicalUuids("channel_requests", t.organisationId, t.fleetId, t.shipId),
    foreignKey({
      columns: [t.organisationId, t.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.fleetId, t.shipId],
      foreignColumns: [ships.organisationId, ships.fleetId, ships.id],
    }).onDelete("cascade"),
  ],
);

export const channelStatuses = sqliteTable(
  "channel_statuses",
  {
    organisationId: organisationId(),
    fleetId: uuid("fleet_id").notNull(),
    shipId: uuid("ship_id"),
    channelKey: text("channel_key").notNull(),
    revision: integer().notNull(),
    authorId: uuid("author_id").notNull(),
    author: text().notNull(),
    audienceVersion: text("audience_version").notNull(),
    fingerprint: text().notNull(),
    phase: text().notNull(),
    headline: text().notNull(),
    body: text().notNull(),
    nextStep: text("next_step").notNull(),
    maintenance: text(),
    writeRevision: integer("write_revision"),
    publishedAt: integer("published_at").notNull(),
    checkedAt: integer("checked_at").notNull(),
    nextDueAt: integer("next_due_at"),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.fleetId, t.channelKey, t.revision] }),
    ...canonicalUuids("channel_statuses", t.organisationId, t.fleetId, t.shipId, t.authorId),
    foreignKey({
      columns: [t.organisationId, t.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.fleetId, t.shipId],
      foreignColumns: [ships.organisationId, ships.fleetId, ships.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const initiativeDailyUpdates = sqliteTable(
  "initiative_daily_updates",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    reportDate: calendarDate("report_date").notNull(),
    authorId: uuid("author_id").notNull(),
    body: text().notNull(),
    publishedAt: timestamp("published_at").notNull().default(epochMilliseconds),
  },
  (t) => [
    ...canonicalUuids("initiative_daily_updates", t.organisationId, t.initiativeId, t.authorId),
    primaryKey({ columns: [t.organisationId, t.initiativeId, t.reportDate] }),
    dateCheck("initiative_daily_updates", t.reportDate),
    foreignKey({
      columns: [t.organisationId, t.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.authorId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const pullRequestActivity = sqliteTable(
  "github_pull_request_activity",
  {
    organisationId: organisationId(),
    pullRequestId: uuid("pull_request_id").notNull(),
    changedAt: timestamp("changed_at").notNull(),
    observedAt: timestamp("observed_at").notNull(),
    title: text(),
    state: text(),
  },
  (t) => [
    ...canonicalUuids("github_pull_request_activity", t.organisationId, t.pullRequestId),
    primaryKey({ columns: [t.organisationId, t.pullRequestId, t.changedAt, t.observedAt] }),
    index("github_pull_request_activity_organisation_id_observed_at_index").on(
      t.organisationId,
      t.observedAt,
    ),
    foreignKey({
      columns: [t.organisationId, t.pullRequestId],
      foreignColumns: [pullRequests.organisationId, pullRequests.id],
    }).onDelete("cascade"),
  ],
);

export const cycleResults = sqliteTable(
  "issue_cycle_results",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    cycleId: uuid("cycle_id").notNull(),
    issueId: uuid("issue_id").notNull(),
    stateType: text("state_type", { enum: stateTypes }).notNull(),
    stateName: text("state_name").notNull(),
    points: real(),
    outcome: text({ enum: cycleOutcomes }).notNull(),
    joinedAfterStart: bool("joined_after_start").notNull().default(false),
  },
  (t) => [
    ...canonicalUuids("issue_cycle_results", t.organisationId, t.projectId, t.cycleId, t.issueId),
    primaryKey({ columns: [t.organisationId, t.cycleId, t.issueId] }),
    enumCheck("issue_cycle_results", t.stateType, stateTypes),
    enumCheck("issue_cycle_results", t.outcome, cycleOutcomes),
    boolCheck("issue_cycle_results", t.joinedAfterStart),
    foreignKey({
      columns: [t.organisationId, t.projectId, t.cycleId],
      foreignColumns: [cycles.organisationId, cycles.projectId, cycles.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
  ],
);

/** A service identity confined to the decisions of one project: see `serviceAgents` in `schema.ts`. */
export const serviceAgents = sqliteTable(
  "service_agents",
  {
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    projectId: uuid("project_id").notNull(),
    /** The person its decisions are assigned to unless a linked issue's owner takes them. */
    assigneeId: uuid("assignee_id").notNull(),
    createdById: uuid("created_by_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId] }),
    ...canonicalUuids(
      "service_agents",
      t.organisationId,
      t.userId,
      t.projectId,
      t.assigneeId,
      t.createdById,
    ),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.assigneeId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [t.organisationId, t.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/** The installation's service identity switch (`schema.ts`). */
export const serviceIdentitySwitch = sqliteTable(
  "service_identity_switch",
  {
    id: integer().notNull(),
    enabled: bool("enabled").notNull().default(false),
    retirementReceipt: text("retirement_receipt"),
    changedAt: timestamp("changed_at").notNull().default(epochMilliseconds),
  },
  (t) => [
    primaryKey({ columns: [t.id] }),
    check("service_identity_switch_one", sql`${t.id} = 1`),
    boolCheck("service_identity_switch", t.enabled),
  ],
);

/** Evidence fingerprints and accepted provider messages scoped to one organisation. */
export const teamsReviewReceipts = sqliteTable(
  "teams_review_receipts",
  {
    organisationId: organisationId(),
    key: text("receipt_key").notNull(),
    decisionId: uuid("decision_id").notNull(),
    digest: text("digest").notNull(),
    requestMessageId: text("request_message_id"),
    replyMessageId: text("reply_message_id"),
  },
  (t) => [
    ...canonicalUuids("teams_review_receipts", t.organisationId, t.decisionId),
    primaryKey({ columns: [t.organisationId, t.key] }),
  ],
);

export { documentReviewPolicies, documentReviewDrafts } from "./document-review-schema";
export { documentSources } from "./document-transfer-schema";
