import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type {
  githubDeploymentStatuses,
  issues,
  projects,
  pullRequestLinks,
  pullRequests,
} from "../../schema";
import type { Member } from "../../identity";
import type { PullRequestReference } from "../../project-repositories";
import type {
  InitiativeAccessMode,
  InitiativeCaller,
  InitiativeFailure,
  InitiativePolicy,
} from "../initiative-access/policy";
import type { ProjectLookup } from "../project-lookup/lookup";
import type { PullReview } from "../pull-reviews";

export type ProjectRow = typeof projects.$inferSelect;
export type IssueRow = typeof issues.$inferSelect;
export type PullRequestRow = typeof pullRequests.$inferSelect;
export type PullRequestLinkRow = typeof pullRequestLinks.$inferSelect;
export type DeploymentStatusRow = typeof githubDeploymentStatuses.$inferSelect;

/** A pull request with the link that ties it to an issue. */
export type LinkedPullRequest = { readonly pr: PullRequestRow; readonly link: PullRequestLinkRow };

/** An active project that maps a requested repository, named by its lower-case repository. */
export type RepositoryProjectReference = {
  readonly repository: string;
  readonly id: string;
  readonly key: string;
};

export type RepositoryMapping = {
  readonly repository: string;
  readonly fleetCheckoutEnabled: boolean;
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type DeploymentStatusCursor = {
  readonly occurredAt: Date;
  readonly repository: string;
  readonly deploymentId: string;
  readonly statusId: string;
};

export type DeploymentStatusPage = {
  readonly after?: DeploymentStatusCursor;
  readonly limit?: number;
};

/** The reads of one request. PostgreSQL runs them directly; SQLite runs them in one snapshot. */
export type GithubReadReads = {
  /** The caller's scope; `null` for administrators and for organisations that do not scope initiatives. */
  readonly scope: (
    member: InitiativeCaller,
  ) => Effect.Effect<InitiativePolicy | null, InitiativeFailure>;
  readonly project: (organisationId: string, reference: string) => Query<ProjectLookup | null>;
  /** The issue a reference names, when the scope shows its project. */
  readonly issue: (
    member: InitiativeCaller,
    policy: InitiativePolicy | null,
    reference: string,
  ) => Query<IssueRow | undefined>;
  /** The issue's pull requests, and when `scoped`, only those in repositories the issue's project maps. */
  readonly pullRequests: (
    organisationId: string,
    issue: { readonly id: string; readonly projectId: string },
    includeInactive: boolean,
    scoped: boolean,
  ) => Query<LinkedPullRequest[]>;
  readonly pullsByReference: (
    organisationId: string,
    policy: InitiativePolicy | null,
    references: readonly PullRequestReference[],
  ) => Query<{ pr: PullRequestRow; review: PullReview }[]>;
  readonly deploymentStatuses: (
    organisationId: string,
    projectId: string,
    page?: DeploymentStatusPage,
  ) => Query<DeploymentStatusRow[]>;
  /** The project's repositories in repository order. */
  readonly repositories: (organisationId: string, projectId: string) => Query<RepositoryMapping[]>;
  /** The projects that map a repository, filtered by the scope and ordered by the policy. */
  readonly repositoryProjects: (
    organisationId: string,
    repository: string,
    includeArchived: boolean,
    policy: InitiativePolicy | null,
  ) => Query<ProjectLookup[]>;
  /** Unordered; the policy orders them by request and project key. */
  readonly repositoryProjectReferences: (
    organisationId: string,
    repositories: readonly string[],
  ) => Query<RepositoryProjectReference[]>;
};

/** The writes of one repository change, inside the transaction that holds the write lock. */
export type GithubEdits = GithubReadReads & {
  /** Locks the organisation's issue writes for the rest of the transaction. */
  readonly lockIssues: (organisationId: string) => Query<void>;
  /** The organisation's initiative access mode, which fails when the organisation is missing. */
  readonly mode: (
    member: Pick<Member, "organisationId">,
  ) => Effect.Effect<InitiativeAccessMode, InitiativeFailure>;
  /** The caller as the write transaction sees them, when the organisation scopes initiatives. */
  readonly currentScopedActor: (
    member: InitiativeCaller,
  ) => Effect.Effect<InitiativeCaller, InitiativeFailure>;
  /** The caller's scope loaded as a scoped member, whether or not they are an administrator. */
  readonly loadScoped: (
    actor: InitiativeCaller,
  ) => Effect.Effect<InitiativePolicy, InitiativeFailure>;
  /** Bumps the version only while it is `version`; `undefined` when another change moved it first. */
  readonly bumpProject: (
    organisationId: string,
    projectId: string,
    version: number,
  ) => Query<number | undefined>;
  readonly removeRepositoriesExcept: (
    organisationId: string,
    projectId: string,
    repositories: readonly string[],
  ) => Query<void>;
  readonly addRepositories: (
    organisationId: string,
    projectId: string,
    repositories: readonly string[],
  ) => Query<void>;
  readonly setCheckoutEnabled: (
    organisationId: string,
    projectId: string,
    repositories: readonly string[],
    enabled: boolean,
  ) => Query<void>;
};

export type GithubReadStore = {
  readonly reads: <A, E>(
    work: (reads: GithubReadReads) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | EffectDrizzleQueryError | SqlError>;
  readonly transaction: <A, E>(
    work: (tx: GithubEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | EffectDrizzleQueryError | SqlError>;
};
