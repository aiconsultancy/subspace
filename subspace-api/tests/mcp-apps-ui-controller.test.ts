import { describe, expect, test } from "bun:test";
import { answerTool, showTool } from "../src/mcp-apps/contract";
import { FixtureServer, problemResult } from "../src/mcp-apps/dev/fixtures";
import {
  changedNotice,
  Controller,
  type Frame,
  type Host,
  type HostCapabilities,
  recordedNotice,
} from "../src/mcp-apps/ui/controller";
import { notesRequiredMessage } from "../src/mcp-apps/ui/decision-model";
import type { Decision, Issue, Page, ShowQuery, ToolResult } from "../src/mcp-apps/ui/types";

const now = new Date("2026-12-10T14:00:00Z");

type Call = { name: string; args: Record<string, unknown> };

class FakeHost implements Host {
  readonly server = new FixtureServer(now);
  readonly calls: Call[] = [];
  readonly links: string[] = [];
  readonly messages: string[] = [];
  readonly context: string[] = [];
  caps: HostCapabilities = { tools: true, links: true, message: true, modelContext: true };
  openLinks = true;
  /** Replace the next tool call's result. */
  next: ToolResult | Error | null = null;
  /** Calls held until released, by tool name, to order overlapping calls. */
  private held = new Map<string, Promise<void>>();

  /** Hold the next call to a tool; the server answers it when the returned function is called. */
  hold(name: string) {
    let release = () => {};
    this.held.set(
      name,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    return () => release();
  }

  capabilities() {
    return this.caps;
  }

  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ name, args });
    const override = this.next;
    this.next = null;
    const gate = this.held.get(name);
    if (gate) {
      this.held.delete(name);
      await gate;
    }
    if (override instanceof Error) throw override;
    return override ?? this.server.call(name, args);
  }

  async openLink(url: string) {
    this.links.push(url);
    return this.openLinks;
  }

  async sendMessage(text: string) {
    this.messages.push(text);
    return true;
  }

  async updateModelContext(text: string) {
    this.context.push(text);
  }
}

function setup(query: ShowQuery) {
  const host = new FakeHost();
  const controller = new Controller(host);
  controller.receiveInput(query);
  controller.receiveResult(host.server.show(query));
  return { host, controller };
}

function frame(controller: Controller): Frame {
  const current = controller.frame;
  if (!current) throw new Error(`Expected a frame, got ${controller.state.screen.kind}`);
  return current;
}

const decisionOf = (controller: Controller) => frame(controller).envelope.result as Decision;
const issueOf = (controller: Controller) => frame(controller).envelope.result as Issue;
const pageOf = (controller: Controller) =>
  frame(controller).envelope.result as Page<{ identifier: string }>;

describe("host results", () => {
  test("starts loading, names the item from the tool input, then draws the result", () => {
    const host = new FakeHost();
    const controller = new Controller(host);
    expect(controller.state.screen).toEqual({ kind: "loading", label: "Loading…" });
    controller.receiveInput({ view: "issue", issue: "NAV-12" });
    expect(controller.state.screen).toEqual({ kind: "loading", label: "Loading NAV-12…" });
    controller.receiveResult(host.server.show({ view: "issue", issue: "NAV-12" }));
    expect(issueOf(controller).identifier).toBe("NAV-12");
  });

  test("shows the empty state for a result without view data or a cancelled call", () => {
    const host = new FakeHost();
    const controller = new Controller(host);
    controller.receiveCancelled();
    expect(controller.state.screen.kind).toBe("empty");
    controller.receiveResult({ content: [{ type: "text", text: "NAV-12 · In progress" }] });
    expect(controller.state.screen.kind).toBe("empty");
  });

  test("a host-delivered problem can be retried with the tool input", async () => {
    const { host, controller } = setup({ view: "issue", issue: "NAV-99" });
    const screen = controller.state.screen;
    expect(screen.kind === "problem" && screen.problem.status).toBe(403);
    expect(screen.kind === "problem" && screen.retry).toEqual({ view: "issue", issue: "NAV-99" });
    host.server.hidden.clear();
    host.server.issues.push({
      ...host.server.issues[0]!,
      identifier: "NAV-99",
      title: "Now visible",
    });
    await controller.refresh();
    expect(issueOf(controller).title).toBe("Now visible");
  });
});

describe("navigation", () => {
  test("opens an issue from a list, then goes back to the list", async () => {
    const { host, controller } = setup({ view: "queue" });
    const first = pageOf(controller).items[0]!.identifier;
    await controller.openIssue(first);
    expect(host.calls.at(-1)).toEqual({ name: showTool, args: { view: "issue", issue: first } });
    expect(issueOf(controller).identifier).toBe(first);
    expect(frame(controller).focus).toBe("heading");
    expect(controller.state.back).toHaveLength(1);
    controller.back();
    expect(frame(controller).envelope.view).toBe("queue");
    expect(controller.state.back).toHaveLength(0);
  });

  test("a new host result clears Back", async () => {
    const { host, controller } = setup({ view: "queue" });
    await controller.openIssue("NAV-12");
    controller.receiveResult(host.server.show({ view: "decision", decisionId: "D-00042-EXA" }));
    expect(controller.state.back).toEqual([]);
  });

  test("appends the next page and keeps the first page's query for Refresh", async () => {
    const { host, controller } = setup({ view: "decisions", filters: {} });
    expect(pageOf(controller).items).toHaveLength(4);
    await controller.nextPage();
    expect(host.calls.at(-1)?.args).toEqual({ view: "decisions", filters: { cursor: "page-4" } });
    expect(pageOf(controller).items).toHaveLength(8);
    expect(pageOf(controller).nextCursor).toBeNull();
    expect(frame(controller).focus).toBe("row:4");
    expect(frame(controller).envelope.query).toEqual({ view: "decisions", filters: {} });
    await controller.refresh();
    expect(host.calls.at(-1)?.args).toEqual({ view: "decisions", filters: {} });
    expect(pageOf(controller).items).toHaveLength(4);
  });

  test("a page load and a Refresh wait for each other", async () => {
    const { host, controller } = setup({ view: "decisions", filters: {} });
    const releaseRefresh = host.hold(showTool);
    const refreshing = controller.refresh();
    await controller.nextPage();
    expect(host.calls).toHaveLength(1);
    releaseRefresh();
    await refreshing;
    expect(pageOf(controller).items).toHaveLength(4);

    const releasePage = host.hold(showTool);
    const paging = controller.nextPage();
    await controller.refresh();
    expect(host.calls).toHaveLength(2);
    releasePage();
    await paging;
    expect(pageOf(controller).items).toHaveLength(8);
    expect(controller.state.pending).toBeNull();
  });

  test("Back returns to a list whose page was left behind, with Refresh and Show more working", async () => {
    const { host, controller } = setup({ view: "decisions", filters: {} });
    const releasePage = host.hold(showTool);
    const paging = controller.nextPage();
    await controller.openDecision("D-00042-EXA");
    // The opened card waits for the page left behind, as it would for a Refresh.
    expect(controller.idle()).toBe(false);
    releasePage();
    await paging;
    expect(controller.state.pending).toBeNull();
    controller.back();
    expect(pageOf(controller).items).toHaveLength(4);
    await controller.refresh();
    expect(host.calls).toHaveLength(3);
    await controller.nextPage();
    expect(host.calls).toHaveLength(4);
    expect(pageOf(controller).items).toHaveLength(8);
  });

  test("keeps the content on screen when a refresh fails", async () => {
    const { host, controller } = setup({ view: "issue", issue: "NAV-12" });
    host.next = new Error("offline");
    await controller.refresh();
    expect(issueOf(controller).identifier).toBe("NAV-12");
    expect(frame(controller).error).toBe("Couldn't reach Subspace. Try again.");
    expect(controller.state.pending).toBeNull();
  });

  test("drops a result that arrives after a newer request", async () => {
    const { host, controller } = setup({ view: "queue" });
    let release: (result: ToolResult) => void = () => {};
    const slow = new Promise<ToolResult>((resolve) => {
      release = resolve;
    });
    const original = host.callTool.bind(host);
    host.callTool = async (name, args) => (args.issue === "NAV-15" ? slow : original(name, args));
    const pending = controller.openIssue("NAV-15");
    await controller.openIssue("NAV-12");
    release(host.server.show({ view: "issue", issue: "NAV-15" }));
    await pending;
    expect(issueOf(controller).identifier).toBe("NAV-12");
  });
});

describe("Refresh and answering", () => {
  const names = (host: FakeHost) => host.calls.map((call) => call.name);

  test("an answer on its way refuses Refresh, and its result stays on screen", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    const release = host.hold(answerTool);
    const answering = controller.choose("option:postgres-listen");
    expect(controller.state.pending).toBe("answer");
    expect(controller.idle()).toBe(false);
    await controller.refresh();
    expect(names(host)).toEqual([answerTool]);
    expect(controller.state.pending).toBe("answer");

    release();
    await answering;
    expect(controller.state.pending).toBeNull();
    expect(controller.idle()).toBe(true);
    expect(decisionOf(controller).status).toBe("accepted");
    expect(frame(controller).decision.announcement).toBe(
      "D-00042-EXA accepted: Postgres LISTEN/NOTIFY",
    );
    await controller.refresh();
    expect(names(host)).toEqual([answerTool, showTool]);
    expect(decisionOf(controller).status).toBe("accepted");
  });

  test("a Refresh on its way refuses answers, then both work again", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    const release = host.hold(showTool);
    const refreshing = controller.refresh();
    expect(controller.state.pending).toBe("refresh");
    expect(controller.idle()).toBe(false);
    await controller.choose("option:postgres-listen");
    await controller.choose("option:something-else");
    expect(names(host)).toEqual([showTool]);
    expect(frame(controller).decision).toMatchObject({ sending: null, draft: null });

    release();
    await refreshing;
    expect(controller.state.pending).toBeNull();
    expect(controller.idle()).toBe(true);
    expect(decisionOf(controller).status).toBe("proposed");
    await controller.choose("option:postgres-listen");
    expect(decisionOf(controller).status).toBe("accepted");
    await controller.refresh();
    expect(names(host)).toEqual([showTool, answerTool, showTool]);
    expect(controller.state.pending).toBeNull();
  });

  test("a Refresh overtaken by opening an issue clears when its call returns", async () => {
    const { host, controller } = setup({ view: "queue" });
    const release = host.hold(showTool);
    const refreshing = controller.refresh();
    await controller.openIssue("NAV-12");
    expect(issueOf(controller).identifier).toBe("NAV-12");
    expect(controller.state.pending).toBe("refresh");

    release();
    await refreshing;
    expect(controller.state.pending).toBeNull();
    expect(issueOf(controller).identifier).toBe("NAV-12");
    await controller.refresh();
    expect(host.calls.at(-1)).toEqual({ name: showTool, args: { view: "issue", issue: "NAV-12" } });
  });

  test("an answer left behind keeps the next card's answers off until its call returns", async () => {
    const { host, controller } = setup({ view: "decisions", filters: {} });
    await controller.openDecision("D-00042-EXA");
    const release = host.hold(answerTool);
    const answering = controller.choose("option:postgres-listen");
    controller.back();
    await controller.openDecision("D-00044-EXA");
    expect(decisionOf(controller).identifier).toBe("D-00044-EXA");
    // The card's buttons are off, because the press would be ignored.
    expect(controller.idle()).toBe(false);
    expect(frame(controller).decision.sending).toBeNull();
    await controller.choose("reject");
    expect(names(host)).toEqual([showTool, answerTool, showTool]);

    release();
    await answering;
    // The answer's late result is dropped, and the card it left behind takes answers again.
    expect(decisionOf(controller).identifier).toBe("D-00044-EXA");
    expect(controller.idle()).toBe(true);
    await controller.choose("reject");
    expect(names(host)).toEqual([showTool, answerTool, showTool, answerTool]);
    expect(decisionOf(controller).status).toBe("rejected");
  });

  test("Back to a card whose answer was left behind shows no stale Sending…", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    const release = host.hold(answerTool);
    const answering = controller.choose("option:postgres-listen");
    expect(frame(controller).decision.sending).toBe("option:postgres-listen");
    await controller.openIssue("NAV-12");
    release();
    await answering;

    controller.back();
    expect(decisionOf(controller).identifier).toBe("D-00042-EXA");
    expect(frame(controller).decision.sending).toBeNull();
    expect(controller.idle()).toBe(true);
    // The dropped answer was saved, so answering again reads the decision and says it changed.
    await controller.choose("option:postgres-listen");
    expect(decisionOf(controller).status).toBe("accepted");
    expect(frame(controller).decision.notice).toBe(changedNotice);
  });

  test("Back while the answer left behind is on its way keeps the card's answers off", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    const release = host.hold(answerTool);
    const answering = controller.choose("option:postgres-listen");
    await controller.openIssue("NAV-12");
    controller.back();
    expect(frame(controller).decision.sending).toBeNull();
    expect(controller.idle()).toBe(false);

    release();
    await answering;
    expect(frame(controller).decision.sending).toBeNull();
    expect(controller.idle()).toBe(true);
  });

  test("a view that failed to open can be retried while an answer left behind is on its way", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    const release = host.hold(answerTool);
    const answering = controller.choose("option:postgres-listen");
    host.next = new Error("offline");
    await controller.openIssue("NAV-12");
    expect(controller.state.screen.kind).toBe("problem");
    await controller.refresh();
    expect(issueOf(controller).identifier).toBe("NAV-12");

    release();
    await answering;
    expect(issueOf(controller).identifier).toBe("NAV-12");
    expect(controller.state.pending).toBeNull();
  });

  test("a stale answer keeps answers and Refresh off until the decision is read again", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00043-EXA" });
    host.server.touch("D-00043-EXA");
    const release = host.hold(showTool);
    const answering = controller.choose("option:approve-design");
    // Let the answer's call return its 409 and the re-read start.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(names(host)).toEqual([answerTool, showTool]);
    expect(controller.state.pending).toBe("answer");
    expect(controller.idle()).toBe(false);
    await controller.refresh();
    expect(names(host)).toEqual([answerTool, showTool]);

    release();
    await answering;
    expect(controller.state.pending).toBeNull();
    expect(frame(controller).decision).toMatchObject({ sending: null, notice: changedNotice });
  });
});

describe("a host without tool calls", () => {
  test("opens rows in the web app and makes no tool calls", async () => {
    const { host, controller } = setup({ view: "decisions", filters: {} });
    host.caps = { ...host.caps, tools: false };
    expect(controller.canCallTools()).toBe(false);
    await controller.openDecision("D-00042-EXA");
    await controller.openIssue("NAV-12");
    await controller.nextPage();
    await controller.refresh();
    expect(host.calls).toEqual([]);
    expect(host.links).toEqual([
      "https://subspace.example.com/decisions/D-00042-EXA",
      "https://subspace.example.com/issues/NAV-12",
    ]);
    expect(frame(controller).envelope.view).toBe("decisions");
  });

  test("sends no answers", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    host.caps = { ...host.caps, tools: false };
    await controller.choose("option:postgres-listen");
    expect(host.calls).toEqual([]);
    expect(decisionOf(controller).status).toBe("proposed");
  });
});

describe("a host the server offered no answer tool", () => {
  test("reads and refreshes, and sends no answers", async () => {
    const host = new FakeHost();
    const controller = new Controller(host);
    const query = { view: "decision", decisionId: "D-00042-EXA" } as const;
    controller.receiveInput(query);
    const shown = host.server.show(query);
    controller.receiveResult({
      ...shown,
      structuredContent: { ...(shown.structuredContent as object), answerTool: false },
    });
    expect(controller.canCallTools()).toBe(true);
    expect(controller.canAnswerHere()).toBe(false);
    await controller.choose("option:postgres-listen");
    expect(host.calls).toEqual([]);
    expect(decisionOf(controller).status).toBe("proposed");
  });
});

describe("links and chat", () => {
  test("opens the issue in Subspace and offers the link when the host refuses", async () => {
    const { host, controller } = setup({ view: "issue", issue: "NAV-12" });
    await controller.openIssueInSubspace(issueOf(controller));
    expect(host.links).toEqual(["https://subspace.example.com/issues/NAV-12"]);
    expect(frame(controller).blockedLink).toBeNull();
    host.openLinks = false;
    await controller.openIssueInSubspace(issueOf(controller));
    expect(frame(controller).blockedLink).toBe("https://subspace.example.com/issues/NAV-12");
  });

  test("asks about the issue only when the host takes messages", async () => {
    const { host, controller } = setup({ view: "issue", issue: "NAV-12" });
    host.caps = { ...host.caps, message: false };
    await controller.askAbout(issueOf(controller));
    expect(host.messages).toEqual([]);
    host.caps = { ...host.caps, message: true };
    await controller.askAbout(issueOf(controller));
    expect(host.messages).toEqual(["Tell me about NAV-12."]);
    // Any member or fleet agent can write the title, so it never goes into the person's message.
    expect(host.messages[0]).not.toContain(issueOf(controller).title);
  });

  test("never sends a chat message on its own", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    await controller.choose("option:postgres-listen");
    expect(host.messages).toEqual([]);
  });
});

describe("answering decisions", () => {
  test("approves the recommendation, redraws the outcome and tells the model", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    await controller.choose("option:postgres-listen");
    expect(host.calls.at(-1)).toEqual({
      name: answerTool,
      args: {
        decisionId: "decision-D-00042-EXA",
        version: 1,
        status: "accepted",
        selectedOptionId: "postgres-listen",
      },
    });
    expect(decisionOf(controller).status).toBe("accepted");
    expect(frame(controller).decision.announcement).toBe(
      "D-00042-EXA accepted: Postgres LISTEN/NOTIFY",
    );
    expect(frame(controller).focus).toBe("status");
    expect(host.context).toEqual(["D-00042-EXA accepted: Postgres LISTEN/NOTIFY"]);
  });

  test("leaves the model's context alone when the host lacks it", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00044-EXA" });
    host.caps = { ...host.caps, modelContext: false };
    await controller.choose("reject");
    expect(decisionOf(controller).status).toBe("rejected");
    expect(host.context).toEqual([]);
  });

  test("opens the notes field for a required option and checks it before sending", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    await controller.choose("option:something-else");
    expect(frame(controller).decision.draft).toEqual({
      actionKey: "option:something-else",
      notes: "",
      error: null,
    });
    expect(frame(controller).focus).toBe("notes");
    expect(host.calls.filter((call) => call.name === answerTool)).toHaveLength(0);

    await controller.sendDraft();
    expect(frame(controller).decision.draft?.error).toBe(notesRequiredMessage);
    expect(host.calls.filter((call) => call.name === answerTool)).toHaveLength(0);

    controller.setNotes("Use NATS JetStream.");
    expect(frame(controller).decision.draft?.error).toBeNull();
    await controller.sendDraft();
    expect(host.calls.at(-1)?.args).toEqual({
      decisionId: "decision-D-00042-EXA",
      version: 1,
      status: "accepted",
      selectedOptionId: "something-else",
      answerNotes: "Use NATS JetStream.",
    });
    expect(decisionOf(controller).status).toBe("accepted");
    expect(frame(controller).decision.draft).toBeNull();
    // The answer's result leaves out the private comment, as MCP's general reads do, so the
    // model's context names the outcome only.
    expect(host.context).toEqual(["D-00042-EXA accepted: Something else"]);
  });

  test("cancelling the notes returns focus to the button", async () => {
    const { controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    await controller.choose("option:something-else");
    controller.cancelDraft();
    expect(frame(controller).decision.draft).toBeNull();
    expect(frame(controller).focus).toBe("option:something-else");
  });

  test("requests design changes with notes", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00043-EXA" });
    await controller.choose("option:request-changes");
    controller.setNotes("Move the banner below the header.");
    await controller.sendDraft();
    expect(host.calls.at(-1)?.args).toEqual({
      decisionId: "decision-D-00043-EXA",
      version: 2,
      approvalRuleVersion: decisionOf(controller).approvalProgress?.ruleVersion,
      status: "rejected",
      selectedOptionId: "request-changes",
      revisionNotes: "Move the banner below the header.",
    });
    expect(decisionOf(controller).status).toBe("rejected");
    expect(host.context).toEqual([
      "D-00043-EXA changes requested: Move the banner below the header.",
    ]);
  });

  test("approves a design under the reviewer rule the card shows", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00043-EXA" });
    const rule = decisionOf(controller).approvalProgress?.ruleVersion;
    expect(rule).toEqual(expect.any(String));
    await controller.choose("option:approve-design");
    expect(host.calls.at(-1)?.args).toMatchObject({ approvalRuleVersion: rule });
    expect(decisionOf(controller).status).toBe("accepted");
    expect(host.context).toEqual(["D-00043-EXA approved: NAV-15-D2 revision 3"]);
  });

  test("a vote under a reviewer rule that has since changed re-reads the decision", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00043-EXA" });
    const shown = decisionOf(controller).approvalProgress?.ruleVersion;
    // The rule changes without a new decision version, so only the rule makes the vote stale.
    expect(host.server.changeRule("D-00043-EXA")).toBe(true);
    await controller.choose("option:approve-design");
    expect(host.calls.map((call) => call.name)).toEqual([answerTool, showTool]);
    expect(host.calls[0]?.args).toMatchObject({ version: 2, approvalRuleVersion: shown });
    expect(decisionOf(controller)).toMatchObject({ version: 2, status: "proposed" });
    expect(decisionOf(controller).approvalProgress?.ruleVersion).not.toBe(shown);
    expect(frame(controller).decision.notice).toBe(changedNotice);
    expect(host.context).toEqual([]);

    await controller.choose("option:approve-design");
    expect(decisionOf(controller).status).toBe("accepted");
  });

  test("a stale answer re-reads the decision and says it changed", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00043-EXA" });
    host.server.touch("D-00043-EXA");
    await controller.choose("option:approve-design");
    expect(host.calls.map((call) => call.name)).toEqual([answerTool, showTool]);
    expect(decisionOf(controller).version).toBe(3);
    expect(decisionOf(controller).status).toBe("proposed");
    expect(frame(controller).decision.notice).toBe(changedNotice);
    expect(frame(controller).focus).toBe("notice");
    expect(host.context).toEqual([]);
  });

  test("keeps the card and explains a refused answer", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    host.next = problemResult(403, "You can't answer this decision.");
    await controller.choose("option:postgres-listen");
    expect(decisionOf(controller).status).toBe("proposed");
    expect(frame(controller).decision.error).toBe("You can't answer this decision.");
    expect(frame(controller).decision.sending).toBeNull();
  });

  test("says the answer is unconfirmed when the call fails", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    host.next = new Error("connection reset");
    await controller.choose("reject");
    expect(frame(controller).decision.error).toBe(
      "Couldn't confirm your answer. Refresh to check whether it was saved.",
    );
    expect(frame(controller).focus).toBe("reject");
  });

  test("an answer that leaves the proposal open says so and keeps the model's context", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00042-EXA" });
    host.next = host.server.show({ view: "decision", decisionId: "D-00042-EXA" });
    await controller.choose("option:postgres-listen");
    expect(frame(controller).decision.notice).toBe(recordedNotice);
    expect(host.context).toEqual([]);
  });

  test("ignores answers for an action the card does not offer", async () => {
    const { host, controller } = setup({ view: "decision", decisionId: "D-00045-EXA" });
    await controller.choose("option:anything");
    await controller.choose("reject");
    expect(host.calls).toEqual([]);
  });
});
