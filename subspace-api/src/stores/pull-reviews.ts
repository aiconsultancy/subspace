import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { onBackend } from "../db/selected";
import { postgresRows, sqliteRows } from "./fleet-reads/queries";

export const GitSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));

/** How long an approval counts after GitHub last confirmed it. */
export const approvalLifetimeMs = 180_000;

export const PullReview = Schema.NullOr(Schema.Literals(["approved", "changesRequested"]));
export type PullReview = typeof PullReview.Type;

/**
 * Correlates with an outer query on an unaliased `github_pull_requests`.
 * Storage retains one verdict per reviewer and head. Compare those heads for the latest verdict.
 */
export const pullReview = sql<PullReview>`(
    select case max(case
      when r.verdict = 'changes_requested' then 2
      when r.verdict = 'approved' and r.head_sha = github_pull_requests.head_sha then 1
      else 0 end)
      when 2 then 'changesRequested' when 1 then 'approved' end
    from github_pull_reviews r
    where r.organisation_id = github_pull_requests.organisation_id
      and r.repository = github_pull_requests.repository and r.number = github_pull_requests.number
      and not exists (
        select 1 from github_pull_reviews newer
        where newer.organisation_id = r.organisation_id and newer.repository = r.repository
          and newer.number = r.number and newer.login = r.login
          and (newer.submitted_at, newer.review_id) > (r.submitted_at, r.review_id)
      )
  )`;

// Every private request that officers saved, with the binding to its pull request.
const savedRequests = (postgres: boolean) => sql`
    select s.fleet_id, ${postgres ? sql`entry->>'issueId'` : sql`entry.value->>'issueId'`} as issue_id,
           lower(${postgres ? sql`entry->>'reference'` : sql`entry.value->>'reference'`}) as ref,
           ${postgres ? sql`entry->>'reviewerLogin'` : sql`entry.value->>'reviewerLogin'`} as reviewer
    from channel_requests s,${postgres ? sql`jsonb_array_elements(coalesce(s.requests::jsonb->'actions',s.requests::jsonb)) entry` : sql`json_each(coalesce(json_extract(s.requests,'$.actions'),s.requests)) entry`}`;

// A verdict decides whether a request still waits for its reviewer. Tell the
// fleets that hold one, as an officer's renewal does not announce it.
function announceVerdict(org: string, repository: string, number: number) {
  const fleets = (postgres: boolean) => sql`
    with requests as (${savedRequests(postgres)} where s.organisation_id=${org})
    select distinct fleet_id as "fleetId" from requests
    where ref=${`${repository}#${number}`} and reviewer is not null`;
  type Holder = { fleetId: string };
  const notice = (holder: Holder) => JSON.stringify({ organisationId: org, ...holder });
  return onBackend({
    postgres: (db) =>
      Effect.gen(function* () {
        for (const holder of yield* postgresRows(db)<Holder>(fleets(true)))
          yield* db.execute(sql`select pg_notify('subspace_issues', ${notice(holder)})`);
      }),
    sqlite: ({ db, publishAfterCommit }) =>
      Effect.gen(function* () {
        for (const holder of yield* sqliteRows(db)<Holder>(fleets(false)))
          yield* publishAfterCommit(notice(holder));
      }),
  });
}

// A comment does not supersede a verdict. A dismissal wins ties even when
// the webhook delivery is replayed. Keep evidence scoped to the exact head.
export function recordReview(
  org: string,
  repository: string,
  number: number,
  review: {
    id: number;
    commit_id: string;
    user: { login: string };
    state: string;
    submitted_at: { epochMilliseconds: number };
  },
  polledAt?: number,
) {
  const state = review.state.toLowerCase();
  if (!["approved", "changes_requested", "dismissed"].includes(state)) return Effect.void;
  const at = new Date(review.submitted_at.epochMilliseconds).toISOString();
  const id = String(review.id).padStart(20, "0");
  const observed = polledAt ?? Math.min(Date.now(), review.submitted_at.epochMilliseconds);
  const statement = sql`insert into github_pull_reviews
   (organisation_id,repository,number,login,head_sha,verdict,submitted_at,review_id,observed_at)
   values (${org},${repository},${number},${review.user.login.toLowerCase()},${review.commit_id},${state},${at},${id},${observed})
   on conflict(organisation_id,repository,number,login,head_sha) do update set
    observed_at=excluded.observed_at,verdict=excluded.verdict, submitted_at=excluded.submitted_at, review_id=excluded.review_id
   where (excluded.submitted_at,excluded.review_id) > (github_pull_reviews.submitted_at,github_pull_reviews.review_id)
     or (excluded.review_id=github_pull_reviews.review_id and excluded.verdict='dismissed')
     or (${polledAt !== undefined ? 1 : 0}=1 and excluded.review_id=github_pull_reviews.review_id and excluded.verdict=github_pull_reviews.verdict and excluded.observed_at>github_pull_reviews.observed_at)
   returning review_id`;
  const stored = sql`select verdict, observed_at as "observedAt" from github_pull_reviews
    where organisation_id=${org} and repository=${repository} and number=${number}
      and login=${review.user.login.toLowerCase()} and head_sha=${review.commit_id}`;
  type Stored = { verdict: string; observedAt: number | string };
  return Effect.gen(function* () {
    const [before] = yield* onBackend({
      postgres: (db) => postgresRows(db)<Stored>(stored),
      sqlite: ({ db }) => sqliteRows(db)<Stored>(stored),
    });
    const written = yield* onBackend({
      postgres: (db) => postgresRows(db)(statement),
      sqlite: ({ db }) => sqliteRows(db)(statement),
    });
    // Polling repeats a verdict to keep it fresh. That is news only once it had expired.
    const repeated =
      before?.verdict === state && Number(before.observedAt) > Date.now() - approvalLifetimeMs;
    if (written.length && !repeated) yield* announceVerdict(org, repository, number);
  });
}

// Only poll a PR when a saved request still has its original active binding.
// One lookup per PR covers requests from every ship and the fleet channel.
export function watchedPulls(org: string, repository: string) {
  const query = (postgres: boolean) => sql`
  with requests as (${savedRequests(postgres)} where s.organisation_id=${org})
  select p.number, max(case when r.reviewer is not null then 1 else 0 end) as reviews
  from github_pull_requests p join issue_pull_request_links l on l.organisation_id=p.organisation_id and l.pull_request_id=p.id and l.active
  join issues i on i.organisation_id=p.organisation_id and i.id=l.issue_id and i.archived_at is null
  join project_repositories m on m.organisation_id=p.organisation_id and m.project_id=i.project_id and m.repository=p.repository
  join requests r on r.issue_id=cast(i.id as text) and r.ref=p.repository||'#'||p.number
  where p.organisation_id=${org} and p.repository=${repository} and p.state<>'merged'
  group by p.number`;
  type Target = { number: number; reviews: number };
  return onBackend({
    postgres: (db) => postgresRows(db)<Target>(query(true)),
    sqlite: ({ db }) => sqliteRows(db)<Target>(query(false)),
  });
}

// A complete page set that no longer contains an approval cannot extend its
// validity. Never undo evidence received after this poll began.
export function expireMissingReviews(
  org: string,
  repository: string,
  number: number,
  head: string,
  started: number,
) {
  const query = sql`update github_pull_reviews set observed_at=0
 where organisation_id=${org} and repository=${repository} and number=${number}
 and head_sha=${head} and verdict='approved' and observed_at<${started} and observed_at>0 returning review_id`;
  return onBackend({
    postgres: (db) => postgresRows(db)(query),
    sqlite: ({ db }) => sqliteRows(db)(query),
  }).pipe(
    Effect.flatMap((expired) =>
      expired.length ? announceVerdict(org, repository, number) : Effect.void,
    ),
  );
}
