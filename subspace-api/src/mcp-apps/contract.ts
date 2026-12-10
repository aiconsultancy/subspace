/**
 * What the MCP Apps server (`src/mcp-apps.ts`) and the view (`src/mcp-apps/ui/`) agree on: the
 * tool and view names, the envelope `subspace_show` returns, the answer the view sends, and the
 * links both make. Plain TypeScript with no imports, so the view bundle stays small and the API's
 * own type check and the view's both load it. See docs/changes/mcp-apps/README.md.
 */

/** The presentation tool, visible to the model and the view. */
export const showTool = "subspace_show";
/** The view's answer tool, which rendering hosts hide from the model. */
export const answerTool = "subspace_answer_decision";

export const viewNames = ["issue", "queue", "issues", "decision", "decisions"] as const;
export type ViewName = (typeof viewNames)[number];

export function isViewName(value: unknown): value is ViewName {
  return typeof value === "string" && (viewNames as readonly string[]).includes(value);
}

/** The envelope's version. A view draws only the version it knows. */
export const schemaVersion = 1 as const;

/** The flat `subspace_show` selector, echoed back as `query`. */
export type ShowQuery = { readonly view: ViewName } & Readonly<Record<string, unknown>>;

export type Viewer = { readonly id: string | null; readonly kind: "human" | "agent" | null };

/** `web`: the web app's origin, or null when it is not configured. */
export type Links = { readonly web: string | null };

/**
 * The `structuredContent` of `subspace_show` and `subspace_answer_decision`: one member per view,
 * whose `result` is the unmodified result of that view's read. `Results` names each view's
 * result type; the server leaves them unknown and the view names the shapes it draws.
 */
export type Envelope<Results extends Record<ViewName, unknown> = Record<ViewName, unknown>> = {
  [View in ViewName]: {
    readonly schemaVersion: typeof schemaVersion;
    readonly view: View;
    readonly query: ShowQuery;
    readonly result: Results[View];
    readonly viewer: Viewer;
    readonly links: Links;
  };
}[ViewName];

/** The option IDs of a design or document approval. */
export const approveDesign = "approve-design";
export const approveDocument = "approve-document";
export const requestDesignChanges = "request-changes";

/** The longest notes an answer takes, in UTF-16 code units. */
export const notesLimit = 2000;

/**
 * The `subspace_answer_decision` arguments: a subset of the decision's status change, at the
 * version the view shows. The view sends its notes as the field they belong to.
 */
export type AnswerArguments = {
  readonly decisionId: string;
  readonly version: number;
  readonly status: "accepted" | "rejected";
  readonly selectedOptionId?: string;
  /** The person's comment. */
  readonly answerNotes?: string;
  /** The changes the person asks of a design or document, with `requestDesignChanges`. */
  readonly revisionNotes?: string;
};

/** Where a decision's answer came from. The server derives it; a client cannot claim one. */
export const answerChannels = ["decisions", "slack", "irc", "mcpApp", "mcpAgent"] as const;
export type AnswerChannel = (typeof answerChannels)[number];

/** How a view names each answer channel, as in "Answered in an MCP app". */
export const answerChannelLabels: Readonly<Record<AnswerChannel, string>> = {
  decisions: "Decisions",
  slack: "Slack",
  irc: "IRC",
  mcpApp: "an MCP app",
  mcpAgent: "an MCP client",
};

/** Priority values: 0 none, 1 urgent … 4 low. */
export const priorityLabels = ["No priority", "Urgent", "High", "Medium", "Low"] as const;

export function priorityLabel(priority: number | null | undefined): string {
  return (
    (priority !== null && priority !== undefined && priorityLabels[priority]) || priorityLabels[0]
  );
}

/**
 * The web app's origin when `value` is exactly an HTTPS origin: scheme and lower-case host with an
 * optional port, without credentials, a path or a trailing slash. Null for anything else.
 */
export function webOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.origin === value ? value : null;
}

/** The web app's page for an issue, or null without its origin. */
export function issueUrl(web: string | null, identifier: string): string | null {
  return web ? `${web}/issues/${encodeURIComponent(identifier)}` : null;
}

/** The web app's page for a decision, or null without its origin. */
export function decisionUrl(web: string | null, identifier: string): string | null {
  return web ? `${web}/decisions/${encodeURIComponent(identifier)}` : null;
}
