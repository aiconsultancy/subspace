import { commentKinds, discussionKinds } from "./comment-kinds";
import type { ApprovalProgress, HumanApprovalRules } from "./human-approval-rules";
import type { ChatAnswerSource, DecisionChoices } from "./decision-choices";
import type { AnswerProvenance } from "./decision-provenance";
import type { Passage } from "./document-comments";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  type PgTableExtraConfigValue,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { desc, sql, type SQLWrapper } from "drizzle-orm";
import {
  issueDueOrder,
  issueOldestOrder,
  issuePriorityOrder,
  issueTimeOrder,
  rankStep,
} from "./issue-order";
import { issueEvidenceSources } from "./issue-evidence-sources";
import { notificationTypes } from "./notification-types";

const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).defaultNow().notNull();
const id = () => uuid().defaultRandom().primaryKey();

export const openCodePairings = pgTable("opencode_fleet_pairings", {
  id: uuid().primaryKey(),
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
  inviteExpiresAt: bigint("invite_expires_at", { mode: "number" }).notNull(),
  accessExpiresAt: bigint("access_expires_at", { mode: "number" }),
  serverGrants: text("server_grants"),
});
const organisationId = () =>
  uuid("organisation_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" });

export const organisations = pgTable(
  "organisations",
  {
    id: id(),
    /** How its people sign in: `pairing` for paired device keys alone, or an identity provider. */
    provider: text({ enum: ["workos", "entra", "dev", "pairing"] }).notNull(),
    externalId: text("external_id").notNull(),
    initiativeAccessMode: text("initiative_access_mode", { enum: ["organisation", "scoped"] })
      .notNull()
      .default("organisation"),
  },
  (table) => [
    unique().on(table.provider, table.externalId),
    check(
      "organisations_initiative_access_mode",
      sql`${table.initiativeAccessMode} in ('organisation', 'scoped')`,
    ),
  ],
);

export const fleets = pgTable(
  "fleets",
  {
    id: id(),
    organisationId: organisationId(),
    slug: text().notNull(),
    name: text().notNull(),
    ircHost: text("irc_host"),
    ircPort: integer("irc_port"),
    ircTls: boolean("irc_tls"),
    ircWebsocketUrl: text("irc_websocket_url"),
    starbaseChannel: text("starbase_channel"),
    commandChannel: text("command_channel"),
    fleetApiUrl: text("fleet_api_url"),
    agentsViewUrl: text("agents_view_url"),
    legacyRearAdmiralName: text("rear_admiral_name"),
    legacyCaptainNames: jsonb("captain_names").$type<readonly string[]>(),
    vmHost: text("vm_host"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique("fleets_organisation_slug").on(table.organisationId, table.slug),
    unique().on(table.organisationId, table.id),
    check("fleets_irc_port", sql`${table.ircPort} between 1 and 65535`),
  ],
);

export const fleetAccess = pgTable("fleet_access", {
  fleetId: uuid("fleet_id")
    .primaryKey()
    .notNull()
    .references(() => fleets.id, { onDelete: "cascade" }),
  version: integer().notNull().default(0),
  grantsInitialised: boolean("grants_initialised").notNull().default(false),
  allMembersObserver: boolean("all_members_observer").notNull().default(false),
});

export const fleetAccessGrants = pgTable(
  "fleet_access_grants",
  {
    organisationId: uuid("organisation_id").notNull(),
    fleetId: uuid("fleet_id").notNull(),
    userId: uuid("user_id").notNull(),
    preferredOfficer: text("preferred_officer"),
    preferredCrew: text("preferred_crew"),
    role: text().notNull(),
    pairing: boolean("pairing").notNull().default(false),
    officerCode: boolean("officer_code").notNull().default(false),
    providers: boolean("providers").notNull().default(false),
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
  ],
);

export const fleetServiceCatalogue = pgTable("fleet_service_catalogue", {
  fleetId: uuid("fleet_id")
    .primaryKey()
    .notNull()
    .references(() => fleets.id, { onDelete: "cascade" }),
  stargateOrigin: text("stargate_origin"),
  agentsviewOrigin: text("agentsview_origin"),
  officerCode: boolean("officer_code").notNull().default(false),
  providers: boolean("providers").notNull().default(false),
  openCodeRoster: text("opencode_roster").notNull().default("[]"),
});

export const fleetActivity = pgTable(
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
    occurredAtMs: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.fleetId, table.id] }),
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

export const ships = pgTable(
  "ships",
  {
    id: id(),
    organisationId: organisationId(),
    fleetId: uuid("fleet_id").notNull(),
    name: text().notNull(),
    channel: text(),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique("ships_scope_id").on(table.organisationId, table.fleetId, table.id),
    uniqueIndex("ships_fleet_name").on(table.fleetId, sql`lower(${table.name})`),
    foreignKey({
      columns: [table.organisationId, table.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
  ],
);

export const users = pgTable(
  "users",
  {
    id: id(),
    organisationId: organisationId(),
    subject: text().notNull(),
    email: text(),
    displayName: text("display_name").notNull(),
    role: text({ enum: ["admin", "member"] })
      .default("member")
      .notNull(),
    /**
     * The role the person's last Entra token gave them through ENTRA_ADMIN_ROLE, or null. While
     * that setting is configured it decides the effective role; `role` stays as provisioned.
     */
    tokenRole: text("token_role", { enum: ["admin", "member"] }),
    active: boolean().default(true).notNull(),
    agentRank: text("agent_rank", { enum: ["rearAdmiral", "captain", "crew"] }),
    agentFleet: text("agent_fleet"),
    agentShip: text("agent_ship"),
    agentFleetId: uuid("agent_fleet_id"),
    agentShipId: uuid("agent_ship_id"),
    agentModel: text("agent_model"),
    agentIrcNick: text("agent_irc_nick"),
    /**
     * The person's handle, which is also their IRC account name. An agent's is its IRC nick, kept
     * in step by a trigger, so people and agents share one namespace per organisation.
     */
    username: text(),
    registeredById: uuid("registered_by_id"),
    deactivatedById: uuid("deactivated_by_id"),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.subject),
    unique().on(table.organisationId, table.id),
    check("users_role", sql`${table.role} in ('admin', 'member')`),
    check(
      "users_token_role",
      sql`${table.tokenRole} is null or (${table.tokenRole} in ('admin', 'member') and ${table.agentRank} is null)`,
    ),
    check(
      "agent_members",
      sql`${table.agentRank} is null or (
      ${table.role} = 'member' and ${table.agentRank} in ('rearAdmiral', 'captain', 'crew') and
      ${table.agentFleet} is not null and ${table.agentModel} is not null and ${table.registeredById} is not null
    )`,
    ),
    check(
      "agent_ship_requires_fleet",
      sql`${table.agentShipId} is null or ${table.agentFleetId} is not null`,
    ),
    foreignKey({
      columns: [table.organisationId, table.agentFleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.agentFleetId, table.agentShipId],
      foreignColumns: [ships.organisationId, ships.fleetId, ships.id],
    }),
    index("users_agent_fleet").on(table.agentFleetId),
    uniqueIndex("user_agent_name")
      .on(table.organisationId, sql`lower(${table.displayName})`)
      .where(sql`${table.agentRank} is not null`),
    // Names compare in ASCII lower case whatever the database locale, as Ergo's ascii mapping does.
    uniqueIndex("user_agent_irc_nick")
      .on(table.organisationId, sql`lower(${table.agentIrcNick} COLLATE "C")`)
      .where(sql`${table.agentIrcNick} is not null`),
    uniqueIndex("users_username")
      .on(table.organisationId, sql`lower(${table.username} COLLATE "C")`)
      .where(sql`${table.username} is not null`),
    foreignKey({
      columns: [table.organisationId, table.registeredById],
      foreignColumns: [table.organisationId, table.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.deactivatedById],
      foreignColumns: [table.organisationId, table.id],
    }),
  ],
);

/**
 * Usernames that were issued and then changed or cleared, in canonical form. Their IRC accounts
 * may still exist, so they are never allocated to anyone else. A trigger on `users` records them.
 */
export const retiredUsernames = pgTable(
  "retired_usernames",
  {
    organisationId: organisationId(),
    name: text().notNull(),
    userId: uuid("user_id").notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.name] }),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    check("retired_usernames_canonical", sql`${table.name} = lower(${table.name} COLLATE "C")`),
  ],
);

/**
 * One-time tokens with which a fleet's gateway registers the fleet's agents and their keys, without
 * an administrator's login. A token is shown once; only the SHA-256 of its text is stored. It
 * expires, allows a number of registrations, and can be revoked; the row is kept.
 */
export const enrolmentTokens = pgTable(
  "enrolment_tokens",
  {
    id: id(),
    organisationId: organisationId(),
    fleetId: uuid("fleet_id").notNull(),
    /** The SHA-256 of the token's text in lower-case hex. */
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    maxUses: integer("max_uses").notNull(),
    uses: integer().notNull().default(0),
    createdById: uuid("created_by_id").notNull(),
    createdAt: createdAt(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedById: uuid("revoked_by_id"),
  },
  (table) => [
    unique("enrolment_tokens_scope_id").on(table.organisationId, table.id),
    foreignKey({
      columns: [table.organisationId, table.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.revokedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }).onDelete("cascade"),
    index("enrolment_tokens_fleet").on(table.organisationId, table.fleetId),
    check("enrolment_tokens_hash", sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "enrolment_tokens_uses",
      sql`${table.maxUses} between 1 and 100 and ${table.uses} between 0 and ${table.maxUses}`,
    ),
  ],
);

/**
 * Single-use invites with which a person's workstation registers its own key as one of that
 * member's device credentials. An invite is shown once; only the SHA-256 of its text is stored. It
 * expires, is spent by its one redemption, and can be revoked; the row is kept.
 */
export const pairingInvites = pgTable(
  "pairing_invites",
  {
    id: id(),
    organisationId: organisationId(),
    /** The person whose device the invite pairs. */
    userId: uuid("user_id").notNull(),
    /** The SHA-256 of the invite's text in lower-case hex. */
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    headscaleCoordinator: text("headscale_coordinator"),
    headscaleKeyId: text("headscale_key_id"),
    headscaleOperator: boolean("headscale_operator").notNull().default(false),
    headscaleRemovedAt: timestamp("headscale_removed_at", { withTimezone: true }),
    /**
     * Who issued it: an administrator, or the person themselves to pair another device; null for
     * the owner bootstrap command on the API host.
     */
    createdById: uuid("created_by_id"),
    /**
     * The device credential that signed the request issuing it, if one did. Revoking that device
     * revokes this invite while it is pending, and the device it paired.
     */
    createdByCredentialId: uuid("created_by_credential_id"),
    /**
     * Where the administrator role came from that let the issuer invite another person: their
     * provisioned role whenever it made them one, else their own Entra token's app role
     * (ENTRA_ADMIN_ROLE); see `IssuerAuthority`. Redemption checks that the issuer still holds it
     * from that source, so withdrawing the source withdraws the invite. Null for an invite for the
     * issuer themselves or from the owner bootstrap command.
     */
    issuerAuthority: text("issuer_authority", { enum: ["entraAppRole", "provisioned"] }),
    createdAt: createdAt(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  // Typed, as it names agent_credentials, whose own constraints name this table.
  (table): PgTableExtraConfigValue[] => [
    unique("pairing_invites_scope_id").on(table.organisationId, table.id),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.createdByCredentialId],
      foreignColumns: [agentCredentials.organisationId, agentCredentials.id],
    }),
    index("pairing_invites_member").on(table.organisationId, table.userId),
    index("pairing_invites_issuing_device").on(table.createdByCredentialId),
    check("pairing_invites_hash", sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Key credentials: X.509 certificates whose keys sign tokens for the API (scope `api`) and sign
 * in to IRC (scope `irc`), where Ergo reports the fingerprint as certfp. An agent's are issued by
 * an administrator or enrolment; a person's, their device credentials, by redeeming a pairing
 * invite, which registers at most one. Only the key and the fingerprint identify the member; no
 * other field of the certificate is read. A fingerprint names at most one active credential in
 * the whole database, because a token names no organisation. A revoked credential keeps its row.
 */
export const agentCredentials = pgTable(
  "agent_credentials",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    restoreService: boolean("restore_service").notNull().default(false),
    /** The SHA-256 of the certificate's DER encoding in lower-case hex. */
    fingerprint: text().notNull(),
    /** The JWS algorithm the key signs with: EdDSA for Ed25519, ES256 for ECDSA P-256. */
    algorithm: text({ enum: ["EdDSA", "ES256"] }).notNull(),
    certificate: text().notNull(),
    /** The certificate's public key as SPKI PEM. */
    publicKey: text("public_key").notNull(),
    /** `decisions` is a service identity's, alone (`CredentialScope`). */
    scopes: text({ enum: ["api", "irc", "decisions"] })
      .array()
      .notNull(),
    label: text(),
    createdById: uuid("created_by_id"),
    /** The enrolment token a fleet's gateway registered it with, if it was not an administrator. */
    enrolmentTokenId: uuid("enrolment_token_id"),
    /** The pairing invite a person's device registered it with. */
    pairingInviteId: uuid("pairing_invite_id"),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedById: uuid("revoked_by_id"),
  },
  (table) => [
    unique("agent_credentials_scope_id").on(table.organisationId, table.id),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.revokedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.enrolmentTokenId],
      foreignColumns: [enrolmentTokens.organisationId, enrolmentTokens.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.pairingInviteId],
      foreignColumns: [pairingInvites.organisationId, pairingInvites.id],
    }),
    // An invite is single-use: it registers one credential, whatever the requests' timing.
    uniqueIndex("agent_credentials_pairing_invite").on(table.pairingInviteId),
    uniqueIndex("agent_credentials_active_fingerprint")
      .on(table.fingerprint)
      .where(sql`${table.revokedAt} is null`),
    // A revoked key is looked up by fingerprint alone, to tell a revoked device token from an
    // invalid one without an organisation filter.
    index("agent_credentials_revoked_fingerprint")
      .on(table.fingerprint)
      .where(sql`${table.revokedAt} is not null`),
    index("agent_credentials_agent").on(table.organisationId, table.userId),
    index("agent_credentials_fingerprint").on(table.organisationId, table.fingerprint),
    check("agent_credentials_fingerprint_hex", sql`${table.fingerprint} ~ '^[0-9a-f]{64}$'`),
    check("agent_credentials_algorithm", sql`${table.algorithm} in ('EdDSA', 'ES256')`),
    check(
      "agent_credentials_scopes",
      sql`cardinality(${table.scopes}) between 1 and 2 and ${table.scopes} <@ array['api', 'irc', 'decisions']::text[] and (cardinality(${table.scopes}) = 1 or not 'decisions' = any(${table.scopes}))`,
    ),
  ],
);

/**
 * The identity provider accounts a person has linked to their membership, besides the subject in
 * `users`: a WorkOS or Entra account that a paired person linked from one of their devices with a
 * fresh token of that account. A provider account names at most one member in the whole database,
 * and a member holds at most one account of each provider.
 */
export const memberIdentities = pgTable(
  "member_identities",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    provider: text({ enum: ["workos", "entra"] }).notNull(),
    /** The provider's organisation: a WorkOS organisation ID or an Entra tenant ID. */
    externalOrganisation: text("external_organisation").notNull(),
    subject: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique("member_identities_scope_id").on(table.organisationId, table.id),
    unique("member_identities_account").on(
      table.provider,
      table.externalOrganisation,
      table.subject,
    ),
    unique("member_identities_one_per_provider").on(
      table.organisationId,
      table.userId,
      table.provider,
    ),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    check("member_identities_provider", sql`${table.provider} in ('workos', 'entra')`),
  ],
);

/**
 * The `jti` of every agent token accepted within its lifetime, so that a token is accepted once,
 * whichever API instance receives it. Rows are purged a few minutes after they expire.
 */
export const agentTokenIds = pgTable(
  "agent_token_ids",
  {
    credentialId: uuid("credential_id").notNull(),
    jti: text().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.credentialId, table.jti] }),
    index("agent_token_ids_expiry").on(table.expiresAt),
  ],
);

export const initiatives = pgTable(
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
    status: text({ enum: ["planned", "active", "completed", "canceled"] })
      .notNull()
      .default("planned"),
    targetDate: date("target_date"),
    archived: boolean().default(false).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.id),
    foreignKey({
      columns: [table.organisationId, table.ownerId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.parentId],
      foreignColumns: [table.organisationId, table.id],
    }),
    check(
      "initiatives_status",
      sql`${table.status} in ('planned', 'active', 'completed', 'canceled')`,
    ),
    check("initiatives_version", sql`${table.version} > 0`),
  ],
);

export const memberActivity = pgTable(
  "member_activity",
  {
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.userId] }),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

// The primary assignment stays on initiatives.fleet_id for existing clients and single-recipient jobs.
// This relation holds the initiative's further assigned fleets.
export const initiativeFleets = pgTable(
  "initiative_fleets",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    fleetId: uuid("fleet_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.initiativeId, table.fleetId] }),
    index().on(table.organisationId, table.fleetId),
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

export const initiativeRepositories = pgTable(
  "initiative_repositories",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    repository: text().notNull(),
    fleetCheckoutEnabled: boolean("fleet_checkout_enabled").notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.initiativeId, table.repository] }),
    foreignKey({
      columns: [table.organisationId, table.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }).onDelete("cascade"),
  ],
);

export const initiativeMemberships = pgTable(
  "initiative_memberships",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text({ enum: ["viewer", "contributor"] })
      .notNull()
      .default("contributor"),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.initiativeId, table.userId] }),
    check("initiative_memberships_role", sql`${table.role} in ('viewer', 'contributor')`),
    foreignKey({
      columns: [table.organisationId, table.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    index().on(table.organisationId, table.userId),
  ],
);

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

export const cycleStartDays = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
type CycleSchedule = {
  enabled: boolean;
  lengthWeeks: number;
  startDay: (typeof cycleStartDays)[number];
  cyclesAhead: number;
  carryOver: boolean;
};
export const defaultCycleSchedule: CycleSchedule = {
  enabled: false,
  lengthWeeks: 2,
  startDay: "monday",
  cyclesAhead: 2,
  carryOver: true,
};

export const projects = pgTable(
  "projects",
  {
    id: id(),
    organisationId: organisationId(),
    key: text().notNull(),
    name: text().notNull(),
    description: text(),
    leadId: uuid("lead_id").notNull(),
    createdByUserId: uuid("created_by_user_id").notNull(),
    status: text({ enum: projectStatuses }).default("backlog").notNull(),
    priority: integer().default(0).notNull(),
    health: text({ enum: ["onTrack", "atRisk", "offTrack"] }),
    estimateScale: text("estimate_scale", { enum: estimateScales }).default("notUsed").notNull(),
    startDate: date("start_date"),
    targetDate: date("target_date"),
    initiativeId: uuid("initiative_id"),
    defaultStateId: uuid("default_state_id").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    archivedByUserId: uuid("archived_by_user_id"),
    version: integer().default(1).notNull(),
    nextIssueNumber: integer("next_issue_number").default(1).notNull(),
    nextDecisionNumber: integer("next_decision_number").default(1).notNull(),
    lastCycleNumber: integer("last_cycle_number").default(0).notNull(),
    requireFrontendDesignApproval: boolean("require_frontend_design_approval")
      .default(false)
      .notNull(),
    requiredHumanApprovalTypes: jsonb("required_human_approval_types")
      .$type<string[]>()
      .default([])
      .notNull(),
    humanApprovalRules: jsonb("human_approval_rules")
      .$type<HumanApprovalRules>()
      .notNull()
      .default({}),
    humanApprovalApprovers: jsonb("human_approval_approvers")
      .$type<Record<string, string>>()
      .default({})
      .notNull(),
    cycleSettings: jsonb("cycle_settings")
      .$type<CycleSchedule>()
      .default(defaultCycleSchedule)
      .notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.id),
    unique().on(table.organisationId, table.key),
    foreignKey({
      columns: [table.organisationId, table.initiativeId],
      foreignColumns: [initiatives.organisationId, initiatives.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.leadId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.createdByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const projectMemberships = pgTable(
  "project_memberships",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text({ enum: ["viewer", "contributor"] })
      .notNull()
      .default("contributor"),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.projectId, table.userId] }),
    check("project_memberships_role", sql`${table.role} in ('viewer', 'contributor')`),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    index().on(table.organisationId, table.userId),
  ],
);

export const projectChatLinks = pgTable(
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
    unique("project_chat_links_actor").on(t.organisationId, t.platform, t.tenantId, t.actorId),
    unique("project_chat_links_user").on(t.organisationId, t.platform, t.tenantId, t.userId),
    check("project_chat_links_platform", sql`${t.platform} in ('slack','teams')`),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const projectChatChallenges = pgTable(
  "project_chat_challenges",
  {
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    workspace: text().notNull(),
    digest: text().notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.userId] }),
    foreignKey({
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const projectChatQuestions = pgTable(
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
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    claimId: text("claim_id"),
    deliveryChecked: boolean("delivery_checked").notNull().default(false),
    messageId: text("message_id"),
    admissionId: uuid("admission_id"),
    answer: text(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.id] }),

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

export const projectChatRoutes = pgTable(
  "project_chat_routes",
  {
    organisationId: organisationId().primaryKey(),
    routes: jsonb("routes").$type<unknown[]>().notNull(),
  },
  (t) => [check("project_chat_routes_routes_json", sql`jsonb_typeof(${t.routes}) = 'array'`)],
);

export const projectChatAdmissions = pgTable(
  "project_chat_admissions",
  {
    organisationId: organisationId(),
    id: uuid("id").notNull(),
    eventKey: text("event_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    receipt: text(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.id] }),
    uniqueIndex("chat_admissions_event").on(t.organisationId, t.eventKey),
    index("chat_admissions_expiry").on(t.organisationId, t.expiresAt),
  ],
);

export const projectChatTopics = pgTable(
  "project_chat_topics",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    userId: uuid("user_id").notNull(),
    topics: jsonb("topics").$type<string[]>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.projectId, table.userId] }),
    check("project_chat_topics_topics_json", sql`jsonb_typeof(${table.topics}) = 'array'`),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const states = pgTable(
  "workflow_states",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    name: text().notNull(),
    type: text({ enum: stateTypes }).notNull(),
    position: integer().notNull(),
    isDefault: boolean("is_default").notNull().default(false),
  },
  (table) => [
    unique().on(table.organisationId, table.projectId, table.id),
    unique().on(table.organisationId, table.projectId, table.type, table.position),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
  ],
);

export const labels = pgTable(
  "labels",
  {
    id: id(),
    organisationId: organisationId(),
    name: text().notNull(),
    color: text().notNull(),
    state: text({ enum: ["active", "archived"] })
      .default("active")
      .notNull(),
  },
  (table) => [
    unique().on(table.organisationId, table.id),
    unique().on(table.organisationId, table.name),
  ],
);

export const milestones = pgTable(
  "project_milestones",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    name: text().notNull(),
    description: text(),
    targetDate: date("target_date"),
    sortOrder: integer("sort_order").notNull().default(0),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedById: uuid("completed_by_id"),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.projectId, table.id),
    foreignKey({
      columns: [table.organisationId, table.completedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
  ],
);

export const cycles = pgTable(
  "issue_cycles",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    number: integer().notNull(),
    state: text({ enum: ["current", "upcoming", "closed"] }).notNull(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    finishedEarly: boolean("finished_early").default(false).notNull(),
    carriedToNumber: integer("carried_to_number"),
  },
  (table) => [
    unique().on(table.organisationId, table.projectId, table.id),
    unique().on(table.organisationId, table.projectId, table.number),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
  ],
);

export const issues = pgTable(
  "issues",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    number: integer().notNull(),
    projectRank: bigint("project_rank", { mode: "number" }).notNull().default(rankStep),
    subIssueRank: bigint("sub_issue_rank", { mode: "number" }),
    identifier: text().notNull(),
    type: text({ enum: issueTypes }).default("issue").notNull(),
    title: text().notNull(),
    summary: text().notNull(),
    description: text(),
    stateId: uuid("state_id").notNull(),
    assigneeId: uuid("assignee_id"),
    readyForAgents: boolean("ready_for_agents").default(false).notNull(),
    provenance: jsonb("provenance").$type<import("./issue-provenance").IssueProvenance>(),
    fleetOffer: jsonb("fleet_offer").$type<import("./issue-contract").FleetOfferTurn>(),
    ownerId: uuid("owner_id"),
    createdById: uuid("created_by_id").notNull(),
    idempotencyKey: text("idempotency_key"),
    parentId: uuid("parent_id"),
    milestoneId: uuid("milestone_id"),
    cycleId: uuid("cycle_id"),
    cycleJoinedAt: timestamp("cycle_joined_at", { withTimezone: true }),
    priority: integer().default(0).notNull(),
    estimate: doublePrecision(),
    dueDate: date("due_date"),
    relayedCrew: jsonb("relayed_crew").$type<{ name: string; model: string }>(),
    version: integer().default(1).notNull(),
    archivedById: uuid("archived_by_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique().on(table.organisationId, table.id),
    unique().on(table.organisationId, table.identifier),
    uniqueIndex("issues_creation_key_idx")
      .on(table.organisationId, table.createdById, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    index().on(table.organisationId, table.projectId),
    index("issues_organisation_cycle_idx").on(table.organisationId, table.cycleId),
    index("issues_created_order_idx").on(
      table.organisationId,
      issueTimeOrder(table.createdAt),
      table.id,
    ),
    index("issues_priority_order_idx").on(
      table.organisationId,
      issuePriorityOrder(table.priority),
      issueDueOrder(table.dueDate),
      issueOldestOrder(table.createdAt),
      table.id,
    ),
    index("issues_activity_order_idx").on(
      table.organisationId,
      issueTimeOrder(table.lastActivityAt),
      issueTimeOrder(table.createdAt),
      table.id,
    ),
    index("issues_activity_since_idx").on(table.organisationId, table.lastActivityAt),
    index("issues_manual_order_idx").on(table.organisationId, table.projectRank, table.id),
    index("issues_project_order_idx").on(
      table.organisationId,
      table.projectId,
      table.projectRank,
      table.id,
    ),
    // Supports the dispatcher's poll for ready, unassigned and unarchived issues.
    index("issues_ready_for_agents_idx")
      .on(table.organisationId)
      .where(
        sql`${table.readyForAgents} and ${table.assigneeId} is null and ${table.archivedAt} is null`,
      ),
    index("issues_parent_order_idx").on(
      table.organisationId,
      table.parentId,
      table.subIssueRank,
      table.id,
    ),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.parentId],
      foreignColumns: [table.organisationId, table.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.projectId, table.stateId],
      foreignColumns: [states.organisationId, states.projectId, states.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.projectId, table.milestoneId],
      foreignColumns: [milestones.organisationId, milestones.projectId, milestones.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.projectId, table.cycleId],
      foreignColumns: [cycles.organisationId, cycles.projectId, cycles.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.assigneeId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.ownerId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.archivedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    check("issue_priority", sql`${table.priority} between 0 and 4`),
  ],
);

export const issueWorkedBy = pgTable(
  "issue_worked_by",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    userId: uuid("user_id").notNull(),
    createdAt: createdAt(),
    reason: text("reason", { enum: ["assigned", "backfilled"] }).notNull(),
  },
  (table) => [
    check("issue_worked_by_reason", sql`${table.reason} in ('assigned','backfilled')`),
    primaryKey({ columns: [table.organisationId, table.issueId, table.userId] }),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const issueLabels = pgTable(
  "issue_labels",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    labelId: uuid("label_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.issueId, table.labelId] }),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.labelId],
      foreignColumns: [labels.organisationId, labels.id],
    }),
  ],
);

export const comments = pgTable(
  "issue_comments",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    provenance: jsonb("provenance").$type<import("./issue-provenance").CommentProvenance>(),
    originalCreatedAt: timestamp("original_created_at", { withTimezone: true }),
    parentCommentId: uuid("parent_comment_id"),
    authorId: uuid("author_id").notNull(),
    kind: text("kind", { enum: commentKinds }).notNull().default("comment"),
    needsAttention: boolean("needs_attention").notNull().default(false),
    body: text().notNull(),
    relayedCrew: jsonb("relayed_crew").$type<{ name: string; model: string }>(),
    version: integer().default(1).notNull(),
    createdAt: createdAt(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: uuid("resolved_by_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("issue_comments_active_status")
      .on(table.organisationId, table.issueId, table.authorId)
      .where(
        sql`${table.kind} = 'status' and ${table.deletedAt} is null and ${table.archivedAt} is null`,
      ),
    check(
      "issue_comments_kind",
      sql`${table.kind} in ('comment','update','status') and (${table.kind} <> 'status' or (${table.parentCommentId} is null and not ${table.needsAttention}))`,
    ),
    unique().on(table.organisationId, table.issueId, table.id),
    foreignKey({
      columns: [table.organisationId, table.resolvedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.issueId, table.parentCommentId],
      foreignColumns: [table.organisationId, table.issueId, table.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.authorId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const issueActivity = pgTable(
  "issue_activity",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    actorId: uuid("actor_id"),
    source: text({ enum: ["rest", "mcp", "github"] })
      .notNull()
      .default("rest"),
    kind: text().notNull(),
    data: jsonb().$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("issue_activity_head_idx").on(
      table.organisationId,
      table.issueId,
      table.createdAt,
      table.id,
    ),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.actorId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/**
 * An issue evidence entry: what it shows, an optional note and pull request, and its screenshots,
 * which are `evidence` uploads that name the entry. A removed entry keeps its row for the audit
 * trail and is no longer listed or served.
 */
export const issueEvidence = pgTable(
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
    relayedCrew: jsonb("relayed_crew").$type<{ name: string; model: string }>(),
    version: integer().default(1).notNull(),
    mediaRevision: integer("media_revision").notNull().default(0),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.issueId, table.id),
    index().on(table.organisationId, table.issueId, table.createdAt),
    index("issue_evidence_live_issue_created_idx")
      .on(table.organisationId, table.issueId, table.createdAt, table.id)
      .where(sql`${table.removedAt} is null`),
    uniqueIndex("issue_evidence_creator_key_unique")
      .on(table.organisationId, table.createdById, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    check("issue_evidence_source", sql`${table.source} in ('rest', 'mcp')`),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.updatedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.removedById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/** One idempotent MCP screenshot write. Its ID is the first of its reserved upload UUIDs. */
export const evidenceWriteRetries = pgTable(
  "evidence_write_retries",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    key: text().notNull(),
    targetId: uuid("target_id"),
    resultId: uuid("result_id"),
    mediaIds: jsonb("media_ids").$type<string[]>().notNull(),
  },
  (t) => [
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

export const uploads = pgTable(
  "uploads",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id"),
    /** The project a `project` upload belongs to. Every other kind has none. */
    projectId: uuid("project_id"),
    /** The evidence entry an `evidence` upload belongs to. Every other kind has none. */
    evidenceId: uuid("evidence_id"),
    sourceIssueId: uuid("source_issue_id"),
    chatSourceVerified: boolean("chat_source_verified").notNull().default(false),
    clientId: uuid("client_id"),
    uploadedById: uuid("uploaded_by_id").notNull(),
    relayedCrew: jsonb("relayed_crew").$type<{ name: string; model: string }>(),
    idempotencyKey: text("idempotency_key"),
    kind: text({ enum: ["chat", "image", "file", "evidence", "project"] }).notNull(),
    state: text({ enum: ["pending", "ready", "removed", "deleted"] })
      .notNull()
      .default("pending"),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    purgedAt: timestamp("purged_at", { withTimezone: true }),
    writeLeaseUntil: timestamp("write_lease_until", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.clientId),
    index().on(table.organisationId, table.issueId, table.kind),
    index().on(table.organisationId, table.evidenceId),
    index().on(table.organisationId, table.projectId, table.state),
    uniqueIndex("uploads_evidence_uploader_key_unique")
      .on(table.organisationId, table.evidenceId, table.uploadedById, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.issueId, table.evidenceId],
      foreignColumns: [issueEvidence.organisationId, issueEvidence.issueId, issueEvidence.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.sourceIssueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.uploadedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    check(
      "upload_ownership",
      sql`(
    (${table.kind} = 'chat' and ${table.issueId} is null and ${table.projectId} is null and (${table.clientId} is not null or ${table.state} = 'deleted') and ${table.expiresAt} is not null and ${table.evidenceId} is null)
    or
    (${table.kind} in ('image', 'file') and ${table.issueId} is not null and ${table.projectId} is null and ${table.clientId} is null and ${table.expiresAt} is null and ${table.evidenceId} is null)
    or
    (${table.kind} = 'project' and ${table.issueId} is null and ${table.projectId} is not null and ${table.clientId} is null and ${table.expiresAt} is null and ${table.evidenceId} is null)
    or
    (${table.kind} = 'evidence' and ${table.issueId} is not null and ${table.projectId} is null and (${table.evidenceId} is not null or ${table.state} in ('pending', 'deleted')) and ${table.clientId} is null and ${table.expiresAt} is null)
  )`,
    ),
    check("upload_size", sql`${table.sizeBytes} between 1 and 25000000`),
  ],
);

export const issueAliases = pgTable(
  "issue_identifier_aliases",
  {
    organisationId: organisationId(),
    identifier: text().notNull(),
    issueId: uuid("issue_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.identifier] }),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
  ],
);

export const issueRelations = pgTable(
  "issue_relations",
  {
    organisationId: organisationId(),
    sourceId: uuid("source_id").notNull(),
    targetId: uuid("target_id").notNull(),
    kind: text({ enum: ["blocks", "relatedTo", "duplicateOf"] }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.kind, table.sourceId, table.targetId] }),
    foreignKey({
      columns: [table.organisationId, table.sourceId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.targetId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    index().on(table.organisationId, table.targetId),
    check("issue_relations_distinct", sql`${table.sourceId} <> ${table.targetId}`),
  ],
);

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
/**
 * Evidence for an answer given through a person's agent: the decision evidence kinds and the
 * agent conversation itself. Kept apart from `evidenceKinds`, which a decision's maker uses.
 */
export const answerEvidenceKinds = [...evidenceKinds, "agentConversation"] as const;

export const decisions = pgTable(
  "project_decisions",
  {
    id: id(),
    organisationId: organisationId(),
    identifier: text().notNull(),
    projectId: uuid("project_id").notNull(),
    recordedById: uuid("recorded_by_id").notNull(),
    title: text().notNull(),
    supersedesId: uuid("supersedes_id"),
    supersededById: uuid("superseded_by_id"),
    decidedOn: date("decided_on").notNull(),
    status: text({ enum: decisionStatuses }).notNull().default("proposed"),
    decision: text().notNull(),
    context: text().notNull().default(""),
    why: text().notNull().default(""),
    implications: text().notNull().default(""),
    alternatives: text().notNull().default(""),
    choices: jsonb().$type<typeof DecisionChoices.Type>(),
    approvalProgress: jsonb("approval_progress").$type<ApprovalProgress>(),
    selectedOptionId: text("selected_option_id"),
    answerNotes: text("answer_notes"),
    customAnswer: text("custom_answer"),
    assigneeId: uuid("assignee_id"),
    primaryIssueId: uuid("primary_issue_id"),
    humanResponseRequired: boolean("human_response_required").notNull().default(false),
    withdrawalReason: text("withdrawal_reason"),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    withdrawnByUserId: uuid("withdrawn_by_user_id"),
    chatExpiresAt: timestamp("chat_expires_at", { withTimezone: true }),
    chatAnswerSource: jsonb("chat_answer_source").$type<typeof ChatAnswerSource.Type>(),
    answerProvenance: jsonb("answer_provenance").$type<AnswerProvenance>(),
    tags: jsonb().$type<readonly string[]>().notNull().default([]),
    madeByType: text("made_by_type", { enum: ["human", "agent"] }).notNull(),
    madeByUserId: uuid("made_by_user_id"),
    madeByAgentName: text("made_by_agent_name"),
    madeByAgentRank: text("made_by_agent_rank", { enum: ["rearAdmiral", "captain", "crew"] }),
    madeByAgentModel: text("made_by_agent_model"),
    evidenceKind: text("evidence_kind", { enum: evidenceKinds }),
    evidenceReference: text("evidence_reference"),
    evidenceExcerpt: text("evidence_excerpt"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedByUserId: uuid("accepted_by_user_id"),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    rejectedByUserId: uuid("rejected_by_user_id"),
    version: integer().default(1).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.id),
    unique().on(table.organisationId, table.identifier),
    index().on(table.organisationId, table.projectId, table.decidedOn),
    foreignKey({
      columns: [table.organisationId, table.supersedesId],
      foreignColumns: [table.organisationId, table.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.supersededById],
      foreignColumns: [table.organisationId, table.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.assigneeId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.primaryIssueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.withdrawnByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.madeByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.recordedById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const decisionOutcomes = pgTable(
  "decision_outcomes",
  {
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    fleetId: uuid("fleet_id").notNull(),
    recordedById: uuid("recorded_by_id").notNull(),
    recordedByRank: text("recorded_by_rank", { enum: ["captain", "rearAdmiral"] }).notNull(),
    status: text({ enum: ["accepted", "rejected"] }).notNull(),
    version: integer("version").default(1).notNull(),
    createdAt: createdAt(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.decisionId] }),
    foreignKey({
      columns: [table.organisationId, table.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.fleetId],
      foreignColumns: [fleets.organisationId, fleets.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.recordedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    check("decision_outcomes_status", sql`${table.status} IN ('accepted', 'rejected')`),
    check(
      "decision_outcomes_recorder_rank",
      sql`${table.recordedByRank} IN ('captain', 'rearAdmiral')`,
    ),
    index("decision_outcomes_pending")
      .on(table.organisationId, table.fleetId, table.createdAt, table.decisionId)
      .where(sql`${table.deliveredAt} IS NULL`),
  ],
);

export const decisionIssues = pgTable(
  "project_decision_issues",
  {
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    issueId: uuid("issue_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.decisionId, table.issueId] }),
    index().on(table.organisationId, table.issueId),
    foreignKey({
      columns: [table.organisationId, table.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }),
  ],
);

export const projectRepositories = pgTable(
  "project_repositories",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    repository: text().notNull(),
    fleetCheckoutEnabled: boolean("fleet_checkout_enabled").default(false).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.projectId, table.repository] }),
    index().on(table.repository),
    foreignKey({
      columns: [table.organisationId, table.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const pullRequests = pgTable(
  "github_pull_requests",
  {
    id: id(),
    organisationId: organisationId(),
    repository: text().notNull(),
    number: integer().notNull(),
    title: text().notNull(),
    authorLogin: text("author_login"),
    state: text({ enum: ["open", "closed", "merged"] }).notNull(),
    isDraft: boolean("is_draft").notNull(),
    headBranch: text("head_branch").notNull(),
    headSha: text("head_sha"),
    closureVerifiedAt: bigint("closure_verified_at", { mode: "number" }),
    baseBranch: text("base_branch").notNull(),
    mergedAt: timestamp("merged_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    githubUpdatedAt: timestamp("github_updated_at", { withTimezone: true }).notNull(),
    lastObservedAt: timestamp("last_observed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique().on(table.organisationId, table.id),
    unique().on(table.organisationId, table.repository, table.number),
  ],
);

export const pullReviews = pgTable(
  "github_pull_reviews",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    number: integer().notNull(),
    login: text().notNull(),
    headSha: text("head_sha").notNull(),
    verdict: text().notNull(),
    observedAt: bigint("observed_at", { mode: "number" }).notNull(),
    submittedAt: text("submitted_at").notNull(),
    reviewId: text("review_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organisationId, t.repository, t.number, t.login, t.headSha] })],
);

export const pullRequestLinks = pgTable(
  "issue_pull_request_links",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    pullRequestId: uuid("pull_request_id").notNull(),
    kind: text({ enum: ["closes", "mentions"] }).notNull(),
    sources: jsonb().$type<readonly string[]>().notNull(),
    active: boolean().notNull().default(true),
    completion: text({
      enum: [
        "none",
        "completed",
        "skippedTracker",
        "skippedArchived",
        "skippedTerminal",
        "skippedNoState",
      ],
    })
      .notNull()
      .default("none"),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.issueId, table.pullRequestId] }),
    index().on(table.organisationId, table.pullRequestId),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.pullRequestId],
      foreignColumns: [pullRequests.organisationId, pullRequests.id],
    }).onDelete("cascade"),
  ],
);

export const todos = pgTable(
  "issue_todos",
  {
    id: id(),
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    text: text().notNull(),
    position: integer().notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
    doneById: uuid("done_by_id"),
    createdById: uuid("created_by_id").notNull(),
    updatedById: uuid("updated_by_id"),
    relayedCrew: jsonb("relayed_crew").$type<{ name: string; model: string }>(),
    updatedRelayedCrew: jsonb("updated_relayed_crew").$type<{ name: string; model: string }>(),
    version: integer().default(1).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.issueId, table.position),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.createdById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.updatedById],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      columns: [table.organisationId, table.doneById],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const githubDeploymentStatuses = pgTable(
  "github_deployment_statuses",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    deploymentId: bigint("deployment_id", { mode: "number" }).notNull(),
    statusId: bigint("status_id", { mode: "number" }).notNull(),
    sha: text().notNull(),
    environment: text().notNull(),
    state: text().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.organisationId, table.repository, table.deploymentId, table.statusId],
    }),
    index().on(table.organisationId, table.repository, table.occurredAt),
  ],
);

export const githubPollFailures = pgTable(
  "github_poll_failures",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    failure: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.organisationId, table.repository] })],
);

export const githubPollCheckpoints = pgTable(
  "github_poll_checkpoints",
  {
    organisationId: organisationId(),
    repository: text().notNull(),
    observedThrough: timestamp("observed_through", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.organisationId, table.repository] })],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    organisationId: organisationId(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).defaultNow().notNull(),
    action: text().notNull(),
    actorType: text({ enum: ["human", "agent", "integration"] }).notNull(),
    actorId: uuid("actor_id"),
    actorDisplayName: text("actor_display_name"),
    actorRank: text("actor_rank", { enum: ["rearAdmiral", "captain", "crew"] }),
    source: text({ enum: ["rest", "mcp", "github", "cli"] }).notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    projectId: uuid("project_id"),
    summary: text().notNull(),
    changes: jsonb().$type<Record<string, unknown>>().notNull(),
  },
  (table) => [index().on(table.organisationId, table.occurredAt, table.id)],
);

export const issueSubscriptions = pgTable(
  "issue_subscriptions",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    userId: uuid("user_id").notNull(),
    subscribed: boolean().notNull().default(true),
    explicitChoice: boolean("explicit_choice").notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.issueId, table.userId] }),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

// Pin the time zone so the existing millisecond cursor key can be indexed.
export const notificationTime = (column: SQLWrapper) =>
  sql`(date_trunc('milliseconds', ${column} at time zone 'UTC') at time zone 'UTC')`;

export const issueNotifications = pgTable(
  "issue_notifications",
  {
    id: id(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    issueId: uuid("issue_id"),
    decisionId: uuid("decision_id"),
    documentId: uuid("document_id"),
    /** Null for a document, whose home decides who can read it. */
    projectId: uuid("project_id"),
    commentId: uuid("comment_id"),
    actorUserId: uuid("actor_user_id"),
    changeId: uuid("change_id").notNull(),
    type: text({ enum: notificationTypes }).notNull(),
    title: text().notNull(),
    body: text().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    unique().on(table.organisationId, table.userId, table.changeId),
    index("issue_notifications_inbox_order_idx").on(
      table.organisationId,
      table.userId,
      desc(notificationTime(table.createdAt)),
      table.id,
    ),
    index("issue_notifications_unread_order_idx")
      .on(table.organisationId, table.userId, desc(notificationTime(table.createdAt)), table.id)
      .where(sql`${table.readAt} is null`),
    foreignKey({
      columns: [table.organisationId, table.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.issueId],
      foreignColumns: [issues.organisationId, issues.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.documentId],
      foreignColumns: [documents.organisationId, documents.id],
    }).onDelete("cascade"),
    check(
      "issue_notifications_target",
      sql`${table.documentId} is not null or
          (${table.projectId} is not null and (${table.issueId} is not null or ${table.decisionId} is not null))`,
    ),
  ],
);

export const decisionAnswerChanges = pgTable(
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
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "decision_answer_changes_from_status",
      sql`${table.fromStatus} IN ('accepted', 'rejected')`,
    ),
    check(
      "decision_answer_changes_to_status",
      sql`${table.toStatus} IN ('proposed', 'accepted', 'rejected')`,
    ),
    unique("decision_answer_changes_version").on(
      table.organisationId,
      table.decisionId,
      table.decisionVersion,
    ),
    foreignKey({
      columns: [table.organisationId, table.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.changedByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const decisionComments = pgTable(
  "decision_comments",
  {
    id: id(),
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    parentCommentId: uuid("parent_comment_id"),
    authorUserId: uuid("author_user_id").notNull(),
    kind: text("kind", { enum: discussionKinds }).notNull().default("comment"),
    needsAttention: boolean("needs_attention").notNull().default(false),
    body: text("body").notNull(),
    version: integer().default(1).notNull(),
    createdAt: createdAt(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "decision_comments_kind",
      sql`${table.kind} in ('comment','update') and (${table.kind} <> 'update' or not ${table.needsAttention})`,
    ),
    unique().on(table.organisationId, table.decisionId, table.id),
    foreignKey({
      columns: [table.organisationId, table.decisionId, table.parentCommentId],
      foreignColumns: [table.organisationId, table.decisionId, table.id],
    }),
    index("decision_comments_page").on(
      table.organisationId,
      table.decisionId,
      table.parentCommentId,
      table.createdAt,
      table.id,
    ),
    foreignKey({
      columns: [table.organisationId, table.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organisationId, table.authorUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

export const decisionRevisions = pgTable(
  "project_decision_revisions",
  {
    id: id(),
    organisationId: organisationId(),
    decisionId: uuid("decision_id").notNull(),
    number: integer().notNull(),
    snapshot: jsonb().notNull(),
    savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
    savedBy: jsonb("saved_by").notNull(),
    changedFields: jsonb("changed_fields").$type<readonly string[]>().notNull(),
  },
  (table) => [
    unique().on(table.organisationId, table.decisionId, table.number),
    foreignKey({
      columns: [table.organisationId, table.decisionId],
      foreignColumns: [decisions.organisationId, decisions.id],
    }).onDelete("cascade"),
  ],
);

export const reviewKinds = ["spec", "requirements", "design", "general"] as const;
export const projectDocumentTypes = pgTable(
  "project_document_types",
  {
    id: id(),
    organisationId: organisationId(),
    name: text().notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    version: integer().default(1).notNull(),
  },
  (t) => [
    unique().on(t.organisationId, t.id),
    uniqueIndex("project_document_type_name").on(t.organisationId, sql`lower(${t.name})`),
  ],
);

export const documents = pgTable(
  "project_documents",
  {
    id: id(),
    organisationId: organisationId(),
    sourceProjectIds: uuid("source_project_ids").array().notNull().default([]),
    homeProjectId: uuid("home_project_id"),
    homeInitiativeId: uuid("home_initiative_id"),
    homeIssueId: uuid("home_issue_id"),
    // The writes keep a parent in its page's organisation. SQLite adds a column with a key on that
    // column alone, and a composite key would rebuild the table.
    parentId: uuid("parent_id").references((): AnyPgColumn => documents.id),
    rank: bigint("rank", { mode: "number" }).notNull().default(0),
    typeId: uuid("type_id"),
    authorId: uuid("author_id").notNull(),
    version: integer().default(1).notNull(),
    revisionNumber: integer("revision_number").default(1).notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** Null on a document archived before the API recorded who did it. */
    archivedById: uuid("archived_by_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.organisationId, t.id),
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

export const documentRevisions = pgTable(
  "project_document_revisions",
  {
    id: uuid().defaultRandom().notNull(),
    organisationId: organisationId(),
    documentId: uuid("document_id").notNull(),
    number: integer().notNull(),
    title: text().notNull(),
    content: text().notNull(),
    note: text(),
    authorId: uuid("author_id"),
    /** The revision whose title and text a restore copied into this one. */
    restoredFromNumber: integer("restored_from_number"),
    createdAt: createdAt(),
  },
  (t) => [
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

export const documentComments = pgTable(
  "document_comments",
  {
    id: id(),
    organisationId: organisationId(),
    documentId: uuid("document_id").notNull(),
    parentCommentId: uuid("parent_comment_id"),
    authorId: uuid("author_id").notNull(),
    body: text().notNull(),
    passage: jsonb().$type<Passage>(),
    version: integer().default(1).notNull(),
    createdAt: createdAt(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: uuid("resolved_by_id"),
  },
  (t) => [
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

export const documentSubscriptions = pgTable(
  "document_subscriptions",
  {
    organisationId: organisationId(),
    documentId: uuid("document_id").notNull(),
    userId: uuid("user_id").notNull(),
    subscribed: boolean().notNull().default(true),
    explicitChoice: boolean("explicit_choice").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.documentId, t.userId] }),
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

export const documentLinks = pgTable(
  "project_document_references",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    documentId: uuid("document_id").notNull(),
  },
  (t) => [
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

export const issueDocumentReferences = pgTable(
  "issue_document_references",
  {
    organisationId: organisationId(),
    issueId: uuid("issue_id").notNull(),
    documentId: uuid("document_id").notNull(),
  },
  (t) => [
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

export const documentTemplates = pgTable(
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
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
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

export const documentFavourites = pgTable(
  "document_favourites",
  {
    documentId: uuid("document_id").notNull(),
    organisationId: organisationId(),
    userId: uuid("user_id").notNull(),
    rank: bigint("rank", { mode: "number" }).notNull(),
  },
  (t) => [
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

export const reviewReasoning = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** A review a project wants for its code: a ready-made one by name, or one in its own words. */
export type CodeReview = {
  readonly name: string;
  /** Each model makes a review of its own. */
  readonly models: readonly string[];
  /** The project's own words. Null for a ready-made review. */
  readonly instructions: string | null;
};
export const reviewVerdicts = ["approved", "changesRequested", "commented"] as const;

export const issueDocuments = pgTable(
  "issue_documents",
  {
    id: uuid().primaryKey(),
    organisationId: organisationId(),
    originalProjectId: uuid("original_project_id").notNull(),
    reference: text().notNull(),
    type: text({ enum: reviewKinds }).notNull(),
    subtype: text(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique().on(t.organisationId, t.id),
    unique().on(t.organisationId, t.reference),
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

export const documentDrafts = pgTable(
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

export const documentCounters = pgTable(
  "project_document_counters",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    number: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.projectId] }),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const projectReviewRequirements = pgTable(
  "project_review_requirements",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    kinds: jsonb()
      .$type<
        Record<
          (typeof reviewKinds)[number],
          { model: string; reasoning: (typeof reviewReasoning)[number] | null }[]
        >
      >()
      .notNull(),
    codeReviews: jsonb("code_reviews").$type<readonly CodeReview[]>().notNull().default([]),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.projectId] }),
    foreignKey({
      columns: [t.organisationId, t.projectId],
      foreignColumns: [projects.organisationId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const issueReviews = pgTable(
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
    index().on(t.organisationId, t.issueId, t.createdAt),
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

export const initiativeStakeholders = pgTable(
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
    index().on(t.organisationId, t.initiativeId),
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

export const projectUpdates = pgTable(
  "project_updates",
  {
    id: id(),
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    authorId: uuid("author_id").notNull(),
    body: text().notNull(),
    health: text({ enum: ["onTrack", "atRisk", "offTrack"] }).notNull(),
    version: integer().notNull().default(1),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index().on(t.organisationId, t.projectId, t.createdAt, t.id),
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

export const issueViews = pgTable(
  "issue_views",
  {
    id: id(),
    organisationId: organisationId(),
    ownerId: uuid("owner_id").notNull(),
    name: text().notNull(),
    visibility: text({ enum: ["personal", "shared"] }).notNull(),
    definition: jsonb().notNull(),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("issue_views_owner_name").on(t.organisationId, t.ownerId, sql`lower(${t.name})`),
    index().on(t.organisationId, t.visibility),
    foreignKey({
      columns: [t.organisationId, t.ownerId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete("cascade"),
  ],
);

export const cycleResults = pgTable(
  "issue_cycle_results",
  {
    organisationId: organisationId(),
    projectId: uuid("project_id").notNull(),
    cycleId: uuid("cycle_id").notNull(),
    issueId: uuid("issue_id").notNull(),
    stateType: text("state_type", { enum: stateTypes }).notNull(),
    stateName: text("state_name").notNull(),
    points: doublePrecision(),
    outcome: text({ enum: ["completed", "canceled", "carriedOver", "notCompleted"] }).notNull(),
    joinedAfterStart: boolean("joined_after_start").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.cycleId, t.issueId] }),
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

export const channelAssignments = pgTable("channel_assignments", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  generation: integer().notNull(),
});

export const channelRequests = pgTable(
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

export const channelStatuses = pgTable(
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
    publishedAt: bigint("published_at", { mode: "number" }).notNull(),
    checkedAt: bigint("checked_at", { mode: "number" }).notNull(),
    nextDueAt: bigint("next_due_at", { mode: "number" }),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.fleetId, t.channelKey, t.revision] }),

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

export const initiativeDailyUpdates = pgTable(
  "initiative_daily_updates",
  {
    organisationId: organisationId(),
    initiativeId: uuid("initiative_id").notNull(),
    reportDate: date("report_date").notNull(),
    authorId: uuid("author_id").notNull(),
    body: text().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.initiativeId, t.reportDate] }),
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

export const pullRequestActivity = pgTable(
  "github_pull_request_activity",
  {
    organisationId: organisationId(),
    pullRequestId: uuid("pull_request_id").notNull(),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    title: text(),
    state: text(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.pullRequestId, t.changedAt, t.observedAt] }),
    index().on(t.organisationId, t.observedAt),
    foreignKey({
      columns: [t.organisationId, t.pullRequestId],
      foreignColumns: [pullRequests.organisationId, pullRequests.id],
    }).onDelete("cascade"),
  ],
);

/**
 * A service identity: an agent an administrator enrolled for one installation service, such as
 * the Chief Engineer, that may use only the decisions of one project. Its agent row has the rank
 * `crew`, no ship and a key credential; this row is what confines it (`service-identity.ts`).
 */
export const serviceAgents = pgTable(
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

/**
 * The installation's service identity switch: one row, migrated off. Nothing in this release turns
 * it on: that needs proof that no older or unverified API listener can serve this database or its
 * copies (the API README's "Enabling service identities, and rolling back"). While it is off, no
 * service identity is enrolled, reactivated or given a key, and no service key signs in;
 * `scripts/service-identities.ts disable` retires any that exist.
 */
export const serviceIdentitySwitch = pgTable(
  "service_identity_switch",
  {
    id: integer().primaryKey(),
    enabled: boolean().notNull().default(false),
    retirementReceipt: text("retirement_receipt"),
    changedAt: timestamp("changed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [check("service_identity_switch_one", sql`${t.id} = 1`)],
);

/** Evidence fingerprints and accepted provider messages scoped to one organisation. */
export const teamsReviewReceipts = pgTable(
  "teams_review_receipts",
  {
    organisationId: organisationId(),
    key: text("receipt_key").notNull(),
    decisionId: uuid("decision_id").notNull(),
    digest: text("digest").notNull(),
    requestMessageId: text("request_message_id"),
    replyMessageId: text("reply_message_id"),
  },
  (t) => [primaryKey({ columns: [t.organisationId, t.key] })],
);

export { documentReviewPolicies, documentReviewDrafts } from "./document-review-schema";
export { documentSources } from "./document-transfer-schema";
