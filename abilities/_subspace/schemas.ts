import { Schema } from "effect";
import {
  SubspaceAgentRequired,
  SubspaceNotConnected,
  SubspaceRefused,
  SubspaceUnavailable,
} from "./errors.ts";

/** What each request to Subspace can fail with. */
export const SUBSPACE_ERRORS = [SubspaceNotConnected, SubspaceRefused, SubspaceUnavailable];

export const WRITE_ERRORS = [...SUBSPACE_ERRORS, SubspaceAgentRequired];

/** What an ability needs to use Subspace. */
export const SUBSPACE_SECRETS = {
  SUBSPACE_TOKEN:
    "optional: an access token of Subspace. Suco does not need it if Subspace is set up on this computer",
};

/** Text on one line, as Subspace takes it. */
const line = (longest: number) =>
  Schema.NonEmptyString.check(
    Schema.isMaxLength(longest),
    Schema.makeFilter((value) => value.trim() === value && !/\p{Cc}/u.test(value), {
      expected: "one line, without spaces at its start and end",
    }),
  );

/** The key of a record, such as `NAV` or `NAV-12`, or its UUID. */
export const SubspaceReference = line(120).check(
  Schema.makeFilter((value) => value !== "." && value !== ".."),
);
/** 0 is none, 1 is urgent, 2 is high, 3 is medium and 4 is low. */
export const SubspacePriority = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }));

export const IssueKey = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/u));
export const Card = Schema.String.check(
  Schema.isPattern(
    /^docs\/changes\/[a-zA-Z0-9_-]+\/evidence\/[a-zA-Z0-9_.-]+\.(?:png|jpe?g|gif|webp)$/iu,
  ),
);

export const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));

const Person = Schema.Struct({ displayName: Schema.String });

/** An issue as Subspace lists it. A `tracker` is an issue that groups others. */
export const SubspaceIssue = Schema.Struct({
  /** Such as `NAV-12`. */
  identifier: Schema.String,
  projectKey: Schema.String,
  type: Schema.Literals(["issue", "tracker"]),
  title: Schema.String,
  summary: Schema.NullOr(Schema.String),
  /** Projects name their own states. `type` has the same values in each project. */
  state: Schema.Struct({ name: Schema.String, type: Schema.String }),
  assignee: Schema.NullOr(Person),
  priority: SubspacePriority,
  /** Another issue that is still open must be done first. */
  blocked: Schema.Boolean,
  /** Changes with each edit. An update must name the one that it is for. */
  version: Schema.Int,
});

export const SubspaceComment = Schema.Struct({
  actualAuthor: Person,
  body: Schema.String,
  createdAt: Schema.String,
});

export const SubspaceHealth = Schema.Literals(["onTrack", "atRisk", "offTrack"]);

export const SubspaceProjectStatus = Schema.Literals([
  "backlog",
  "planned",
  "started",
  "paused",
  "completed",
  "canceled",
]);

export const SubspaceProject = Schema.Struct({
  /** Such as `NAV`. */
  key: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  status: SubspaceProjectStatus,
  /** From the last update of the project. */
  health: Schema.NullOr(SubspaceHealth),
  leadName: Schema.NullOr(Schema.String),
  targetDate: Schema.NullOr(Schema.String),
});

export const SubspaceDecisionStatus = Schema.Literals([
  "proposed",
  "accepted",
  "rejected",
  "superseded",
  "withdrawn",
]);

/** A decision as Subspace lists it. */
export const SubspaceDecision = Schema.Struct({
  /** Such as `D-00012-NAV`. */
  identifier: Schema.String,
  projectKey: Schema.String,
  title: Schema.String,
  status: SubspaceDecisionStatus,
  decidedOn: Schema.String,
});

/** One of the answers that a person can select for a decision. */
export const SubspaceDecisionOption = Schema.Struct({
  /** Such as `use-sqlite`. */
  id: Schema.String.check(
    Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u, {
      message: "Expected up to 40 lowercase letters, digits and hyphens",
    }),
  ),
  label: line(160),
  description: Schema.optionalKey(line(400)),
});

/** One page of a list. `nextCursor` gets the next one. */
export const pageOf = <Item extends Schema.Constraint>(item: Item) =>
  Schema.Struct({
    items: Schema.Array(item),
    nextCursor: Schema.NullOr(Schema.String),
  });

export const SubspaceTitle = line(200);
export const SubspaceSummary = line(300);
/** Markdown. Subspace adds up to 50,000 characters, and the signature needs some. */
export const SubspaceText = Schema.NonEmptyString.check(
  Schema.isMaxLength(49_000),
  Schema.makeFilter((value) => value.trim() !== "" && !value.includes("\0"), {
    expected: "a text that is not empty",
  }),
);

/** Who writes. Subspace shows it, because the text is under the name of the user. */
export const SubspaceAgent = line(100);

export const NewSubspaceIssue = Schema.Struct({
  /** The key of the project, such as `NAV`. */
  project: SubspaceReference,
  title: SubspaceTitle,
  summary: SubspaceSummary,
  description: Schema.optionalKey(SubspaceText),
  type: Schema.optionalKey(Schema.Literals(["issue", "tracker"])),
  priority: Schema.optionalKey(SubspacePriority),
  parent: Schema.optionalKey(SubspaceReference),
  agent: Schema.optionalKey(SubspaceAgent),
});

export const Discussion = pageOf(
  Schema.Struct({
    ...SubspaceComment.fields,
    id: Schema.String,
    parentCommentId: Schema.NullOr(Schema.String),
    resolved: Schema.Boolean,
    hasReplies: Schema.Boolean,
    replyCount: Schema.Int,
    needsAttention: Schema.Boolean,
  }),
);
export const Relations = pageOf(
  Schema.Struct({
    ...SubspaceIssue.fields,
    kind: Schema.Literals(["blocks", "blockedBy", "relatedTo", "duplicateOf", "duplicatedBy"]),
  }),
);
export const ProjectRules = Schema.Struct({
  key: Schema.String,
  version: Schema.Int,
  description: Schema.NullOr(Schema.String),
  requireFrontendDesignApproval: Schema.Boolean,
  requiredHumanApprovalTypes: Schema.Array(Schema.String),
  humanApprovalApprovers: Schema.Record(Schema.String, Schema.String),
  humanApprovalRules: Schema.Record(
    Schema.String,
    Schema.Struct({
      mode: Schema.Literals(["any", "all"]),
      approvers: Schema.Array(Schema.String),
    }),
  ),
});
const Reviews = Schema.Array(
  Schema.Struct({ model: Schema.String, reasoning: Schema.NullOr(Schema.String) }),
);
export const ReviewRules = Schema.Struct({
  version: Schema.Int,
  kinds: Schema.Struct({ spec: Reviews, requirements: Reviews, design: Reviews, general: Reviews }),
});

/** A continuation or a failed read in a partial briefing. */
export const Gap = Schema.Union([
  Schema.Struct({
    path: Schema.String,
    reason: Schema.Literals(["more", "threadLimit", "SubspaceNotConnected", "SubspaceUnavailable"]),
  }),
  Schema.Struct({
    path: Schema.String,
    reason: Schema.Literal("SubspaceRefused"),
    status: Schema.Int,
  }),
]);
