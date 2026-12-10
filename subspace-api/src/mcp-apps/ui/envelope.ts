/**
 * Reads `subspace_show` and `subspace_answer_decision` results. The view trusts nothing it
 * receives: anything that does not look like a current envelope becomes the calm "Open this in
 * Subspace" state, and an error result becomes a problem the view can explain.
 */
import { type AnswerChannel, answerChannels } from "../../decision-constants";
import { webOrigin } from "../../web-origin";
import { isViewName, schemaVersion } from "../contract";
import type { Decision, Envelope, Issue, Page, ShowQuery, ToolResult, Viewer } from "./types";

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

/** Whether a provenance channel is one this view names, rather than one a later API added. */
export function isAnswerChannel(channel: string): channel is AnswerChannel {
  return (answerChannels as readonly string[]).includes(channel);
}

/** The `subspace_show` arguments in a tool input, so a failed show can be retried. */
export function showQueryFrom(args: unknown): ShowQuery | null {
  return isRecord(args) && isViewName(args.view) ? (args as ShowQuery) : null;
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

/** A page whose items all pass `item`, with a missing next cursor read as null. */
function pageOf<Item>(value: unknown, item: (entry: unknown) => entry is Item): Page<Item> | null {
  if (!isRecord(value) || !Array.isArray(value.items) || !value.items.every(item)) return null;
  const { nextCursor } = value;
  if (nextCursor !== null && nextCursor !== undefined && !isString(nextCursor)) return null;
  return { ...value, items: value.items, nextCursor: nextCursor ?? null };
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
  const { view, result } = value;
  const query: ShowQuery =
    isRecord(value.query) && value.query.view === view ? (value.query as ShowQuery) : { view };
  const common = {
    schemaVersion,
    query,
    viewer: viewer(value.viewer),
    links: { web: webOrigin(isRecord(value.links) ? value.links.web : null) },
  };
  switch (view) {
    case "issue":
      return isIssue(result) ? { ...common, view, result } : null;
    case "queue":
    case "issues": {
      const page = pageOf(result, isIssue);
      return page ? { ...common, view, result: page } : null;
    }
    case "decision":
      return isDecision(result) ? { ...common, view, result } : null;
    case "decisions": {
      const page = pageOf(result, isDecision);
      return page ? { ...common, view, result: page } : null;
    }
  }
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

/** The page a list view shows, or null for one issue or decision. */
export function listPage(envelope: Envelope): Page<Issue | Decision> | null {
  return envelope.view === "queue" || envelope.view === "issues" || envelope.view === "decisions"
    ? envelope.result
    : null;
}

const joined = <Item>(page: Page<Item>, next: Page<Item>): Page<Item> => ({
  items: [...page.items, ...next.items],
  nextCursor: next.nextCursor,
});

/**
 * A list with the next page's items after its own, keeping its first page's selector so Refresh
 * reads from the top again. Null when the next page is of another view.
 */
export function withNextPage(list: Envelope, next: Envelope): Envelope | null {
  if ((list.view === "queue" || list.view === "issues") && next.view === list.view)
    return { ...next, query: list.query, result: joined(list.result, next.result) };
  if (list.view === "decisions" && next.view === "decisions")
    return { ...next, query: list.query, result: joined(list.result, next.result) };
  return null;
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
