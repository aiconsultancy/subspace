import { decisionDate, formatDate } from "@/lib/format/dates.ts";
import { describeStatus } from "@/lib/format/statuses.ts";
import {
  PROJECT_KEY_PATTERN,
  compileRefPattern,
  findRefs,
} from "@/lib/refs/ref-pattern.ts";

import type { SearchResults } from "@/integrations/search/types.ts";
import type { SearchKind, SearchPick } from "@/lib/search-recents.ts";
import type { PageOffer } from "./use-search-pages.ts";

export type SearchFilter = "all" | SearchKind;

export const filters = [
  { id: "all", label: "All" },
  { id: "issue", label: "Issues" },
  { id: "document", label: "Documents" },
  { id: "decision", label: "Decisions" },
  { id: "project", label: "Projects" },
] as const;

export type SearchRow =
  | {
      readonly type: "record" | "open";
      readonly record: SearchPick;
      readonly context?: string;
      /** The text around the match in a document. */
      readonly snippet?: string | null;
    }
  | ({ readonly type: "page" } & PageOffer);

/** Tells a row from the others, wherever it is in the list. */
export function rowKey(row: SearchRow) {
  return row.type === "page" ? row.to : `${row.record.kind}:${row.record.key}`;
}

export interface ResultGroup {
  readonly name: string;
  readonly rows: readonly SearchRow[];
  readonly hasMore?: boolean;
}

function directReference(
  text: string,
  filter: SearchFilter,
): SearchPick | undefined {
  const key = text.toUpperCase();

  const projectKey = key.startsWith("D-")
    ? key.split("-")[2]
    : key.split("-")[0];

  if (projectKey === undefined || !PROJECT_KEY_PATTERN.test(projectKey)) return;

  const [ref] = findRefs(key, compileRefPattern([projectKey]));

  if (ref?.key !== key || ref.kind === "document" || ref.kind === "pullRequest")
    return;

  if (filter !== "all" && filter !== ref.kind) return;

  return { kind: ref.kind, key, title: `Open ${key}`, projectKey };
}

function recordRow(
  kind: "issue" | "decision",
  row: SearchResults["issues" | "decisions"]["items"][number],
  context: string,
): SearchRow {
  return {
    type: "record",
    context,
    record: {
      kind,
      key: row.identifier,
      title: row.title,
      projectKey: row.projectKey,
    },
  };
}

/** The pages whose title holds the text, or whose area or names start with it. */
function matching(pages: readonly PageOffer[], text: string) {
  const wanted = text.toLowerCase();

  return pages.filter(
    ({ title, context, names = [] }) =>
      title.toLowerCase().includes(wanted) ||
      [context, ...names].some((name) => name.toLowerCase().startsWith(wanted)),
  );
}

export function resultGroups(
  text: string,
  filter: SearchFilter,
  data: SearchResults | undefined,
  recent: readonly SearchPick[],
  pages: readonly PageOffer[],
  scopedProject: boolean,
) {
  const groups: ResultGroup[] = [];
  const direct = scopedProject ? undefined : directReference(text, filter);
  const wants = (kind: SearchKind) => filter === "all" || filter === kind;

  const append = (
    name: string,
    rows: readonly SearchRow[],
    hasMore = false,
  ) => {
    if (rows.length > 0) groups.push({ name, rows, hasMore });
  };

  if (text === "") {
    append(
      "Recent",
      recent.flatMap((record) =>
        wants(record.kind) ? [{ type: "record", record }] : [],
      ),
    );
  }

  const issues =
    data?.issues.items.map((row) =>
      recordRow(
        "issue",
        row,
        row.stateName
          ? `${row.type === "tracker" ? "Tracker" : "Issue"} · ${row.stateName}`
          : "",
      ),
    ) ?? [];

  const decisions =
    data?.decisions.items.map((row) =>
      recordRow(
        "decision",
        row,
        row.decidedOn
          ? `${describeStatus("decision", row.status).label} · ${formatDate(decisionDate(row))}`
          : "",
      ),
    ) ?? [];

  const isExact = (row: SearchRow) =>
    row.type === "record" &&
    row.record.key === direct?.key &&
    row.record.kind === direct.kind;

  if (direct) {
    append("Open", [
      [...issues, ...decisions].find((row) => isExact(row)) ?? {
        type: "open",
        record: direct,
      },
    ]);
  }

  if (wants("issue"))
    append(
      "Issues",
      issues.filter((row) => !isExact(row)),
      data?.issues.hasMore,
    );

  if (wants("document"))
    append(
      "Documents",
      data?.documents?.items.map(({ id, title, snippet }) => ({
        type: "record",
        snippet,
        record: { kind: "document", key: id, title, projectKey: null },
      })) ?? [],
      data?.documents?.hasMore,
    );

  if (wants("decision"))
    append(
      "Decisions",
      decisions.filter((row) => !isExact(row)),
      data?.decisions.hasMore,
    );

  if (wants("project")) {
    append(
      "Projects",
      data?.projects.items.map(({ key, name }) => ({
        type: "record",
        record: { kind: "project", key, title: name, projectKey: key },
      })) ?? [],
      data?.projects.hasMore,
    );
  }

  if (filter === "all") {
    append(
      "Go to",
      matching(pages, text).map((page) => ({ type: "page", ...page })),
    );
  }

  return groups;
}
