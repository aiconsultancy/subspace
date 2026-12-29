/**
 * What the MCP Apps server (`src/mcp-apps.ts`) and the view (`src/mcp-apps/ui/`) agree on: the
 * tool and view names, the envelope `subspace_show` returns, the answer the view sends, and the
 * links both make. Plain TypeScript that imports only the dependency-free decision constants, so
 * the view bundle stays small and the API's own type check and the view's both load it. See
 * docs/changes/mcp-apps/README.md.
 */
import type { AnswerChannel } from "../decision-constants";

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
    /**
     * Whether this client may answer from the view: true in a session whose host declared MCP Apps,
     * which alone is offered `subspace_answer_decision`. A host that draws the view without
     * declaring it shows the decision read-only.
     */
    readonly answerTool: boolean;
  };
}[ViewName];

/**
 * The `subspace_answer_decision` arguments: a subset of the decision's status change, at the
 * version the view shows. The view sends its notes as the field they belong to.
 */
export type AnswerArguments = {
  readonly decisionId: string;
  readonly version: number;
  /**
   * For a design or document approval under a reviewer rule, the rule version the view shows
   * (`approvalProgress.ruleVersion`), so a vote cast under a rule that has since changed is
   * refused as stale.
   */
  readonly approvalRuleVersion?: string;
  readonly status: "accepted" | "rejected";
  readonly selectedOptionId?: string;
  /** The person's comment. */
  readonly answerNotes?: string;
  /** The changes the person asks of a design or document, with `requestDesignChanges`. */
  readonly revisionNotes?: string;
};

/**
 * How a view names each answer channel, as in "Answered in Slack". `mcpApp` is the view's answer
 * tool, whose answers are as the host reports them: a host offered that tool can let its model
 * call it.
 */
export const answerChannelLabels: Readonly<Record<AnswerChannel, string>> = {
  decisions: "Decisions",
  slack: "Slack",
  teams: "Teams",
  irc: "IRC",
  mcpApp: "the MCP app's answer tool",
  mcpAgent: "an MCP client",
};

/** Priority values: 0 none, 1 urgent … 4 low. */
export const priorityLabels = ["No priority", "Urgent", "High", "Medium", "Low"] as const;

export function priorityLabel(priority: number | null | undefined): string {
  return (
    (priority !== null && priority !== undefined && priorityLabels[priority]) || priorityLabels[0]
  );
}

/** The web app's page for an issue, or null without its origin. */
export function issueUrl(web: string | null, identifier: string): string | null {
  return web ? `${web}/issues/${encodeURIComponent(identifier)}` : null;
}

/** The web app's page for a decision, or null without its origin. */
export function decisionUrl(web: string | null, identifier: string): string | null {
  return web ? `${web}/decisions/${encodeURIComponent(identifier)}` : null;
}
