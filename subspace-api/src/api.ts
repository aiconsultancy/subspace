import { chatOperationsGroup, chatOperationsHandlers } from "./chat-operations";
import { chatQuestionsGroup, chatQuestionsHandlers } from "./chat-questions";
import { chatRoutesGroup, chatRoutesHandlers } from "./chat-routes";
import { chatLinksGroup, chatLinksHandlers } from "./chat-links";
import { purgeChannelHistory } from "./stores/channel-status";
import {
  channelStatusEndpoints,
  channelStatus,
  channelStatuses,
  channelRequestCounts,
  reconcileChannelStatus,
} from "./channel-status";
import { decisionCommentGroup, decisionCommentHandlers } from "./decision-comments";
import { documentCommentGroup, documentCommentHandlers } from "./document-comments";
import { documentReviewGroup, documentReviewHandlers } from "./document-reviews";
import { documentTransferGroup, documentTransferHandlers } from "./document-transfer";
import {
  changeProjectMember,
  listProjectMembers,
  ProjectMemberChange,
  ProjectMemberPage,
} from "./project-members";
import { BunHttpServer } from "@effect/platform-bun";
import { sql } from "drizzle-orm";
import { type Duration, Effect, Layer, Redacted, Schedule, Schema, type Types } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { SqlError } from "effect/sql/SqlError";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import { agentCredentialGroup, agentCredentialHandlers } from "./agent-credentials";
import {
  enrolmentAuth,
  enrolmentGroup,
  enrolmentHandlers,
  enrolmentCheckPath,
  enrolmentPath,
  enrolmentTokenGroup,
  enrolmentTokenHandlers,
} from "./enrolment";
import { serviceIdentityGroup, serviceIdentityHandlers } from "./service-identity";
import { purgeAgentTokenIds } from "./agent-keys";
import { bearerAuthLayer } from "./api-auth";
import { agentGroup, agentHandlers } from "./agents";
import { deviceGroup, deviceHandlers } from "./devices";
import { inviteGroup, inviteHandlers } from "./invites";
import { linkedIdentityGroup, linkedIdentityHandlers } from "./linked-identities";
import { pairingGroup, pairingHandlers, pairingProblems } from "./pairing";
import { auditGroup, auditHandlers } from "./audit";
import type { AuditReader } from "./stores/audit/contract";
import { auditReaderLayer } from "./stores/audit/layer";
import { fleetReadsLayer, type FleetReads } from "./stores/fleet-reads/queries";
import type { Notifications } from "./stores/notifications/contract";
import { notificationsLayer } from "./stores/notifications/layer";
import { devTokenLifetime, jwtVerifiers, mintDevToken, type RemoteFetch } from "./auth";
import { commentGroup, commentHandlers } from "./comment-mutations";
import { type Config } from "./config";
import { compressResponses } from "./compression";
import { clientConfigRoute, webAppRoutes } from "./web";
import { TeamsAttachmentRelay } from "./teams-attachment";
import { McpAllowedOrigins, mcpChallenge, mcpMetadataRoutes } from "./mcp-access";
import { documentDraftGroup, documentDraftHandlers } from "./document-drafts";
import { documentGroup, documentHandlers } from "./documents";
import { coreDocumentGroup, coreDocumentHandlers } from "./core-documents";
import { issueDocumentGroup, issueDocumentHandlers } from "./issue-documents";
import { projectDocumentGroup, projectDocumentHandlers } from "./project-documents";
import { reviewGroup, reviewHandlers } from "./reviews";
import { cycleGroup, cycleHandlers } from "./cycles";
import { decisionGroup, decisionHandlers } from "./decisions";
import {
  chatTopicsGroup,
  chatTopicsHandlers,
  projectChatGroup,
  projectChatHandlers,
} from "./project-chat";
import {
  SlackDecisionRelay,
  slackDecisionGroup,
  slackDecisionHandlers,
} from "./slack-decision-relay";
import {
  acknowledgeDecisionOutcome,
  DecisionOutcome,
  listDecisionOutcomes,
} from "./decision-outcomes";
import { databaseLayer } from "./db";
import { onBackend, SelectedDatabase } from "./db/selected";
import type { SqliteError } from "./db/sqlite";
import { sqliteRuntimeLayer } from "./db/sqlite-runtime";
import { teamsDesignGroup, teamsDesignHandlers } from "./teams-design";
import { fleetAccessGroup, fleetAccessHandlers } from "./fleet-access";
import { managementCheck, managementGroup, managementHandlers } from "./fleet-management";
import {
  openCodeGatewayCheck,
  openCodePairingGroup,
  openCodePairingHandlers,
  openCodeRedemptionGroup,
  openCodeRedemptionHandlers,
} from "./opencode-pairings";
import {
  FleetActivity,
  FleetActivityQuery,
  FleetActivityWrite,
  listFleetActivity,
  recordFleetActivity,
} from "./fleet-activity";
import { reconcileHeadscale } from "./headscale";
import {
  CreateFleet,
  CreateShip,
  RenameShip,
  Ship,
  createShip,
  listShips,
  renameShip,
  Fleet,
  FleetAssignment,
  FleetRef,
  UpdateFleet,
  createFleet,
  getFleet,
  listFleets,
  updateFleet,
} from "./fleets";
import {
  githubEventGroup,
  githubEventHandlers,
  githubGroup,
  githubHandlers,
  Repo,
  GithubIntegration,
} from "./github";
import { createGitHubClient } from "./github-app";
import { GithubPollState, githubPollState, pollGitHub } from "./github-poll";
import { AgentRank, CurrentMember, localMember } from "./identity";
import { ircAuthenticateLayer, ircCredentialGroup, ircCredentialHandlers } from "./irc";
import { administerUsername, usernameGroup } from "./username-administration";
import { ReservedUsernames } from "./usernames";
import {
  ChannelChanges,
  ChannelConfiguration,
  CreateInitiative,
  InitiativeVersion,
  InitiativeDetail,
  InitiativeFleetAssignments,
  InitiativeMemberChange,
  InitiativeMemberPage,
  SetInitiativeMember,
  InitiativePage,
  InitiativeProjectsQuery,
  InitiativeQuery,
  MemberInitiative,
  UpdateInitiative,
  Version,
} from "./initiative-contract";
import { changeInitiativeMember, listInitiativeMembers } from "./initiative-members";
import {
  changeInitiativeRepository,
  InitiativeRepositories,
  listInitiativeRepositories,
  UpdateInitiativeRepository,
} from "./initiative-repositories";
import { initiativeProfile } from "./initiative-policy";
import {
  assignFleet,
  createInitiative,
  getInitiative,
  listInitiativeProjects,
  listInitiatives,
  memberInitiatives,
  shellInitiatives,
  updateChannels,
  updateInitiative,
} from "./initiatives";
import { endpointErrors, problem, sharedProblem, Unavailable } from "./problems";
import { Email, Name, NullableString, PageQuery, pageOf, Slug, Uuid } from "./validation";

import {
  BearerAuth,
  handleDb,
  validationErrors,
  ValidationErrors,
  versionedApi as prefix,
} from "./middleware";
import { planningGroup, planningHandlers } from "./planning";
import { Project } from "./projects";
import { issueGroup, issuesHandlers, projectGroup, projectsHandlers } from "./issues-http";

import { mcpGroup, mcpHandlersWithout } from "./mcp";
import { loadViews, McpViews } from "./mcp-apps";
import {
  agentAuth,
  agentDirectory,
  AgentDirectory,
  adminOnlyTools,
  agentRequestGuard,
  withoutAdminEndpoints,
  type AgentListener,
} from "./agent-listener";
import { notificationsGroup, notificationHandlers } from "./notifications";
import { teamsFilesGroup, teamsFilesHandlers } from "./teams-files";
import { mediaGroup, mediaHandlers } from "./media-http";
import { purgeUploads } from "./media";
import { stakeholderGroup, stakeholderHandlers } from "./stakeholders";
import { searchGroup, searchHandlers } from "./search-http";
import { Storage, storage } from "./storage";
import { todoGroup, todoHandlers } from "./todos";
import { issueEvidenceGroup, issueEvidenceHandlers } from "./issue-evidence";
import { viewGroup, viewHandlers } from "./views";
import { workflowGroup, workflowHandlers } from "./workflow";
import {
  IssueChangeSource,
  replyWithPosition,
  updateHubLayer,
  UpdateHub,
  updatesGroup,
  updatesHandlers,
} from "./updates";
import { postgresChangeSourceLayer } from "./updates/postgres";

const healthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("health", "/health", {
    success: Schema.Struct({ status: Schema.Literal("ok") }),
    error: Unavailable,
  }),
);

const identityGroup = HttpApiGroup.make("identity")
  .add(
    HttpApiEndpoint.get("me", "/me", {
      query: Schema.Struct({ includeDirectory: Schema.optional(Schema.Boolean) }),
      success: Schema.Struct({
        directory: Schema.optional(
          Schema.Struct({ items: InitiativePage.fields.items, memberIds: Schema.Array(Uuid) }),
        ),
        userId: Uuid,
        kind: Schema.Literals(["human", "agent"]),
        displayName: Name,
        email: NullableString,
        username: NullableString,
        agentName: NullableString,
        agentRank: Schema.NullOr(AgentRank),
        fleet: NullableString,
        ship: NullableString,
        fleetId: Schema.NullOr(Uuid),
        shipId: Schema.NullOr(Uuid),
        isAdmin: Schema.Boolean,
        role: Schema.Literals(["member", "admin"]),
        roleSource: Schema.Literals(["token", "lowerOfBoth", "provisioned"]),
        features: Schema.Array(Schema.String),
        initiativeAccessMode: Schema.Literals(["organisation", "scoped"]),
        accessStatus: Schema.Literals(["available", "waitingForInitiative"]),
      }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("myInitiatives", "/me/initiatives", {
      success: Schema.Struct({ items: Schema.Array(MemberInitiative) }),
      error: endpointErrors,
    }),
  )
  .prefix(prefix)
  .middleware(BearerAuth);

const fleetParams = { reference: FleetRef };
const fleetGroup = HttpApiGroup.make("fleets")
  .add(
    ...channelStatusEndpoints,
    HttpApiEndpoint.get("fleets", "/fleets", {
      query: PageQuery,
      success: pageOf(Fleet),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("fleet", "/fleets/:reference", {
      params: fleetParams,
      success: Fleet,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("registerFleet", "/fleets", {
      payload: CreateFleet,
      success: Fleet.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("editFleet", "/fleets/:reference", {
      params: fleetParams,
      payload: UpdateFleet,
      success: Fleet,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("fleetActivity", "/fleets/:fleetId/activity", {
      params: { fleetId: Uuid },
      query: FleetActivityQuery,
      success: pageOf(FleetActivity),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("recordFleetActivity", "/fleet-activity", {
      payload: FleetActivityWrite,
      success: Schema.Void.pipe(HttpApiSchema.status(204)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("listDecisionOutcomes", "/fleets/:fleetId/decision-outcomes", {
      params: { fleetId: Uuid },
      query: PageQuery,
      success: pageOf(DecisionOutcome),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post(
      "acknowledgeDecisionOutcome",
      "/fleets/:fleetId/decision-outcomes/:id/delivered",
      {
        params: { fleetId: Uuid, id: Uuid },
        query: { version: Schema.optional(Version) },
        success: Schema.Void.pipe(HttpApiSchema.status(204)),
        error: endpointErrors,
      },
    ),
    HttpApiEndpoint.get("listShips", "/fleets/:fleetId/ships", {
      params: { fleetId: Uuid },
      success: Schema.Array(Ship),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createShip", "/fleets/:fleetId/ships", {
      params: { fleetId: Uuid },
      payload: CreateShip,
      success: Ship.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Any human member may create a ship. Setting its channel requires a human organisation administrator, as the channel decides every member's autojoin; a member who supplies one receives 403.",
    ),
    HttpApiEndpoint.patch("renameShip", "/ships/:shipId", {
      params: { shipId: Uuid },
      payload: RenameShip,
      success: Ship,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Any human member may rename a ship. Changing its channel requires a human organisation administrator; a member who supplies a different channel receives 403. Leaving channel out keeps it, and null clears it.",
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(prefix)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

const initiativeParams = { id: Uuid };
const versionPayload = Schema.Struct({ version: Version });
const initiativeGroup = HttpApiGroup.make("initiatives")
  .add(
    HttpApiEndpoint.get("initiatives", "/initiatives", {
      query: InitiativeQuery,
      success: InitiativePage,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("initiative", "/initiatives/:id", {
      params: initiativeParams,
      success: InitiativeDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createInitiative", "/initiatives", {
      payload: CreateInitiative,
      success: InitiativeDetail.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("updateInitiative", "/initiatives/:id", {
      params: initiativeParams,
      payload: UpdateInitiative,
      success: InitiativeDetail,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An agent registered to a fleet that changes parentId receives 403 when the initiative, or the new parent, belongs to another fleet. An initiative belongs to its own fleet, or else to the fleet of its nearest ancestor with one.",
    ),
    HttpApiEndpoint.post("archiveInitiative", "/initiatives/:id/archive", {
      params: initiativeParams,
      payload: InitiativeVersion,
      success: InitiativeDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("unarchiveInitiative", "/initiatives/:id/unarchive", {
      params: initiativeParams,
      payload: InitiativeVersion,
      success: InitiativeDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("configureChannels", "/initiatives/:id/channel-configuration", {
      params: initiativeParams,
      payload: ChannelChanges,
      success: ChannelConfiguration,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("listInitiativeMembers", "/initiatives/:id/members", {
      params: initiativeParams,
      query: PageQuery,
      success: InitiativeMemberPage,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setInitiativeMember", "/initiatives/:id/members/:userId", {
      params: { ...initiativeParams, userId: Uuid },
      payload: SetInitiativeMember,
      success: InitiativeMemberChange,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("removeInitiativeMember", "/initiatives/:id/members/:userId", {
      params: { ...initiativeParams, userId: Uuid },
      query: versionPayload,
      success: InitiativeMemberChange,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("listProjectMembers", "/projects/:id/members", {
      params: initiativeParams,
      query: PageQuery,
      success: ProjectMemberPage,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setProjectMember", "/projects/:id/members/:userId", {
      params: { ...initiativeParams, userId: Uuid },
      payload: SetInitiativeMember,
      success: ProjectMemberChange,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("removeProjectMember", "/projects/:id/members/:userId", {
      params: { ...initiativeParams, userId: Uuid },
      query: versionPayload,
      success: ProjectMemberChange,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("initiativeProjects", "/initiatives/:id/projects", {
      params: initiativeParams,
      query: InitiativeProjectsQuery,
      success: Schema.Struct({
        items: Schema.Array(Project),
        nextCursor: NullableString,
        totalCount: Schema.Int,
        directCount: Schema.Int,
        groups: Schema.Array(
          Schema.Struct({
            id: Uuid,
            name: Name,
            status: InitiativeDetail.fields.status,
            archived: Schema.Boolean,
            ancestorArchived: Schema.Boolean,
            path: InitiativeDetail.fields.path,
          }),
        ),
      }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("initiativeRepositories", "/initiatives/:id/repositories", {
      params: { id: Uuid },
      success: InitiativeRepositories,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setInitiativeRepository", "/initiatives/:id/repositories", {
      params: { id: Uuid },
      payload: Schema.Struct({ ...UpdateInitiativeRepository.fields, repository: Repo }),
      success: InitiativeRepositories,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("removeInitiativeRepository", "/initiatives/:id/repositories", {
      params: { id: Uuid },
      query: Schema.Struct({ version: Version, repository: Repo }),
      success: InitiativeRepositories,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("assignFleets", "/initiatives/:id/fleets", {
      params: { id: Uuid },
      payload: InitiativeFleetAssignments,
      success: InitiativeDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("assignFleet", "/initiatives/:id/fleet", {
      params: initiativeParams,
      payload: FleetAssignment,
      success: InitiativeDetail,
      error: endpointErrors,
    }),
  )
  .prefix(prefix)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const DevCredentials = Schema.Struct({
  email: Schema.optional(Email),
  name: Schema.optional(Name),
  organisation: Schema.optional(Slug),
});

const devGroup = HttpApiGroup.make("development")
  .add(
    HttpApiEndpoint.post("devToken", "/auth/dev/token", {
      payload: DevCredentials,
      success: Schema.Struct({
        accessToken: Schema.String,
        tokenType: Schema.Literal("Bearer"),
        expiresIn: Schema.Int,
      }),
      error: endpointErrors,
    }).annotate(OpenApi.Description, "Available only when dev authentication is enabled."),
  )
  .prefix(prefix)
  .middleware(ValidationErrors);

const groups = [
  healthGroup,
  identityGroup,
  fleetGroup,
  initiativeGroup,
  stakeholderGroup,
  projectGroup,
  workflowGroup,
  planningGroup,
  cycleGroup,
  viewGroup,
  issueGroup,
  searchGroup,
  commentGroup,
  updatesGroup,
  mediaGroup,
  decisionGroup,
  decisionCommentGroup,
  documentGroup,
  coreDocumentGroup,
  documentCommentGroup,
  documentReviewGroup,
  documentTransferGroup,
  issueDocumentGroup,
  documentDraftGroup,
  projectDocumentGroup,
  reviewGroup,
  githubGroup,
] as const;

const api = HttpApi.make("subspace")
  .add(
    healthGroup,
    identityGroup,
    ircCredentialGroup,
    fleetGroup,
    initiativeGroup,
    stakeholderGroup,
    projectGroup,
    workflowGroup,
    planningGroup,
    cycleGroup,
    viewGroup,
    issueGroup,
    searchGroup,
    commentGroup,
    updatesGroup,
    teamsFilesGroup,
    mediaGroup,
    decisionGroup,
    decisionCommentGroup,
    documentGroup,
    coreDocumentGroup,
    documentCommentGroup,
    documentReviewGroup,
    documentTransferGroup,
    issueDocumentGroup,
    documentDraftGroup,
    projectDocumentGroup,
    reviewGroup,
    githubGroup,
    githubEventGroup,
    slackDecisionGroup,
    chatRoutesGroup,
    chatLinksGroup,
    chatQuestionsGroup,
    chatOperationsGroup,
    projectChatGroup,
    chatTopicsGroup,
    todoGroup,
    issueEvidenceGroup,
    mcpGroup,
    agentGroup,
    agentCredentialGroup,
    enrolmentTokenGroup,
    enrolmentGroup,
    serviceIdentityGroup,
    pairingGroup,
    deviceGroup,
    inviteGroup,
    usernameGroup,
    linkedIdentityGroup,
    teamsDesignGroup,
    fleetAccessGroup,
    managementGroup,
    openCodePairingGroup,
    openCodeRedemptionGroup,
    auditGroup,
    notificationsGroup,
  )
  .annotateMerge(OpenApi.annotations({ title: "Subspace API", version: "1.0.0" }));
export const documentedApi = api.add(devGroup);

/**
 * The agent listener's API: every group except development sign-in, the signed GitHub webhook and
 * IRC credentials. Its administrator routes are refused by `agentRouteFilter` before any handler
 * runs.
 */
export const agentApi = HttpApi.make("subspace").add(
  ...groups,
  todoGroup,
  issueEvidenceGroup,
  mcpGroup,
  agentGroup,
  auditGroup,
  notificationsGroup,
);

const healthLive = HttpApiBuilder.group(api, "health", (handlers) =>
  handlers.handle("health", () =>
    onBackend({
      postgres: (db) => db.execute(sql`SELECT 1`),
      sqlite: ({ db }) => db.$client`SELECT 1`,
    }).pipe(
      Effect.as({ status: "ok" as const }),
      Effect.mapError(() => problem(503, "The database is unavailable.")),
    ),
  ),
);

const identityLive = HttpApiBuilder.group(api, "identity", (handlers) =>
  handlers
    .handle("me", ({ query }) =>
      handleDb(
        Effect.gen(function* () {
          const member = yield* CurrentMember;
          yield* replyWithPosition;
          const profile = yield* initiativeProfile(member);
          if (!query.includeDirectory || profile.accessStatus === "waitingForInitiative")
            return profile;
          const directory = yield* shellInitiatives(member);
          return { ...profile, directory };
        }),
      ),
    )
    .handle("myInitiatives", () => handleDb(Effect.flatMap(CurrentMember, memberInitiatives))),
);

const fleetLive = HttpApiBuilder.group(api, "fleets", (handlers) =>
  handlers
    .handle("channelRequestCounts", () =>
      handleDb(Effect.flatMap(CurrentMember, channelRequestCounts)),
    )
    .handle("channelStatuses", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => channelStatuses(member, params.fleetId))),
    )
    .handle("channelStatus", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => channelStatus(member, params.fleetId, query)),
      ),
    )
    .handle("reconcileChannelStatus", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          reconcileChannelStatus(member, params.fleetId, payload),
        ),
      ),
    )
    .handle("fleets", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listFleets(member, query))),
    )
    .handle("fleet", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getFleet(member, params.reference))),
    )
    .handle("registerFleet", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => createFleet(member, payload))),
    )
    .handle("editFleet", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => updateFleet(member, params.reference, payload)),
      ),
    )
    .handle("fleetActivity", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listFleetActivity(member, params.fleetId, query)),
      ),
    )
    .handle("recordFleetActivity", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => recordFleetActivity(member, payload))),
    )
    .handle("listDecisionOutcomes", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listDecisionOutcomes(member, params.fleetId, query),
        ),
      ),
    )
    .handle("acknowledgeDecisionOutcome", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          acknowledgeDecisionOutcome(member, params.fleetId, params.id, query.version),
        ),
      ),
    )
    .handle("listShips", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listShips(member, params.fleetId))),
    )
    .handle("createShip", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          createShip(member, params.fleetId, payload.name, payload.channel),
        ),
      ),
    )
    .handle("renameShip", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => renameShip(member, params.shipId, payload)),
      ),
    ),
);

const initiativeLive = HttpApiBuilder.group(api, "initiatives", (handlers) =>
  handlers
    .handle("initiatives", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listInitiatives(member, query))),
    )
    .handle("initiative", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getInitiative(member, params.id))),
    )
    .handle("createInitiative", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => createInitiative(member, payload))),
    )
    .handle("updateInitiative", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => updateInitiative(member, params.id, payload)),
      ),
    )
    .handle("archiveInitiative", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          updateInitiative(member, params.id, { ...payload, archived: true }),
        ),
      ),
    )
    .handle("unarchiveInitiative", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          updateInitiative(member, params.id, { ...payload, archived: false }),
        ),
      ),
    )
    .handle("configureChannels", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => updateChannels(member, params.id, payload)),
      ),
    )
    .handle("listInitiativeMembers", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listInitiativeMembers(member, params.id, query)),
      ),
    )
    .handle("setInitiativeMember", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeInitiativeMember(member, params.id, params.userId, payload.version, payload.role),
        ),
      ),
    )
    .handle("removeInitiativeMember", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeInitiativeMember(member, params.id, params.userId, query.version, null),
        ),
      ),
    )
    .handle("listProjectMembers", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listProjectMembers(member, params.id, query)),
      ),
    )
    .handle("setProjectMember", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeProjectMember(member, params.id, params.userId, payload.version, payload.role),
        ),
      ),
    )
    .handle("removeProjectMember", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeProjectMember(member, params.id, params.userId, query.version, null),
        ),
      ),
    )
    .handle("initiativeProjects", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listInitiativeProjects(member, params.id, query)),
      ),
    )
    .handle("initiativeRepositories", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listInitiativeRepositories(member, params.id)),
      ),
    )
    .handle("setInitiativeRepository", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeInitiativeRepository(member, params.id, payload.repository, payload),
        ),
      ),
    )
    .handle("removeInitiativeRepository", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeInitiativeRepository(member, params.id, query.repository, {
            version: query.version,
            remove: true,
          }),
        ),
      ),
    )
    .handle("assignFleets", ({ params, payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => assignFleet(member, params.id, payload))),
    )
    .handle("assignFleet", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => assignFleet(member, params.id, payload.fleetId)),
      ),
    ),
);

export const defaultDevEmail = "dev@example.com";
export const defaultDevName = "Local Developer";
export const defaultDevOrg = "local";

function localUrl(value: string) {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

function devLive(dev: NonNullable<Config["dev"]>, key: Uint8Array, reserved: ReadonlySet<string>) {
  return HttpApiBuilder.group(documentedApi, "development", (handlers) =>
    handlers.handle("devToken", ({ payload, request }) =>
      handleDb(
        Effect.gen(function* () {
          const origin = request.headers.origin;
          if (origin && !localUrl(origin)) {
            return yield* Effect.fail(problem(403, "Dev sign-in requires a local browser origin."));
          }
          const email = (payload.email ?? defaultDevEmail).toLowerCase();
          const organisation = payload.organisation ?? defaultDevOrg;
          // Without a name, the username comes from the e-mail, not the default display name.
          const member = yield* localMember(
            email,
            payload.name ?? defaultDevName,
            organisation,
            dev,
            reserved,
            { name: payload.name, email },
          );
          if (!member.active)
            return yield* Effect.fail(problem(403, "This membership is inactive."));
          const accessToken = yield* Effect.promise(() => mintDevToken(key, email, organisation));
          return { accessToken, tokenType: "Bearer" as const, expiresIn: devTokenLifetime };
        }),
      ),
    ),
  );
}

// These resources share one problem document across API providers. Keep provider-specific detail.
const sharedProblems = (unauthorised: string) =>
  HttpRouter.middleware<Types.unhandled, HttpServerRequest.HttpServerRequest, true>(
    (next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const response = yield* next;
        const path = request.url.split("?", 1)[0]!;
        if (!/^\/api\/v1\/(?:agents|fleets|ships|decisions)(?:\/|$)/u.test(path)) return response;
        const input = request.headers["x-correlation-id"];
        const correlationId =
          input && /^[a-zA-Z0-9._-]{1,128}$/u.test(input) ? input : crypto.randomUUID();
        const withCorrelation = HttpServerResponse.setHeader(
          response,
          "X-Correlation-Id",
          correlationId,
        );
        const body = response.body;
        if (body._tag !== "Uint8Array" || !body.contentType.startsWith("application/problem+json"))
          return withCorrelation;
        const { type, title, status, detail, currentVersion, errors } = JSON.parse(
          body.text ?? new TextDecoder().decode(body.body),
        );
        // The enrolment routes' own refusals say which enrolment token was refused, and why.
        const keepDetail = path === enrolmentPath || path === enrolmentCheckPath;
        const shared = sharedProblem(request.method, path, status, type);
        // Clients can act on a definitive conflict without waiting for its optional body.
        const headers = shared.publish
          ? HttpServerResponse.setHeader(withCorrelation, "Subspace-Problem-Type", shared.type)
              .headers
          : withCorrelation.headers;
        return HttpServerResponse.jsonUnsafe(
          {
            type: shared.type,
            title,
            status,
            detail: status === 401 && !keepDetail ? unauthorised : detail,
            instance: path,
            correlationId,
            errors: errors ?? {},
            ...(currentVersion == null ? {} : { currentVersion }),
          },
          {
            status: response.status,
            headers,
            contentType: "application/problem+json",
          },
        );
      }),
    { global: true },
  );

type ResourceServices =
  | SelectedDatabase
  | FleetReads
  | AuditReader
  | Notifications
  | UpdateHub
  | Storage
  | GithubIntegration
  | GithubPollState
  | SlackDecisionRelay;

export type Resources = Layer.Layer<ResourceServices, SqliteError | SqlError>;

export const postgresRuntimeTimeouts = {
  statement_timeout: "30s",
  idle_in_transaction_session_timeout: "60s",
};

function resourceLayer(options: Config, store: (typeof Storage)["Service"]): Resources {
  const database = options.database;
  const runtime: Layer.Layer<IssueChangeSource | SelectedDatabase, SqliteError | SqlError> =
    database.backend === "sqlite"
      ? sqliteRuntimeLayer(database.path)
      : postgresChangeSourceLayer().pipe(
          Layer.provideMerge(
            databaseLayer(
              database.url,
              database.poolSize,
              database.applicationName,
              postgresRuntimeTimeouts,
            ),
          ),
        );
  return Layer.mergeAll(
    Layer.succeed(Storage, store),
    Layer.succeed(GithubIntegration, {
      secret: Redacted.make(options.github.webhookSecret),
      organisationId: options.github.organisationId,
      installationId: options.github.app?.installationId,
      client: options.github.app ? createGitHubClient(options.github.app) : null,
    }),
    Layer.succeed(GithubPollState, githubPollState(options.github)),
    Layer.succeed(SlackDecisionRelay, options.slackDecisionRelay),
    Layer.succeed(ReservedUsernames, options.reservedUsernames),
    Layer.mergeAll(
      updateHubLayer(options.updates),
      auditReaderLayer,
      notificationsLayer,
      fleetReadsLayer,
    ).pipe(Layer.provideMerge(runtime)),
  );
}

/** The handlers of every group but development sign-in, built afresh for each listener. */
function handlerLayers(hiddenTools: ReadonlySet<string>) {
  return Layer.mergeAll(
    healthLive,
    identityLive,
    fleetLive,
    initiativeLive,
    HttpApiBuilder.group(api, "stakeholders", stakeholderHandlers),
    HttpApiBuilder.group(api, "projects", projectsHandlers),
    HttpApiBuilder.group(api, "workflow", workflowHandlers),
    HttpApiBuilder.group(api, "planning", planningHandlers),
    HttpApiBuilder.group(api, "cycles", cycleHandlers),
    HttpApiBuilder.group(api, "views", viewHandlers),
    HttpApiBuilder.group(api, "issues", issuesHandlers),
    HttpApiBuilder.group(api, "search", searchHandlers),
    HttpApiBuilder.group(api, "comments", commentHandlers),
    HttpApiBuilder.group(api, "updates", updatesHandlers),
    HttpApiBuilder.group(api, "media", mediaHandlers),
    HttpApiBuilder.group(api, "decisions", decisionHandlers),
    HttpApiBuilder.group(api, "decisionComments", decisionCommentHandlers),
    HttpApiBuilder.group(api, "documents", documentHandlers),
    HttpApiBuilder.group(api, "coreDocuments", coreDocumentHandlers),
    HttpApiBuilder.group(api, "documentComments", documentCommentHandlers),
    HttpApiBuilder.group(api, "documentReviews", documentReviewHandlers),
    HttpApiBuilder.group(api, "documentTransfer", documentTransferHandlers),
    HttpApiBuilder.group(api, "issueDocuments", issueDocumentHandlers),
    HttpApiBuilder.group(api, "documentDrafts", documentDraftHandlers),
    HttpApiBuilder.group(api, "projectDocuments", projectDocumentHandlers),
    HttpApiBuilder.group(api, "reviews", reviewHandlers),
    HttpApiBuilder.group(api, "github", githubHandlers),
    HttpApiBuilder.group(api, "githubWebhook", githubEventHandlers),
    HttpApiBuilder.group(api, "slackDecisionRelay", slackDecisionHandlers),
    HttpApiBuilder.group(api, "todos", todoHandlers),
    HttpApiBuilder.group(api, "issueEvidence", issueEvidenceHandlers),
    HttpApiBuilder.group(api, "mcp", mcpHandlersWithout(hiddenTools)),
    HttpApiBuilder.group(api, "agents", agentHandlers),
    HttpApiBuilder.group(api, "audit", auditHandlers),
    HttpApiBuilder.group(api, "notifications", notificationHandlers),
  );
}

function cleanupJob<A, E, R>(
  work: Effect.Effect<A, E, R>,
  interval: Duration.Input,
  warning: string,
) {
  return Layer.effectDiscard(
    work.pipe(
      Effect.catch(() => Effect.logWarning(warning)),
      Effect.repeat(Schedule.spaced(interval)),
      Effect.forkScoped,
    ),
  );
}

function routes(
  options: Config,
  devKey: Uint8Array | null,
  resources: Resources,
  fetchRemote?: RemoteFetch,
) {
  const workosSignInDisabled = options.providers.has("workos") && !options.workos;
  const verify = jwtVerifiers(options, devKey, fetchRemote);
  const auth = bearerAuthLayer(options, verify).pipe(Layer.provide(resources));

  // Groups the main listener alone serves: IRC credentials, agents' key credentials, fleet
  // enrolment, workstation pairing, people's devices and their linked provider accounts.
  const common = Layer.mergeAll(
    handlerLayers(new Set()),
    HttpApiBuilder.group(api, "ircCredentials", ircCredentialHandlers(options.irc)),
    HttpApiBuilder.group(api, "usernames", (handlers) =>
      handlers
        .handle("readUsername", ({ params }) =>
          handleDb(
            Effect.flatMap(CurrentMember, (member) => administerUsername(member, params.userId)),
          ),
        )
        .handle("changeUsername", ({ params, payload }) =>
          handleDb(
            Effect.flatMap(CurrentMember, (member) =>
              administerUsername(member, params.userId, payload),
            ),
          ),
        ),
    ),
    HttpApiBuilder.group(api, "agentCredentials", agentCredentialHandlers),
    HttpApiBuilder.group(api, "enrolmentTokens", enrolmentTokenHandlers),
    HttpApiBuilder.group(api, "enrolment", enrolmentHandlers),
    HttpApiBuilder.group(api, "serviceIdentities", serviceIdentityHandlers),
    HttpApiBuilder.group(
      api,
      "pairing",
      pairingHandlers({
        audience: options.deviceTokenAudience,
        providers: options.providers,
        workosSignInDisabled,
        entraAdminRole: options.entra?.adminRole ?? null,
        headscale: options.headscale,
      }),
    ),
    HttpApiBuilder.group(api, "teamsDesign", teamsDesignHandlers(options.teamsDesignRelay)),
    HttpApiBuilder.group(api, "devices", deviceHandlers),
    HttpApiBuilder.group(
      api,
      "invites",
      inviteHandlers({
        audience: options.deviceTokenAudience,
        reservedUsernames: options.reservedUsernames,
        browserPairingUrl: options.web.pairingUrl,
        workosSignInDisabled,
        entraAdminRole: options.entra?.adminRole ?? null,
        headscale: options.headscale,
      }),
    ),
    HttpApiBuilder.group(api, "teamsFiles", teamsFilesHandlers(options.teamsFiles)),
    HttpApiBuilder.group(api, "linkedIdentities", linkedIdentityHandlers(verify)),
    HttpApiBuilder.group(api, "chatRoutes", chatRoutesHandlers(options.projectChatRelay)),
    HttpApiBuilder.group(api, "chatLinks", chatLinksHandlers(options.projectChatRelay)),
    HttpApiBuilder.group(api, "chatQuestions", chatQuestionsHandlers(options.projectChatRelay)),
    HttpApiBuilder.group(api, "chatOperations", chatOperationsHandlers(options.projectChatRelay)),
    HttpApiBuilder.group(api, "projectChat", projectChatHandlers(options.projectChatRelay)),
    HttpApiBuilder.group(api, "chatTopics", chatTopicsHandlers),
    HttpApiBuilder.group(
      api,
      "fleetAccess",
      fleetAccessHandlers({
        sessions: options.fleetManagement !== null,
        pairing: options.providers.has("pairing"),
      }),
    ),
    HttpApiBuilder.group(api, "fleetManagement", managementHandlers(options.fleetManagement)),
    HttpApiBuilder.group(
      api,
      "openCodePairing",
      openCodePairingHandlers(options.providers.has("pairing")),
    ),
    HttpApiBuilder.group(
      api,
      "openCodeRedemption",
      openCodeRedemptionHandlers(options.providers.has("pairing")),
    ),
  );
  const services = Layer.mergeAll(
    auth,
    validationErrors,
    enrolmentAuth.pipe(Layer.provide(resources)),
    pairingProblems,
  );

  const endpoints = (
    options.dev && devKey
      ? HttpApiBuilder.layer(documentedApi, { openapiPath: "/openapi.json" }).pipe(
          Layer.provide(
            Layer.merge(common, devLive(options.dev, devKey, options.reservedUsernames)),
          ),
          Layer.provide(services),
        )
      : HttpApiBuilder.layer(api, { openapiPath: "/openapi.json" }).pipe(
          Layer.provide(common),
          Layer.provide(services),
        )
  ).pipe(
    HttpRouter.provideRequest(resources),
    HttpRouter.provideRequest(Layer.succeed(TeamsAttachmentRelay, options.projectChatRelay)),
    // Hosted MCP clients' origins, on this listener only: the agent listener admits none.
    HttpRouter.provideRequest(Layer.succeed(McpAllowedOrigins, options.mcpAccess.allowedOrigins)),
    // The MCP Apps views, read once at start, on this listener only.
    HttpRouter.provideRequest(Layer.effect(McpViews, loadViews(options.mcpApps))),
  );
  const jobs = Layer.mergeAll(
    cleanupJob(purgeChannelHistory, "1 hour", "The briefing history cleanup could not complete."),
    cleanupJob(purgeUploads, "1 minute", "The upload cleanup could not complete."),
    cleanupJob(purgeAgentTokenIds, "1 minute", "The agent token cleanup could not complete."),
    Layer.effectDiscard(pollGitHub(options.github)),
    options.headscale
      ? cleanupJob(
          reconcileHeadscale(options.headscale, {
            entraAdminRole: options.entra?.adminRole ?? null,
            workosSignInDisabled,
          }),
          "20 seconds",
          "Headscale device cleanup could not complete.",
        )
      : Layer.empty,
  ).pipe(Layer.provide(resources));
  // Ergo's auth hook is outside the HttpApi and bearer middleware, on this listener only.
  const ircHook = ircAuthenticateLayer(options.irc).pipe(HttpRouter.provideRequest(resources));
  return Layer.mergeAll(
    endpoints,
    ircHook,
    managementCheck(options.fleetManagement, options.entra?.adminRole != null).pipe(
      HttpRouter.provideRequest(resources),
    ),
    openCodeGatewayCheck(options.providers.has("pairing")).pipe(
      HttpRouter.provideRequest(resources),
    ),
    // Hosted MCP clients' OAuth discovery, unauthenticated, on this listener only.
    mcpMetadataRoutes(options.mcpAccess),
    mcpChallenge(options.mcpAccess),
    // The web app, behind every route above, and its sign-in settings, on this listener only.
    clientConfigRoute(options),
    options.web.directory
      ? webAppRoutes(options.web.directory, options).pipe(Layer.provide(resources))
      : Layer.empty,
    jobs,
    sharedProblems("A valid Subspace access token is required."),
  );
}

/**
 * The agent listener's handlers: every group's, without the administrator endpoints or tools.
 * It provides no MCP Apps views, which fleet agents' harnesses do not render, so the MCP
 * endpoint there offers neither the view's tools nor its resource.
 */
export const agentHandlerLayers = () =>
  withoutAdminEndpoints(handlerLayers(adminOnlyTools), agentApi.groups);

/**
 * The agent listener's routes: the same handlers and rules as the main listener, with the agent
 * named in a header instead of a bearer token, no sign-in route, no administrator route or MCP
 * tool, and no background work of its own.
 */
export function agentRoutes(
  listener: AgentListener,
  resources: Resources,
  rearAdmiralDocumentWrites: boolean,
  entraAdminRole: string | null,
  directory: Layer.Layer<AgentDirectory, unknown> = agentDirectory(listener).pipe(
    Layer.provide(resources),
  ),
) {
  const auth = agentAuth(rearAdmiralDocumentWrites, entraAdminRole).pipe(Layer.provide(directory));
  return Layer.mergeAll(
    HttpApiBuilder.layer(agentApi).pipe(
      Layer.provide(agentHandlerLayers()),
      Layer.provide(Layer.merge(auth, validationErrors)),
      HttpRouter.provideRequest(resources),
    ),
    agentRequestGuard,
    sharedProblems(`Identify the agent with the X-Subspace-Agent header on this listener.`),
  );
}

/**
 * What a test may replace in `server`: the shared resources, the agent directory and the fetch
 * that reaches identity providers' discovery documents and keys.
 */
export interface ServerOverrides {
  readonly store?: (typeof Storage)["Service"];
  readonly shared?: Resources;
  readonly directory?: Layer.Layer<AgentDirectory, unknown>;
  readonly fetchRemote?: RemoteFetch;
}

export function server(
  options: Config,
  devKey: Uint8Array | null,
  overrides: ServerOverrides = {},
) {
  const resources =
    overrides.shared ?? resourceLayer(options, overrides.store ?? storage(process.env));
  const main = HttpRouter.serve(routes(options, devKey, resources, overrides.fetchRemote), {
    disableLogger: true,
    middleware: compressResponses,
  }).pipe(
    Layer.provide(
      BunHttpServer.layer({
        hostname: options.hostname,
        port: options.port,
        maxRequestBodySize: 34_000_000,
      }),
    ),
  );
  if (!options.agent) return main.pipe(Layer.provide(resources));
  const agent = HttpRouter.serve(
    agentRoutes(
      options.agent,
      resources,
      options.rearAdmiralDocumentWrites,
      options.entra?.adminRole ?? null,
      overrides.directory,
    ),
    {
      disableLogger: true,
      middleware: compressResponses,
    },
  ).pipe(
    Layer.provide(
      BunHttpServer.layer({
        hostname: options.agent.hostname,
        port: options.agent.port,
        maxRequestBodySize: 34_000_000,
      }),
    ),
  );
  // Build the database pool, update hub and storage once, before either listener, so both
  // listeners share them rather than each building its own. Each HttpRouter.serve builds its app
  // with a forked MemoMap, so its HttpRouter and routes are private to that listener ("Layers
  // first built inside the app are private to this server"): the agent port never serves the
  // main port's sign-in or administrator routes, and the agent guard never runs on the main
  // port. tests/agent-listener.test.ts also checks cross-port delivery on both backends.
  return Layer.merge(main, agent).pipe(Layer.provide(resources));
}
