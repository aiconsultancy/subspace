import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import {
  approvalTarget,
  ChoiceResolutionFields,
  type DecisionChoices,
  requestDesignChanges,
} from "./decision-choices";
import {
  changeDecision,
  DecisionRef,
  getDecision,
  listDecisions,
  Query as DecisionQuery,
  type StatusChange,
} from "./decisions";
import { type Member, memberKind } from "./identity";
import { Version } from "./initiative-contract";
import { IssueQuery } from "./issue-contract";
import { getIssue, listIssues, memberQueue } from "./issues";
import { problem } from "./problems";
import { PageQuery, Paragraph, Ref } from "./validation";

/**
 * MCP Apps (the `io.modelcontextprotocol/ui` extension): the one view resource, and the tools that
 * show issues and decisions in it and answer decisions from it. Hosts that do not render the view
 * get the same results as text. See docs/changes/mcp-apps/README.md.
 */

export const viewExtension = "io.modelcontextprotocol/ui";
export const viewMimeType = "text/html;profile=mcp-app";
/** The tools only a host that renders the view can use, so the agent listener does not offer them. */
export const viewTools: ReadonlySet<string> = new Set([
  "subspace_show",
  "subspace_answer_decision",
]);

const defaultBundle = join(import.meta.dir, "../dist/mcp-apps/subspace-views.html");
// The view needs no network: it reaches Subspace only through the host's tool calls.
const viewMeta = {
  ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
};

export interface ViewBundle {
  readonly uri: string;
  readonly html: string;
}
const bundles = new Map<string, ViewBundle | null>();

/**
 * The built view, read once from MCP_APPS_BUNDLE (relative to the working directory) or
 * `dist/mcp-apps/subspace-views.html`. Its URI names the SHA-256 of its bytes, so each build gets
 * a new one. Null when the file is missing or empty, which is logged once.
 */
export function viewBundle(env: NodeJS.ProcessEnv = process.env): ViewBundle | null {
  const configured = env.MCP_APPS_BUNDLE?.trim();
  const path = configured ? resolve(configured) : defaultBundle;
  const known = bundles.get(path);
  if (known !== undefined) return known;
  let bytes: Buffer | null = null;
  try {
    bytes = readFileSync(path);
  } catch {
    bytes = null;
  }
  const bundle = bytes?.byteLength
    ? {
        uri: `ui://subspace/views/v1/${createHash("sha256").update(bytes).digest("hex")}.html`,
        html: bytes.toString("utf8"),
      }
    : null;
  if (!bundle)
    Effect.runSync(
      Effect.logWarning(
        `The MCP Apps view is missing, so MCP tools return text only. Build it with bun run build:mcp-apps or set MCP_APPS_BUNDLE: ${path}`,
      ),
    );
  bundles.set(path, bundle);
  return bundle;
}

/** The server capability that advertises the view, or nothing without one. */
export const viewCapabilities = () => (viewBundle() ? { [viewExtension]: {} } : undefined);

/** The `resources/list` entries: the view, when it is built. */
export function viewResources() {
  const bundle = viewBundle();
  return bundle
    ? [
        {
          uri: bundle.uri,
          name: "subspace-views",
          title: "Subspace views",
          description: "Interactive views of Subspace issues and decisions.",
          mimeType: viewMimeType,
          _meta: viewMeta,
        },
      ]
    : [];
}

/** The `resources/read` result for the view's URI, or null for any other URI. */
export function readViewResource(uri: string) {
  const bundle = viewBundle();
  return bundle && uri === bundle.uri
    ? { contents: [{ uri, mimeType: viewMimeType, text: bundle.html, _meta: viewMeta }] }
    : null;
}

/** A tool's `_meta`, which names the view and who may call the tool, while the view is built. */
export const viewToolMeta = (visibility: readonly ("model" | "app")[]) => () => {
  const bundle = viewBundle();
  return bundle ? { ui: { resourceUri: bundle.uri, visibility } } : undefined;
};

/**
 * MCP_APPS_WEB_URL: the web app's HTTPS origin, which views and summaries link to, with no path
 * or trailing slash. Null when unset; any other value is refused.
 */
export function webOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.MCP_APPS_WEB_URL?.trim();
  if (!value) return null;
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "https:" || url.origin !== value)
    throw new Error(
      "MCP_APPS_WEB_URL must be the web app's HTTPS origin, such as https://subspace.example.com: lower-case host and optional port, with no path or trailing slash",
    );
  return value;
}

let configuredWeb: { raw: string | undefined; origin: string | null } | undefined;
function webLink() {
  const raw = process.env.MCP_APPS_WEB_URL;
  if (!configuredWeb || configuredWeb.raw !== raw) configuredWeb = { raw, origin: webOrigin() };
  return configuredWeb.origin;
}
// Refuse a bad MCP_APPS_WEB_URL when the API starts, as its other settings are.
webLink();

/** A tool result whose text, a summary for hosts that show text, differs from its data. */
export class ToolText {
  constructor(
    readonly text: string,
    readonly structuredContent: Readonly<Record<string, unknown>>,
  ) {}
}

/** A decision without the answer comment, which the MCP decision reads never return. */
export function redactDecisionComment<T extends { answerNotes: unknown }>(decision: T) {
  const { answerNotes: _answerNotes, ...visible } = decision;
  return visible;
}

const views = ["issue", "queue", "issues", "decision", "decisions"] as const;
type View = (typeof views)[number];
const viewFields: Record<View, readonly string[]> = {
  issue: ["issue"],
  queue: ["limit", "cursor"],
  issues: ["filters"],
  decision: ["decisionId"],
  decisions: ["filters"],
};

/** The selector as it is decoded. `show` checks that only the view's own fields are present. */
export const ShowInput = Schema.Struct({
  view: Schema.Literals(views),
  issue: Schema.optional(Ref),
  ...PageQuery,
  filters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  decisionId: Schema.optional(DecisionRef),
});

/** The advertised selector: one flat object, because some hosts refuse a top-level union. */
export const ShowSchema = Schema.Struct({
  view: Schema.Literals(views).annotate({
    description:
      "What to show: one issue, your queue of open assigned issues, a list of issues, one decision or a list of decisions.",
  }),
  issue: Schema.optionalKey(Ref),
  ...PageQuery,
  filters: Schema.optionalKey(
    Schema.Union([IssueQuery, DecisionQuery]).annotate({
      description:
        "The issues view takes the filters of subspace_list_issues; the decisions view takes those of subspace_list_decisions.",
    }),
  ),
  decisionId: Schema.optionalKey(
    DecisionRef.annotate({ description: "A decision UUID or identifier, such as D-00042-EXA." }),
  ),
});

export const showDescription =
  "Show Subspace work to the person you are helping: one issue, their queue, a list of issues, one decision or a list of decisions. Hosts that render MCP Apps show an interactive view; others get a short text summary. It reads the current records with your access and changes nothing. Set view and only that view's fields: issue takes issue; queue takes limit and cursor; issues and decisions take filters, as subspace_list_issues and subspace_list_decisions do; decision takes decisionId.";

type Envelope = { readonly view: View } & Readonly<Record<string, unknown>>;

/** The result: a Markdown summary, and the envelope the view draws from. */
function reply(member: Member, query: Envelope, result: unknown, text: string) {
  return new ToolText(text, {
    schemaVersion: 1,
    view: query.view,
    query,
    result,
    viewer: { id: member.id, kind: memberKind(member) },
    links: { web: webLink() },
  });
}

const filtersOf = <S extends Schema.Decoder<unknown>>(schema: S, view: View, filters: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(filters ?? {}).pipe(
    Effect.mapError(() => problem(400, `Check the filters of the ${view} view.`)),
  );

/** `subspace_show`: re-reads the selected records through the read tools' services. */
export function show(member: Member, input: typeof ShowInput.Type) {
  return Effect.gen(function* () {
    const { view, ...fields } = input;
    const foreign = Object.keys(fields).filter((key) => !viewFields[view].includes(key));
    if (foreign.length)
      return yield* Effect.fail(
        problem(400, `The ${view} view does not take ${foreign.join(", ")}.`),
      );
    const web = webLink();
    switch (view) {
      case "issue": {
        if (!input.issue) return yield* Effect.fail(problem(400, "The issue view needs issue."));
        const issue = yield* getIssue(member, input.issue);
        return reply(member, input, issue, issueText(issue, web));
      }
      case "queue": {
        const page = yield* memberQueue(member, pageQuery(input));
        return reply(member, input, page, issueListText("Your queue", page, web));
      }
      case "issues": {
        const filters = yield* filtersOf(IssueQuery, view, input.filters);
        const page = yield* listIssues(member, filters);
        return reply(member, input, page, issueListText("Issues", page, web));
      }
      case "decision": {
        if (!input.decisionId)
          return yield* Effect.fail(problem(400, "The decision view needs decisionId."));
        const decision = redactDecisionComment(yield* getDecision(member, input.decisionId));
        return reply(member, input, decision, decisionText(decision, web));
      }
      case "decisions": {
        const filters = yield* filtersOf(DecisionQuery, view, input.filters);
        const page = yield* listDecisions(member, filters);
        const visible = { ...page, items: page.items.map(redactDecisionComment) };
        return reply(member, input, visible, decisionListText(visible, web));
      }
    }
  });
}

const pageQuery = ({ limit, cursor }: { limit?: number; cursor?: string }) => ({
  ...(limit === undefined ? {} : { limit }),
  ...(cursor === undefined ? {} : { cursor }),
});

export const AnswerInput = Schema.Struct({
  decisionId: DecisionRef,
  version: Version.annotate({ description: "The decision version the view shows." }),
  status: Schema.Literals(["accepted", "rejected"]),
  selectedOptionId: ChoiceResolutionFields.selectedOptionId,
  notes: Schema.optionalKey(Paragraph(2000)).annotateKey({
    description:
      "The person's comment, or the changes requested of a document. Up to 2,000 characters.",
  }),
});

export const answerDescription =
  "The Subspace decision view's answer control, for the person using the view. Agents use subspace_set_decision_status instead.";

/**
 * The status change for an answer from the view. Notes become the requested changes when the
 * person asks for changes to a design or document, and the answer comment otherwise.
 */
export function viewAnswer(
  choices: typeof DecisionChoices.Type | null | undefined,
  input: typeof AnswerInput.Type,
): typeof StatusChange.Type {
  const { status, version, selectedOptionId, notes } = input;
  const changeRequest = approvalTarget(choices) && selectedOptionId === requestDesignChanges;
  return {
    status,
    version,
    ...(selectedOptionId === undefined ? {} : { selectedOptionId }),
    ...(notes === undefined
      ? {}
      : changeRequest
        ? { revisionNotes: notes }
        : { answerNotes: notes }),
  };
}

/** Where an answer came from, which the decision service records with the outcome. */
type AnswerProvenance = { readonly channel: "mcpApp" };

/** Answers through the decision service as the view's channel. */
function answerFromView(member: Member, decisionId: string, change: typeof StatusChange.Type) {
  const answerProvenance: AnswerProvenance = { channel: "mcpApp" };
  // The cast goes once the decision service declares answerProvenance on a status change.
  return changeDecision(member, decisionId, {
    ...change,
    answerProvenance,
  } as typeof StatusChange.Type);
}

/**
 * `subspace_answer_decision`: answers at the version the view showed, so an answer from an old
 * view is refused as stale, and returns the decision envelope read after the write.
 */
export function answerDecision(member: Member, input: typeof AnswerInput.Type) {
  return Effect.gen(function* () {
    const current = yield* getDecision(member, input.decisionId);
    yield* answerFromView(member, input.decisionId, viewAnswer(current.choices, input));
    const decision = redactDecisionComment(yield* getDecision(member, input.decisionId));
    return reply(
      member,
      { view: "decision", decisionId: input.decisionId },
      decision,
      decisionText(decision, webLink()),
    );
  });
}

// Summaries. They read well in a terminal: one line per record, with the web link when known.

const priorities = ["No priority", "Urgent", "High", "Medium", "Low"];
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const linked = (web: string | null, path: string, identifier: string) =>
  web ? `[${identifier}](${web}/${path}/${encodeURIComponent(identifier)})` : identifier;
const more = (nextCursor: string | null) => (nextCursor ? [`More: cursor ${nextCursor}`] : []);

type IssueLine = {
  identifier: string;
  title: string;
  state: { name: string };
  priority: number;
  assignee: { displayName: string } | null;
};
const issueLine = (issue: IssueLine, identifier = issue.identifier) =>
  [
    identifier,
    issue.title,
    issue.state.name,
    priorities[issue.priority] ?? priorities[0],
    issue.assignee?.displayName ?? "Unassigned",
  ].join(" · ");

export function issueText(issue: IssueLine & { summary: string | null }, web: string | null) {
  return [
    issueLine(issue),
    ...(issue.summary ? [issue.summary] : []),
    ...(web ? [`${web}/issues/${encodeURIComponent(issue.identifier)}`] : []),
  ].join("\n");
}

export function issueListText(
  heading: string,
  page: { items: readonly IssueLine[]; nextCursor: string | null },
  web: string | null,
) {
  if (!page.items.length) return `${heading}: no issues.`;
  return [
    `${heading}:`,
    ...page.items.map((issue) => `- ${issueLine(issue, linked(web, "issues", issue.identifier))}`),
    ...more(page.nextCursor),
  ].join("\n");
}

type DecisionLine = { identifier: string; title: string; status: string };
const decisionLine = (decision: DecisionLine, identifier = decision.identifier) =>
  [identifier, decision.title, capitalised(decision.status)].join(" · ");

export function decisionText(
  decision: DecisionLine & {
    version: number;
    canAnswer: boolean;
    choices?: typeof DecisionChoices.Type | null;
    selectedOptionId?: string | null;
    assignee?: { displayName: string } | null;
  },
  web: string | null,
) {
  const { choices } = decision;
  const assigned = decision.assignee ? ` · Assigned to ${decision.assignee.displayName}` : "";
  const lines = [decisionLine(decision) + assigned];
  const selected = choices?.options.find(({ id }) => id === decision.selectedOptionId);
  if (decision.status !== "proposed") {
    if (selected) lines.push(`Selected: ${selected.label}`);
  } else {
    if (choices) {
      lines.push("Options:");
      for (const option of choices.options)
        lines.push(
          `- ${option.id}: ${option.label}${option.id === choices.recommendedOptionId ? " (recommended)" : ""}`,
        );
    }
    const approval = approvalTarget(choices);
    const answer = approval
      ? `select ${approval.approve} to approve, or reject with ${requestDesignChanges} and revisionNotes to ask for changes`
      : choices
        ? "accept one option by its ID, or reject the proposal"
        : "accept or reject it";
    lines.push(
      decision.canAnswer
        ? `To answer at version ${decision.version} with subspace_set_decision_status, ${answer}.`
        : "You cannot answer this decision.",
    );
  }
  if (web) lines.push(`${web}/decisions/${encodeURIComponent(decision.identifier)}`);
  return lines.join("\n");
}

export function decisionListText(
  page: { items: readonly DecisionLine[]; nextCursor: string | null },
  web: string | null,
) {
  if (!page.items.length) return "Decisions: none.";
  return [
    "Decisions:",
    ...page.items.map(
      (decision) => `- ${decisionLine(decision, linked(web, "decisions", decision.identifier))}`,
    ),
    ...more(page.nextCursor),
  ].join("\n");
}
