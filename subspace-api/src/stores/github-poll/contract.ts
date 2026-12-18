import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { recordPullRequest } from "../../github";
import type {
  InitiativeCaller,
  InitiativeFailure,
  InitiativePolicy,
} from "../initiative-access/policy";

/** The pull request fields the poll decodes from GitHub, as the recorder takes them. */
export type GithubPullObservation = Parameters<typeof recordPullRequest>[1]["pull_request"];

/** One decoded pull request and the repository whose page it came from. */
export type GithubPull = {
  readonly polledAt?: number;
  readonly repository: string;
  readonly pull: GithubPullObservation;
};

/**
 * Writes one polled pull request for an organisation. The PostgreSQL recorder is `recordPullRequest`;
 * the SQLite ingestion port supplies its own native write.
 */
export type GithubPullRecorder<E, R> = (
  organisationId: string,
  pull: GithubPull,
) => Effect.Effect<void, E, R>;

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The poll bookkeeping reads, the checkpoint write, and the status counts, as either backend performs them. */
export type GithubPollStore = {
  /** The caller's scope; `null` for administrators and for organisations that do not scope initiatives. */
  readonly scope: (
    member: InitiativeCaller,
  ) => Effect.Effect<InitiativePolicy | null, InitiativeFailure>;
  readonly mappedRepositories: (organisationId: string) => Query<readonly string[]>;
  readonly checkpoint: (organisationId: string, repository: string) => Query<Date | null>;
  readonly recordCoverage: (
    organisationId: string,
    repository: string,
    available: "ok" | "denied" | "offline",
  ) => Query<void>;
  readonly advanceCheckpoint: (
    organisationId: string,
    repository: string,
    observedThrough: Date,
  ) => Query<void>;
  /** The repositories the scope's projects map; every repository when `policy` is `null`. */
  readonly repositoryCount: (
    organisationId: string,
    policy: InitiativePolicy | null,
  ) => Query<number>;
  /** The pull requests linked to the scope's issues; every pull request when `policy` is `null`. */
  readonly pullRequestCount: (
    organisationId: string,
    policy: InitiativePolicy | null,
  ) => Query<number>;
};
