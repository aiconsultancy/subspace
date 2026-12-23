import { Effect } from "effect";
import { sql } from "drizzle-orm";
import type { extractLinks, recordDeployment } from "../../github";
import type { GithubPullObservation } from "../github-poll/contract";
import { clearReadyForAgents } from "../issue-edits/policy";
import { datesForState, refreshTrackerStates } from "../tracker-refresh/policy";
import type {
  GithubDeploymentStore,
  GithubEventStore,
  ObservedIssue,
  PullFields,
  StoredPull,
} from "./contract";

type Links = ReturnType<typeof extractLinks>;
type DeploymentEvent = Parameters<typeof recordDeployment>[1];

/** A stored pull request stays as it is when the observation is older, or when a merge would be undone. */
export function isSuperseded(
  prior: Pick<StoredPull, "githubUpdatedAt" | "mergedAt"> | undefined,
  observed: { readonly githubUpdatedAt: Date; readonly mergedAt: Date | null },
) {
  return Boolean(
    prior &&
    (prior.githubUpdatedAt > observed.githubUpdatedAt || (prior.mergedAt && !observed.mergedAt)),
  );
}

// Keep writing this timestamp for older API replicas and rollback. Current
// channel reads use the stored PR state until an observed reopen.
// Receiving the same closure again says nothing about whether it is still
// closed. A newer event is evidence only as of its GitHub timestamp. An
// authoritative poll rechecks the state even when that timestamp is unchanged.
function verifiedClosure(prior: StoredPull | undefined, githubUpdatedAt: Date, polledAt?: number) {
  const previous = prior?.closureVerifiedAt ?? 0;
  if (polledAt !== undefined) {
    if (
      prior?.state === "open" &&
      prior.lastObservedAt.getTime() >= polledAt &&
      prior.githubUpdatedAt.getTime() === githubUpdatedAt.getTime()
    )
      return null;
    return Math.max(previous, polledAt);
  }
  if (prior && prior.githubUpdatedAt.getTime() === githubUpdatedAt.getTime())
    return prior.closureVerifiedAt;
  return Math.max(previous, Math.min(Date.now(), githubUpdatedAt.getTime()));
}

function completeIssue(
  store: GithubEventStore,
  issue: ObservedIssue,
  repository: string,
  number: number,
) {
  return Effect.gen(function* () {
    if (issue.type === "tracker") return "skippedTracker" as const;
    const project = yield* store.project(issue.projectId);
    if (issue.archivedAt || project?.archivedAt) return "skippedArchived" as const;
    const state = yield* store.stateType(issue.stateId);
    if (state && ["completed", "canceled", "duplicate"].includes(state))
      return "skippedTerminal" as const;
    const completed = yield* store.firstCompletedState(issue.projectId);
    if (!completed) return "skippedNoState" as const;
    const cleared = clearReadyForAgents(issue, true);
    yield* store.completeIssue(issue.id, {
      stateId: completed.id,
      ...datesForState("completed", issue),
      ...cleared.set,
      version: issue.version + 1,
    });
    yield* store.recordActivity(issue.id, "issue.changed", {
      fields: ["stateId", ...cleared.fields],
      pullRequest: { repository, number },
    });
    return "completed" as const;
  });
}

/**
 * Applies one pull request observation: its state, its links to mapped issues, completion of the
 * closing issues it merged, and the refresh of their trackers. Each backend supplies the store and
 * runs this inside its own write transaction.
 */
export function observePullWith(
  store: GithubEventStore,
  repository: string,
  pull: GithubPullObservation,
  readLinks: () => Links,
  polledAt?: number,
) {
  return Effect.gen(function* () {
    const mapped = yield* store.mappedProjects(repository);
    if (!mapped.length) return;
    const prior = yield* store.storedPull(repository, pull.number);
    const githubUpdatedAt = new Date(pull.updated_at.epochMilliseconds);
    const mergedAt = pull.merged_at ? new Date(pull.merged_at.epochMilliseconds) : null;
    if (isSuperseded(prior, { githubUpdatedAt, mergedAt })) return;
    // At equal GitHub timestamps a delayed open delivery cannot prove a
    // reopen. Accept that transition only from a poll started after closure.
    if (
      prior?.state === "closed" &&
      pull.state === "open" &&
      !mergedAt &&
      prior.githubUpdatedAt.getTime() === githubUpdatedAt.getTime() &&
      (polledAt === undefined || prior.lastObservedAt.getTime() >= polledAt)
    )
      return;
    const fields: PullFields = {
      title: pull.title,
      authorLogin: pull.user?.login ?? null,
      state: mergedAt ? "merged" : pull.state,
      isDraft: pull.draft,
      headBranch: pull.head.ref,
      // Webhook delivery order cannot distinguish two heads within one
      // GitHub timestamp. Require a later event or a direct poll to verify.
      headSha:
        (polledAt === undefined || (prior && prior.lastObservedAt.getTime() >= polledAt)) &&
        prior?.githubUpdatedAt.getTime() === githubUpdatedAt.getTime() &&
        prior.headSha !== pull.head.sha
          ? null
          : (pull.head.sha ?? null),
      baseBranch: pull.base.ref,
      mergedAt,
      closedAt: pull.closed_at ? new Date(pull.closed_at.epochMilliseconds) : null,
      githubUpdatedAt,
      closureVerifiedAt:
        pull.state === "closed" && !mergedAt
          ? verifiedClosure(prior, githubUpdatedAt, polledAt)
          : null,
      lastObservedAt: new Date(),
    };
    const pr = yield* store.upsertPull(repository, pull.number, fields);
    if (!pr) return;
    const previous = yield* store.pullLinks(pr.id);
    const byIssue = new Map(previous.map((link) => [link.issueId, link]));
    const wanted = readLinks();
    const mappedAt = new Map(mapped.map((row) => [row.projectId, row.createdAt]));
    const projectIds = [...mappedAt.keys()];
    const identifiers = [...wanted.keys()];
    const targets =
      projectIds.length && identifiers.length ? yield* store.targets(projectIds, identifiers) : [];
    const parents: (string | null)[] = [];
    for (const [id, matches] of Map.groupBy(targets, ({ issue }) => issue.id)) {
      const issue = matches[0]!.issue;
      const links = [
        issue.identifier,
        ...matches.flatMap(({ alias }) => (alias ? [alias] : [])),
      ].flatMap((identifier) => wanted.get(identifier) ?? []);
      const kind = links.some((link) => link.kind === "closes")
        ? ("closes" as const)
        : ("mentions" as const);
      const sources = [...new Set(links.flatMap((link) => [...link.sources]))].sort();
      const old = byIssue.get(id);
      const eligible = mergedAt && !prior?.mergedAt && mergedAt >= mappedAt.get(issue.projectId)!;
      const completion =
        eligible && kind === "closes" && (!old || old.completion === "none")
          ? yield* completeIssue(store, issue, repository, pull.number)
          : (old?.completion ?? "none");
      if (completion === "completed" && old?.completion !== "completed")
        parents.push(issue.parentId);
      yield* store.upsertLink(id, pr.id, { kind, sources, active: true, completion });
      if (
        !old ||
        !old.active ||
        old.kind !== kind ||
        old.sources.join() !== sources.join() ||
        prior?.state !== pr.state ||
        prior?.title !== pr.title ||
        prior?.isDraft !== pr.isDraft
      ) {
        yield* store.recordActivity(id, old ? "pull-request.updated" : "pull-request.linked", {
          repository,
          number: pull.number,
          state: pr.state,
          completion,
        });
      }
      byIssue.delete(id);
    }
    const unlinkable = new Set(
      byIssue.size
        ? (yield* store.unlinkableIssues(projectIds, [...byIssue.keys()])).map(({ id }) => id)
        : [],
    );
    for (const old of byIssue.values()) {
      if (!old.active || !unlinkable.has(old.issueId)) continue;
      yield* store.deactivateLink(old.issueId, pr.id);
      yield* store.recordActivity(old.issueId, "pull-request.unlinked", {
        repository,
        number: pull.number,
      });
    }
    yield* refreshTrackerStates(store.trackers, parents);
  });
}

/** Records a deployment status for a mapped repository. A repeated status is ignored. */
export function recordDeploymentWith(
  store: GithubDeploymentStore,
  organisationId: string,
  repository: string,
  event: DeploymentEvent,
) {
  return Effect.gen(function* () {
    const mapped = yield* store.hasMapping(sql`select exists (
      select 1 from project_repositories
      where organisation_id = ${organisationId} and repository = ${repository}
    ) as mapped`);
    if (!mapped) return;
    const status = event.deployment_status;
    yield* store.insertDeployment(sql`insert into github_deployment_statuses
      (organisation_id, repository, deployment_id, status_id, environment, sha, state, occurred_at)
      values (${organisationId}, ${repository}, ${event.deployment.id}, ${status.id},
        ${status.environment ?? event.deployment.environment}, ${event.deployment.sha},
        ${status.state}, ${store.timestamp(new Date(status.created_at.epochMilliseconds))})
      on conflict do nothing`);
  });
}
