import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { Draft, DraftStore, DraftTarget } from "./contract";

type Execute = <A extends Record<string, unknown>>(
  statement: SQL,
) => Effect.Effect<readonly A[], EffectDrizzleQueryError>;

/** Every statement runs inside the transaction that checked edit access. */
export function draftQueries(execute: Execute, member: Member, target: DraftTarget): DraftStore {
  const organisation = member.organisationId.toLowerCase();
  const author = member.id.toLowerCase();
  const document = target.documentId.toLowerCase();
  const column = target.kind === "issue" ? sql`issue_document_id` : sql`project_document_id`;
  const scope = sql`organisation_id = ${organisation} and author_id = ${author} and ${column} = ${document}`;
  return {
    read: () =>
      execute<Draft>(sql`
        select token, base_revision as "baseRevision", title, content
        from document_drafts where ${scope}
      `).pipe(Effect.map(([row]) => row)),
    save: (draft: Draft) =>
      execute(sql`
      insert into document_drafts (organisation_id, author_id, ${column}, token, base_revision, title, content)
      values (${organisation}, ${author}, ${document}, ${draft.token}, ${draft.baseRevision}, ${draft.title}, ${draft.content})
      on conflict (organisation_id, ${column}, author_id) do update
      set token = excluded.token, title = excluded.title, content = excluded.content
    `),
    discard: () => execute(sql`delete from document_drafts where ${scope}`),
    advanceProjectDocument: (base: number, version: number) =>
      execute<{ revisionNumber: number }>(sql`
      update project_documents set revision_number = ${base + 1}, version = ${version + 1}
      where organisation_id = ${organisation} and id = ${document} and archived_at is null
        and revision_number = ${base} and version = ${version}
      returning revision_number as "revisionNumber"
    `).pipe(Effect.map(([row]) => row?.revisionNumber)),
    appendProjectRevision: (number: number, draft: Draft) =>
      execute(sql`
      insert into project_document_revisions (organisation_id, document_id, number, title, content, author_id)
      values (${organisation}, ${document}, ${number}, ${draft.title}, ${draft.content}, ${author})
    `),
  };
}
