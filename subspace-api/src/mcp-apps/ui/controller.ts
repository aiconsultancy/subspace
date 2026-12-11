/**
 * The view's state and actions, without the DOM or the SDK, so the flows can be tested with a
 * fake host. The renderer draws `state` and calls these methods; the bridge feeds in what the
 * host sends.
 */
import { answerTool, decisionUrl, issueUrl, showTool } from "../contract";
import {
  answerArguments,
  decisionActions,
  type AnswerAction,
  modelContextLine,
  validateNotes,
} from "./decision-model";
import {
  firstPageQuery,
  listPage,
  nextPageQuery,
  type Parsed,
  parseToolResult,
  type Problem,
  showQueryFrom,
  withNextPage,
} from "./envelope";
import { askPrompt } from "./issue-model";
import type { Decision, Envelope, Issue, ShowQuery, ToolResult } from "./types";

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
  /**
   * The Refresh, answer or page load whose call has not returned, which holds off the others, so
   * none can drop or overwrite another's result. The call clears it when it returns, whichever
   * screen is showing by then.
   */
  pending: "refresh" | "answer" | "page" | null;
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

/** What `latest` resolves with when a newer request started while the call ran. */
const stale = Symbol("stale");

export class Controller {
  state: State = {
    screen: { kind: "loading", label: "Loading…" },
    back: [],
    pending: null,
  };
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

  /**
   * Whether this card can answer at all: the host relays tool calls and the server offered this
   * client the answer tool. Without either, the card points to Decisions instead of its buttons.
   */
  canAnswerHere() {
    return this.canCallTools() && this.frame?.envelope.answerTool === true;
  }

  /**
   * Whether a press on Refresh, Show more or an answer would be sent now: not while a Refresh, an
   * answer or a page load, from this card or one left behind, is on its way. Those buttons are off
   * whenever it is false.
   */
  idle() {
    return this.state.pending === null && this.canCallTools();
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
    this.set({ ...this.screenFor(parseToolResult(result), this.input), back: [] });
  }

  /** `ui/notifications/tool-cancelled`. */
  receiveCancelled() {
    if (this.state.screen.kind === "loading") this.set({ screen: { kind: "empty" } });
  }

  private screenFor(
    parsed: Parsed,
    retry: ShowQuery | null,
    focus: string | null = null,
  ): Pick<State, "screen"> {
    if (parsed.kind === "view")
      return { screen: { kind: "frame", frame: frameOf(parsed.envelope, focus) } };
    if (parsed.kind === "problem")
      return { screen: { kind: "problem", problem: parsed.problem, retry } };
    return { screen: { kind: "empty" } };
  }

  /**
   * Calls a tool and resolves with its result, null when the host couldn't reach Subspace, or
   * `stale` when a newer request started meanwhile, so a late result never replaces newer content.
   * Each call makes older ones stale.
   */
  private async latest(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Parsed | null | typeof stale> {
    const generation = ++this.generation;
    let parsed: Parsed | null;
    try {
      parsed = parseToolResult(await this.host.callTool(name, args));
    } catch {
      parsed = null;
    }
    return generation === this.generation ? parsed : stale;
  }

  // Reading.

  /**
   * Open an issue or decision from a list or a card, with Back to return. Opening drops the result
   * of an answer on its way, so Back shows the card as it was read, without "Sending…".
   */
  async open(query: ShowQuery) {
    const current = this.frame;
    const left = current && {
      ...current,
      decision: { ...current.decision, sending: null },
      focus: null,
    };
    this.set({
      screen: { kind: "loading", label: loadingLabel(query) },
      back: left ? [...this.state.back, left] : this.state.back,
    });
    const parsed = await this.latest(showTool, query);
    if (parsed === stale) return;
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
    if (!this.canCallTools()) return this.openInWeb((web) => issueUrl(web, identifier));
    return this.open({ view: "issue", issue: identifier });
  }

  /** Open a decision here, or in Decisions when the host relays no tool calls. */
  openDecision(identifier: string) {
    if (!this.canCallTools()) return this.openInWeb((web) => decisionUrl(web, identifier));
    return this.open({ view: "decision", decisionId: identifier });
  }

  private async openInWeb(url: (web: string | null) => string | null) {
    const frame = this.frame;
    if (frame) await this.openUrl(url(frame.envelope.links.web));
  }

  back() {
    const back = [...this.state.back];
    const previous = back.pop();
    if (!previous) return;
    this.generation += 1;
    this.set({ screen: { kind: "frame", frame: { ...previous, focus: "heading" } }, back });
  }

  /**
   * Read the current view again; keep it on screen until the new read arrives. Refused unless
   * `idle`: the call on its way gives the newer read or extends this one. A view that failed
   * to open can always be retried: whatever is still on its way was left behind, and is dropped.
   */
  async refresh() {
    if (!this.canCallTools()) return;
    const screen = this.state.screen;
    if (screen.kind === "problem" && screen.retry) {
      const retry = screen.retry;
      this.set({ screen: { kind: "loading", label: loadingLabel(retry) } });
      const parsed = await this.latest(showTool, retry);
      if (parsed === stale) return;
      this.set(parsed ? this.screenFor(parsed, retry, "heading") : { screen });
      return;
    }
    const frame = this.frame;
    if (!frame || !this.idle()) return;
    const query = firstPageQuery(frame.envelope.query);
    this.set({ pending: "refresh" });
    const parsed = await this.latest(showTool, query);
    // Clear it before drawing, so the focus can land on Refresh.
    this.set({ pending: null });
    if (parsed === stale) return;
    if (parsed?.kind === "view") {
      this.set({ screen: { kind: "frame", frame: frameOf(parsed.envelope, "refresh") } });
    } else if (
      parsed?.kind === "problem" &&
      (parsed.problem.status === 403 || parsed.problem.status === 404)
    ) {
      this.set(this.screenFor(parsed, query));
    } else {
      this.setFrame((current) => ({
        ...current,
        error:
          parsed?.kind === "problem" ? problemMessage(parsed.problem, unreachable) : unreachable,
      }));
    }
  }

  /** Append the next page of a list. Refused unless `idle`, like Refresh and the answers. */
  async nextPage() {
    const frame = this.frame;
    if (!frame || !this.idle()) return;
    const page = listPage(frame.envelope);
    if (!page?.nextCursor) return;
    const query = nextPageQuery(frame.envelope.query, page.nextCursor);
    this.setFrame((current) => ({ ...current, error: null }));
    this.set({ pending: "page" });
    const parsed = await this.latest(showTool, query);
    this.set({ pending: null });
    if (parsed === stale) return;
    const envelope = parsed?.kind === "view" ? withNextPage(frame.envelope, parsed.envelope) : null;
    if (envelope) {
      this.setFrame((current) => ({ ...current, envelope, focus: `row:${page.items.length}` }));
      return;
    }
    this.setFrame((current) => ({
      ...current,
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
    return frame ? this.openUrl(issueUrl(frame.envelope.links.web, issue.identifier)) : undefined;
  }

  openDecisionInSubspace(decision: Decision) {
    const frame = this.frame;
    return frame
      ? this.openUrl(decisionUrl(frame.envelope.links.web, decision.identifier))
      : undefined;
  }

  /** Ask the chat about the issue, by its identifier only. Only ever called from a click. */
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
    const envelope = this.frame?.envelope;
    return envelope?.view === "decision" ? envelope.result : null;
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

  /**
   * A button press: open the notes field when the option needs notes, otherwise send. Refused
   * unless `idle`.
   */
  async choose(actionKey: string) {
    const decision = this.currentDecision();
    const frame = this.frame;
    if (!decision || !frame || !this.idle() || !this.canAnswerHere()) return;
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
    this.set({ pending: "answer" });
    this.setDecisionUi(() => ({ sending: action.key, error: null, notice: null }));
    const parsed = await this.latest(answerTool, answerArguments(decision, action, notes));
    if (parsed !== stale && parsed?.kind === "problem" && parsed.problem.status === 409) {
      // The answer is not settled until the decision has been read again.
      await this.reread(decision);
      return;
    }
    // Once the answer's call returns, a Refresh reads what the answer left. Clear it before
    // drawing, so the focus can land on a control that is on.
    this.set({ pending: null });
    if (parsed === stale) return;
    if (parsed?.kind === "view" && parsed.envelope.view === "decision") {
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

  /** After a stale answer: read the decision again and say it changed. Ends the answer. */
  private async reread(decision: Decision) {
    const frame = this.frame;
    const query: ShowQuery =
      frame?.envelope.view === "decision"
        ? frame.envelope.query
        : { view: "decision", decisionId: decision.id };
    const parsed = await this.latest(showTool, query);
    this.set({ pending: null });
    if (parsed === stale) return;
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
