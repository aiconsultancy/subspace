import { Schema, SchemaGetter } from "effect";
import { commentKinds } from "./comment-kinds";
import { OptionalRelay, RelayedCrew } from "./crew";
import { HumanApprovalStatus } from "./human-approvals";
import { Version } from "./initiative-contract";
import { IssueProvenance, CommentProvenance } from "./issue-provenance";
import { Attachment } from "./media-contract";
import { Todo } from "./todo-model";
import { Label, Person, StateType } from "./projects";
import {
  DateOnly,
  IdempotencyKey,
  Line,
  NullableString,
  OptionalString,
  pageOf,
  PageQuery,
  Paragraph,
  Priority,
  Ref,
  Timestamp,
  Uuid,
  siblingPositionSchema,
} from "./validation";

export const Mention = Schema.Struct({
  userId: Uuid,
  status: Schema.Literals(["canRead", "notMember"]),
  displayName: NullableString,
  role: NullableString,
  reason: NullableString,
});
const IssueType = Schema.Literals(["issue", "tracker"]);
export const StateSummary = Schema.Struct({ id: Uuid, type: StateType, name: Line(120) }).annotate({
  identifier: "StateSummary",
});
export const ActivityActor = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["human", "agent"]),
    person: Person,
    userId: Uuid,
    label: Schema.Null,
  }),
  Schema.Struct({
    type: Schema.Literal("integration"),
    person: Schema.Null,
    userId: Schema.Null,
    label: Schema.String,
  }),
]).annotate({ identifier: "ActivityActor" });
export const ActivityHead = Schema.Struct({
  kind: Schema.String,
  occurredAt: Timestamp,
  actor: ActivityActor,
  data: Schema.Record(Schema.String, Schema.Unknown),
}).annotate({ identifier: "ActivityHead" });
export const CycleSummary = Schema.Struct({
  id: Uuid,
  number: Schema.Int,
  state: Schema.Literals(["current", "upcoming", "closed"]),
}).annotate({ identifier: "CycleSummary" });
const Progress = Schema.Struct({
  total: Schema.Int,
  done: Schema.Int,
  canceled: Schema.Int,
  duplicate: Schema.Int,
  sample: Schema.Array(Schema.Struct({ id: Uuid, stateType: StateType })),
  hasMore: Schema.Boolean,
});
export const IssueFields = Schema.Struct({
  id: Uuid,
  identifier: Ref,
  projectId: Uuid,
  projectKey: Ref,
  type: IssueType,
  title: Line(200),
  summary: Schema.NullOr(Line(300)),
  state: StateSummary,
  assignee: Schema.NullOr(Person),
  readyForAgents: Schema.Boolean,
  owner: Schema.NullOr(Person),
  priority: Priority,
  estimate: Schema.NullOr(Schema.Finite),
  dueDate: Schema.NullOr(DateOnly),
  labels: Schema.Array(Label),
  milestoneId: Schema.NullOr(Uuid),
  parentId: Schema.NullOr(Uuid),
  projectRank: Schema.Int,
  subIssueRank: Schema.NullOr(Schema.Int),
  blocked: Schema.Boolean,
  archivedAt: Schema.NullOr(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  version: Version,
  progress: Schema.NullOr(Progress),
  commentCount: Schema.Int,
  todoCounts: Schema.Struct({ total: Schema.Int, done: Schema.Int }),
  lastActivityAt: Timestamp,
  lastActivity: Schema.NullOr(ActivityHead),
  relayedCrew: Schema.NullOr(RelayedCrew),
  workedBy: Schema.Array(
    Schema.Struct({
      person: Person,
      addedAt: Timestamp,
      reason: Schema.Literals(["assigned", "backfilled"]),
    }),
  ),
  provenance: Schema.NullOr(IssueProvenance),
  cycle: Schema.NullOr(CycleSummary),
  cycleId: Schema.NullOr(Uuid),
  pullRequestSummary: Schema.NullOr(
    Schema.Struct({
      total: Schema.Int,
      open: Schema.Int,
      closed: Schema.Int,
      merged: Schema.Int,
      closingPending: Schema.Int,
      checksState: Schema.Null,
      lastObservedAt: Timestamp,
    }),
  ),
}).annotate({ identifier: "IssueFields" });
export const IssueReference = Schema.Struct({
  id: Uuid,
  identifier: Ref,
  title: Line(200),
  summary: NullableString,
  type: IssueType,
  state: StateSummary,
  archived: Schema.Boolean,
}).annotate({ identifier: "IssueReference" });
export const Relation = Schema.Struct({
  ...IssueFields.fields,
  kind: Schema.Literals(["blocks", "blockedBy", "relatedTo", "duplicateOf", "duplicatedBy"]),
}).annotate({ identifier: "IssueRelation" });
export const RelationQuery = Schema.Struct({
  ...PageQuery,
  kind: Schema.optional(Relation.fields.kind),
  includeArchived: Schema.optional(Schema.Boolean),
});
export const IssueSubscriptionState = Schema.Struct({
  subscribed: Schema.Boolean,
  explicitChoice: Schema.Boolean,
});
export const IssueDetail = Schema.Struct({
  ...IssueFields.fields,
  description: NullableString,
  mentions: Schema.Array(Mention),
  todos: Schema.Array(Todo),
  createdBy: Schema.NullOr(Person),
  startedAt: Schema.NullOr(Timestamp),
  completedAt: Schema.NullOr(Timestamp),
  canceledAt: Schema.NullOr(Timestamp),
  archivedBy: Schema.NullOr(Person),
  parent: Schema.NullOr(IssueReference),
  duplicateOf: Schema.NullOr(IssueReference),
  children: Schema.NullOr(pageOf(IssueFields)),
  relations: pageOf(Relation),
  subscription: IssueSubscriptionState,
  humanApproval: Schema.optional(HumanApprovalStatus),
}).annotate({ identifier: "IssueDetail" });
// HTTP normally ignores extra fields. Keep these options mutually exclusive on every transport.
const absent = Schema.optionalKey(Schema.Never);
export const IssuePosition = siblingPositionSchema(Ref).annotate({
  identifier: "IssuePosition",
  description: "Choose one neighbour by issue key or UUID, or one end of the list.",
});

// Retain the usual handling of unrelated client extensions while refusing actor
// overrides, server-computed history and attempts to edit an existing import.
const immutableSource = { isImport: absent, provenance: absent };
const editable = {
  workedBy: absent,
  createdBy: absent,
  createdById: absent,
  projectPosition: Schema.optional(IssuePosition),
  subIssuePosition: Schema.optional(IssuePosition),
  relayedCrew: OptionalRelay,
  type: Schema.optional(IssueType),
  description: Schema.optional(Schema.NullOr(Paragraph(50_000))),
  stateId: Schema.optional(Uuid),
  assigneeId: Schema.optional(Schema.NullOr(Uuid)),
  readyForAgents: Schema.optional(Schema.Boolean),
  ownerId: Schema.optional(Schema.NullOr(Uuid)),
  priority: Schema.optional(Priority),
  estimate: Schema.optional(Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))),
  dueDate: Schema.optional(Schema.NullOr(DateOnly)),
  labelIds: Schema.optional(Schema.Array(Uuid).check(Schema.isMaxLength(100))),
  parentId: Schema.optional(Schema.NullOr(Ref)),
  milestoneId: Schema.optional(Schema.NullOr(Uuid)),
  cycleId: Schema.optional(Schema.NullOr(Uuid)),
};
const referenceList = Schema.optional(Schema.Array(Ref).check(Schema.isMaxLength(100)));
export const RelationList = Schema.Struct({
  blocks: referenceList,
  blockedBy: referenceList,
  relatedTo: referenceList,
});
const DuplicateTarget = Schema.optional(Schema.NullOr(Ref));

export const NewIssue = Schema.Struct({
  isImport: Schema.optionalKey(Schema.Boolean),
  provenance: Schema.optionalKey(IssueProvenance),
  relations: Schema.optional(
    Schema.Struct({ ...RelationList.fields, duplicateOf: DuplicateTarget }),
  ),
  projectId: Uuid,
  ...editable,
  title: Line(200),
  summary: Line(300),
});
export const IdempotentIssue = Schema.Struct({
  ...NewIssue.fields,
  idempotencyKey: IdempotencyKey,
}).annotate({ identifier: "IdempotentIssue" });

export type FleetOfferTurn = {
  fleetId: string;
  offerId: string | null;
  expiresAt: number;
};

export const FleetOfferRequest = Schema.Struct({
  offerId: Uuid,
  timeoutSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_600 })),
  release: Schema.optionalKey(Schema.Boolean),
});

export const FleetOfferResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("legacy") }),
  Schema.Struct({ kind: Schema.Literal("waiting") }),
  Schema.Struct({ kind: Schema.Literal("held"), remainingMs: Schema.Int }),
]);

export const AssignFleetOffer = Schema.Struct({
  version: Version,
  assigneeId: Uuid,
  offerId: Uuid,
});

export const EditIssue = Schema.Struct({
  ...immutableSource,
  /** Require the caller's fleet to still be primary when accepting or closing an automatic offer. */
  primaryFleetDispatch: Schema.optional(Schema.Literal(true)),
  relations: Schema.optional(
    Schema.Struct({
      add: Schema.optional(Schema.NullOr(RelationList)),
      remove: Schema.optional(Schema.NullOr(RelationList)),
      duplicateOf: DuplicateTarget,
    }),
  ),
  /** Confirm filling empty assignees on the tracker's existing direct children. */
  assignUnassignedChildren: Schema.optional(Schema.Boolean),
  /** Confirm moving the tracker's open direct issue children to Backlog or Todo. */
  moveOpenChildren: Schema.optional(Schema.Boolean),
  version: Version,
  ...editable,
  title: Schema.optional(Line(200)),
  summary: Schema.optional(Line(300)),
});

export const IssueFilter = {
  project: Schema.optional(Ref),
  stateId: Schema.optional(Uuid),
  // HttpApi normalises single query values to one-element arrays for array schemas.
  stateType: Schema.optional(Schema.Array(StateType)),
  state: Schema.optional(Schema.Array(Ref)),
  priority: Schema.optional(Schema.Array(Priority)),
  assignee: Schema.optional(Schema.Array(Ref)),
  // Include issues owned by the caller alongside the selected assignees.
  includeOwned: Schema.optional(Schema.Boolean),
  assigneeKind: Schema.optional(Schema.Literals(["human", "agent"])),
  owner: Schema.optional(Schema.Array(Ref)),
  label: Schema.optional(Schema.Array(Uuid)),
  creator: Schema.optional(Schema.Array(Ref)),
  projectIds: Schema.optional(Schema.Array(Uuid)),
  milestone: Schema.optional(Schema.Array(Ref)),
  cycle: Schema.optional(Schema.Array(Ref)),
  subscribed: Schema.optional(Schema.Boolean),
  hasEvidence: Schema.optional(
    Schema.Boolean.annotate({ description: "Whether the issue has any live evidence entries." }),
  ),
  readyForAgents: Schema.optional(Schema.Boolean),
  updatedSince: Schema.optional(Schema.DateTimeUtcFromString),
  completedSince: Schema.optional(Schema.DateTimeUtcFromString),
  activitySince: Schema.optional(Schema.DateTimeUtcFromString),
  type: Schema.optional(IssueType),
  parent: Schema.optional(Ref),
  hasParent: Schema.optional(Schema.Boolean),
  parentFor: Schema.optional(Ref),
  q: Schema.optional(Paragraph(200)),
  includeArchived: Schema.optional(Schema.Boolean),
  order: Schema.optional(Schema.Literals(["created", "priority", "manual", "activity"])),
  due: Schema.optional(Schema.Literals(["overdue", "thisWeek", "none"])),
};
export const IssueQuery = Schema.Struct({
  ...IssueFilter,
  ...PageQuery,
});
export const GroupQuery = Schema.Struct({
  ...IssueFilter,
  groupBy: Schema.Literals(["state", "stateType"]),
  limitPerGroup: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 25 }))),
});
export const IssueGroups = Schema.Struct({
  groupBy: Schema.Literals(["state", "stateType"]),
  groups: Schema.Array(
    Schema.Struct({
      stateId: Schema.NullOr(Uuid),
      stateType: StateType,
      count: Schema.Int,
      items: Schema.Array(IssueFields),
      nextCursor: NullableString,
    }),
  ),
}).annotate({ identifier: "IssueGroups" });
const CommentKind = Schema.Literals(commentKinds);
export const CommentFilters = {
  from: Schema.optionalKey(Schema.Literals(["people", "agents"])),
  kind: Schema.optionalKey(Schema.Array(CommentKind).check(Schema.isMinLength(1))),
};
export const CommentListQuery = Schema.Struct({
  ...PageQuery,
  archived: Schema.optional(Schema.Literals(["true", "false"])),
  /** How many first replies to send with each root. Without it the roots come alone. */
  replies: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  from: CommentFilters.from,
  kind: Schema.optionalKey(
    Schema.ArrayEnsure(Schema.String).pipe(
      Schema.decodeTo(Schema.Array(Schema.String), {
        decode: SchemaGetter.transform((values: readonly string[]) =>
          values.flatMap((value) => value.split(",").map((kind) => kind.trim())),
        ),
        encode: SchemaGetter.passthrough(),
      }),
      Schema.decodeTo(Schema.Array(CommentKind).check(Schema.isMinLength(1))),
    ),
  ),
});
export const Comment = Schema.Struct({
  kind: CommentKind,
  needsAttention: Schema.Boolean,
  id: Uuid,
  issueId: Uuid,
  parentCommentId: Schema.NullOr(Uuid),
  body: Paragraph(50_000),
  version: Version,
  actualAuthor: Person,
  createdAt: Timestamp,
  displayCreatedAt: Timestamp,
  editedAt: Schema.NullOr(Timestamp),
  deletedAt: Schema.NullOr(Timestamp),
  resolved: Schema.Boolean,
  resolvedBy: Schema.NullOr(Person),
  resolvedAt: Schema.NullOr(Timestamp),
  archivedAt: Schema.optional(Schema.NullOr(Timestamp)),
  replyCount: Schema.Int,
  hasReplies: Schema.Boolean,
  provenance: Schema.NullOr(CommentProvenance),
  relayedCrew: Schema.NullOr(RelayedCrew),
  media: Schema.Array(Attachment),
  mentions: Schema.Array(Mention),
}).annotate({ identifier: "Comment" });
/** `replies.nextCursor` continues on the thread's own replies route. */
export const RootComment = Schema.Struct({
  ...Comment.fields,
  replies: Schema.optionalKey(pageOf(Comment)),
}).annotate({ identifier: "RootComment" });
const commentAuthor = { actualAuthor: absent, authorId: absent };
export const CommentInput = Schema.Struct({
  ...commentAuthor,
  isImport: Schema.optionalKey(Schema.Boolean),
  provenance: Schema.optionalKey(CommentProvenance),
  needsAttention: Schema.optionalKey(Schema.Boolean),
  relayedCrew: OptionalRelay,
  body: Paragraph(50_000).check(Schema.isPattern(/\S/u)),
  parentCommentId: Schema.optional(Schema.NullOr(Uuid)),
});
export const StatusComment = Schema.Struct({
  ...commentAuthor,
  ...immutableSource,
  relayedCrew: OptionalRelay,
  body: CommentInput.fields.body,
  version: Schema.optional(Version),
});
export const EditComment = Schema.Struct({
  ...StatusComment.fields,
  needsAttention: CommentInput.fields.needsAttention,
});
export const RemoveComment = Schema.Struct({
  version: Schema.optional(Version),
  relayedCrew: OptionalRelay,
});
export const ResolveComment = Schema.Struct({
  relayedCrew: OptionalRelay,
  resolved: Schema.Boolean,
  version: Schema.optional(Version),
});
export const ArchiveComment = Schema.Struct({
  archived: Schema.Boolean,
  version: Schema.optional(Version),
});
export const CommentLocation = Schema.Struct({
  issueId: Uuid,
  requestedCommentId: Uuid,
  root: Comment,
  replies: Schema.Array(Comment),
  beforeCursor: NullableString,
  afterCursor: NullableString,
});
export const ActivityQuery = Schema.Struct({
  ...PageQuery,
  before: OptionalString,
  kind: Schema.optional(Line(80).check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/u))),
});

export const ActivityEntry = Schema.Struct({
  id: Uuid,
  ...ActivityHead.fields,
  displayAt: Timestamp,
  comment: Schema.NullOr(Comment),
}).annotate({ identifier: "ActivityEntry" });
export const ActivityReferences = Schema.Struct({
  issues: Schema.Array(
    Schema.Struct({
      id: Uuid,
      identifier: IssueReference.fields.identifier,
      title: IssueReference.fields.title,
      summary: IssueReference.fields.summary,
      type: IssueReference.fields.type,
      archived: Schema.Boolean,
    }),
  ),
  people: Schema.Array(Person),
  labels: Schema.Array(Label),
  projects: Schema.Array(Schema.Struct({ id: Uuid, name: Line(200) })),
  decisions: Schema.Array(
    Schema.Struct({
      id: Uuid,
      identifier: Line(100),
      title: Line(200),
      status: Schema.Literals(["proposed", "accepted", "rejected", "superseded", "withdrawn"]),
    }),
  ),
}).annotate({ identifier: "ActivityReferences" });
export const ActivityPage = Schema.Struct({
  ...pageOf(ActivityEntry).fields,
  references: ActivityReferences,
});
