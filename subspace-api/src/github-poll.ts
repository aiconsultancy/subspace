import { Context, Effect, Option, Schedule } from "effect";
import { onBackend } from "./db/selected";
import { watchedPulls, expireMissingReviews, recordReview } from "./stores/pull-reviews";
import { decodePull, decodeReviewObservation, GithubIntegration } from "./github";
import { type createGitHubClient, type githubConfig } from "./github-app";
import { sqlitePullRecorder } from "./stores/github-event-writes/sqlite";
import type { GithubPollStore, GithubPullRecorder } from "./stores/github-poll/contract";
import { postgresGithubPollStore, postgresPullRecorder } from "./stores/github-poll/postgres";
import { sqliteGithubPollStore } from "./stores/github-poll/sqlite";
import { type InitiativeCaller, waitingForInitiative } from "./stores/initiative-access/policy";
import { dateTimeOrNull } from "./validation";

type Settings = ReturnType<typeof githubConfig>;
type App = ReturnType<typeof createGitHubClient>;
type Client = Pick<App, "pulls"> & Partial<Pick<App, "requestEvidence">>;

export class GithubPollState extends Context.Service<
  GithubPollState,
  ReturnType<typeof githubPollState>
>()("subspace/GithubPollState") {}

export function githubPollState(settings: Settings) {
  return {
    configured: Boolean(settings.app),
    organisationId: settings.organisationId,
    started: null as Date | null,
    finished: null as Date | null,
    errors: new Map<string, number>(),
    lastErrors: new Map<string, number>(),
  };
}

type PollState = ReturnType<typeof githubPollState>;

/** The poll status a caller may see: a scoped caller sees the counts of their own scope and no poll errors. */
export function githubStatusFor(
  store: GithubPollStore,
  state: PollState,
  member: InitiativeCaller,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const policy = yield* store.scope(member);
    if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const scoped = !state.organisationId || state.organisationId === organisationId;
    const repositoryCount = yield* store.repositoryCount(organisationId, policy);
    const pullRequestCount = yield* store.pullRequestCount(organisationId, policy);
    const lastPollErrorCount = policy ? 0 : (state.lastErrors.get(organisationId) ?? 0);
    return {
      configured: scoped && state.configured,
      lastPollStartedAt: dateTimeOrNull(scoped ? state.started : null),
      lastPollFinishedAt: dateTimeOrNull(scoped ? state.finished : null),
      lastErrorCategory: lastPollErrorCount ? "repositoryPollFailed" : null,
      lastPollErrorCount,
      totalErrorCount: policy ? 0 : (state.errors.get(organisationId) ?? 0),
      repositoryCount,
      pullRequestCount,
      stalledRepositories: [],
    };
  });
}

export function githubStatus(member: InitiativeCaller) {
  return Effect.flatMap(GithubPollState, (state) =>
    onBackend({
      postgres: (db) => githubStatusFor(postgresGithubPollStore(db), state, member),
      sqlite: ({ db }) => githubStatusFor(sqliteGithubPollStore(db), state, member),
    }),
  );
}

const failure = (error: unknown) =>
  error instanceof Error && /^githubHttp(401|403|404|410|451)$/u.test(error.message)
    ? ("denied" as const)
    : ("offline" as const);

function verifyRequests<E, R>(
  org: string,
  repository: string,
  fetch: App["requestEvidence"],
  recordPull: GithubPullRecorder<E, R>,
) {
  return Effect.gen(function* () {
    for (const target of yield* watchedPulls(org, repository)) {
      const started = Date.now();
      const evidence = yield* Effect.tryPromise({
        try: (signal) => fetch(repository, target.number, !!target.reviews, signal),
        catch: failure,
      });
      const observed = decodePull(evidence.pull);
      if (Option.isNone(observed) || observed.value.number !== target.number)
        return yield* Effect.fail("offline" as const);
      const pull = observed.value;
      yield* recordPull(org, { repository, pull, polledAt: started });
      if (!target.reviews || pull.state !== "open" || !pull.head.sha) continue;
      for (const raw of evidence.reviews) {
        const review = decodeReviewObservation(raw);
        if (Option.isNone(review)) return yield* Effect.fail("offline" as const);
        if (review.value.commit_id === pull.head.sha)
          yield* recordReview(org, repository, pull.number, review.value, started);
      }
      yield* expireMissingReviews(org, repository, pull.number, pull.head.sha, started);
    }
  });
}

function pollRepository<E, R>(
  organisationId: string,
  client: Client,
  store: GithubPollStore,
  recordPull: GithubPullRecorder<E, R>,
  repository: string,
) {
  return Effect.gen(function* () {
    const previous = yield* store.checkpoint(organisationId, repository);
    const started = Date.now();
    const cutoff = previous?.valueOf() ?? started - 14 * 86400_000;
    let highest = cutoff;
    let finished = false;
    for (let page = 1; page <= 100 && !finished; page++) {
      const result = yield* Effect.tryPromise({
        try: (signal) => client.pulls(repository, page, signal),
        catch: failure,
      });
      for (const item of result.rows) {
        const pr = decodePull(item);
        if (Option.isNone(pr)) continue;
        const updated = pr.value.updated_at.epochMilliseconds;
        if (updated < cutoff) {
          finished = true;
          break;
        }
        yield* recordPull(organisationId, { repository, pull: pr.value, polledAt: started });
        highest = Math.max(highest, Math.min(updated, started));
      }
      if (!result.next) finished = true;
    }
    if (!finished) return yield* Effect.fail("offline" as const);
    if (client.requestEvidence)
      yield* verifyRequests(organisationId, repository, client.requestEvidence, recordPull);
    yield* store.advanceCheckpoint(organisationId, repository, new Date(highest));
  });
}

/** One pass over the organisation's active mappings. A failed repository keeps its checkpoint. */
function pollGitHubOnce<E, R>(
  state: PollState,
  organisationId: string,
  client: Client,
  store: GithubPollStore,
  recordPull: GithubPullRecorder<E, R>,
) {
  return Effect.gen(function* () {
    state.started = new Date();
    state.lastErrors.clear();
    const repositories = yield* store.mappedRepositories(organisationId);
    for (const repository of repositories) {
      yield* pollRepository(organisationId, client, store, recordPull, repository).pipe(
        Effect.tap(() => store.recordCoverage(organisationId, repository, "ok")),
        Effect.tapError((error) =>
          error === "denied" || error === "offline"
            ? store.recordCoverage(
                organisationId,
                repository,
                error === "denied" ? "denied" : "offline",
              )
            : Effect.void,
        ),
        Effect.catch(() =>
          Effect.sync(() => {
            state.lastErrors.set(organisationId, (state.lastErrors.get(organisationId) ?? 0) + 1);
            state.errors.set(organisationId, (state.errors.get(organisationId) ?? 0) + 1);
          }),
        ),
      );
    }
    state.finished = new Date();
  }).pipe(
    Effect.catch(() => Effect.logWarning("GitHub polling could not query its project mappings.")),
  );
}

/** One pass over the organisation's active mappings, on the selected database. */
export function pollGitHubPass(state: PollState, organisationId: string, client: Client) {
  return onBackend({
    postgres: (db) =>
      pollGitHubOnce(
        state,
        organisationId,
        client,
        postgresGithubPollStore(db),
        postgresPullRecorder(db),
      ),
    sqlite: (activity) =>
      pollGitHubOnce(
        state,
        organisationId,
        client,
        sqliteGithubPollStore(activity.db),
        sqlitePullRecorder(activity),
      ),
  });
}

export function pollGitHub(settings: Settings) {
  const { organisationId } = settings;
  if (!organisationId) return Effect.void;
  return Effect.gen(function* () {
    const { client } = yield* GithubIntegration;
    if (!client) return;
    const state = yield* GithubPollState;
    yield* pollGitHubPass(state, organisationId, client).pipe(
      Effect.repeat(Schedule.spaced(`${settings.intervalSeconds} seconds`)),
      Effect.forkScoped,
    );
  });
}
