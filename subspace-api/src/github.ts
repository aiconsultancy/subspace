import { NoRelay } from "./crew";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Context, Effect, Fiber, Option, Redacted, Schema, Semaphore } from "effect";
import { marked, type Token } from "marked";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { type Database, withExtendedStatementTimeout } from "./db";
import { hasVerdict, recordReview, GitSha } from "./stores/pull-reviews";
import { onBackend, SelectedDatabase } from "./db/selected";
import { listFleetCheckouts } from "./fleet-checkouts";
import { fleetRepositories } from "./fleet-repositories";
import { FleetRef } from "./fleets";
import { type createGitHubClient } from "./github-app";
import { repositoryProjects } from "./github-projects";
import { githubStatus } from "./github-poll";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { lockIssues } from "./issues";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem, Unauthorised } from "./problems";
import { Repo, ProjectRepository, type PullRequestReference } from "./project-repositories";
export { Repo } from "./project-repositories";
import { Project, ProjectKey } from "./projects";
import { pullRequestLinks } from "./schema";
import { observePullWith, recordDeploymentWith } from "./stores/github-event-writes/policy";
import {
  postgresDeploymentStore,
  postgresGithubEventStore,
} from "./stores/github-event-writes/postgres";
import { recordDeploymentSqlite, sqlitePullRecorder } from "./stores/github-event-writes/sqlite";
import type { GithubReadStore } from "./stores/github-read-settings/contract";
import { githubReadSettingsPostgres } from "./stores/github-read-settings/postgres";
import {
  listDeploymentStatusesWith,
  listPullRequestsWith,
  repoListWith,
  resolvePullRequestsWith,
  setFleetCheckoutWith,
  setRepositoriesWith,
} from "./stores/github-read-settings/policy";
import { githubReadSettingsSqlite } from "./stores/github-read-settings/sqlite";
import { Line, Name, NullableString, PageQuery, Ref, Timestamp, Uuid, pageOf } from "./validation";

export class GithubIntegration extends Context.Service<
  GithubIntegration,
  {
    secret: Redacted.Redacted<string>;
    organisationId?: string;
    installationId?: string;
    client: ReturnType<typeof createGitHubClient> | null;
  }
>()("subspace/GithubIntegration") {}

const RepoList = Schema.Struct({
  project: Ref,
  version: Version,
  supportsFleetCheckout: Schema.Literal(true),
  items: Schema.Array(ProjectRepository),
});
const FleetRepository = Schema.Struct({
  repository: Repo,
  url: Schema.String,
  initiatives: Schema.Array(Schema.Struct({ id: Uuid, name: Name })),
  projects: Schema.Array(
    Schema.Struct({ id: Uuid, key: ProjectKey, name: Name, initiativeId: Uuid }),
  ),
}).annotate({ identifier: "FleetRepository" });
export const SetRepos = Schema.Struct({
  relayedCrew: NoRelay,
  version: Version,
  repositories: Schema.Array(Repo).check(Schema.isMaxLength(50)),
});
/** What every view of an observed pull request shows. */
export const pullRequestFields = {
  number: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  authorLogin: NullableString,
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
  headBranch: Schema.String,
  baseBranch: Schema.String,
  githubUpdatedAt: Timestamp,
  lastObservedAt: Timestamp,
};
const PullRequest = Schema.Struct({
  id: Uuid,
  repository: Schema.Struct({
    owner: Line(39),
    name: Line(100),
    fullName: Repo,
    url: Schema.String,
  }),
  ...pullRequestFields,
  referenceKind: Schema.Literals(["closes", "mentions"]),
  referenceSources: Schema.Array(Schema.String),
  referenceActive: Schema.Boolean,
  completion: Schema.String,
  mergedAt: Schema.NullOr(Timestamp),
  closedAt: Schema.NullOr(Timestamp),
}).annotate({ identifier: "IssuePullRequest" });

const PullObservation = Schema.Struct({
  number: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 })),
  title: Schema.String.check(Schema.isMaxLength(300)),
  body: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100_000))),
  user: Schema.NullOr(Schema.Struct({ login: Line(80) })),
  head: Schema.Struct({ ref: Line(1024), sha: Schema.optional(GitSha) }),
  base: Schema.Struct({ ref: Line(1024) }),
  state: Schema.Literals(["open", "closed"]),
  draft: Schema.Boolean,
  merged_at: Schema.NullOr(Schema.DateTimeUtcFromString),
  closed_at: Schema.NullOr(Schema.DateTimeUtcFromString),
  updated_at: Schema.DateTimeUtcFromString,
});
const GitHubId = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const Installation = Schema.optional(Schema.Struct({ id: GitHubId }));
const Webhook = Schema.Struct({
  installation: Installation,
  repository: Schema.Struct({ full_name: Repo }),
  pull_request: PullObservation,
});
const ReviewObservation = Schema.Struct({
  id: GitHubId,
  commit_id: GitSha,
  user: Schema.Struct({ login: Line(80) }),
  state: Line(80),
  submitted_at: Schema.DateTimeUtcFromString,
});
export const decodeReviewObservation = Schema.decodeUnknownOption(ReviewObservation);
const decodeReview = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      installation: Installation,
      repository: Schema.Struct({ full_name: Repo }),
      pull_request: Schema.Struct({ number: GitHubId }),
      review: ReviewObservation,
    }),
  ),
);
export const decodePull = Schema.decodeUnknownOption(PullObservation);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Webhook));

export { repositoryProjects, repositoryProjectReferences } from "./github-projects";

type Db = (typeof Database)["Service"];
type Link = typeof pullRequestLinks.$inferSelect;

const SingleRepo = Schema.Struct({
  relayedCrew: NoRelay,
  repository: Repo,
  version: Schema.optional(Version),
});
export const RepositoryQuery = Schema.Struct({
  repository: Repo,
  ...PageQuery,
  includeArchived: Schema.optional(Schema.Boolean),
});
export type RepositoryChange =
  | typeof SetRepos.Type
  | (typeof SingleRepo.Type & { mode: "add" | "remove" });

/** Runs one repository settings operation on the selected database. */
const readSettings = <A, E, R>(use: (store: GithubReadStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => use(githubReadSettingsPostgres(db)),
    sqlite: ({ db }) => use(githubReadSettingsSqlite(db)),
  });

export const repoList = (member: Member, ref: string) =>
  readSettings((store) => repoListWith(store, member, ref));

export const setRepos = (member: Member, ref: string, payload: RepositoryChange) =>
  Effect.flatMap(GithubIntegration, (integration) =>
    readSettings((store) => setRepositoriesWith(store, integration, member, ref, payload)),
  );

export const setProjectFleetCheckout = (
  member: Member,
  ref: string,
  payload: typeof SetRepos.Type,
) => readSettings((store) => setFleetCheckoutWith(store, member, ref, payload));

function visible(tokens: Token[]): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case "paragraph":
        case "heading":
        case "strong":
        case "em":
        case "blockquote":
          return visible(token.tokens ?? []);
        case "link":
          return token.raw.startsWith("[") ? visible(token.tokens ?? []) : "\0";
        case "text":
          return token.tokens ? visible(token.tokens) : token.text;
        case "list":
          return token.items
            .map((item: Token & { tokens: Token[] }) => visible(item.tokens))
            .join("\0");
        case "br":
          return "\n";
        default:
          return "\0";
      }
    })
    .join("");
}

export function extractLinks(pr: Pick<typeof PullObservation.Type, "title" | "body" | "head">) {
  const links = new Map<string, { kind: Link["kind"]; sources: Set<string> }>();
  const sources = [
    ["title", visible(marked.lexer(pr.title))],
    ["body", visible(marked.lexer(pr.body ?? ""))],
    ["branch", pr.head.ref],
  ] as const;
  for (const [source, value] of sources) {
    const regex =
      source === "branch"
        ? /(?<![A-Z0-9])([A-Z][A-Z0-9]{1,9})-(\d+)(?![A-Z0-9])/giu
        : /(?<![A-Z0-9_])([A-Z][A-Z0-9]{1,9})-(\d+)(?![A-Z0-9_])/giu;
    for (const match of value.matchAll(regex)) {
      const number = Number(match[2]);
      if (number < 1 || number > 2147483647) continue;
      const identifier = `${match[1]!.toUpperCase()}-${number}`;
      const link = links.get(identifier) ?? { kind: "mentions", sources: new Set<string>() };
      if (
        source !== "branch" &&
        /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?\s+$/iu.test(value.slice(0, match.index))
      ) {
        link.kind = "closes";
      }
      link.sources.add(source);
      links.set(identifier, link);
      if (links.size >= 200) return links;
    }
  }
  return links;
}

export function recordPullRequest(
  db: Db,
  event: typeof Webhook.Type,
  organisationId: string,
  polledAt?: number,
) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const repository = event.repository.full_name.toLowerCase();
      yield* lockIssues(tx, { organisationId });
      yield* observePullWith(
        postgresGithubEventStore(tx, organisationId),
        repository,
        event.pull_request,
        () => extractLinks(event.pull_request),
        polledAt,
      );
    }),
  );
}

export const DeploymentState = Schema.Literals([
  "error",
  "failure",
  "inactive",
  "in_progress",
  "queued",
  "pending",
  "success",
]);
const DeploymentWebhook = Schema.Struct({
  installation: Installation,
  repository: Schema.Struct({ full_name: Repo }),
  deployment: Schema.Struct({
    id: GitHubId,
    sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
    environment: Line(255),
  }),
  deployment_status: Schema.Struct({
    id: GitHubId,
    state: DeploymentState,
    created_at: Schema.DateTimeUtcFromString,
    environment: Schema.optional(Line(255)),
  }),
});
export const decodeDeployment = Schema.decodeUnknownOption(DeploymentWebhook);
const decodeDeploymentBody = Schema.decodeUnknownOption(Schema.fromJsonString(DeploymentWebhook));
const DeploymentStatus = Schema.Struct({
  repository: Repo,
  deploymentId: GitHubId,
  statusId: GitHubId,
  sha: Schema.String,
  environment: Line(255),
  state: DeploymentState,
  occurredAt: Timestamp,
});

export function recordDeployment(
  db: Db,
  event: typeof DeploymentWebhook.Type,
  organisationId: string,
) {
  return recordDeploymentWith(
    postgresDeploymentStore(db),
    organisationId,
    event.repository.full_name.toLowerCase(),
    event,
  );
}

export function recordPullRequestEvent(event: typeof Webhook.Type, organisationId: string) {
  return onBackend({
    postgres: (db) => recordPullRequest(db, event, organisationId),
    sqlite: (activity) =>
      sqlitePullRecorder(activity)(organisationId, {
        repository: event.repository.full_name,
        pull: event.pull_request,
      }),
  });
}

export function recordDeploymentEvent(
  event: typeof DeploymentWebhook.Type,
  organisationId: string,
) {
  return onBackend({
    postgres: (db) => recordDeployment(db, event, organisationId),
    sqlite: ({ db }) => recordDeploymentSqlite(db, event, organisationId),
  });
}

export const listPullRequests = (
  member: Member,
  reference: string,
  query: { includeInactive?: boolean; cursor?: string; limit?: number },
) => readSettings((store) => listPullRequestsWith(store, member, reference, query));

export const resolvePullRequests = (member: Member, references: readonly PullRequestReference[]) =>
  readSettings((store) => resolvePullRequestsWith(store, member, references));

function listDeploymentStatuses(
  member: Member,
  reference: string,
  query: { cursor?: string; limit?: number },
) {
  return readSettings((store) => listDeploymentStatusesWith(store, member, reference, query));
}

const pullQuery = { ...PageQuery, includeInactive: Schema.optional(Schema.Boolean) };
const params = { reference: Ref };

export const githubGroup = HttpApiGroup.make("github")
  .add(
    HttpApiEndpoint.get("pullRequests", "/issues/:reference/pull-requests", {
      params,
      query: pullQuery,
      success: pageOf(PullRequest),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("githubStatus", "/integrations/github/status", {
      success: Schema.Struct({
        configured: Schema.Boolean,
        lastPollStartedAt: Schema.NullOr(Timestamp),
        lastPollFinishedAt: Schema.NullOr(Timestamp),
        lastErrorCategory: NullableString,
        repositoryCount: Schema.Int,
        pullRequestCount: Schema.Int,
        lastPollErrorCount: Schema.Int,
        totalErrorCount: Schema.Int,
        stalledRepositories: Schema.Array(Schema.Unknown),
      }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("deploymentStatuses", "/projects/:reference/deployment-statuses", {
      params,
      query: PageQuery,
      success: pageOf(DeploymentStatus),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("repositories", "/projects/:reference/repositories", {
      params,
      success: RepoList,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("fleetCheckouts", "/fleet-checkouts", {
      success: Schema.Struct({ repositories: Schema.Array(Repo) }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("fleetRepositories", "/fleets/:reference/repositories", {
      params: { reference: FleetRef },
      query: PageQuery,
      success: pageOf(FleetRepository),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "The repositories a fleet works on, by fleet ID or slug, in name order. An initiative is the fleet's when the fleet is in its nearest nonempty set of fleet assignments, its own or an ancestor's. A repository counts when one of the fleet's unarchived initiatives lists it or one of their unarchived projects links it, and comes with those initiatives and projects. Archived initiatives and everything below them are left out. Available to the fleet's agents and organisation administrators.",
    ),
    HttpApiEndpoint.put("setFleetCheckout", "/projects/:reference/repositories/fleet-checkout", {
      params,
      payload: SetRepos,
      success: Schema.Struct({ version: Version }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("repositoryProjects", "/repositories/projects", {
      query: RepositoryQuery,
      success: pageOf(Project),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("addRepository", "/projects/:reference/repositories", {
      params,
      payload: SingleRepo,
      success: RepoList,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("removeRepository", "/projects/:reference/repositories", {
      params,
      payload: SingleRepo,
      success: RepoList,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setRepositories", "/projects/:reference/repositories", {
      params,
      payload: SetRepos,
      success: RepoList,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const githubEventGroup = HttpApiGroup.make("githubWebhook")
  .add(
    HttpApiEndpoint.post("githubWebhook", "/integrations/github/webhook", {
      success: HttpApiSchema.NoContent,
      error: [...endpointErrors, Unauthorised],
    }),
  )
  .prefix(versionedApi);

export const githubHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof githubGroup>,
) =>
  handlers
    .handle("pullRequests", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listPullRequests(member, params.reference, query),
        ),
      ),
    )
    .handle("githubStatus", () =>
      handleDb(Effect.flatMap(CurrentMember, (member) => githubStatus(member))),
    )
    .handle("deploymentStatuses", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listDeploymentStatuses(member, params.reference, query),
        ),
      ),
    )
    .handle("repositories", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => repoList(member, params.reference))),
    )
    .handle("fleetCheckouts", () => handleDb(Effect.flatMap(CurrentMember, listFleetCheckouts)))
    .handle("fleetRepositories", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          fleetRepositories(member, params.reference, query),
        ),
      ),
    )
    .handle("setFleetCheckout", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setProjectFleetCheckout(member, params.reference, payload),
        ),
      ),
    )
    .handle("repositoryProjects", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => repositoryProjects(member, query))),
    )
    .handle("addRepository", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setRepos(member, params.reference, { ...payload, mode: "add" }),
        ),
      ),
    )
    .handle("removeRepository", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setRepos(member, params.reference, { ...payload, mode: "remove" }),
        ),
      ),
    )
    .handle("setRepositories", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => setRepos(member, params.reference, payload)),
      ),
    );

/** One event waits for a lock at a time, so that waiting events cannot take every connection. */
const webhookSlot = Semaphore.makeUnsafe(1);

/**
 * Ends the turn of a save whose connection no longer answers. The limit of a statement cannot do
 * that, nor can an interruption of `BEGIN` or `COMMIT`, so the save is left behind.
 */
const withinTurn = Effect.fnUntraced(function* <A, E, R>(save: Effect.Effect<A, E, R>) {
  const saving = yield* Effect.forkDetach(save, { startImmediately: true });
  return yield* Fiber.join(saving).pipe(
    Effect.timeout("11 minutes"),
    Effect.ensuring(Effect.forkDetach(Fiber.interrupt(saving), { startImmediately: true })),
  );
});

/**
 * GitHub can disconnect while a write waits for a lock and does not redeliver automatically.
 * A failure is logged here: once GitHub has gone, nothing after the save runs.
 */
export const saveEvent = <A, E, R>(save: Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) =>
      withExtendedStatementTimeout(db, (tx) =>
        Effect.provideService(save, SelectedDatabase, { backend: "postgres", db: tx }),
      ),
    sqlite: () => save,
  }).pipe(withinTurn, webhookSlot.withPermit, handleDb, Effect.uninterruptible);

function saveWebhook({
  type,
  body,
  organisationId,
  installationId,
}: {
  type: string | undefined;
  body: string;
  organisationId: string;
  installationId: string | undefined;
}) {
  return Effect.gen(function* () {
    if (type === "pull_request") {
      const event = decode(body);
      if (Option.isNone(event))
        return yield* Effect.fail(problem(400, "Invalid pull request event."));
      if (installationId && String(event.value.installation?.id) !== installationId)
        return yield* Effect.fail(
          problem(403, "Webhook installation does not match this integration."),
        );
      yield* saveEvent(recordPullRequestEvent(event.value, organisationId));
    }
    if (type === "pull_request_review") {
      const event = decodeReview(body);
      if (Option.isNone(event))
        return yield* Effect.fail(problem(400, "Invalid pull request review."));
      if (installationId && String(event.value.installation?.id) !== installationId)
        return yield* Effect.fail(
          problem(403, "Webhook installation does not match this integration."),
        );
      const { repository, pull_request, review } = event.value;
      if (hasVerdict(review))
        yield* saveEvent(
          recordReview(
            organisationId,
            repository.full_name.toLowerCase(),
            pull_request.number,
            review,
          ),
        );
    }
    if (type === "deployment_status") {
      const event = decodeDeploymentBody(body);
      if (Option.isNone(event))
        return yield* Effect.fail(problem(400, "Invalid deployment status event."));
      if (installationId && String(event.value.installation?.id) !== installationId)
        return yield* Effect.fail(
          problem(403, "Webhook installation does not match this integration."),
        );
      yield* saveEvent(recordDeploymentEvent(event.value, organisationId));
    }
  });
}

export const githubEventHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof githubEventGroup>,
) =>
  handlers.handle("githubWebhook", ({ request }) =>
    Effect.gen(function* () {
      const integration = yield* GithubIntegration;
      const secret = Redacted.value(integration.secret);
      const { organisationId, installationId } = integration;
      if (!secret || !organisationId)
        return yield* Effect.fail(problem(404, "Webhook unavailable."));
      const signature = request.headers["x-hub-signature-256"];
      if (!signature || !/^sha256=[0-9a-f]{64}$/u.test(signature))
        return yield* Effect.fail(problem(401, "Webhook signature is required."));
      if (Number(request.headers["content-length"]) > 1_000_000)
        return yield* Effect.fail(problem(400, "Webhook body is too large."));
      const raw = yield* request.arrayBuffer.pipe(
        Effect.mapError(() => problem(400, "Webhook body is unavailable.")),
      );
      if (raw.byteLength > 1_000_000)
        return yield* Effect.fail(problem(400, "Webhook body is too large."));
      const bytes = Buffer.from(raw);
      const hmac = createHmac("sha256", secret).update(bytes).digest();
      if (!timingSafeEqual(Buffer.from(signature.slice(7), "hex"), hmac))
        return yield* Effect.fail(problem(401, "Webhook signature is invalid."));
      return {
        type: request.headers["x-github-event"],
        body: bytes.toString("utf8"),
        organisationId,
        installationId,
      };
    }).pipe(Effect.flatMap(saveWebhook)),
  );
