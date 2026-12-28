import { and, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import { postgresLiteralPosition, sqliteRawLiteralSearch } from "../../db/literal-search";
import * as sqlite from "../../db/sqlite-schema";
import * as postgres from "../../schema";
import { currentDocumentRevision } from "./query";

const before = 60;
const after = 100;

/** GLOB can test a prefix but cannot return an offset. Find the shortest matching prefix. */
function sqlitePosition(content: SQLWrapper, query: string, matchLength: number) {
  const matches = sqliteRawLiteralSearch(query);
  const midpoint = sql`((lo + hi) / 2)`;
  // Every earlier starting position has already been ruled out.
  const found = matches(
    sql`substr(${content}, lo - ${matchLength} + 1, ${midpoint} - lo + ${matchLength})`,
  );
  return sql`(
    with recursive bounds(lo, hi) as (
      select ${matchLength}, length(${content}) where ${matches(content)}
      union all
      select case when ${found} then lo else ${midpoint} + 1 end,
             case when ${found} then ${midpoint} else hi end
      from bounds where lo < hi
    )
    select lo - ${matchLength} + 1 from bounds where lo = hi
  )`;
}

function snippetQuery(
  backend: "postgres" | "sqlite",
  organisationId: string,
  ids: readonly string[],
  query: string,
) {
  const tables = backend === "postgres" ? postgres : sqlite;
  const { documents, documentRevisions: revisions } = tables;
  const body = revisions.content;
  const matchLength = Array.from(query).length;
  const position =
    backend === "postgres"
      ? postgresLiteralPosition(query)(body)
      : sqlitePosition(body, query, matchLength);
  const parts = backend === "postgres" ? sql`json_build_array` : sql`json_array`;

  // Keep one extra character on each side so the formatter knows where a cut splits a word.
  return sql`
    select ${documents.id} as id, (
      with first_match(position) as materialized (select ${position})
      select cast(${parts}(
        substr(${body}, case when position > ${before + 1} then position - ${before + 1} else 1 end,
                        case when position > ${before + 1} then ${before + 1} else position - 1 end),
        substr(${body}, position, ${matchLength}),
        substr(${body}, position + ${matchLength}, ${after + 1})
      ) as text)
      from first_match where position > 0
    ) as parts
    from ${documents}
    cross join ${revisions}
    where ${and(
      eq(documents.organisationId, organisationId),
      inArray(documents.id, [...ids]),
      currentDocumentRevision(tables),
    )}
  `;
}

function formatSnippet([leading, match, trailing]: [string, string, string]) {
  const left = Array.from(leading);
  const right = Array.from(trailing);
  const cutLeft = left.length > before;
  const cutRight = right.length > after;
  const preceding = cutLeft ? (left.shift() ?? "") : "";
  const following = cutRight ? (right.pop() ?? "") : "";
  // Keep nearby whole words when possible, and keep the full match even inside a long word.
  const prefix = /\S/u.test(preceding)
    ? left.join("").replace(/^\S{1,20}(?=\s)/u, "")
    : left.join("");
  const suffix = /\S/u.test(following)
    ? right.join("").replace(/(?<=\s)\S{1,20}$/u, "")
    : right.join("");
  const line = `${prefix}${match}${suffix}`.replaceAll(/\s+/gu, " ").trim();
  return `${cutLeft ? "…" : ""}${line}${cutRight ? "…" : ""}`;
}

type SnippetRow = { id: string; parts: string | null };

/** Read excerpts only for IDs selected by a visible result page in this same snapshot. */
export function readDocumentSnippets<E>(
  backend: "postgres" | "sqlite",
  read: (statement: SQL) => Effect.Effect<readonly SnippetRow[], E>,
  organisationId: string,
  ids: readonly string[],
  query?: string,
) {
  if (!ids.length || !query) return Effect.succeed(new Map<string, string>());
  return Effect.map(
    read(snippetQuery(backend, organisationId, ids, query)),
    (rows) =>
      new Map(
        rows.flatMap(({ id, parts }) => (parts ? [[id, formatSnippet(JSON.parse(parts))]] : [])),
      ),
  );
}
