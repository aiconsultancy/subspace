import { Effect } from "effect";
import type { issues } from "../../schema";
import { isUuid } from "../../validation";

type IssueReference = { kind: "id" | "identifier"; value: string };
type IssueRow = typeof issues.$inferSelect;

export function resolveIssue<E>(
  reference: string,
  aliasId: (identifier: string) => Effect.Effect<string | undefined, E>,
  lookup: (reference: IssueReference) => Effect.Effect<IssueRow | undefined, E>,
) {
  if (isUuid(reference)) return lookup({ kind: "id", value: reference.toLowerCase() });
  const identifier = reference.toUpperCase();
  return Effect.flatMap(aliasId(identifier), (id) =>
    lookup(id ? { kind: "id", value: id } : { kind: "identifier", value: identifier }),
  );
}
