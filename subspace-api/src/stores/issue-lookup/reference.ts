import { Effect } from "effect";

import { isUuid } from "../../validation";

type IssueReference = { kind: "id" | "identifier"; value: string };

const parseReference = (reference: string): IssueReference =>
  isUuid(reference)
    ? { kind: "id", value: reference.toLowerCase() }
    : { kind: "identifier", value: reference.toUpperCase() };

export function resolveIssue<E, Row>(
  reference: string,
  aliasId: (identifier: string) => Effect.Effect<string | undefined, E>,
  lookup: (reference: IssueReference) => Effect.Effect<Row | undefined, E>,
) {
  const parsed = parseReference(reference);
  if (parsed.kind === "id") return lookup(parsed);
  return Effect.flatMap(aliasId(parsed.value), (id) =>
    lookup(id ? { kind: "id", value: id } : parsed),
  );
}

/** Resolves references in input order with the same alias precedence as a single lookup. */
export function resolveIssueReferences<E, F, Row extends { id: string; identifier: string }>(
  references: readonly string[],
  readAliases: (
    identifiers: string[],
  ) => Effect.Effect<readonly { identifier: string; issueId: string }[], E>,
  readIssues: (ids: string[], identifiers: string[]) => Effect.Effect<readonly Row[], F>,
) {
  return Effect.gen(function* () {
    const parsed = references.map(parseReference);
    const identifiers = new Set(
      parsed.filter(({ kind }) => kind === "identifier").map(({ value }) => value),
    );
    const aliases = new Map(
      (identifiers.size ? yield* readAliases([...identifiers]) : []).map(
        ({ identifier, issueId }) => [identifier, issueId],
      ),
    );
    const resolved = parsed.map(({ kind, value }): IssueReference => {
      const alias = kind === "identifier" ? aliases.get(value) : undefined;
      return alias ? { kind: "id", value: alias } : { kind, value };
    });
    const ids = new Set<string>();
    identifiers.clear();
    for (const { kind, value } of resolved) (kind === "id" ? ids : identifiers).add(value);
    const rows = yield* readIssues([...ids], [...identifiers]);
    const byId = new Map(rows.map((issue) => [issue.id, issue]));
    const byIdentifier = new Map(rows.map((issue) => [issue.identifier, issue]));
    return resolved.map(({ kind, value }) => (kind === "id" ? byId : byIdentifier).get(value));
  });
}
