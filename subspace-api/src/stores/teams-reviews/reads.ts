import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import { marked } from "marked";
import { approveDesign, requestDesignChanges } from "../../decision-constants";
import { imageTypes, maxImageBytes, validContent } from "../../file-validation";
import { issueImageId } from "../../issue-media";
import { problem } from "../../problems";
import { Storage, storageOperation, uploadObjectKey } from "../../storage";
import { Uuid } from "../../validation";
import { postgresRows, sqliteRows } from "../fleet-reads/queries";
import type { SqliteIssueTransaction } from "../issue-activity/sqlite";

const pageSize = 4;
const maximumOffset = 10_000;
const maxScreenshots = 4;
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const Review = Schema.Struct({
  projectId: Uuid,
  decisionId: Uuid,
  decisionVersion: positive,
  identifier: Schema.String.check(Schema.isPattern(/^D-[0-9]{5,19}-[A-Z][A-Z0-9]{1,4}$/u)),
  issue: reference,
  documentId: Uuid,
  document: reference,
  designRevision: positive,
});
export const ReviewList = Schema.Struct({
  items: Schema.Array(Review).check(Schema.isMaxLength(pageSize)),
  nextOffset: Schema.NullOr(positive.check(Schema.isLessThanOrEqualTo(maximumOffset))),
});
const Screenshot = Schema.Struct({
  mime: Schema.Literals(imageTypes),
  base64: Schema.String.check(
    Schema.isMinCodePoints(4),
    Schema.isPattern(/^[A-Za-z0-9+/]{2,}={0,2}$/u),
    Schema.isMaxLength(Math.ceil(maxImageBytes / 3) * 4),
  ),
});
export const ReviewEvidence = Schema.Struct({
  screenshots: Schema.Array(Screenshot).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxScreenshots),
  ),
});

type Target = { organisationId: string; projectId: string };
type Rows = ReturnType<typeof postgresRows>;
type Image = {
  id: string;
  mime: (typeof Screenshot.Type)["mime"];
  size: number;
  sha256: string;
  name: string;
};

const unavailable = () => Effect.fail(problem(404, "Design review evidence is unavailable."));
const invalid = () => problem(503, "The design screenshot could not be verified.");

/** A moved issue cannot grant a route access to a document from another project. */
function openReviews({ organisationId, projectId }: Target) {
  return sql`
    from project_decisions d
    join projects p on p.organisation_id = d.organisation_id and p.id = d.project_id
    join project_decision_issues link
      on link.organisation_id = d.organisation_id and link.decision_id = d.id
    join issues i on i.organisation_id = d.organisation_id
      and i.id = link.issue_id and i.project_id = d.project_id
    join project_documents doc on doc.organisation_id = d.organisation_id
      and doc.home_issue_id = i.id
    join issue_documents metadata on metadata.organisation_id = doc.organisation_id
      and metadata.id = doc.id and metadata.original_project_id = d.project_id
    join project_document_revisions rev on rev.organisation_id = doc.organisation_id
      and rev.document_id = doc.id and rev.number = doc.revision_number
    where d.organisation_id = ${organisationId} and d.project_id = ${projectId}
      and length(p.key) between 2 and 5 and length(metadata.reference) between 1 and 200 and length(i.identifier) between 1 and 200
      and d.status = 'proposed' and d.withdrawn_at is null and d.superseded_by_id is null
      and p.archived_at is null and i.archived_at is null
      and doc.archived_at is null and metadata.type = 'design'
      and d.choices ->> 'documentApproval' is null
      and lower(d.choices -> 'designApproval' ->> 'issueId') = cast(i.id as text)
      and lower(d.choices -> 'designApproval' ->> 'documentId') = cast(doc.id as text)
      and cast(d.choices -> 'designApproval' -> 'documentRevision' as text) = cast(doc.revision_number as text)
      and coalesce(d.choices -> 'designApproval' ->> 'documentReference', metadata.reference) = metadata.reference
      and d.choices -> 'options' -> 2 is null
      and (
        (d.choices -> 'options' -> 0 ->> 'id' = ${approveDesign}
          and d.choices -> 'options' -> 1 ->> 'id' = ${requestDesignChanges})
        or (d.choices -> 'options' -> 1 ->> 'id' = ${approveDesign}
          and d.choices -> 'options' -> 0 ->> 'id' = ${requestDesignChanges})
      )
  `;
}

function imagesIn(content: string) {
  const ids = new Set<string>();
  marked.walkTokens(marked.lexer(content), (token) => {
    if (token.type !== "image") return;
    const id = issueImageId(token.href);
    if (id) ids.add(id);
  });
  return [...ids];
}

function screenshot(organisationId: string, image: Image) {
  return Effect.gen(function* () {
    const storage = yield* Storage;
    const key = uploadObjectKey({ organisationId, id: image.id });
    const data = yield* storageOperation((signal) => storage.get(key, signal)).pipe(
      Effect.mapError(invalid),
    );
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (
      bytes.length !== image.size ||
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== image.sha256 ||
      !validContent(image.name, image.mime, bytes)
    )
      return yield* Effect.fail(invalid());
    return { mime: image.mime, base64: bytes.toString("base64") };
  });
}

/** The caller authorises one project and holds a consistent snapshot for the whole read. */
function reads(rows: Rows, target: Target) {
  const scope = openReviews(target);
  const list = (offset: number) =>
    Effect.gen(function* () {
      const page = yield* rows<typeof Review.Type>(sql`
        select d.project_id as "projectId", d.id as "decisionId", d.version as "decisionVersion",
          d.identifier, i.identifier as issue, doc.id as "documentId", metadata.reference as document,
          doc.revision_number as "designRevision"
        ${scope}
        order by d.created_at, d.id limit ${pageSize + 1} offset ${offset}`);
      const next = offset + pageSize;
      return {
        items: page.slice(0, pageSize).filter(Schema.is(Review)),
        nextOffset: page.length > pageSize && next <= maximumOffset ? next : null,
      };
    });
  const metadata = (decisionId: string, version: number) =>
    Effect.gen(function* () {
      const [document] = yield* rows<{
        issueId: string;
        documentId: string;
        designRevision: number;
        content: string;
        identifier: string;
      }>(sql`
        select i.id as "issueId", doc.id as "documentId", doc.revision_number as "designRevision",
          rev.content, d.identifier
        ${scope} and d.id = ${decisionId} and d.version = ${version}`);
      if (!document || !Schema.is(Review.fields.identifier)(document.identifier))
        return yield* unavailable();
      const ids = imagesIn(document.content);
      if (!ids.length || ids.length > maxScreenshots) return yield* unavailable();
      const types = sql.join(
        imageTypes.map((type) => sql`${type}`),
        sql`,`,
      );
      const uploads = sql.join(
        ids.map((id) => sql`${id}`),
        sql`,`,
      );
      const files = yield* rows<Image>(sql`
        select id, content_type as mime, file_name as name, size_bytes as size, sha256
        from uploads
        where organisation_id = ${target.organisationId} and issue_id = ${document.issueId}
          and state = 'ready' and kind = 'image' and purged_at is null
          and size_bytes between 1 and ${maxImageBytes}
          and content_type in (${types}) and id in (${uploads})`);
      if (files.length !== ids.length) return yield* unavailable();
      const byId = new Map(files.map((file) => [file.id, file]));
      const ordered: Image[] = [];
      for (const id of ids) {
        const file = byId.get(id);
        if (!file) return yield* unavailable();
        ordered.push(file);
      }
      return {
        documentId: document.documentId,
        designRevision: document.designRevision,
        files: ordered,
      };
    });
  const snapshot = (id: string, version: number) =>
    Effect.gen(function* () {
      const { files, documentId, designRevision } = yield* metadata(id, version);
      const screenshots = yield* loadScreenshots(target.organisationId, files);
      return { documentId, designRevision, screenshots };
    });
  return {
    list,
    metadata,
    snapshot,
    evidence: (id: string, version: number) =>
      Effect.map(snapshot(id, version), ({ screenshots }) => ({ screenshots })),
  };
}

export const loadScreenshots = (org: string, files: readonly Image[]) =>
  Effect.forEach(files, (file) => screenshot(org, file));

export const readsPostgres = (tx: EffectPgDatabase, target: Target) =>
  reads(postgresRows(tx), target);
export const readsSqlite = (tx: SqliteIssueTransaction, target: Target) =>
  reads(sqliteRows(tx), target);
