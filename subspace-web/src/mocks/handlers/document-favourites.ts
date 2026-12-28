/**
 * The signed-in person's favourite documents, in their own order. As in the
 * API, one that they can no longer read is left out of the list, and no live
 * event tells of a change.
 */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { documentFavourites } from "@/mocks/fixtures/document-favourites.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { listItem } from "./document-links-store.ts";
import { fieldProblem } from "./document-pages-rules.ts";
import { readableSavedDocument } from "./documents-store.ts";

const path = "*/api/v1/me/document-favourites";

let favourites = new Map(Object.entries(documentFavourites));

onMockReset(() => {
  favourites = new Map(Object.entries(documentFavourites));
});

const mine = () => favourites.get(signedInPerson().id) ?? [];

function keep(ids: readonly string[]) {
  favourites.set(signedInPerson().id, ids);
}

/** Where a position puts a document among the others, or null when the person has not got the one it names. */
function placeIn(others: readonly string[], position: Record<string, unknown>) {
  const { before, after, at } = position;

  if (at !== undefined) return at === "first" ? 0 : others.length;

  const beside = String(before ?? after);
  const anchor = others.indexOf(beside);

  if (anchor === -1 || !readableSavedDocument(beside)) return null;

  return before === undefined ? anchor + 1 : anchor;
}

/** Without a position, a document that is already a favourite keeps its place. */
function set(id: string, position: unknown) {
  if (!readableSavedDocument(id)) return problem(404, "Document not found.");

  const others = mine().filter((item) => item !== id);

  if (isRecord(position)) {
    const place = placeIn(others, position);

    if (place === null)
      return fieldProblem(
        "position",
        "Choose another document in your favourites.",
      );

    keep(others.toSpliced(place, 0, id));
  } else if (others.length === mine().length) keep([...others, id]);

  return new HttpResponse(null, { status: 204 });
}

export const handlers = [
  http.get(
    path,
    mockRoute(({ request }) => {
      const items = mine().flatMap((id) => {
        const found = readableSavedDocument(id);

        return (found && listItem(found.document)) ?? [];
      });

      const page = paginate(items, new URL(request.url), {
        defaultLimit: 25,
      });

      return page instanceof Response
        ? page
        : HttpResponse.json({ ...page, totalCount: items.length });
    }),
  ),

  http.put<{ documentId: string }>(
    `${path}/:documentId`,
    mockRoute(async ({ params, request }) => {
      const input: unknown = await request.json().catch(() => null);

      return set(
        params.documentId,
        isRecord(input) ? input["position"] : undefined,
      );
    }),
  ),

  http.delete<{ documentId: string }>(
    `${path}/:documentId`,
    mockRoute(({ params }) => {
      keep(mine().filter((id) => id !== params.documentId));

      return new HttpResponse(null, { status: 204 });
    }),
  ),
];
