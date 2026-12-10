/**
 * Reads `subspace_show` and `subspace_answer_decision` results. The view trusts nothing it
 * receives: anything that does not look like a current envelope becomes the calm "Open this in
 * Subspace" state, and an error result becomes a problem the view can explain.
 */
import type {
  Decision,
  Envelope,
  Issue,
  Links,
  Page,
  ShowQuery,
  ToolResult,
  ViewName,
  Viewer,
} from "./types";

export const schemaVersion = 1;

const viewNames: readonly ViewName[] = ["issue", "queue", "issues", "decision", "decisions"];

export type Problem = {
  status: number | null;
  title: string;
  detail: string;
  currentVersion: number | null;
};

export type Parsed =
  | { kind: "view"; envelope: Envelope }
  | { kind: "problem"; problem: Problem }
  | { kind: "empty" };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isString = (value: unknown): value is string => typeof value === "string";

function isViewName(value: unknown): value is ViewName {
  return isString(value) && (viewNames as readonly string[]).includes(value);
}

/** The `subspace_show` arguments in a tool input, so a failed show can be retried. */
export function showQueryFrom(args: unknown): ShowQuery | null {
  return isRecord(args) && isViewName(args.view) ? (args as ShowQuery) : null;
}

/** The web app's origin, only when it is an HTTPS URL; any path is dropped. */
export function webOrigin(value: unknown): string | null {
  if (!isString(value) || value === "") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

export function issueUrl(links: Links, identifier: string): string | null {
  return links.web ? `${links.web}/issues/${encodeURIComponent(identifier)}` : null;
}

export function decisionUrl(links: Links, identifier: string): string | null {
  return links.web ? `${links.web}/decisions/${encodeURIComponent(identifier)}` : null;
}

export function isIssue(value: unknown): value is Issue {
  return isRecord(value) && isString(value.identifier) && isString(value.title);
}

export function isDecision(value: unknown): value is Decision {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.identifier) &&
    isString(value.title) &&
    isString(value.status) &&
    typeof value.version === "number"
  );
}

function isPageOf<Item>(
  value: unknown,
  item: (entry: unknown) => entry is Item,
): value is Page<Item> {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(item) &&
    (value.nextCursor === null || value.nextCursor === undefined || isString(value.nextCursor))
  );
}

function validResult(view: ViewName, result: unknown) {
  switch (view) {
    case "issue":
      return isIssue(result);
    case "queue":
    case "issues":
      return isPageOf(result, isIssue);
    case "decision":
      return isDecision(result);
    case "decisions":
      return isPageOf(result, isDecision);
  }
}

function viewer(value: unknown): Viewer {
  if (!isRecord(value)) return { id: null, kind: null };
  return {
    id: isString(value.id) ? value.id : null,
    kind: value.kind === "human" || value.kind === "agent" ? value.kind : null,
  };
}

/** A `structuredContent` envelope, or null when it is not one this view can draw. */
export function parseEnvelope(value: unknown): Envelope | null {
  if (!isRecord(value) || value.schemaVersion !== schemaVersion || !isViewName(value.view))
    return null;
  const view = value.view;
  if (!validResult(view, value.result)) return null;
  const query: ShowQuery =
    isRecord(value.query) && value.query.view === view ? (value.query as ShowQuery) : { view };
  const result =
    isRecord(value.result) && "items" in value.result
      ? {
          ...value.result,
          nextCursor: isString(value.result.nextCursor) ? value.result.nextCursor : null,
        }
      : value.result;
  return {
    schemaVersion,
    view,
    query,
    result,
    viewer: viewer(value.viewer),
    links: { web: webOrigin(isRecord(value.links) ? value.links.web : null) },
  };
}

function firstText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  for (const block of content)
    if (isRecord(block) && block.type === "text" && isString(block.text)) return block.text;
  return null;
}

const statusTitles: Record<number, string> = {
  400: "This request wasn't accepted",
  401: "Sign in to Subspace again",
  403: "You don't have access",
  404: "Not found",
  409: "This changed",
  429: "Too many requests",
};

export function problemFrom(value: unknown, fallbackDetail = ""): Problem {
  const record = isRecord(value) ? value : {};
  const status =
    typeof record.status === "number" && Number.isInteger(record.status) ? record.status : null;
  const detail = isString(record.detail) && record.detail.trim() ? record.detail.trim() : "";
  return {
    status,
    title: (status !== null && statusTitles[status]) || "Something went wrong",
    detail: detail || fallbackDetail,
    currentVersion: typeof record.currentVersion === "number" ? record.currentVersion : null,
  };
}

function problemFromText(text: string | null): Problem {
  if (text) {
    try {
      const data: unknown = JSON.parse(text);
      if (isRecord(data)) return problemFrom(data);
    } catch {
      // Plain text: shown as the detail below.
    }
  }
  return problemFrom(null, text && text.length <= 300 ? text : "");
}

/** Read a tool result the host relayed. */
export function parseToolResult(result: ToolResult | null | undefined): Parsed {
  if (!isRecord(result)) return { kind: "empty" };
  if (result.isError === true) {
    const structured = result.structuredContent;
    return {
      kind: "problem",
      problem:
        isRecord(structured) && ("status" in structured || "detail" in structured)
          ? problemFrom(structured)
          : problemFromText(firstText(result.content)),
    };
  }
  const envelope = parseEnvelope(result.structuredContent);
  return envelope ? { kind: "view", envelope } : { kind: "empty" };
}

/** The selector to read the next page of a list view. */
export function nextPageQuery(query: ShowQuery, cursor: string): ShowQuery {
  if (query.view === "queue") return { ...query, cursor };
  const filters = isRecord(query.filters) ? query.filters : {};
  return { ...query, filters: { ...filters, cursor } };
}

/** The selector to read the list again from its first page. */
export function firstPageQuery(query: ShowQuery): ShowQuery {
  if (query.view === "queue") {
    const { cursor: _cursor, ...rest } = query;
    return rest as ShowQuery;
  }
  if (!isRecord(query.filters) || !("cursor" in query.filters)) return query;
  const { cursor: _cursor, ...filters } = query.filters;
  return { ...query, filters };
}
