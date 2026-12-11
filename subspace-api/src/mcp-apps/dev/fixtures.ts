/**
 * Fictional data and a local stand-in for the Subspace MCP tools, for the dev harness and the
 * view's tests. Every name, identifier and address here is made up.
 */
import { notesLimit, requestDesignChanges } from "../../decision-constants";
import {
  answerTool,
  type Envelope,
  schemaVersion,
  type ShowQuery,
  showTool,
  type ViewName,
} from "../contract";
import type { Decision, Issue, ToolResult } from "../ui/types";

export const webOrigin = "https://subspace.example.com";
export const viewer = { id: "7d0a9a52-1f8e-4c55-9b0e-3c1f4a2b6e01", kind: "human" as const };
export const viewerName = "Tamsin Reyes";

const minutes = (count: number, from: Date) =>
  new Date(from.valueOf() + count * 60_000).toISOString();

/** The version of a reviewer rule: the first rule, then one per change. */
const ruleVersion = (change: number) =>
  `5e1f0c3a-0000-4000-8000-${change.toString().padStart(12, "0")}`;

const ouzel = {
  userId: "a1b2c3d4-0000-4000-8000-000000000001",
  displayName: "Ouzel",
  username: "ouzel",
  isFormerMember: false,
  kind: "agent" as const,
  agent: { rank: "captain", fleet: "Example fleet", ship: "Kestrel", fleetId: null, shipId: null },
};
const lark = {
  userId: "a1b2c3d4-0000-4000-8000-000000000002",
  displayName: "Lark",
  username: "lark",
  isFormerMember: false,
  kind: "agent" as const,
  agent: { rank: "rearAdmiral", fleet: "Example fleet", ship: null, fleetId: null, shipId: null },
};
const tamsin = {
  userId: viewer.id,
  displayName: viewerName,
  username: "tamsin",
  isFormerMember: false,
  kind: "human" as const,
  agent: null,
};
const jonah = {
  userId: "a1b2c3d4-0000-4000-8000-000000000003",
  displayName: "Jonah Mbeki",
  username: "jonah",
  isFormerMember: false,
  kind: "human" as const,
  agent: null,
};

const state = (type: string, name: string) => ({ id: `state-${type}`, type, name });
const labels = {
  irc: { id: "label-irc", name: "irc", color: "#3f7fd0", state: "active" },
  reliability: { id: "label-reliability", name: "reliability", color: "#c2410c", state: "active" },
  design: { id: "label-design", name: "design", color: "#7c3aed", state: "active" },
  docs: { id: "label-docs", name: "docs", color: "#15803d", state: "active" },
};

function issue(fields: Partial<Issue> & Pick<Issue, "identifier" | "title">, now: Date): Issue {
  return {
    id: `issue-${fields.identifier}`,
    type: "issue",
    summary: null,
    description: null,
    projectKey: "NAV",
    state: state("unstarted", "Todo"),
    assignee: null,
    owner: null,
    priority: 3,
    estimate: null,
    dueDate: null,
    labels: [],
    blocked: false,
    archivedAt: null,
    updatedAt: minutes(-90, now),
    lastActivityAt: minutes(-90, now),
    cycle: null,
    relayedCrew: null,
    pullRequestSummary: null,
    parent: null,
    ...fields,
  };
}

export function issues(now: Date): Issue[] {
  return [
    issue(
      {
        identifier: "NAV-12",
        title: "Retry IRC reconnects",
        summary:
          "Reconnect to the fleet's IRC network with backoff when the link drops, without losing queued messages.",
        description:
          "## Why\n\nCaptains lose **minutes** of context when the network blips.\n\n- Back off from 1 s to 60 s\n- Keep the outbound queue\n",
        state: state("started", "In progress"),
        assignee: ouzel,
        owner: tamsin,
        priority: 2,
        estimate: 3,
        labels: [labels.irc, labels.reliability],
        cycle: { number: 12, state: "current" },
        relayedCrew: { name: "Vireo", model: "Claude Sonnet 5" },
        pullRequestSummary: {
          total: 2,
          open: 1,
          closed: 0,
          merged: 1,
          closingPending: 0,
          checksState: null,
          lastObservedAt: minutes(-30, now),
        },
        humanApproval: {
          items: [
            {
              documentReference: "NAV-12-D1",
              documentType: "design",
              title: "Reconnect behaviour",
              revision: 3,
              status: "approved",
              decisionReference: "D-00031-EXA",
            },
          ],
          allMet: true,
        },
        parent: {
          identifier: "NAV-4",
          title: "IRC reliability",
          state: state("started", "In progress"),
        },
        lastActivityAt: minutes(-125, now),
      },
      now,
    ),
    issue(
      {
        identifier: "NAV-15",
        title: "Show a reconnect banner in Channels",
        summary: "Tell people when Channels is reconnecting and when messages are waiting to send.",
        state: state("unstarted", "Todo"),
        assignee: tamsin,
        priority: 1,
        labels: [labels.design],
        dueDate: "2026-12-18",
        humanApproval: {
          items: [
            {
              documentReference: "NAV-15-D2",
              documentType: "design",
              title: "Reconnect banner",
              revision: 3,
              status: "proposed",
              decisionReference: "D-00043-EXA",
            },
          ],
          allMet: false,
        },
      },
      now,
    ),
    issue(
      {
        identifier: "NAV-18",
        title: "Document the reconnect settings",
        summary: "Explain the backoff limits and the queue size in the Channels guide.",
        state: state("backlog", "Backlog"),
        assignee: tamsin,
        priority: 4,
        labels: [labels.docs],
      },
      now,
    ),
    issue(
      {
        identifier: "NAV-21",
        title: "Measure reconnect times across regions",
        state: state("triage", "Triage"),
        assignee: tamsin,
        priority: 0,
        lastActivityAt: minutes(-60 * 26, now),
      },
      now,
    ),
    issue(
      {
        identifier: "NAV-22",
        title: "Keep unsent messages across restarts",
        summary: "Store the outbound queue on disk so a restart doesn't drop messages.",
        state: state("unstarted", "Todo"),
        assignee: tamsin,
        priority: 3,
        blocked: true,
      },
      now,
    ),
    issue(
      {
        identifier: "NAV-4",
        type: "tracker",
        title: "IRC reliability",
        summary: "Groups the work that keeps Channels connected and messages delivered.",
        state: state("started", "In progress"),
        assignee: lark,
        priority: 2,
        progress: { total: 6, done: 2 },
      },
      now,
    ),
  ];
}

const project = { id: "project-nav", name: "Navigation", archived: false };
const issueRef = (identifier: string, title: string) => ({
  id: `issue-${identifier}`,
  identifier,
  title,
});

function decision(
  fields: Partial<Decision> & Pick<Decision, "identifier" | "title">,
  now: Date,
): Decision {
  return {
    id: `decision-${fields.identifier}`,
    status: "proposed",
    version: 1,
    canAnswer: false,
    hasChoices: false,
    assigneeId: null,
    assignee: null,
    requiredApprover: null,
    primaryIssueId: null,
    projectKey: "NAV",
    project,
    decidedOn: now.toISOString().slice(0, 10),
    updatedAt: minutes(-20, now),
    answerNotes: null,
    issues: { items: [], count: 0 },
    madeByType: "agent",
    madeByAgentName: "Ouzel",
    madeByAgentRank: "captain",
    madeByAgentModel: "Claude Opus 5.5",
    madeBy: null,
    recordedBy: { userId: ouzel.userId, displayName: "Ouzel", kind: "agent" },
    supersededBy: null,
    decision: "",
    context: "",
    why: "",
    choices: null,
    approvalProgress: null,
    selectedOptionId: null,
    chatExpiresAt: null,
    answerProvenance: null,
    ...fields,
  };
}

export function decisions(now: Date): Decision[] {
  const assignee = { userId: viewer.id, displayName: viewerName, kind: "human" as const };
  return [
    decision(
      {
        identifier: "D-00042-EXA",
        title: "Pick the event transport for build notifications",
        canAnswer: true,
        hasChoices: true,
        assigneeId: viewer.id,
        assignee,
        primaryIssueId: "issue-NAV-12",
        issues: { items: [issueRef("NAV-12", "Retry IRC reconnects")], count: 1 },
        why: "Build notifications reach captains **late** when the poller is busy. We need a push transport that survives a reconnect, and the choice decides what NAV-12 builds next.",
        decision: "Use one transport for build notifications.",
        choices: {
          options: [
            {
              id: "postgres-listen",
              label: "Postgres LISTEN/NOTIFY",
              description: "Uses the database we already run. No new service to operate.",
            },
            {
              id: "redis-streams",
              label: "Redis streams",
              description: "Durable and replayable, but adds a service to every fleet VM.",
              notes: "optional",
            },
            {
              id: "something-else",
              label: "Something else",
              description: "Describe the transport you want instead.",
              notes: "required",
            },
          ],
          recommendedOptionId: "postgres-listen",
        },
        chatExpiresAt: minutes(25, now),
      },
      now,
    ),
    decision(
      {
        identifier: "D-00043-EXA",
        title: "Approve the reconnect banner design",
        canAnswer: true,
        hasChoices: true,
        assigneeId: viewer.id,
        assignee,
        primaryIssueId: "issue-NAV-15",
        issues: { items: [issueRef("NAV-15", "Show a reconnect banner in Channels")], count: 1 },
        why: "The banner appears above the message list while Channels reconnects, with a count of queued messages.",
        choices: {
          options: [
            { id: "approve-design", label: "Approve design" },
            { id: "request-changes", label: "Request changes" },
          ],
          recommendedOptionId: "approve-design",
          designApproval: {
            issueId: "issue-NAV-15",
            documentId: "document-NAV-15-D2",
            documentRevision: 3,
            documentReference: "NAV-15-D2",
          },
        },
        approvalProgress: {
          mode: "any",
          approvers: [viewer.id, jonah.userId],
          approvedBy: [],
          ruleVersion: ruleVersion(1),
        },
        version: 2,
      },
      now,
    ),
    decision(
      {
        identifier: "D-00039-EXA",
        title: "Choose the local cache store",
        status: "accepted",
        version: 3,
        hasChoices: true,
        issues: { items: [issueRef("NAV-22", "Keep unsent messages across restarts")], count: 1 },
        why: "The outbound queue needs to survive restarts on laptops and fleet VMs alike.",
        choices: {
          options: [
            { id: "sqlite", label: "SQLite" },
            { id: "flat-files", label: "Flat files" },
          ],
          recommendedOptionId: "sqlite",
        },
        selectedOptionId: "sqlite",
        madeByType: "human",
        madeBy: { userId: viewer.id, displayName: viewerName, kind: "human" },
        answerNotes: "Revisit if the cache grows past 1 GB.",
        answerProvenance: {
          channel: "mcpAgent",
          agentModel: "Claude Opus 5.5",
          evidenceKind: "agentConversation",
        },
        decidedOn: minutes(-60 * 24 * 2, now).slice(0, 10),
      },
      now,
    ),
    decision(
      {
        identifier: "D-00044-EXA",
        title: "Rotate the fleet's IRC passwords monthly",
        canAnswer: true,
        assigneeId: null,
        why: "Monthly rotation limits how long a leaked password stays useful.",
        decision: "Rotate every fleet's IRC passwords on the first working day of each month.",
      },
      now,
    ),
    decision(
      {
        identifier: "D-00045-EXA",
        title: "Cap the outbound queue at 500 messages",
        canAnswer: false,
        assigneeId: jonah.userId,
        assignee: { userId: jonah.userId, displayName: jonah.displayName, kind: "human" },
        why: "A cap keeps memory bounded during long outages.",
      },
      now,
    ),
    decision(
      {
        identifier: "D-00031-EXA",
        title: "Approve the reconnect behaviour design",
        status: "accepted",
        version: 2,
        hasChoices: true,
        issues: { items: [issueRef("NAV-12", "Retry IRC reconnects")], count: 1 },
        choices: {
          options: [
            { id: "approve-design", label: "Approve design" },
            { id: "request-changes", label: "Request changes" },
          ],
          recommendedOptionId: "approve-design",
          designApproval: {
            issueId: "issue-NAV-12",
            documentId: "document-NAV-12-D1",
            documentRevision: 3,
            documentReference: "NAV-12-D1",
          },
        },
        selectedOptionId: "approve-design",
        madeByType: "human",
        madeBy: { userId: jonah.userId, displayName: jonah.displayName, kind: "human" },
        answerProvenance: { channel: "slack" },
      },
      now,
    ),
    decision(
      {
        identifier: "D-00027-EXA",
        title: "Poll GitHub for build status every minute",
        status: "superseded",
        version: 2,
        supersededBy: {
          identifier: "D-00042-EXA",
          title: "Pick the event transport for build notifications",
        },
      },
      now,
    ),
    decision(
      {
        identifier: "D-00025-EXA",
        title: "Mirror Channels to a second IRC network",
        status: "withdrawn",
        version: 2,
        withdrawalReason: "Out of scope for this cycle.",
      },
      now,
    ),
  ];
}

export type ProblemBody = {
  type: string;
  title: string;
  status: number;
  detail: string;
  currentVersion?: number;
  errors: Record<string, never>;
};

const titles: Record<number, string> = {
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
};

export function problemResult(status: number, detail: string, currentVersion?: number): ToolResult {
  const body: ProblemBody = {
    type: "about:blank",
    title: titles[status] ?? "Error",
    status,
    detail,
    ...(currentVersion !== undefined ? { currentVersion } : {}),
    errors: {},
  };
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
    isError: true,
  };
}

function envelopeResult(
  view: ViewName,
  query: ShowQuery,
  result: unknown,
  summary: string,
): ToolResult {
  const envelope: Envelope = {
    schemaVersion,
    view,
    query,
    // A copy, as over the wire: later answers must not change what a caller already holds.
    result: structuredClone(result),
    viewer,
    links: { web: webOrigin },
  };
  return {
    content: [{ type: "text", text: summary }],
    structuredContent: envelope,
    isError: false,
  };
}

/** A decision as MCP's general reads return it: without the person's private comment. */
const withoutComment = ({ answerNotes: _comment, ...visible }: Decision): Decision => visible;

const pageSize = 4;

function paged<T>(items: T[], cursor: unknown) {
  const start =
    typeof cursor === "string" && /^page-\d+$/u.test(cursor) ? Number(cursor.slice(5)) : 0;
  const slice = items.slice(start, start + pageSize);
  return {
    items: slice,
    nextCursor: start + pageSize < items.length ? `page-${start + pageSize}` : null,
  };
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** A stand-in for the server: the same tools, answered from memory. */
export class FixtureServer {
  readonly issues: Issue[];
  readonly decisions: Decision[];
  /** Issue identifiers the viewer may not read, to show the permission state. */
  readonly hidden = new Set(["NAV-99"]);
  /** How many reviewer rules have been in force, to give each change a new version. */
  private ruleChanges = 1;

  constructor(readonly now = new Date()) {
    this.issues = issues(now);
    this.decisions = decisions(now);
  }

  findDecision(reference: unknown) {
    return this.decisions.find((item) => item.id === reference || item.identifier === reference);
  }

  /** Another person edits the decision, so the view's next answer is stale. */
  touch(reference: string) {
    const found = this.findDecision(reference);
    if (found) found.version += 1;
  }

  /**
   * The project lead changes the reviewer rule of an approval, which leaves the decision's version
   * alone, so the view's next vote names a stale rule.
   */
  changeRule(reference: string) {
    const progress = this.findDecision(reference)?.approvalProgress;
    if (!progress) return false;
    this.ruleChanges += 1;
    progress.ruleVersion = ruleVersion(this.ruleChanges);
    progress.approvedBy = [];
    return true;
  }

  call(name: string, args: Record<string, unknown>): ToolResult {
    if (name === showTool) return this.show(args as ShowQuery);
    if (name === answerTool) return this.answer(args);
    return problemResult(400, `The harness has no tool named ${name}.`);
  }

  show(query: ShowQuery): ToolResult {
    switch (query.view) {
      case "issue": {
        if (this.hidden.has(String(query.issue)))
          return problemResult(403, "You can't read issues in this project.");
        const found = this.issues.find((item) => item.identifier === query.issue);
        if (!found) return problemResult(404, "Issue not found.");
        return envelopeResult("issue", query, found, `${found.identifier} · ${found.title}`);
      }
      case "queue": {
        const queue = this.issues.filter(
          (item) => item.assignee?.userId === viewer.id && item.type !== "tracker",
        );
        return envelopeResult("queue", query, paged(queue, query.cursor), "Your queue");
      }
      case "issues": {
        const filters = record(query.filters);
        const words = typeof filters.q === "string" ? filters.q.toLowerCase() : "";
        const found = this.issues.filter(
          (item) => !words || item.title.toLowerCase().includes(words),
        );
        return envelopeResult("issues", query, paged(found, filters.cursor), "Issues");
      }
      case "decision": {
        const found = this.findDecision(query.decisionId);
        if (!found) return problemResult(404, "Decision not found.");
        return envelopeResult(
          "decision",
          query,
          withoutComment(found),
          `${found.identifier} · ${found.title}`,
        );
      }
      case "decisions": {
        const filters = record(query.filters);
        return envelopeResult(
          "decisions",
          query,
          paged(this.decisions.map(withoutComment), filters.cursor),
          "Decisions",
        );
      }
      default:
        return problemResult(400, "Unknown view.");
    }
  }

  /** Mirrors the server's answer rules closely enough to exercise the card. */
  answer(args: Record<string, unknown>): ToolResult {
    const found = this.findDecision(args.decisionId);
    if (!found) return problemResult(404, "Decision not found.");
    if (found.status !== "proposed")
      return problemResult(409, "This decision is already resolved.", found.version);
    if (!found.canAnswer) return problemResult(403, "You can't answer this decision.");
    if (args.version !== found.version)
      return problemResult(409, "Read the current decision before resolving it.", found.version);
    if (
      args.approvalRuleVersion !== undefined &&
      args.approvalRuleVersion !== found.approvalProgress?.ruleVersion
    )
      return problemResult(
        409,
        "The approval rule changed. Read the current decision before voting.",
        found.version,
      );
    const status = args.status;
    const optionId = typeof args.selectedOptionId === "string" ? args.selectedOptionId : null;
    const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const notes = text(args.answerNotes);
    const changes = text(args.revisionNotes);
    if (notes.length > notesLimit || changes.length > notesLimit)
      return problemResult(400, "Keep the notes to 2,000 characters.");
    const choices = found.choices;
    const approval = choices?.designApproval ?? choices?.documentApproval;
    const option = choices?.options.find((item) => item.id === optionId);
    if (status !== "accepted" && status !== "rejected")
      return problemResult(400, "Choose accepted or rejected.");
    const changeRequest = approval && status === "rejected" && optionId === requestDesignChanges;
    if (changes && !changeRequest)
      return problemResult(400, "Revision notes belong to an approval changes request.");
    if (approval) {
      if (changeRequest) {
        if (!changes) return problemResult(400, "Describe the requested changes.");
        approval.revisionNotes = changes;
      } else if (status !== "accepted" || !option) {
        return problemResult(400, "Approve the document or request changes.");
      }
    } else if (choices) {
      if (status === "rejected" && optionId)
        return problemResult(400, "Reject the proposal without selecting an option.");
      if (status === "accepted" && !option)
        return problemResult(400, "Choose an option to accept this proposal.");
      if (option?.notes === "required" && !notes)
        return problemResult(400, "Add notes for this option.");
      found.answerNotes = notes || null;
    } else {
      found.answerNotes = notes || null;
    }
    found.status = status;
    found.selectedOptionId = optionId;
    found.version += 1;
    found.canAnswer = false;
    found.chatExpiresAt = null;
    found.decidedOn = this.now.toISOString().slice(0, 10);
    if (optionId) {
      found.madeByType = "human";
      found.madeBy = { userId: viewer.id, displayName: viewerName, kind: "human" };
    }
    found.answerProvenance = { channel: "mcpApp", agentModel: null, evidenceKind: null };
    return this.show({ view: "decision", decisionId: found.identifier });
  }
}

/** The harness's scenarios: what the model's `subspace_show` call asked for. */
export const scenarios = [
  { id: "issue", label: "Issue tile", query: { view: "issue", issue: "NAV-12" } },
  { id: "queue", label: "Your queue", query: { view: "queue", limit: 4 } },
  { id: "issues", label: "Issue search", query: { view: "issues", filters: { q: "reconnect" } } },
  {
    id: "decision",
    label: "Multiple-choice decision",
    query: { view: "decision", decisionId: "D-00042-EXA" },
  },
  {
    id: "design",
    label: "Design approval",
    query: { view: "decision", decisionId: "D-00043-EXA" },
  },
  { id: "plain", label: "Plain proposal", query: { view: "decision", decisionId: "D-00044-EXA" } },
  {
    id: "resolved",
    label: "Resolved decision",
    query: { view: "decision", decisionId: "D-00039-EXA" },
  },
  {
    id: "waiting",
    label: "Someone else's decision",
    query: { view: "decision", decisionId: "D-00045-EXA" },
  },
  { id: "decisions", label: "Decision list", query: { view: "decisions", filters: {} } },
  { id: "denied", label: "Permission denied", query: { view: "issue", issue: "NAV-99" } },
  { id: "missing", label: "Not found", query: { view: "issue", issue: "NAV-404" } },
  { id: "nodata", label: "No view data", query: null },
  { id: "loading", label: "Loading (no result)", query: { view: "issue", issue: "NAV-12" } },
] as const satisfies ReadonlyArray<{ id: string; label: string; query: ShowQuery | null }>;
