import { Effect } from "effect";
import type { DeploymentState, GithubIntegration, RepositoryChange } from "../../github";
import { isAdministrator, type Member } from "../../identity";
import { byKey, cursorAfter, cursorAnchor, decodeDescendingTimestamp, page } from "../../paging";
import { problem } from "../../problems";
import { type PullRequestReference, repositoryItems } from "../../project-repositories";
import { projectDto } from "../../projects";
import { dateTime, dateTimeOrNull } from "../../validation";
import {
  type InitiativeCaller,
  requireProjectContributor,
  visibleProject,
  waitingForInitiative,
} from "../initiative-access/policy";
import type { ProjectLookup } from "../project-lookup/lookup";
import type {
  DeploymentStatusRow,
  GithubEdits,
  GithubReadReads,
  GithubReadStore,
  LinkedPullRequest,
  ProjectRow,
  PullRequestLinkRow,
  PullRequestRow,
  RepositoryMapping,
  RepositoryProjectReference,
} from "./contract";

type Integration = (typeof GithubIntegration)["Service"];

const fullUrl = (repository: string) => `https://github.com/${repository}`;

function requireRepositoryManager(
  integration: Integration,
  member: Pick<Member, "id" | "organisationId" | "role">,
  project: ProjectRow,
) {
  if (integration.organisationId) {
    return member.organisationId === integration.organisationId && member.role === "admin"
      ? Effect.void
      : Effect.fail(
          problem(
            403,
            "Repository configuration requires an administrator of the GitHub integration organisation.",
          ),
        );
  }
  return member.role === "admin" || member.id === project.leadId
    ? Effect.void
    : Effect.fail(
        problem(
          403,
          "Repository configuration requires the project lead or an organisation admin.",
        ),
      );
}

function requireEditableRepositoryProject(project: ProjectRow, version?: number) {
  if (project.archivedAt) {
    return Effect.fail(problem(409, "Unarchive the project before managing repositories."));
  }
  if (version !== undefined && project.version !== version) {
    return Effect.fail(problem(409, "The project version is stale.", project.version));
  }
  return Effect.void;
}

/** The project a reference names, when the caller's scope shows it; a missing project and a hidden one look alike. */
function readVisibleProject(
  reads: Pick<GithubReadReads, "scope" | "project">,
  member: InitiativeCaller,
  reference: string,
) {
  return Effect.gen(function* () {
    const policy = yield* reads.scope(member);
    const row = yield* reads.project(member.organisationId, reference);
    if (!row || !visibleProject(policy, row.project))
      return yield* Effect.fail(problem(404, "Project not found."));
    return row;
  });
}

function repositoryList(
  project: string,
  version: number,
  repositories: readonly RepositoryMapping[],
) {
  return {
    project,
    version,
    supportsFleetCheckout: true as const,
    items: repositoryItems(repositories),
  };
}

function currentRepositories(reads: GithubReadReads, member: InitiativeCaller, reference: string) {
  return Effect.gen(function* () {
    const { project } = yield* readVisibleProject(reads, member, reference);
    const repositories = yield* reads.repositories(member.organisationId, project.id);
    return repositoryList(project.key, project.version, repositories);
  });
}

/**
 * A project change needs Contributor access to the project's initiative, unless the caller is an
 * administrator in a project with no initiative. Organisation mode asks nothing of the caller.
 */
function requireProjectWrite(store: GithubEdits, member: InitiativeCaller, project: ProjectRow) {
  return Effect.gen(function* () {
    if ((yield* store.mode(member)) !== "scoped") return member;
    const actor = yield* store.currentScopedActor(member);
    if (project.initiativeId || !isAdministrator(actor))
      yield* requireProjectContributor(yield* store.loadScoped(actor), project);
    return actor;
  });
}

export function repoListWith(store: GithubReadStore, member: InitiativeCaller, reference: string) {
  return store.reads((reads) => currentRepositories(reads, member, reference));
}

export function setRepositoriesWith(
  store: GithubReadStore,
  integration: Integration,
  member: InitiativeCaller,
  reference: string,
  payload: RepositoryChange,
) {
  return Effect.gen(function* () {
    const { project: target } = yield* store.reads((reads) =>
      readVisibleProject(reads, member, reference),
    );
    yield* requireRepositoryManager(integration, member, target);
    yield* requireEditableRepositoryProject(target, payload.version);
    const requested =
      "repositories" in payload
        ? payload.repositories
        : payload.mode === "add"
          ? [payload.repository]
          : [];
    const candidates = [...new Set(requested.map((name) => name.toLowerCase()))];
    const client = integration.client;
    if (client && candidates.length) {
      const installed = yield* Effect.tryPromise((signal) =>
        client.installedRepositories(candidates, signal),
      ).pipe(Effect.mapError(() => problem(503, "The GitHub App repository list is unavailable.")));
      if (!installed)
        return yield* Effect.fail(
          problem(403, "The GitHub App installation cannot access every requested repository."),
        );
    }
    return yield* store.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.lockIssues(member.organisationId);
        const { project: visible } = yield* readVisibleProject(tx, member, target.id);
        const actor = yield* requireProjectWrite(tx, member, visible);
        yield* requireRepositoryManager(integration, actor, visible);
        yield* requireEditableRepositoryProject(visible, payload.version);
        const current = yield* currentRepositories(tx, member, visible.id);
        const existing = current.items.map(({ repository }) => repository);
        const names =
          "repositories" in payload
            ? payload.repositories
            : payload.mode === "add"
              ? [...existing, payload.repository]
              : existing.filter((name) => name !== payload.repository.toLowerCase());
        const repositories = [...new Set(names.map((name) => name.toLowerCase()))].sort();
        if (repositories.length > 50)
          return yield* Effect.fail(problem(400, "A project can map at most 50 repositories."));
        if (repositories.join() === existing.join()) return current;
        const version = yield* tx.bumpProject(member.organisationId, visible.id, visible.version);
        if (version === undefined)
          return yield* Effect.fail(problem(409, "The project version is stale."));
        yield* tx.removeRepositoriesExcept(member.organisationId, visible.id, repositories);
        if (repositories.length)
          yield* tx.addRepositories(member.organisationId, visible.id, repositories);
        return repositoryList(
          visible.key,
          version,
          yield* tx.repositories(member.organisationId, visible.id),
        );
      }),
    );
  });
}

export function setFleetCheckoutWith(
  store: GithubReadStore,
  member: InitiativeCaller,
  reference: string,
  payload: { repositories: ReadonlyArray<string>; version: number },
) {
  const forbidden = problem(403, "Fleet checkout configuration requires an administrator.");
  if (!isAdministrator(member)) return Effect.fail(forbidden);
  return store.transaction((tx) =>
    Effect.gen(function* () {
      const { organisationId } = member;
      yield* tx.lockIssues(organisationId);
      const { project } = yield* readVisibleProject(tx, member, reference);
      if (!isAdministrator(yield* requireProjectWrite(tx, member, project)))
        return yield* Effect.fail(forbidden);
      yield* requireEditableRepositoryProject(project, payload.version);

      const mappings = yield* tx.repositories(organisationId, project.id);
      const enabled = new Set(payload.repositories.map((repo) => repo.toLowerCase()));
      if ([...enabled].some((repo) => repo.endsWith("/.") || repo.endsWith("/..")))
        return yield* Effect.fail(problem(400, "Invalid repository name for fleet checkout."));
      const linked = new Set(mappings.map(({ repository }) => repository));
      if ([...enabled].some((repo) => !linked.has(repo)))
        return yield* Effect.fail(problem(404, "Repository is not linked to this project."));
      const changed = mappings.filter(
        (row) => row.fleetCheckoutEnabled !== enabled.has(row.repository),
      );
      if (!changed.length) return { version: project.version };

      const version = yield* tx.bumpProject(organisationId, project.id, project.version);
      if (version === undefined)
        return yield* Effect.fail(problem(409, "The project version is stale."));
      for (const activate of [true, false]) {
        const names = changed
          .filter((row) => enabled.has(row.repository) === activate)
          .map(({ repository }) => repository);
        if (names.length) yield* tx.setCheckoutEnabled(organisationId, project.id, names, activate);
      }
      return { version };
    }),
  );
}

function pullDetails(row: PullRequestRow) {
  return {
    repository: row.repository,
    number: row.number,
    url: `${fullUrl(row.repository)}/pull/${row.number}`,
    title: row.title,
    authorLogin: row.authorLogin,
    state: row.state,
    isDraft: row.isDraft,
    headBranch: row.headBranch,
    baseBranch: row.baseBranch,
    githubUpdatedAt: dateTime(row.githubUpdatedAt),
    lastObservedAt: dateTime(row.lastObservedAt),
  };
}

function prDto(row: PullRequestRow, link: PullRequestLinkRow) {
  const [owner, name] = row.repository.split("/");
  return {
    ...pullDetails(row),
    id: row.id,
    repository: {
      owner: owner!,
      name: name!,
      fullName: row.repository,
      url: fullUrl(row.repository),
    },
    referenceKind: link.kind,
    referenceSources: link.sources,
    referenceActive: link.active,
    completion: link.completion,
    mergedAt: dateTimeOrNull(row.mergedAt),
    closedAt: dateTimeOrNull(row.closedAt),
  };
}

export function resolvePullRequestsWith(
  store: GithubReadStore,
  member: InitiativeCaller,
  references: readonly PullRequestReference[],
) {
  const valid = references.filter(({ number }) => number <= 2_147_483_647);
  if (!valid.length) return Effect.succeed([]);
  return store.reads((reads) =>
    Effect.gen(function* () {
      const policy = yield* reads.scope(member);
      const rows = yield* reads.pullsByReference(member.organisationId, policy, valid);
      return rows.map(({ pr, review }) => ({ ...pullDetails(pr), review }));
    }),
  );
}

export function listPullRequestsWith(
  store: GithubReadStore,
  member: InitiativeCaller,
  reference: string,
  query: { includeInactive?: boolean; cursor?: string; limit?: number },
) {
  return store.reads((reads) =>
    Effect.gen(function* () {
      const org = member.organisationId;
      const policy = yield* reads.scope(member);
      const issue = yield* reads.issue(member, policy, reference);
      if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
      const includeInactive = Boolean(query.includeInactive);
      const rows = yield* reads.pullRequests(org, issue, includeInactive, policy !== null);
      const key = ({ pr }: LinkedPullRequest) =>
        `${String(Number.MAX_SAFE_INTEGER - pr.githubUpdatedAt.valueOf()).padStart(16, "0")}:${pr.id}`;
      const result = yield* page(
        [...rows].sort(byKey(key)),
        { org, prIssue: issue.id, includeInactive },
        key,
        query.limit ?? 20,
        query.cursor,
      );
      return { ...result, items: result.items.map(({ pr, link }) => prDto(pr, link)) };
    }),
  );
}

const DEPLOYMENT_CURSOR_PATTERN =
  /^(\d{16}):([A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}):([1-9]\d{0,15}):([1-9]\d{0,15})$/u;

function isSafeGitHubId(value: string) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 1;
}

function readDeploymentStatusCursor(scope: object, cursor?: string) {
  return Effect.flatMap(cursorAnchor(scope, cursor), (anchor) => {
    if (anchor === undefined) return Effect.succeed(undefined);
    const [, time, repository, deploymentId, statusId] =
      DEPLOYMENT_CURSOR_PATTERN.exec(anchor) ?? [];
    if (
      time &&
      repository &&
      deploymentId &&
      statusId &&
      isSafeGitHubId(deploymentId) &&
      isSafeGitHubId(statusId)
    ) {
      const occurredAt = decodeDescendingTimestamp(time);
      if (occurredAt) return Effect.succeed({ occurredAt, repository, deploymentId, statusId });
    }
    return Effect.fail(problem(400, "The cursor is invalid for these filters."));
  });
}

export function listDeploymentStatusesWith(
  store: GithubReadStore,
  member: InitiativeCaller,
  reference: string,
  query: { cursor?: string; limit?: number },
) {
  return store.reads((reads) =>
    Effect.gen(function* () {
      const { project } = yield* readVisibleProject(reads, member, reference);
      const scope = { org: member.organisationId, deployments: project.id };
      const after = yield* readDeploymentStatusCursor(scope, query.cursor);
      const limit = query.limit ?? 50;
      const rows = yield* reads.deploymentStatuses(member.organisationId, project.id, {
        after,
        limit: limit + 1,
      });
      const key = (status: DeploymentStatusRow) =>
        `${String(Number.MAX_SAFE_INTEGER - status.occurredAt.valueOf()).padStart(16, "0")}:${status.repository}:${status.deploymentId}:${status.statusId}`;
      const pageRows = rows.slice(0, limit);
      const last = pageRows.at(-1);
      const nextCursor =
        last !== undefined && rows.length > limit ? cursorAfter(scope, key(last)) : null;
      return {
        nextCursor,
        items: pageRows.map((status) => ({
          ...status,
          state: status.state as typeof DeploymentState.Type,
          occurredAt: dateTime(status.occurredAt),
        })),
      };
    }),
  );
}

export function repositoryProjectsWith(
  store: GithubReadStore,
  member: InitiativeCaller,
  input: { repository: string; includeArchived?: boolean; cursor?: string; limit?: number },
) {
  return store.reads((reads) =>
    Effect.gen(function* () {
      const org = member.organisationId;
      const repo = input.repository.toLowerCase();
      const includeArchived = Boolean(input.includeArchived);
      const policy = yield* reads.scope(member);
      if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
      const records = yield* reads.repositoryProjects(org, repo, includeArchived, policy);
      const key = ({ project }: ProjectLookup) => project.key;
      const result = yield* page(
        [...records].sort(byKey(key)),
        { org, repo, includeArchived },
        key,
        input.limit,
        input.cursor,
      );
      return {
        ...result,
        items: result.items.map(({ project, lead }) => projectDto(project, lead, policy, member)),
      };
    }),
  );
}

/** Active projects linked to the requested repositories, in request order then project-key order. */
export function repositoryProjectReferencesWith(
  store: Pick<GithubReadStore, "reads">,
  organisationId: string,
  repositories: readonly string[],
) {
  const requested = [...new Set(repositories.map((repository) => repository.toLowerCase()))];
  if (!requested.length) return Effect.succeed<RepositoryProjectReference[]>([]);
  return store.reads((reads) =>
    Effect.map(reads.repositoryProjectReferences(organisationId, requested), (references) => {
      const grouped = Map.groupBy(
        references.sort(byKey((project) => project.key)),
        (row) => row.repository,
      );
      return requested.flatMap((repository) => grouped.get(repository) ?? []);
    }),
  );
}
