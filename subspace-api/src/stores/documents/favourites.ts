import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import type { DocumentPosition } from "../../core-documents/schemas";
import type { Member } from "../../identity";
import { allocateRankIn, siblingPlace } from "../sibling-ranks";
import type { ProjectDocumentEdits, ProjectDocumentStore } from "./contract";
import { findDocument, requireDocument } from "./documents";

const table = sql`document_favourites`;
const missingAnchor = documentFieldProblem(
  "position",
  "Choose another document in your favourites.",
);

export function favouriteEdits(
  { organisationId, id: userId }: Member,
  run: <A extends Record<string, unknown>>(
    statement: SQL,
  ) => Effect.Effect<A[], EffectDrizzleQueryError>,
): Pick<ProjectDocumentEdits, "setFavourite" | "removeFavourite"> {
  const where = sql`organisation_id = ${organisationId} and user_id = ${userId}`;
  return {
    setFavourite: (id, place) =>
      Effect.gen(function* () {
        const list = { table, id: sql`document_id`, column: sql`rank`, where, missingAnchor };
        const rank = yield* allocateRankIn(run, list, place, id);
        yield* run(sql`insert into ${table} (organisation_id, user_id, document_id, rank)
          values (${organisationId}, ${userId}, ${id}, ${rank})
          on conflict (organisation_id, user_id, document_id) do update set rank = excluded.rank`);
      }),
    removeFavourite: (id) =>
      Effect.asVoid(run(sql`delete from ${table} where ${where} and document_id = ${id}`)),
  };
}

/** Without a position, a document that is already a favourite keeps its place. */
export const setFavouriteWith = (
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  position?: typeof DocumentPosition.Type,
) =>
  store.favouritesTransaction(member, (tx) =>
    Effect.gen(function* () {
      const { document, favouriteRank } = yield* requireDocument(tx, id);
      if (!position && favouriteRank !== null) return;
      const place = position && siblingPlace(position);
      if (place && "anchor" in place && !(yield* findDocument(tx, place.anchor)))
        return yield* Effect.fail(missingAnchor);
      yield* tx.setFavourite(document.id, place);
    }),
  );

export const removeFavouriteWith = (store: ProjectDocumentStore, member: Member, id: string) =>
  store.favouritesTransaction(member, (tx) => tx.removeFavourite(id.toLowerCase()));
