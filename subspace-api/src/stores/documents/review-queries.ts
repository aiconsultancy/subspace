import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { ReviewDraft, ReviewPolicy } from "../../core-documents/review";
import type { Member } from "../../identity";
import type { initiativeAuthorisation } from "../initiative-access/policy";
import { documentHome } from "./access";
import type { DocumentHome, DocumentRow, ProjectRow, Query } from "./contract";

type Policy = Omit<typeof ReviewPolicy.Type, "canManage">;
type Draft = typeof ReviewDraft.Type;
type Snapshot = {
  number: number;
  draft: Draft;
  homeKind: DocumentHome["kind"];
  homeId: string;
  policyVersion: number;
  restoredFromNumber: number | null;
};
type Text = Pick<Draft, "title" | "content"> & { restoredFromNumber?: number };
type Verdict = Pick<Draft, "feedback" | "passage" | "publishedRevisionNumber">;

export type ReviewEdits = {
  reviewPolicy: (home: DocumentHome) => Query<Policy>;
  setReviewPolicy: (home: DocumentHome, policy: Policy) => Query<void>;
  eligibleReviewers: (
    people: readonly Member[],
    home: DocumentHome,
    project?: ProjectRow,
  ) => Query<boolean>;
  latestReviewDraft: (id: string) => Query<Snapshot | { number: number; draft: null } | undefined>;
  supersedeMovedDrafts: (ids: readonly string[]) => Query<void>;
  insertReviewDraft: (
    document: DocumentRow,
    home: DocumentHome,
    policyVersion: number,
    number: number,
    text: Text,
  ) => Query<void>;
  submitReview: (id: string, number: number) => Query<void>;
  recordReview: (id: string, number: number, verdict: Verdict) => Query<void>;
};

export function reviewRequired(tx: Pick<ReviewEdits, "reviewPolicy">, document: DocumentRow) {
  const home = documentHome(document);
  return home
    ? Effect.map(tx.reviewPolicy(home), ({ mode }) => mode !== "off")
    : Effect.succeed(false);
}

export function reviewQueries(
  member: Member,
  access: ReturnType<typeof initiativeAuthorisation>,
  run: <A extends Record<string, unknown>>(
    statement: SQL,
  ) => Effect.Effect<A[], EffectDrizzleQueryError>,
): ReviewEdits {
  const { organisationId, id: actor } = member;
  const target = (id: string) => sql`organisation_id = ${organisationId} and document_id = ${id}`;
  return {
    reviewPolicy: (home) =>
      Effect.gen(function* () {
        const [row] = yield* run<{ mode: Policy["mode"]; version: number; reviewers: string }>(
          sql`select version, mode, reviewer_ids as reviewers from document_review_policies
          where organisation_id = ${organisationId} and home_kind = ${home.kind} and home_id = ${home.id}`,
        );
        return row
          ? {
              version: row.version,
              mode: row.mode,
              reviewerIds: JSON.parse(row.reviewers) as string[],
            }
          : { version: 0, mode: "off" as const, reviewerIds: [] };
      }),
    setReviewPolicy: (home, policy) =>
      Effect.asVoid(
        run(
          sql`insert into document_review_policies (organisation_id, home_kind, home_id, version, mode, reviewer_ids)
        values (${organisationId}, ${home.kind}, ${home.id}, ${policy.version}, ${policy.mode}, ${JSON.stringify(policy.reviewerIds)})
        on conflict (organisation_id, home_kind, home_id) do update set
          version = excluded.version, mode = excluded.mode, reviewer_ids = excluded.reviewer_ids`,
        ),
      ),
    eligibleReviewers: (people, home, project) =>
      Effect.gen(function* () {
        if ((yield* access.mode(member)) !== "scoped") return true;
        const { rows } = yield* access.load(member, undefined, "scoped");
        const allowed = yield* access.usersInScope(
          organisationId,
          rows,
          people,
          new Set(home.kind === "initiative" ? [home.id] : []),
          Boolean(project && !project.initiativeId),
          true,
          project ? [project] : [],
        );
        return allowed.size === people.length;
      }),
    latestReviewDraft: (id) =>
      Effect.gen(function* () {
        type Row = Omit<Snapshot, "draft"> &
          Omit<Draft, "passage" | "status"> & {
            passage: string | null;
            status: Draft["status"] | "superseded";
          };
        const [row] = yield* run<Row>(sql`select number, title, content, status, feedback, passage,
          author_id as "authorId", requester_id as "requesterId", reviewer_id as "reviewerId",
          base_version as "baseVersion", base_revision_number as "baseRevisionNumber",
          published_revision_number as "publishedRevisionNumber", restored_from_number as "restoredFromNumber",
          home_kind as "homeKind", home_id as "homeId", policy_version as "policyVersion"
        from document_review_drafts where ${target(id)} order by number desc limit 1`);
        if (!row) return undefined;
        const { homeKind, homeId, policyVersion, restoredFromNumber, passage, status, ...fields } =
          row;
        if (status === "superseded") return { number: row.number, draft: null };
        return {
          number: row.number,
          homeKind,
          homeId,
          policyVersion,
          restoredFromNumber,
          draft: {
            ...fields,
            status,
            passage: passage === null ? null : (JSON.parse(passage) as Draft["passage"]),
          },
        };
      }),
    // A round trip through another home must not reopen an old request.
    supersedeMovedDrafts: (ids) =>
      Effect.asVoid(
        run(sql`update document_review_drafts set status = 'superseded'
        where organisation_id = ${organisationId}
          and document_id in (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})
          and status in ('draft', 'in-review', 'changes-requested')`),
      ),
    insertReviewDraft: (document, home, policyVersion, number, text) =>
      Effect.gen(function* () {
        yield* run(sql`update document_review_drafts set status = 'superseded'
        where ${target(document.id)} and status = 'in-review'`);
        yield* run(sql`insert into document_review_drafts
          (organisation_id, document_id, number, home_kind, home_id, policy_version,
           base_version, base_revision_number, title, content, restored_from_number, author_id, status)
        values (${organisationId}, ${document.id}, ${number}, ${home.kind}, ${home.id}, ${policyVersion},
          ${document.version}, ${document.revisionNumber}, ${text.title}, ${text.content},
          ${text.restoredFromNumber ?? null}, ${actor}, 'draft')`);
      }),
    submitReview: (id, number) =>
      Effect.asVoid(
        run(
          sql`update document_review_drafts set status = 'in-review', requester_id = ${actor}
        where ${target(id)} and number = ${number} and status = 'draft'`,
        ),
      ),
    recordReview: (id, number, verdict) =>
      Effect.asVoid(
        run(
          sql`update document_review_drafts
        set status = ${verdict.publishedRevisionNumber ? "approved" : "changes-requested"},
          reviewer_id = ${actor}, feedback = ${verdict.feedback},
          passage = ${verdict.passage ? JSON.stringify(verdict.passage) : null},
          published_revision_number = ${verdict.publishedRevisionNumber}
        where ${target(id)} and number = ${number} and status = 'in-review'`,
        ),
      ),
  };
}
