/**
 * The view's state and actions, without the DOM or the SDK, so the flows can be tested with a
 * fake host. The renderer draws `state` and calls these methods; the bridge feeds in what the
 * host sends.
 */
import {
  answerArguments,
  decisionActions,
  type AnswerAction,
  modelContextLine,
  validateNotes,
} from "./decision-model";
import {
  decisionUrl,
  firstPageQuery,
  isDecision,
  isRecord,
  issueUrl,
  nextPageQuery,
  type Parsed,
  parseToolResult,
  type Problem,
  showQueryFrom,
} from "./envelope";
import { askPrompt } from "./issue-model";
import type { Decision, Envelope, Issue, Links, Page, ShowQuery, ToolResult } from "./types";

export const showTool = "subspace_show";
export const answerTool = "subspace_answer_decision";

export type HostCapabilities = {
  tools: boolean;
  links: boolean;
  message: boolean;
  modelContext: boolean;
};

export interface Host {
  capabilities(): HostCapabilities;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** Resolves false when the host refused to open the link. */
  openLink(url: string): Promise<boolean>;
  sendMessage(text: string): Promise<boolean>;
  updateModelContext(text: string): Promise<void>;
}

export type Draft = { actionKey: string; notes: string; error: string | null };

export type DecisionUi = {
  draft: Draft | null;
  sending: string | null;
  error: string | null;
  /** Shown above the card: a stale answer, or an answer that left the proposal open. */
  notice: string | null;
  /** Announced once after an answer was saved. */
  announcement: string | null;
};

export type Frame = {
  envelope: Envelope;
  decision: DecisionUi;
  loadingMore: boolean;
  /** A failed refresh, page or link, shown without losing what is on screen. */
  error: string | null;
  /** A link the host would not open, offered as text instead. */
  blockedLink: string | null;
  /** The key of the control to focus after the next render. */
  focus: string | null;
};

export type Screen =
  | { kind: "loading"; label: string }
  | { kind: "empty" }
  | { kind: "problem"; problem: Problem; retry: ShowQuery | null }
  | { kind: "frame"; frame: Frame };

export type State = {
  screen: Screen;
  /** Earlier screens for Back, newest last. */
  back: Frame[];
  refreshing: boolean;
};

export const changedNotice = "This decision changed. Review it again.";
export const recordedNotice =
  "Your answer was recorded. The proposal stays open for other answers.";
const unconfirmed = "Couldn't confirm your answer. Refresh to check whether it was saved.";
const unreachable = "Couldn't reach Subspace. Try again.";

const freshDecisionUi = (): DecisionUi => ({
  draft: null,
  sending: null,
  error: null,
  notice: null,
  announcement: null,
});

function frameOf(envelope: Envelope, focus: string | null = null): Frame {
  return {
    envelope,
    decision: freshDecisionUi(),
    loadingMore: false,
    error: null,
    blockedLink: null,
    focus,
  };
}

function loadingLabel(query: Record<string, unknown> | null | undefined): string {
  if (!query) return "Loading…";
  if (query.view === "issue" && typeof query.issue === "string") return `Loading ${query.issue}…`;
  if (query.view === "decision" && typeof query.decisionId === "string")
    return `Loading ${query.decisionId}…`;
  if (query.view === "queue") return "Loading your queue…";
  if (query.view === "decisions") return "Loading decisions…";
  if (query.view === "issues") return "Loading issues…";
  return "Loading…";
}

function problemMessage(problem: Problem, fallback: string) {
  return problem.detail || fallback;
}

export class Controller {
  state: State = { screen: { kind: "loading", label: "Loading…" }, back: [], refreshing: false };
  private listeners = new Set<(state: State) => void>();
  /** Tool results that arrive after a newer request started are dropped. */
  private generation = 0;
  /** The model's `subspace_show` arguments, to retry a failed result. */
  private input: ShowQuery | null = null;

  constructor(private readonly host: Host) {}

  subscribe(listener: (state: State) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(next: Partial<State>) {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener(this.state);
  }

  private setFrame(update: (frame: Frame) => Frame) {
    const screen = this.state.screen;
    if (screen.kind !== "frame") return;
    this.set({ screen: { kind: "frame", frame: update(screen.frame) } });
  }

  get frame(): Frame | null {
    return this.state.screen.kind === "frame" ? this.state.screen.frame : null;
  }

  capabilities() {
    return this.host.capabilities();
  }

  /** Without tool calls the view shows only what the model's call returned, plus web links. */
  canCallTools() {
    return this.host.capabilities().tools;
  }

  // Host notifications.

  /** `ui/notifications/tool-input`: the selector, before the result arrives. */
  receiveInput(args: Record<string, unknown> | undefined) {
    this.input = showQueryFrom(args);
    if (this.state.screen.kind === "loading")
      this.set({ screen: { kind: "loading", label: loadingLabel(args) } });
  }

  /** `ui/notifications/tool-result`: what the model's call returned. */
  receiveResult(result: ToolResult | null | undefined) {
    this.generation += 1;
    this.set({
      ...this.screenFor(parseToolResult(result), this.input),
      back: [],
      refreshing: false,
    });
  }

  /** `ui/notifications/tool-cancelled`. */
  receiveCancelled() {
    if (this.state.screen.kind === "loading") this.set({ screen: { kind: "empty" } });
  }

  private screenFor(parsed: Parsed, retry: ShowQuery | null, focus: string | null = null) {
    if (parsed.kind === "view")
      return { screen: { kind: "frame", frame: frameOf(parsed.envelope, focus) } as Screen };
    if (parsed.kind === "problem")
      return { screen: { kind: "problem", problem: parsed.problem, retry } as Screen };
    return { screen: { kind: "empty" } as Screen };
  }

  // Reading.

  private async show(query: ShowQuery): Promise<Parsed | null> {
    try {
      return parseToolResult(await this.host.callTool(showTool, query));
    } catch {
      return null;
    }
  }

  /** Open an issue or decision from a list or a card, with Back to return. */
  async open(query: ShowQuery) {
    const current = this.frame;
    const generation = ++this.generation;
    this.set({
      screen: { kind: "loading", label: loadingLabel(query) },
      back: current ? [...this.state.back, { ...current, focus: null }] : this.state.back,
    });
    const parsed = await this.show(query);
    if (generation !== this.generation) return;
    if (!parsed) {
      this.set({
        screen: {
          kind: "problem",
          problem: {
            status: null,
            title: "Couldn't reach Subspace",
            detail: "Check the connection and try again.",
            currentVersion: null,
          },
          retry: query,
        },
      });
      return;
    }
    this.set(this.screenFor(parsed, query, "heading"));
  }

  /** Open an issue here, or in Subspace when the host relays no tool calls. */
  openIssue(identifier: string) {
    if (!this.canCallTools()) return this.openInWeb((links) => issueUrl(links, identifier));
    return this.open({ view: "issue", issue: identifier });
  }

  /** Open a decision here, or in Decisions when the host relays no tool calls. */
  openDecision(identifier: string) {
    if (!this.canCallTools()) return this.openInWeb((links) => decisionUrl(links, identifier));
    return this.open({ view: "decision", decisionId: identifier });
  }

  private async openInWeb(url: (links: Links) => string | null) {
    const frame = this.frame;
    if (frame) await this.openUrl(url(frame.envelope.links));
  }

  back() {
    const back = [...this.state.back];
    const previous = back.pop();
    if (!previous) return;
    this.generation += 1;
    this.set({
      screen: { kind: "frame", frame: { ...previous, focus: "heading" } },
      back,
      refreshing: false,
    });
  }

  /** Read the current view again; keep it on screen until the new read arrives. */
  async refresh() {
    if (!this.canCallTools()) return;
    const screen = this.state.screen;
    if (screen.kind === "problem" && screen.retry) {
      const retry = screen.retry;
      const generation = ++this.generation;
      this.set({ screen: { kind: "loading", label: loadingLabel(retry) } });
      const parsed = await this.show(retry);
      if (generation !== this.generation) return;
      this.set(parsed ? this.screenFor(parsed, retry, "heading") : { screen });
      return;
    }
    const frame = this.frame;
    if (!frame || this.state.refreshing) return;
    const query = firstPageQuery(frame.envelope.query);
    const generation = ++this.generation;
    this.set({ refreshing: true });
    const parsed = await this.show(query);
    if (generation !== this.generation) return;
    if (parsed?.kind === "view") {
      this.set({
        screen: { kind: "frame", frame: frameOf(parsed.envelope, "refresh") },
        refreshing: false,
      });
    } else if (
      parsed?.kind === "problem" &&
      (parsed.problem.status === 403 || parsed.problem.status === 404)
    ) {
      this.set({ ...this.screenFor(parsed, query), refreshing: false });
    } else {
      this.set({ refreshing: false });
      this.setFrame((current) => ({
        ...current,
        error:
          parsed?.kind === "problem" ? problemMessage(parsed.problem, unreachable) : unreachable,
      }));
    }
  }

  /** Append the next page of a list. */
  async nextPage() {
    const frame = this.frame;
    if (!frame || frame.loadingMore || !this.canCallTools()) return;
    const page = frame.envelope.result as Page<unknown>;
    if (!isRecord(page) || typeof page.nextCursor !== "string") return;
    const generation = this.generation;
    const query = nextPageQuery(frame.envelope.query, page.nextCursor);
    const firstNew = page.items.length;
    this.setFrame((current) => ({ ...current, loadingMore: true, error: null }));
    const parsed = await this.show(query);
    if (generation !== this.generation) return;
    if (parsed?.kind === "view" && parsed.envelope.view === frame.envelope.view) {
      const next = parsed.envelope.result as Page<unknown>;
      this.setFrame((current) => ({
        ...current,
        loadingMore: false,
        // Keep the first page's selector, so Refresh reads from the top again.
        envelope: {
          ...parsed.envelope,
          query: current.envelope.query,
          result: { items: [...page.items, ...next.items], nextCursor: next.nextCursor },
        },
        focus: `row:${firstNew}`,
      }));
      return;
    }
    this.setFrame((current) => ({
      ...current,
      loadingMore: false,
      error: parsed?.kind === "problem" ? problemMessage(parsed.problem, unreachable) : unreachable,
    }));
  }

  // Links and chat.

  async openUrl(url: string | null) {
    if (!url) return;
    let opened = false;
    try {
      opened = await this.host.openLink(url);
    } catch {
      opened = false;
    }
    this.setFrame((frame) => ({ ...frame, blockedLink: opened ? null : url }));
  }

  openIssueInSubspace(issue: Issue) {
    const frame = this.frame;
    return frame ? this.openUrl(issueUrl(frame.envelope.links, issue.identifier)) : undefined;
  }

  openDecisionInSubspace(decision: Decision) {
    const frame = this.frame;
    return frame ? this.openUrl(decisionUrl(frame.envelope.links, decision.identifier)) : undefined;
  }

  /** Put a question about the issue in the chat. Only ever called from a click. */
  async askAbout(issue: Issue) {
    if (!this.host.capabilities().message) return;
    try {
      const sent = await this.host.sendMessage(askPrompt(issue));
      if (!sent)
        this.setFrame((frame) => ({ ...frame, error: "The chat didn't accept the message." }));
    } catch {
      this.setFrame((frame) => ({ ...frame, error: "The chat didn't accept the message." }));
    }
  }

  // Answering decisions.

  private currentDecision(): Decision | null {
    const frame = this.frame;
    return frame && frame.envelope.view === "decision" && isDecision(frame.envelope.result)
      ? frame.envelope.result
      : null;
  }

  private setDecisionUi(update: (ui: DecisionUi) => Partial<DecisionUi>, focus?: string | null) {
    this.setFrame((frame) => ({
      ...frame,
      decision: { ...frame.decision, ...update(frame.decision) },
      ...(focus !== undefined ? { focus } : {}),
    }));
  }

  /** Keep the typed notes without redrawing, so typing never loses focus. */
  setNotes(notes: string) {
    const frame = this.frame;
    if (!frame?.decision.draft) return;
    frame.decision.draft.notes = notes;
    if (frame.decision.draft.error && validateNotes(notes, "required") === null)
      frame.decision.draft.error = null;
  }

  cancelDraft() {
    const key = this.frame?.decision.draft?.actionKey ?? null;
    this.setDecisionUi(() => ({ draft: null, error: null }), key);
  }

  /** A button press: open the notes field when the option needs notes, otherwise send. */
  async choose(actionKey: string) {
    const decision = this.currentDecision();
    const frame = this.frame;
    if (!decision || !frame || frame.decision.sending || !this.canCallTools()) return;
    const action = decisionActions(decision).find((candidate) => candidate.key === actionKey);
    if (!action) return;
    if (action.notes === "required") {
      const draft = frame.decision.draft;
      if (draft?.actionKey !== action.key) {
        this.setDecisionUi(
          () => ({ draft: { actionKey: action.key, notes: "", error: null }, error: null }),
          "notes",
        );
        return;
      }
    }
    await this.send(decision, action);
  }

  /** Send the open notes field's answer. */
  async sendDraft() {
    const draft = this.frame?.decision.draft;
    if (draft) await this.choose(draft.actionKey);
  }

  private async send(decision: Decision, action: AnswerAction) {
    const frame = this.frame;
    if (!frame) return;
    const notes = frame.decision.draft?.actionKey === action.key ? frame.decision.draft.notes : "";
    if (action.notes) {
      const problem = validateNotes(notes, action.notes);
      if (problem) {
        this.setDecisionUi(
          (ui) => ({ draft: ui.draft && { ...ui.draft, error: problem } }),
          "notes",
        );
        return;
      }
    }
    const generation = ++this.generation;
    this.setDecisionUi(() => ({ sending: action.key, error: null, notice: null }));
    let parsed: Parsed | null;
    try {
      parsed = parseToolResult(
        await this.host.callTool(answerTool, answerArguments(decision, action, notes)),
      );
    } catch {
      parsed = null;
    }
    if (generation !== this.generation) return;
    if (
      parsed?.kind === "view" &&
      parsed.envelope.view === "decision" &&
      isDecision(parsed.envelope.result)
    ) {
      const answered = parsed.envelope.result;
      const line = modelContextLine(answered);
      const stillOpen = answered.status === "proposed";
      this.set({
        screen: {
          kind: "frame",
          frame: {
            ...frameOf(parsed.envelope, "status"),
            decision: {
              ...freshDecisionUi(),
              notice: stillOpen ? recordedNotice : null,
              announcement: stillOpen ? recordedNotice : line,
            },
          },
        },
      });
      if (line && !stillOpen && this.host.capabilities().modelContext)
        await this.host.updateModelContext(line).catch(() => undefined);
      return;
    }
    if (parsed?.kind === "problem" && parsed.problem.status === 409) {
      await this.reread(decision);
      return;
    }
    if (
      parsed?.kind === "problem" &&
      (parsed.problem.status === 403 || parsed.problem.status === 401)
    ) {
      this.setDecisionUi(() => ({
        sending: null,
        error: problemMessage(parsed.problem, parsed.problem.title),
      }));
      return;
    }
    this.setDecisionUi(
      () => ({
        sending: null,
        error:
          parsed?.kind === "problem" ? problemMessage(parsed.problem, unconfirmed) : unconfirmed,
      }),
      action.notes ? "notes" : action.key,
    );
  }

  /** After a stale answer: read the decision again and say it changed. */
  private async reread(decision: Decision) {
    const frame = this.frame;
    const query: ShowQuery =
      frame?.envelope.view === "decision"
        ? frame.envelope.query
        : { view: "decision", decisionId: decision.id };
    const generation = ++this.generation;
    const parsed = await this.show(query);
    if (generation !== this.generation) return;
    if (parsed?.kind === "view") {
      this.set({
        screen: {
          kind: "frame",
          frame: {
            ...frameOf(parsed.envelope, "notice"),
            decision: { ...freshDecisionUi(), notice: changedNotice, announcement: changedNotice },
          },
        },
      });
      return;
    }
    this.setDecisionUi(
      () => ({ sending: null, draft: null, error: `${changedNotice} Refresh to read it.` }),
      "refresh",
    );
  }

  /** Forget the focus request once the renderer has applied it. */
  focusApplied() {
    const frame = this.frame;
    if (frame) frame.focus = null;
  }
}
