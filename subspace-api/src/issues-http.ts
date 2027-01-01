import { ApprovalCandidates, listApprovalCandidates } from "./approval-approvers";
import { Version } from "./initiative-contract";
import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { HumanApprovalStatus, humanApprovalStatus } from "./human-approvals";
import {
  ActivityPage,
  ActivityQuery,
  AssignFleetOffer,
  Comment,
  CommentInput,
  CommentListQuery,
  RootComment,
  StatusComment,
  EditIssue,
  FleetOfferRequest,
  FleetOfferResult,
  GroupQuery,
  IdempotentIssue,
  IssueDetail,
  IssueFields,
  IssueGroups,
  IssueQuery,
  NewIssue,
  Relation,
  RelationQuery,
} from "./issue-contract";
import {
  createComment,
  createIssue,
  editIssue,
  fleetOffer,
  getIssue,
  projectProgress,
  groupIssues,
  issueComments,
  issueTimeline,
  listIssues,
  memberQueue,
  listRelations,
  setIssueArchived,
  setStatusComment,
} from "./issues";
import { MovePreview, MoveQuery, MoveRequest, MoveResult, moveIssue, previewMove } from "./moves";
import { endpointErrors, problemTypes } from "./problems";
import { listPeople, PeopleQuery } from "./initiative-people";
import { projectEvidence } from "./project-evidence";
import { ProjectEvidence, ProjectEvidenceQuery } from "./project-evidence-model";
import { editProject } from "./project-updates";
import {
  assignProject,
  ProjectAssignment,
  createLabel,
  createMilestone,
  createProject,
  Cycle,
  getProject,
  ProjectUpdate,
  Label,
  LabelInput,
  LabelList,
  CycleQuery,
  listCycles,
  listLabels,
  MilestoneQuery,
  listMilestones,
  listProjects,
  Milestone,
  MilestonePage,
  MilestoneInput,
  Project,
  ProjectDetail,
  ProjectInput,
  ProjectQuery,
  projectStates,
  ProjectState,
  UserChoice,
} from "./projects";
import { pageOf, PageQuery, Ref, Uuid } from "./validation";
import { BearerAuth, handleDb, ValidationErrors } from "./middleware";
import { CurrentMember } from "./identity";
import { versionedApi } from "./middleware";

const params = { reference: Ref };
const fleetOwnership =
  "An agent registered to a fleet that sets a non-null assigneeId, or sends readyForAgents, receives 403 when the issue's project belongs to another fleet. A project belongs to its initiative's fleet, or else to the fleet of that initiative's nearest ancestor with one.";
const optionalVersion = Schema.Struct({ version: Schema.optional(Version) });

export const projectGroup = HttpApiGroup.make("projects")
  .add(
    HttpApiEndpoint.get("projects", "/projects", {
      query: ProjectQuery,
      success: pageOf(Project),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("project", "/projects/:reference", {
      params,
      success: ProjectDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("projectEvidence", "/projects/:reference/evidence", {
      params,
      query: ProjectEvidenceQuery,
      success: ProjectEvidence,
      error: endpointErrors,
    }).annotate(OpenApi.Transform, (operation) => ({
      ...operation,
      responses: {
        ...operation.responses,
        409: {
          ...operation.responses[409],
          description: `The ordered results changed after the cursor was issued (${problemTypes.staleCursor}). Load the results again from the first page.`,
        },
      },
    })),
    HttpApiEndpoint.get("approvalCandidates", "/projects/:reference/human-approval-candidates", {
      params,
      success: ApprovalCandidates,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createProject", "/projects", {
      payload: ProjectInput,
      success: Project.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("updateProject", "/projects/:reference", {
      params,
      payload: ProjectUpdate,
      success: Project,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("archiveProject", "/projects/:reference/archive", {
      params,
      payload: optionalVersion,
      success: Project,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("unarchiveProject", "/projects/:reference/unarchive", {
      params,
      payload: optionalVersion,
      success: Project,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("assignProject", "/projects/:reference/initiative", {
      params,
      payload: ProjectAssignment,
      success: Project,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("workflowStates", "/projects/:reference/workflow-states", {
      params,
      query: PageQuery,
      success: pageOf(ProjectState),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("milestones", "/projects/:reference/milestones", {
      params,
      query: MilestoneQuery,
      success: MilestonePage,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createMilestone", "/projects/:reference/milestones", {
      params,
      payload: MilestoneInput,
      success: Milestone.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("cycles", "/issue-cycles", {
      query: CycleQuery,
      success: Schema.Struct({ ...pageOf(Cycle).fields, total: Schema.Int }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("users", "/users", {
      query: PeopleQuery,
      success: pageOf(UserChoice),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Set `projectKeys` to list, once each, the people who can read any of those projects. A " +
        "project you cannot see adds nobody.",
    ),
    HttpApiEndpoint.get("labels", "/labels", {
      query: LabelList,
      success: pageOf(Label),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createLabel", "/labels", {
      payload: LabelInput,
      success: Label.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const issueGroup = HttpApiGroup.make("issues")
  .add(
    HttpApiEndpoint.get("queue", "/me/queue", {
      query: PageQuery,
      success: pageOf(IssueFields),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("issues", "/issues", {
      query: IssueQuery,
      success: pageOf(IssueFields),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Set `parentFor` to an issue key or UUID, or `new` for creation, to list only eligible " +
        "parents. This excludes the issue itself, its descendants, and archived or cyclic ancestry.",
    ),
    HttpApiEndpoint.get("projectProgress", "/issues/project-progress", {
      query: Schema.Struct({
        keys: Schema.Array(Ref).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
      }),
      success: Schema.Struct({
        items: Schema.Array(Schema.Struct({ key: Ref, done: Schema.Int, total: Schema.Int })),
      }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("groups", "/issues/groups", {
      query: GroupQuery,
      success: IssueGroups,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Set `parentFor` to an issue key, UUID or `new` for eligible top-level trackers. Continue via /issues with type=tracker, parent=none, the group state and the same filters.",
    ),
    HttpApiEndpoint.get("humanApprovalStatus", "/issues/:reference/human-approval-status", {
      params,
      success: HumanApprovalStatus,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("issue", "/issues/:reference", {
      params,
      success: IssueDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createIssue", "/issues", {
      payload: NewIssue,
      success: IssueDetail.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(OpenApi.Description, fleetOwnership),
    HttpApiEndpoint.post("createIdempotentIssue", "/issues/idempotent", {
      payload: IdempotentIssue,
      success: IssueDetail.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Create once per authenticated member and idempotency key. A replay returns the existing issue without editing it.",
    ),
    HttpApiEndpoint.patch("editIssue", "/issues/:reference", {
      params,
      payload: EditIssue,
      success: IssueDetail,
      error: endpointErrors,
    }).annotate(OpenApi.Description, fleetOwnership),
    HttpApiEndpoint.post("fleetOffer", "/issues/:reference/fleet-offer", {
      params,
      payload: FleetOfferRequest,
      success: FleetOfferResult,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Claim or pass the current automatic offer turn for a shared issue.",
    ),
    HttpApiEndpoint.post("assignFleetOffer", "/issues/:reference/fleet-offer/accept", {
      params,
      payload: AssignFleetOffer,
      success: IssueDetail,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Assign the issue to the captain accepting the active fleet offer.",
    ),
    HttpApiEndpoint.post("archiveIssue", "/issues/:reference/archive", {
      params,
      payload: optionalVersion,
      success: IssueDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("unarchiveIssue", "/issues/:reference/unarchive", {
      params,
      payload: optionalVersion,
      success: IssueDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("comments", "/issues/:reference/comments", {
      params,
      query: CommentListQuery,
      success: pageOf(RootComment),
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setStatusComment", "/issues/:reference/comments/status", {
      params,
      payload: StatusComment,
      success: Comment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createComment", "/issues/:reference/comments", {
      params,
      payload: CommentInput,
      success: Comment.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("replies", "/issues/:reference/comments/:root/replies", {
      params: { ...params, root: Uuid },
      query: PageQuery,
      success: pageOf(Comment),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("relations", "/issues/:reference/relations", {
      params,
      query: RelationQuery,
      success: pageOf(Relation),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("movePreview", "/issues/:reference/move-preview", {
      params,
      payload: MoveQuery,
      success: MovePreview,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("moveIssue", "/issues/:reference/move", {
      params,
      payload: MoveRequest,
      success: MoveResult,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An agent registered to a fleet receives 403 when the source or destination project belongs to another fleet. The preview does not apply this check.",
    ),
    HttpApiEndpoint.get("activity", "/issues/:reference/activity", {
      params,
      query: ActivityQuery,
      success: ActivityPage,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const projectsHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof projectGroup>,
) =>
  handlers
    .handle("projects", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listProjects(member, query))),
    )
    .handle("project", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getProject(member, params.reference))),
    )
    .handle("projectEvidence", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => projectEvidence(member, params.reference, query)),
      ),
    )
    .handle("approvalCandidates", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listApprovalCandidates(member, params.reference)),
      ),
    )
    .handle("createProject", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => createProject(member, payload))),
    )
    .handle("updateProject", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          editProject(member, params.reference, { fields: payload }),
        ),
      ),
    )
    .handle("archiveProject", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          editProject(member, params.reference, { archived: true, version: payload.version }),
        ),
      ),
    )
    .handle("unarchiveProject", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          editProject(member, params.reference, { archived: false, version: payload.version }),
        ),
      ),
    )
    .handle("assignProject", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => assignProject(member, params.reference, payload)),
      ),
    )
    .handle("workflowStates", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => projectStates(member, params.reference, query)),
      ),
    )
    .handle("milestones", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listMilestones(member, params.reference, query)),
      ),
    )
    .handle("createMilestone", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          createMilestone(member, params.reference, payload),
        ),
      ),
    )
    .handle("cycles", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listCycles(member, query))),
    )
    .handle("users", ({ query }) =>
      handleDb(
        Effect.gen(function* () {
          return yield* listPeople(yield* CurrentMember, query);
        }),
      ),
    )
    .handle("labels", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listLabels(member, query))),
    )
    .handle("createLabel", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => createLabel(member, payload))),
    );

export const issuesHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof issueGroup>,
) =>
  handlers
    .handle("queue", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => memberQueue(member, query))),
    )
    .handle("issues", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listIssues(member, query))),
    )
    .handle("projectProgress", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => projectProgress(member, query.keys))),
    )
    .handle("groups", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => groupIssues(member, query))),
    )
    .handle("humanApprovalStatus", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => humanApprovalStatus(member, params.reference)),
      ),
    )
    .handle("issue", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getIssue(member, params.reference))),
    )
    .handle("createIssue", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => createIssue(member, payload))),
    )
    .handle("createIdempotentIssue", ({ payload: { idempotencyKey, ...payload } }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => createIssue(member, payload, idempotencyKey)),
      ),
    )
    .handle("editIssue", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => editIssue(member, params.reference, payload)),
      ),
    )
    .handle("fleetOffer", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => fleetOffer(member, params.reference, payload)),
      ),
    )
    .handle("assignFleetOffer", ({ params, payload: { offerId, ...edit } }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          editIssue(member, params.reference, edit, offerId),
        ),
      ),
    )
    .handle("archiveIssue", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setIssueArchived(member, params.reference, true, payload.version),
        ),
      ),
    )
    .handle("unarchiveIssue", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setIssueArchived(member, params.reference, false, payload.version),
        ),
      ),
    )
    .handle("comments", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          issueComments(member, params.reference, {
            ...query,
            archived: query.archived === "true",
          }),
        ),
      ),
    )
    .handle("setStatusComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setStatusComment(member, params.reference, payload),
        ),
      ),
    )
    .handle("createComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => createComment(member, params.reference, payload)),
      ),
    )
    .handle("replies", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          issueComments(member, params.reference, query, params.root),
        ),
      ),
    )
    .handle("relations", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listRelations(member, params.reference, query)),
      ),
    )
    .handle("movePreview", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => previewMove(member, params.reference, payload)),
      ),
    )
    .handle("moveIssue", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => moveIssue(member, params.reference, payload)),
      ),
    )
    .handle("activity", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => issueTimeline(member, params.reference, query)),
      ),
    );
