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
  };
}
