import { decisionDate, formatDate } from "@/lib/format/dates.ts";
import { describeStatus } from "@/lib/format/statuses.ts";
import { wholeRef } from "@/lib/refs/whole-ref.ts";

import type { SearchResults } from "@/integrations/search/types.ts";
import type { SearchKind, SearchPick } from "@/lib/search-recents.ts";
import type { ActionOffer, Offers } from "./use-palette-start.ts";
import type { Offer, PageOffer } from "./use-search-pages.ts";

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
  | ({ readonly type: "page" } & PageOffer)
  | ({
      readonly type: "action";
      /** Where New issue starts; empty when search does not say. */
      readonly project: string;
    } & ActionOffer);

/** Tells a row from the others, wherever it is in the list. */
export function rowKey(row: SearchRow) {
  if (row.type === "page") return row.to;

  return row.type === "action"
    ? row.id
    : `${row.record.kind}:${row.record.key}`;
}

export interface ResultGroup {
  readonly name: string;
  readonly rows: readonly SearchRow[];
  readonly hasMore?: boolean;
}

/**
 * A whole key typed in, as a row that opens it. Nothing has confirmed the
 * record, so the row promises only to open the key and is not remembered.
 */
function directReference(
  text: string,
  filter: SearchFilter,
): SearchPick | undefined {
  const ref = wholeRef(text);

  if (ref === undefined || (filter !== "all" && filter !== ref.kind)) return;

  const { kind, key, projectKey } = ref;

  return { kind, key, title: `Open ${key}`, projectKey };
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

/** The offers whose title holds the text, or whose area or names start with it. */
function matching<Item extends Offer>(offers: readonly Item[], text: string) {
  const wanted = text.toLowerCase();

  return offers.filter(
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
  offers: Offers,
  project: string,
) {
  const groups: ResultGroup[] = [];
  const direct = project === "" ? directReference(text, filter) : undefined;
  const wants = (kind: SearchKind) => filter === "all" || filter === kind;

  const append = (
    name: string,
    rows: readonly SearchRow[],
    hasMore = false,
  ) => {
    if (rows.length > 0) groups.push({ name, rows, hasMore });
  };

  // New issue starts in the project chosen in search, or is not offered.
  const possible = offers.actions.filter(
    ({ id }) =>
      id !== "newIssue" ||
      project === "" ||
      offers.editable.some(({ key }) => key === project),
  );

  // A typed key finds no action by name, but says where an issue would go.
  const typed = offers.editable.find(({ key }) => key === direct?.projectKey);

  const actions: ActionOffer[] =
    typed === undefined
      ? matching(possible, text)
      : [{ id: "newIssue", title: "New issue", context: typed.name }];

  const appendActions = () => {
    if (filter === "all")
      append(
        "Actions",
        actions.map((action) => ({
          type: "action",
          project: typed?.key ?? project,
          ...action,
        })),
      );
  };

  // Typing an action's name puts it first, so that Enter runs it.
  const named =
    text !== "" &&
    actions.some(({ title }) =>
      title.toLowerCase().startsWith(text.toLowerCase()),
    );

  if (named) appendActions();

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
        record: {
          kind: "document",
          key: id,
          title,
          projectKey: project === "" ? null : project,
        },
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
      matching(offers.pages, text).map((page) => ({ type: "page", ...page })),
    );
  }

  if (!named) appendActions();

  return groups;
}
