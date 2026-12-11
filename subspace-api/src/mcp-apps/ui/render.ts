/** Draws the controller's state. Every string from the API goes in as text. */
import { decisionUrl, issueUrl, priorityLabel } from "../contract";
import { notesLimit } from "../../decision-constants";
import type { Controller, Frame, State } from "./controller";
import {
  contextExcerpt,
  decisionActions,
  decisionHeading,
  linkedIssue,
  numberedOptions,
  outcomeNotes,
  provenance,
  recordedBy,
  statusLabel,
  statusLine,
  statusTone,
  type Tone,
} from "./decision-model";
import { type Child, h } from "./dom";
import {
  assigneeLabel,
  crewLabel,
  cycleLabel,
  estimateLabel,
  issueSummary,
  personLabel,
  progressLabel,
  pullRequestLabel,
  reviewLabels,
  reviewTone,
  stateLabel,
  stateTone,
} from "./issue-model";
import { type Clock, countLabel, formatDate, formatRelative, joinParts } from "./text";
import type { Decision, Issue, Page } from "./types";

export type RenderContext = { controller: Controller; clock: () => Clock };

const button = (
  label: Child,
  onClick: () => void,
  options: {
    key: string;
    primary?: boolean;
    quiet?: boolean;
    disabled?: boolean;
    busy?: boolean;
    describedBy?: string;
    label?: string;
  },
) =>
  h(
    "button",
    {
      type: "button",
      key: options.key,
      class: ["button", options.primary && "primary", options.quiet && "quiet"],
      disabled: options.disabled,
      "aria-busy": options.busy ? "true" : undefined,
      "aria-describedby": options.describedBy,
      "aria-label": options.label,
      onClick: (event: MouseEvent) => {
        event.preventDefault();
        onClick();
      },
    },
    label,
  );

const dot = (tone: Tone) => h("span", { class: ["dot", `tone-${tone}`], "aria-hidden": "true" });

function fact(term: string, value: Child, extra?: string) {
  if (value === null || value === undefined || value === "" || value === false) return null;
  return h("div", { class: ["fact", extra] }, h("dt", null, term), h("dd", null, value));
}

function time(iso: string | null | undefined, clock: Clock, relative = true) {
  if (!iso) return null;
  const text = relative ? formatRelative(iso, clock) : formatDate(iso, clock);
  return text ? h("time", { datetime: iso }, text) : null;
}

function backBar(state: State, ctx: RenderContext) {
  if (!state.back.length) return null;
  return h(
    "nav",
    { class: "back-bar", "aria-label": "View history" },
    button([h("span", { "aria-hidden": "true" }, "←"), "Back"], () => ctx.controller.back(), {
      key: "back",
      quiet: true,
    }),
  );
}

function frameMessages(frame: Frame) {
  return [
    frame.error ? h("p", { class: "inline-error", role: "alert" }, frame.error) : null,
    frame.blockedLink
      ? h(
          "p",
          { class: "blocked-link" },
          "The link didn't open. Copy it instead: ",
          h("code", { class: "selectable" }, frame.blockedLink),
        )
      : null,
  ];
}

/**
 * Refresh is off while a Refresh or an answer is on its way, whose result is the newer read, and
 * while a page loads, which extends the list on screen.
 */
function refreshButton(state: State, ctx: RenderContext) {
  if (!ctx.controller.canCallTools()) return null;
  const refreshing = state.pending === "refresh";
  const loadingMore = state.screen.kind === "frame" && state.screen.frame.loadingMore;
  return button(refreshing ? "Refreshing…" : "Refresh", () => void ctx.controller.refresh(), {
    key: "refresh",
    quiet: true,
    disabled: state.pending !== null || loadingMore,
    busy: refreshing,
  });
}

// Issues.

/** A label's colour dot, set through the CSSOM so no inline style attribute is needed. */
function swatch(color: string | undefined) {
  const element = h("span", { class: "swatch", "aria-hidden": "true" });
  if (color && /^#[0-9a-f]{6}$/iu.test(color)) element.style.backgroundColor = color;
  return element;
}

function labelList(issue: Issue) {
  const labels = (issue.labels ?? []).filter((label) => label.state !== "archived");
  if (!labels.length) return null;
  return h(
    "ul",
    { class: "labels", role: "list" },
    labels.map((label) => h("li", { class: "label" }, swatch(label.color), label.name)),
  );
}

function issueTile(state: State, frame: Frame, issue: Issue, ctx: RenderContext) {
  const clock = ctx.clock();
  const caps = ctx.controller.capabilities();
  const url = issueUrl(frame.envelope.links.web, issue.identifier);
  const summary = issueSummary(issue);
  const reviews = reviewLabels(issue);
  const stateText = stateLabel(issue);
  return h(
    "article",
    { class: "card", "aria-labelledby": "issue-title" },
    h(
      "header",
      { class: "card-head" },
      h(
        "h1",
        { id: "issue-title", class: "title", tabindex: "-1", key: "heading" },
        h("span", { class: "identifier" }, issue.identifier),
        " ",
        issue.title,
      ),
      summary ? h("p", { class: "summary" }, summary) : null,
    ),
    h(
      "ul",
      { class: "chips", role: "list", "aria-label": "Status" },
      stateText ? h("li", { class: "chip" }, dot(stateTone(issue.state?.type)), stateText) : null,
      h("li", { class: "chip" }, priorityLabel(issue.priority)),
      issue.type === "tracker" ? h("li", { class: "chip" }, "Tracker") : null,
      issue.blocked ? h("li", { class: "chip tone-text-danger" }, "Blocked") : null,
      issue.archivedAt ? h("li", { class: "chip" }, "Archived") : null,
    ),
    h(
      "dl",
      { class: "facts" },
      fact("Assignee", assigneeLabel(issue)),
      fact(
        "Owner",
        issue.owner && issue.owner.userId !== issue.assignee?.userId
          ? personLabel(issue.owner)
          : null,
      ),
      fact("Crew", crewLabel(issue)),
      fact("Project", issue.projectKey),
      fact("Tracker", issue.parent ? `${issue.parent.identifier} · ${issue.parent.title}` : null),
      fact("Labels", labelList(issue)),
      fact("Cycle", cycleLabel(issue)),
      fact("Estimate", estimateLabel(issue)),
      fact("Due", issue.dueDate ? formatDate(issue.dueDate, clock) : null),
      fact("Progress", progressLabel(issue)),
      fact("Pull requests", pullRequestLabel(issue.pullRequestSummary)),
      fact(
        "Review",
        reviews.length
          ? h(
              "ul",
              { class: "plain-list", role: "list" },
              reviews.map((line) => h("li", null, dot(reviewTone(issue)), line)),
            )
          : null,
        "wide",
      ),
      fact("Updated", time(issue.lastActivityAt ?? issue.updatedAt, clock)),
    ),
    h(
      "div",
      { class: "actions" },
      url
        ? button("Open in Subspace", () => void ctx.controller.openUrl(url), {
            key: "open",
            primary: true,
          })
        : null,
      refreshButton(state, ctx),
      caps.message
        ? button("Ask about this", () => void ctx.controller.askAbout(issue), {
            key: "ask",
            quiet: true,
          })
        : null,
    ),
    frameMessages(frame),
  );
}

function listHeader(
  state: State,
  ctx: RenderContext,
  title: string,
  page: Page<unknown>,
  noun: string,
) {
  return h(
    "header",
    { class: "list-head" },
    h("h1", { class: "title", tabindex: "-1", key: "heading" }, title),
    h("span", { class: "count" }, countLabel(page.items.length, noun, Boolean(page.nextCursor))),
    refreshButton(state, ctx),
  );
}

/** Show more is off while a page loads, and while a Refresh or an answer is on its way. */
function moreButton(frame: Frame, page: Page<unknown>, ctx: RenderContext) {
  if (!page.nextCursor || !ctx.controller.canCallTools()) return null;
  return h(
    "div",
    { class: "list-foot" },
    button(frame.loadingMore ? "Loading…" : "Show more", () => void ctx.controller.nextPage(), {
      key: "more",
      quiet: true,
      disabled: frame.loadingMore || ctx.controller.state.pending !== null,
      busy: frame.loadingMore,
    }),
  );
}

function emptyList(title: string, detail: string) {
  return h(
    "div",
    { class: "list-empty" },
    h("p", { class: "state-title" }, title),
    h("p", { class: "muted" }, detail),
  );
}

function issueList(state: State, frame: Frame, page: Page<Issue>, ctx: RenderContext) {
  const isQueue = frame.envelope.view === "queue";
  const title = isQueue ? "Your queue" : "Issues";
  return h(
    "section",
    { class: "list", "aria-label": title },
    listHeader(state, ctx, title, page, "issue"),
    page.items.length
      ? h(
          "ul",
          { class: "rows", role: "list" },
          page.items.map((issue, index) =>
            h(
              "li",
              null,
              h(
                "button",
                {
                  type: "button",
                  class: "row",
                  key: `row:${index}`,
                  onClick: () => void ctx.controller.openIssue(issue.identifier),
                },
                h(
                  "span",
                  { class: "row-main" },
                  h("span", { class: "identifier" }, issue.identifier),
                  h("span", { class: "row-title" }, issue.title),
                ),
                h(
                  "span",
                  { class: "row-meta" },
                  dot(stateTone(issue.state?.type)),
                  joinParts([
                    stateLabel(issue),
                    priorityLabel(issue.priority),
                    personLabel(issue.assignee) ?? "Unassigned",
                  ]),
                ),
              ),
            ),
          ),
        )
      : isQueue
        ? emptyList("Your queue is clear", "No open issues are assigned to you.")
        : emptyList("No issues match", "Try different filters in the chat."),
    moreButton(frame, page, ctx),
    frameMessages(frame),
  );
}

// Decisions.

function decisionList(state: State, frame: Frame, page: Page<Decision>, ctx: RenderContext) {
  const viewer = frame.envelope.viewer.id;
  return h(
    "section",
    { class: "list", "aria-label": "Decisions" },
    listHeader(state, ctx, "Decisions", page, "decision"),
    page.items.length
      ? h(
          "ul",
          { class: "rows", role: "list" },
          page.items.map((decision, index) => {
            const mine =
              decision.status === "proposed" && !!viewer && decision.assigneeId === viewer;
            const yours = decision.status === "proposed" && decision.canAnswer === true;
            return h(
              "li",
              null,
              h(
                "button",
                {
                  type: "button",
                  class: ["row", mine && "mine"],
                  key: `row:${index}`,
                  onClick: () => void ctx.controller.openDecision(decision.identifier),
                },
                h(
                  "span",
                  { class: "row-main" },
                  h("span", { class: "identifier" }, decision.identifier),
                  h("span", { class: "row-title" }, decision.title),
                  mine ? h("span", { class: "badge" }, "Assigned to you") : null,
                ),
                h(
                  "span",
                  { class: "row-meta" },
                  dot(statusTone(decision.status)),
                  joinParts([
                    statusLabel(decision),
                    !mine && yours ? "You can answer" : null,
                    decision.projectKey,
                    decision.status === "proposed" && decision.assignee && !mine
                      ? decision.assignee.displayName
                      : null,
                  ]),
                ),
              ),
            );
          }),
        )
      : emptyList("No decisions match", "Try different filters in the chat."),
    moreButton(frame, page, ctx),
    frameMessages(frame),
  );
}

function notesForm(frame: Frame, decision: Decision, ctx: RenderContext) {
  const draft = frame.decision.draft;
  if (!draft) return null;
  const action = decisionActions(decision).find((candidate) => candidate.key === draft.actionKey);
  if (!action) return null;
  const sending = frame.decision.sending === action.key;
  const count = h(
    "span",
    { id: "notes-count", class: "muted count" },
    `${draft.notes.length.toLocaleString("en-GB")} / ${notesLimit.toLocaleString("en-GB")}`,
  );
  const error = h(
    "p",
    { id: "notes-error", class: "field-error", role: draft.error ? "alert" : undefined },
    draft.error ?? "",
  );
  const textarea = h("textarea", {
    id: "notes",
    key: "notes",
    rows: "3",
    maxlength: String(notesLimit),
    required: true,
    disabled: sending,
    "aria-invalid": draft.error ? "true" : undefined,
    "aria-describedby": "notes-error notes-count",
    onInput: (event: Event) => {
      const value = (event.target as HTMLTextAreaElement).value;
      ctx.controller.setNotes(value);
      count.textContent = `${value.length.toLocaleString("en-GB")} / ${notesLimit.toLocaleString("en-GB")}`;
      if (!ctx.controller.frame?.decision.draft?.error && error.textContent) {
        error.textContent = "";
        error.removeAttribute("role");
        textarea.removeAttribute("aria-invalid");
      }
    },
    onKeydown: (event: KeyboardEvent) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void ctx.controller.sendDraft();
      } else if (event.key === "Escape") {
        event.preventDefault();
        ctx.controller.cancelDraft();
      }
    },
  });
  textarea.value = draft.notes;
  return h(
    "div",
    { class: "notes" },
    h("label", { for: "notes" }, action.notesLabel),
    textarea,
    h("div", { class: "notes-foot" }, error, count),
    h(
      "div",
      { class: "actions" },
      button(sending ? "Sending…" : action.sendLabel, () => void ctx.controller.sendDraft(), {
        key: "send",
        primary: true,
        disabled: !ctx.controller.canAnswer(),
        busy: sending,
      }),
      button("Cancel", () => ctx.controller.cancelDraft(), {
        key: "cancel",
        quiet: true,
        disabled: !!frame.decision.sending,
      }),
    ),
  );
}

function decisionCard(state: State, frame: Frame, decision: Decision, ctx: RenderContext) {
  const clock = ctx.clock();
  const heading = decisionHeading(decision);
  const status = statusLine(decision, clock);
  const issue = linkedIssue(decision);
  const options = numberedOptions(decision);
  const answerable = decisionActions(decision);
  // A host that relays no tool calls can't send an answer: point to Decisions instead.
  const actions = ctx.controller.canCallTools() ? answerable : [];
  const notes = outcomeNotes(decision);
  const answeredBy = provenance(decision);
  const context = contextExcerpt(decision);
  const url = decisionUrl(frame.envelope.links.web, decision.identifier);
  const viewer = frame.envelope.viewer.id;
  const assignedToYou =
    decision.status === "proposed" && !!viewer && decision.assigneeId === viewer;
  const ui = frame.decision;
  const draftKey = ui.draft?.actionKey ?? null;
  return h(
    "article",
    {
      class: "card decision",
      "aria-labelledby": "decision-title",
      "aria-busy": ui.sending ? "true" : undefined,
    },
    h(
      "header",
      { class: "card-head" },
      h(
        "h1",
        { id: "decision-title", class: "title", tabindex: "-1", key: "heading" },
        heading.title,
      ),
      heading.subline ? h("p", { class: "subline muted" }, heading.subline) : null,
      h(
        "p",
        { class: ["status", `tone-text-${status.tone}`], tabindex: "-1", key: "status" },
        dot(status.tone),
        status.text,
      ),
    ),
    ui.notice ? h("p", { class: "notice", tabindex: "-1", key: "notice" }, ui.notice) : null,
    h(
      "dl",
      { class: "facts" },
      fact("Recorded by", recordedBy(decision), "wide"),
      fact(
        "Issue",
        issue
          ? h(
              "button",
              {
                type: "button",
                class: "link",
                key: "issue-link",
                onClick: () => void ctx.controller.openIssue(issue.identifier),
              },
              `${issue.identifier} · ${issue.title}`,
            )
          : null,
        "wide",
      ),
      fact("Project", decision.project?.name ?? decision.projectKey),
      fact(
        "Assigned to",
        decision.status === "proposed"
          ? assignedToYou
            ? h("strong", null, "You")
            : (decision.requiredApprover?.displayName ?? decision.assignee?.displayName)
          : null,
      ),
      fact(
        "Decided",
        decision.status !== "proposed" ? time(decision.decidedOn, clock, false) : null,
      ),
    ),
    context ? h("p", { class: "context" }, context) : null,
    options.length
      ? h(
          "ol",
          { class: "options", "aria-label": "Options" },
          options.map(({ number, option, recommended, selected }) =>
            h(
              "li",
              { class: ["option", recommended && "recommended", selected && "selected"] },
              h("span", { class: "option-number", "aria-hidden": "true" }, String(number)),
              h(
                "div",
                { class: "option-body" },
                h(
                  "p",
                  { class: "option-label" },
                  h("span", { class: "sr-only" }, `Option ${number}: `),
                  option.label,
                  recommended ? h("span", { class: "badge" }, "Recommended") : null,
                  selected ? h("span", { class: "badge tone-text-success" }, "Chosen") : null,
                  option.notes === "required" && actions.length
                    ? h("span", { class: "badge quiet" }, "Needs notes")
                    : null,
                ),
                option.description
                  ? h("p", { class: "option-description muted" }, option.description)
                  : null,
              ),
            ),
          ),
        )
      : null,
    notes
      ? h(
          "div",
          { class: "quote" },
          h("p", { class: "quote-label muted" }, notes.label),
          h("p", null, notes.text),
        )
      : null,
    answeredBy ? h("p", { class: "provenance muted" }, answeredBy) : null,
    actions.length && !ui.draft
      ? h(
          "div",
          { class: "actions answer", role: "group", "aria-label": "Answer" },
          actions.map((action) =>
            button(
              ui.sending === action.key ? "Sending…" : action.label,
              () => void ctx.controller.choose(action.key),
              {
                key: action.key,
                primary: action.primary,
                // Off exactly when the controller would ignore the press.
                disabled: !ctx.controller.canAnswer(),
                busy: ui.sending === action.key,
              },
            ),
          ),
        )
      : null,
    actions.length && draftKey ? notesForm(frame, decision, ctx) : null,
    answerable.length && !actions.length
      ? h("p", { class: "muted" }, url ? "Answer this in Decisions." : "Answer this in Subspace.")
      : null,
    ui.error ? h("p", { class: "inline-error", role: "alert" }, ui.error) : null,
    h(
      "div",
      { class: "actions utility" },
      url
        ? button("Open in Decisions", () => void ctx.controller.openUrl(url), {
            key: "open",
            quiet: true,
          })
        : null,
      refreshButton(state, ctx),
    ),
    frameMessages(frame),
  );
}

// States.

function loading(label: string) {
  return h(
    "div",
    { class: "state", "aria-busy": "true" },
    h("p", { class: "state-title" }, label),
    h(
      "div",
      { class: "skeleton", "aria-hidden": "true" },
      h("span", null),
      h("span", null),
      h("span", { class: "short" }),
    ),
  );
}

function emptyState() {
  return h(
    "div",
    { class: "state" },
    h("p", { class: "state-title" }, "Open this in Subspace"),
    h("p", { class: "muted" }, "There's nothing to show here. The details are in the chat."),
  );
}

function problemState(state: State, ctx: RenderContext) {
  const screen = state.screen;
  if (screen.kind !== "problem") return null;
  const { problem } = screen;
  const retry = ctx.controller.canCallTools() ? screen.retry : null;
  const denied = problem.status === 403;
  return h(
    "div",
    { class: "state" },
    h("h1", { class: "state-title", tabindex: "-1", key: "heading" }, problem.title),
    problem.detail ? h("p", { class: "muted" }, problem.detail) : null,
    denied
      ? h(
          "p",
          { class: "muted" },
          retry
            ? "Ask a project member for access, then refresh."
            : "Ask a project member for access.",
        )
      : null,
    retry
      ? h(
          "div",
          { class: "actions" },
          button(denied ? "Refresh" : "Try again", () => void ctx.controller.refresh(), {
            key: "retry",
            quiet: true,
          }),
        )
      : null,
  );
}

export function render(state: State, ctx: RenderContext): Node {
  const screen = state.screen;
  let body: Node | null;
  switch (screen.kind) {
    case "loading":
      body = loading(screen.label);
      break;
    case "empty":
      body = emptyState();
      break;
    case "problem":
      body = problemState(state, ctx);
      break;
    case "frame": {
      const { frame } = screen;
      const { envelope } = frame;
      switch (envelope.view) {
        case "issue":
          body = issueTile(state, frame, envelope.result, ctx);
          break;
        case "decision":
          body = decisionCard(state, frame, envelope.result, ctx);
          break;
        case "decisions":
          body = decisionList(state, frame, envelope.result, ctx);
          break;
        case "queue":
        case "issues":
          body = issueList(state, frame, envelope.result, ctx);
          break;
      }
      break;
    }
  }
  const fragment = document.createDocumentFragment();
  const back = backBar(state, ctx);
  if (back) fragment.appendChild(back);
  if (body) fragment.appendChild(body);
  return fragment;
}

/** What the live region should say now, if anything. */
export function announcement(state: State): string {
  const screen = state.screen;
  if (screen.kind === "frame") return screen.frame.decision.announcement ?? "";
  if (screen.kind === "problem") return joinParts([screen.problem.title, screen.problem.detail]);
  return "";
}
