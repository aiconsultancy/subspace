import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Context, Effect, Redacted, Schema } from "effect";
import type { Config } from "./config";
import { approvalTarget, ChoiceResolutionFields, type DecisionChoices } from "./decision-choices";
import { notesLimit, requestDesignChanges } from "./decision-constants";
import {
  changeDecision,
  DecisionRef,
  getDecision,
  listDecisions,
  Query as DecisionQuery,
  redactDecisionComment,
} from "./decisions";
import { type Member, memberKind } from "./identity";
import { Version } from "./initiative-contract";
import { IssueQuery } from "./issue-contract";
import { getIssue, listIssues, memberQueue } from "./issues";
import {
  type AnswerArguments,
  decisionUrl,
  type Envelope,
  issueUrl,
  priorityLabel,
  schemaVersion,
  type ShowQuery,
  type ViewName,
  viewNames,
} from "./mcp-apps/contract";
import { problem } from "./problems";
import { PageQuery, Paragraph, Ref, Uuid } from "./validation";

/**
 * MCP Apps (the `io.modelcontextprotocol/ui` extension): the one view resource, and the tools that
 * show issues and decisions in it and answer decisions from it. Only a session whose host declared
 * the extension at `initialize` is offered the view and its answer tool; every other client gets
 * the same results as text. See docs/changes/mcp-apps/README.md.
 */

export const viewExtension = "io.modelcontextprotocol/ui";
export const viewMimeType = "text/html;profile=mcp-app";

const ClientViews = Schema.Struct({
  extensions: Schema.Struct({
    [viewExtension]: Schema.Struct({ mimeTypes: Schema.Array(Schema.Unknown) }),
  }),
});

/**
 * Whether a client's `initialize` capabilities declare the extension with the view's MIME type,
 * which the extension requires of a host that renders views (ext-apps reads the same field with
 * `getUiCapability`).
 */
export const declaresViews = (capabilities: unknown) =>
  Schema.is(ClientViews)(capabilities) &&
  capabilities.extensions[viewExtension].mimeTypes.includes(viewMimeType);

// The view needs no network: it reaches Subspace only through the host's tool calls.
const viewMeta = {
  ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
};

export interface ViewBundle {
  readonly uri: string;
  readonly html: string;
}

/**
 * What a listener serves of MCP Apps: the built view, if any, the web app's origin, and the secret
 * that signs the MCP sessions through which hosts that declared the extension use the view.
 */
export interface McpViews {
  readonly bundle: ViewBundle | null;
  readonly webOrigin: string | null;
  readonly sessionSecret: Redacted.Redacted<string>;
}

/**
 * The MCP Apps views of the listener serving a request. The main listener provides them, read
 * once at start from `config.mcpApps`. Anywhere else they are off (null): the MCP endpoint offers
 * no view tool, extension, resource or session, as on the agent listener, whose fleet agents'
 * harnesses render no views.
 */
export const McpViews = Context.Reference<McpViews | null>("subspace/McpViews", {
  defaultValue: () => null,
});

/**
 * The views from `config.mcpApps`, reading the built view once. Its URI names the SHA-256 of its
 * bytes, so each build gets a new one. A missing or empty file is logged, and leaves no bundle.
 * Without MCP_SESSION_SECRET, sessions are signed with a key made here, so they end when the API
 * restarts and only this process accepts them.
 */
export function loadViews({ bundlePath, webOrigin, sessionSecret }: Config["mcpApps"]) {
  return Effect.gen(function* () {
    const secret =
      sessionSecret ??
      (yield* Effect.sync(() => Redacted.make(randomBytes(32).toString("base64url"))));
    const bytes = yield* Effect.sync(() => {
      try {
        return readFileSync(bundlePath);
      } catch {
        return null;
      }
    });
    if (!bytes?.byteLength) {
      yield* Effect.logWarning(
        `The MCP Apps view is missing, so MCP tools return text only. Build it with bun run build:mcp-apps or set MCP_APPS_BUNDLE: ${bundlePath}`,
      );
      return { bundle: null, webOrigin, sessionSecret: secret } satisfies McpViews;
    }
    const uri = `ui://subspace/views/v1/${createHash("sha256").update(bytes).digest("hex")}.html`;
    const bundle = { uri, html: bytes.toString("utf8") };
    return { bundle, webOrigin, sessionSecret: secret } satisfies McpViews;
  });
}

// Each `bundle` below is the view a request may use: null unless its session negotiated MCP Apps.

/** The server capability that advertises the view, or nothing without one. */
export const viewCapabilities = (bundle: ViewBundle | null) =>
  bundle ? { [viewExtension]: {} } : undefined;

/** The `resources/list` entries: the view, when it is built. */
export function viewResources(bundle: ViewBundle | null) {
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
export function readViewResource(bundle: ViewBundle | null, uri: string) {
  return bundle && uri === bundle.uri
    ? { contents: [{ uri, mimeType: viewMimeType, text: bundle.html, _meta: viewMeta }] }
    : null;
}

/** Who may call a tool of the view: the model, the view or both. */
export type ViewVisibility = readonly ("model" | "app")[];

/** A tool's `_meta`, which names the view and who may call the tool, while the view is built. */
export const viewToolMeta = (bundle: ViewBundle | null, visibility: ViewVisibility) =>
  bundle ? { ui: { resourceUri: bundle.uri, visibility } } : undefined;

/** A tool result whose text, a summary for hosts that show text, differs from its data. */
export class ToolText {
  constructor(
    readonly text: string,
    readonly structuredContent: Readonly<Record<string, unknown>>,
  ) {}
}

const viewFields: Record<ViewName, readonly string[]> = {
  issue: ["issue"],
  queue: ["limit", "cursor"],
  issues: ["filters"],
  decision: ["decisionId"],
  decisions: ["filters"],
};

/** The selector as it is decoded. `show` checks that only the view's own fields are present. */
export const ShowInput = Schema.Struct({
  view: Schema.Literals(viewNames),
  issue: Schema.optional(Ref),
  ...PageQuery,
  filters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  decisionId: Schema.optional(DecisionRef),
});

/** The advertised selector: one flat object, because some hosts refuse a top-level union. */
export const ShowSchema = Schema.Struct({
  view: Schema.Literals(viewNames).annotate({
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

/** The result: a Markdown summary, and the envelope the view draws from. */
function reply(
  member: Member,
  query: ShowQuery,
  result: unknown,
  summary: (web: string | null) => string,
) {
  return Effect.gen(function* () {
    const web = (yield* McpViews)?.webOrigin ?? null;
    const envelope: Envelope = {
      schemaVersion,
      view: query.view,
      query,
      result,
      viewer: { id: member.id, kind: memberKind(member) },
      links: { web },
    };
    return new ToolText(summary(web), envelope);
  });
}

const filtersOf = <S extends Schema.Decoder<unknown>>(
  schema: S,
  view: ViewName,
  filters: unknown,
) =>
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
    switch (view) {
      case "issue": {
        if (!input.issue) return yield* Effect.fail(problem(400, "The issue view needs issue."));
        const issue = yield* getIssue(member, input.issue);
        return yield* reply(member, input, issue, (web) => issueText(issue, web));
      }
      case "queue": {
        const page = yield* memberQueue(member, pageQuery(input));
        return yield* reply(member, input, page, (web) => issueListText("Your queue", page, web));
      }
      case "issues": {
        const filters = yield* filtersOf(IssueQuery, view, input.filters);
        const page = yield* listIssues(member, filters);
        return yield* reply(member, input, page, (web) => issueListText("Issues", page, web));
      }
      case "decision": {
        if (!input.decisionId)
          return yield* Effect.fail(problem(400, "The decision view needs decisionId."));
        const decision = redactDecisionComment(yield* getDecision(member, input.decisionId));
        return yield* reply(member, input, decision, (web) => decisionText(decision, web));
      }
      case "decisions": {
        const filters = yield* filtersOf(DecisionQuery, view, input.filters);
        const page = yield* listDecisions(member, filters);
        const visible = { ...page, items: page.items.map(redactDecisionComment) };
        return yield* reply(member, input, visible, (web) => decisionListText(visible, web));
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
  approvalRuleVersion: Schema.optionalKey(Uuid).annotateKey({
    description:
      "For a design or document approval under a reviewer rule, the approvalProgress.ruleVersion the view shows.",
  }),
  status: Schema.Literals(["accepted", "rejected"]),
  selectedOptionId: ChoiceResolutionFields.selectedOptionId,
  answerNotes: Schema.optionalKey(Paragraph(notesLimit)).annotateKey({
    description: "The person's comment. Up to 2,000 characters.",
  }),
  revisionNotes: Schema.optionalKey(Paragraph(notesLimit)).annotateKey({
    description: `The changes the person asks of a design or document, with ${requestDesignChanges}. Up to 2,000 characters.`,
  }),
});

export const answerDescription =
  "The Subspace decision view's own answer tool, for the person using the view. An agent answering for a person uses subspace_set_decision_status with onBehalf instead. An answer names the decision version the view showed and, for a design or document approval under a reviewer rule, the approval rule version it showed; if either has changed, the answer is refused as stale. The server cannot tell a call to this tool from the person's answer in the view, so it records the answer as reported by the host.";

/**
 * `subspace_answer_decision`: answers at the decision version and approval rule version the view
 * showed, so an answer from an old view is refused as stale, records the `mcpApp` channel as the
 * host reported it, and returns the decision envelope.
 */
export function answerDecision(member: Member, { decisionId, ...change }: AnswerArguments) {
  return Effect.gen(function* () {
    const decision = redactDecisionComment(
      yield* changeDecision(member, decisionId, change, { channel: "mcpApp" }),
    );
    return yield* reply(member, { view: "decision", decisionId }, decision, (web) =>
      decisionText(decision, web),
    );
  });
}

// Summaries. They read well in a terminal: one line per record, with the web link when known.

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const linked = (identifier: string, url: string | null) =>
  url ? `[${identifier}](${url})` : identifier;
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
    priorityLabel(issue.priority),
    issue.assignee?.displayName ?? "Unassigned",
  ].join(" · ");

export function issueText(issue: IssueLine & { summary: string | null }, web: string | null) {
  const url = issueUrl(web, issue.identifier);
  return [issueLine(issue), ...(issue.summary ? [issue.summary] : []), ...(url ? [url] : [])].join(
    "\n",
  );
}

export function issueListText(
  heading: string,
  page: { items: readonly IssueLine[]; nextCursor: string | null },
  web: string | null,
) {
  if (!page.items.length) return `${heading}: no issues.`;
  return [
    `${heading}:`,
    ...page.items.map(
      (issue) => `- ${issueLine(issue, linked(issue.identifier, issueUrl(web, issue.identifier)))}`,
    ),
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
  const url = decisionUrl(web, decision.identifier);
  if (url) lines.push(url);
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
      (decision) =>
        `- ${decisionLine(decision, linked(decision.identifier, decisionUrl(web, decision.identifier)))}`,
    ),
    ...more(page.nextCursor),
  ].join("\n");
}
