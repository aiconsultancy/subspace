import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { SQL } from "drizzle-orm";
import type { Effect } from "effect";
import type { issueTypes, pullRequestLinks } from "../../schema";
import type {
  TrackerRefreshStore,
  TrackerStateChange,
  TrackerStateType,
} from "../tracker-refresh/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type PullState = "open" | "closed" | "merged";
export type PullLinkKind = "closes" | "mentions";
export type PullCompletion = (typeof pullRequestLinks.$inferSelect)["completion"];

/** The pull request fields an observation writes. */
export type PullFields = {
  readonly title: string;
  readonly authorLogin: string | null;
  readonly state: PullState;
  readonly isDraft: boolean;
  readonly headBranch: string;
  readonly headSha: string | null;
  readonly baseBranch: string;
  readonly mergedAt: Date | null;
  readonly closedAt: Date | null;
  readonly githubUpdatedAt: Date;
  readonly closureVerifiedAt: number | null;
  readonly lastObservedAt: Date;
};

/** The stored pull request that ranking compares and the upsert returns. */
export type StoredPull = {
  readonly closureVerifiedAt: number | null;
  readonly lastObservedAt: Date;
  readonly headSha: string | null;
  readonly id: string;
  readonly state: PullState;
  readonly title: string;
  readonly isDraft: boolean;
  readonly githubUpdatedAt: Date;
  readonly mergedAt: Date | null;
};

export type StoredLink = {
  readonly issueId: string;
  readonly kind: PullLinkKind;
  readonly sources: readonly string[];
  readonly active: boolean;
  readonly completion: PullCompletion;
};

export type LinkFacts = Pick<StoredLink, "kind" | "sources" | "active" | "completion">;

export type MappedProject = { readonly projectId: string; readonly createdAt: Date };

/** The issue columns that linking and completion read, as either backend returns them. */
export type ObservedIssue = {
  readonly id: string;
  readonly identifier: string;
  readonly type: (typeof issueTypes)[number];
  readonly projectId: string;
  readonly stateId: string;
  readonly parentId: string | null;
  readonly archivedAt: Date | null;
  readonly version: number;
  readonly readyForAgents: boolean;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly canceledAt: Date | null;
};

/** A mapped issue that a pull request's identifier names, directly or through an alias. */
export type LinkTarget = { readonly issue: ObservedIssue; readonly alias: string | null };

export type IssueCompletion = TrackerStateChange & { readonly readyForAgents?: boolean };

export type GithubDeploymentStore = {
  readonly hasMapping: (statement: SQL) => Query<boolean>;
  readonly insertDeployment: (statement: SQL) => Query<void>;
  readonly timestamp: (date: Date) => SQL;
};

/** The reads and writes one GitHub observation makes, scoped to one organisation. */
export type GithubEventStore = {
  readonly mappedProjects: (repository: string) => Query<readonly MappedProject[]>;
  readonly storedPull: (repository: string, number: number) => Query<StoredPull | undefined>;
  readonly upsertPull: (
    repository: string,
    number: number,
    fields: PullFields,
  ) => Query<StoredPull | undefined>;
  readonly pullLinks: (pullRequestId: string) => Query<readonly StoredLink[]>;
  /** In scoped mode, only issues whose current project still maps the repository may be unlinked. */
  readonly unlinkableIssues: (
    projectIds: readonly string[],
    issueIds: readonly string[],
  ) => Query<readonly { readonly id: string }[]>;
  readonly targets: (
    projectIds: readonly string[],
    identifiers: readonly string[],
  ) => Query<readonly LinkTarget[]>;
  readonly project: (projectId: string) => Query<{ readonly archivedAt: Date | null } | undefined>;
  readonly stateType: (stateId: string) => Query<TrackerStateType | undefined>;
  readonly firstCompletedState: (projectId: string) => Query<{ readonly id: string } | undefined>;
  readonly completeIssue: (issueId: string, change: IssueCompletion) => Query<void>;
  readonly upsertLink: (issueId: string, pullRequestId: string, facts: LinkFacts) => Query<void>;
  readonly deactivateLink: (issueId: string, pullRequestId: string) => Query<void>;
  readonly recordActivity: (
    issueId: string,
    kind: string,
    data: Record<string, unknown>,
  ) => Query<void>;
  readonly trackers: TrackerRefreshStore;
};
