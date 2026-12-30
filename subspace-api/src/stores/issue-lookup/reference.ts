import { Effect } from "effect";

import { isUuid } from "../../validation";

type IssueReference = { kind: "id" | "identifier"; value: string };

export function resolveIssue<E, Row>(
  reference: string,
  aliasId: (identifier: string) => Effect.Effect<string | undefined, E>,
  lookup: (reference: IssueReference) => Effect.Effect<Row | undefined, E>,
) {
  if (isUuid(reference)) return lookup({ kind: "id", value: reference.toLowerCase() });
  const identifier = reference.toUpperCase();
  return Effect.flatMap(aliasId(identifier), (id) =>
    lookup(id ? { kind: "id", value: id } : { kind: "identifier", value: identifier }),
  );
}
