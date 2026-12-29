import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { DocumentSource } from "../../core-documents/transfer";
import type { Member } from "../../identity";
import type { DocumentHome, Query } from "./contract";

type Receipt = {
  documentId: string;
  sequence: number;
  digest: string;
  revisionNumber: number | null;
  draftNumber: number | null;
};
export type ImportReceipt = Receipt & { revision: string; base: number };
type Link = { id: string; path: string };

export type TransferReads = {
  readonly publishedSource: (
    id: string,
    revisionNumber: number,
  ) => Query<DocumentSource | undefined>;
  /** Only resolve links within an authorised home. Moved documents no longer belong to that set. */
  readonly sourceLinks: (
    home: DocumentHome,
    system: string,
    match: { paths: string[] } | { ids: string[] },
  ) => Query<Link[]>;
};
export type TransferEdits = {
  readonly importedSource: (
    home: DocumentHome,
    source: DocumentSource,
  ) => Query<ImportReceipt | undefined>;
  readonly recordSource: (
    home: DocumentHome,
    source: DocumentSource,
    receipt: Receipt,
  ) => Query<void>;
  readonly sourceType: (name: string) => Query<string | undefined>;
};

export function transferQueries(
  { organisationId }: Member,
  run: <A extends Record<string, unknown>>(
    statement: SQL,
  ) => Effect.Effect<A[], EffectDrizzleQueryError>,
): TransferReads & TransferEdits {
  const within = (home: DocumentHome, system: string) => sql`s.organisation_id = ${organisationId}
    and s.home_kind = ${home.kind} and s.home_id = ${home.id} and s.source_system = ${system}`;
  // Approval publishes the exact draft. Don't attribute superseded drafts to later revisions.
  const receipts = sql`document_sources s left join document_review_drafts d
    on d.organisation_id = s.organisation_id and d.document_id = s.document_id
      and d.number = s.draft_number`;
  const published = sql`coalesce(s.revision_number, d.published_revision_number)`;
  return {
    publishedSource: (id, number) =>
      Effect.map(
        run<DocumentSource>(sql`select s.source_system as system, s.source_path as path,
          s.source_revision as revision from ${receipts}
        where s.organisation_id = ${organisationId} and s.document_id = ${id}
          and ${published} = ${number}
        order by s.sequence desc limit 1`),
        ([row]) => row,
      ),
    sourceLinks: (home, system, match) => {
      const byId = "ids" in match;
      const keys = byId ? match.ids : match.paths;
      if (!keys.length) return Effect.succeed([]);
      const column = byId ? sql`s.document_id` : sql`s.source_path`;
      // Export follows an existing UUID even when the pages have moved together.
      // Import matches a path only inside the original destination.
      const scope = byId
        ? sql`s.organisation_id = ${organisationId} and s.source_system = ${system}`
        : within(home, system);
      const current = home.kind === "project" ? sql`p.home_project_id` : sql`p.home_initiative_id`;
      return run<Link>(sql`select distinct s.document_id as id, s.source_path as path
        from document_sources s join project_documents p
          on p.organisation_id = s.organisation_id and p.id = s.document_id
        where ${scope} and ${current} = ${home.id} and ${column} in (${sql.join(
          keys.map((key) => sql`${key}`),
          sql`, `,
        )})`);
    },
    // An old retry must never revert a newer import. For a new revision, take the latest sequence.
    importedSource: (home, source) =>
      Effect.map(
        run<ImportReceipt>(sql`select s.document_id as "documentId",
        s.source_revision as revision, s.digest, s.sequence, ${published} as "revisionNumber",
        coalesce(${published}, d.base_revision_number) as base,
        s.draft_number as "draftNumber" from ${receipts}
        where ${within(home, source.system)} and s.source_path = ${source.path}
        order by case when s.source_revision = ${source.revision} then 0 else 1 end,
          s.sequence desc limit 1`),
        ([row]) => row,
      ),
    recordSource: (home, source, receipt) =>
      Effect.asVoid(
        run(sql`insert into document_sources
        (organisation_id, home_kind, home_id, source_system, source_path, source_revision,
         document_id, sequence, revision_number, draft_number, digest)
        values (${organisationId}, ${home.kind}, ${home.id}, ${source.system}, ${source.path},
          ${source.revision}, ${receipt.documentId}, ${receipt.sequence}, ${receipt.revisionNumber},
          ${receipt.draftNumber}, ${receipt.digest})`),
      ),
    sourceType: (name) =>
      Effect.map(
        run<{ id: string }>(sql`select id from project_document_types
        where organisation_id = ${organisationId} and name = ${name}`),
        ([row]) => row?.id,
      ),
  };
}
