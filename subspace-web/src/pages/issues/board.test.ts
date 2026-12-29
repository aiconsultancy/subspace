import { describe, expect, it } from "vitest";

import { workflows } from "@/mocks/fixtures/issues.ts";
import { issueByKey, issueStore } from "@/mocks/handlers/issues-store.ts";
import { summaryOf } from "@/mocks/handlers/issues-shapes.ts";

import { buildBoard, canMoveTo, moveTargets } from "./board.ts";

import type { BoardModel } from "./board.ts";
import type { IssueSummary } from "@/integrations/issues/types.ts";

const states = workflows["PLAT"] ?? [];

/** Platform API's issues as the list reads them: not archived. */
function platformIssues(): IssueSummary[] {
  return issueStore()
    .issues.filter(
      (issue) => issue.projectKey === "PLAT" && issue.archivedAt === null,
    )
    .map((issue) => summaryOf(issue));
}

function issue(key: string): IssueSummary {
  const record = issueByKey(key);

  if (!record) throw new Error(`No issue ${key}`);

  return summaryOf(record);
}

function state(name: string) {
  const found = states.find((item) => item.name === name);

  if (!found) throw new Error(`No state ${name}`);

  return { id: found.id, name: found.name, type: found.type };
}

const columnNames = (board: BoardModel) =>
  board.columns.map((column) => column.state.name);

const cardKeys = (board: BoardModel, name: string) =>
  board.columns
    .find((column) => column.state.name === name)
    ?.cards.map((card) => card.issue.identifier);

describe("the issue board", () => {
  it("orders states by type when each type starts at position zero", () => {
    const board = buildBoard([], {
      view: "all",
      showSubIssues: true,
      showClosed: false,
      states: [...states].reverse(),
    });

    expect(columnNames(board)).toStrictEqual([
      "Triage",
      "Backlog",
      "Todo",
      "In progress",
      "In review",
      "Done",
    ]);
  });

  it("has a column per workflow state, in the workflow's order", () => {
    const board = buildBoard(platformIssues(), {
      view: "all",
      showSubIssues: true,
      showClosed: false,
      states,
    });

    expect(columnNames(board)).toStrictEqual([
      "Triage",
      "Backlog",
      "Todo",
      "In progress",
      "In review",
      "Done",
    ]);
    expect(cardKeys(board, "Triage")).toStrictEqual(["PLAT-14"]);
  });

  it("keeps the list's order in each column", () => {
    const items = platformIssues().toReversed();

    const board = buildBoard(items, {
      view: "all",
      showSubIssues: true,
      showClosed: false,
      states,
    });

    const backlog = items
      .filter((item) => item.state.name === "Backlog")
      .map((item) => item.identifier);

    expect(cardKeys(board, "Backlog")).toStrictEqual(backlog);
  });

  it("shows the columns the view filters to", () => {
    const options = { showSubIssues: true, showClosed: false, states };

    expect(
      columnNames(buildBoard(platformIssues(), { ...options, view: "active" })),
    ).toStrictEqual(["Todo", "In progress", "In review"]);
    expect(
      columnNames(
        buildBoard(platformIssues(), { ...options, view: "backlog" }),
      ),
    ).toStrictEqual(["Backlog"]);
  });

  it("folds cancelled and duplicate into the Closed strip until shown", () => {
    const options = { view: "all", showSubIssues: true, states } as const;

    const folded = buildBoard(platformIssues(), {
      ...options,
      showClosed: false,
    });

    expect(
      folded.closed.map(({ state: closed, count }) => [closed.name, count]),
    ).toStrictEqual([
      ["Cancelled", 1],
      ["Duplicate", 1],
    ]);

    const shown = buildBoard(platformIssues(), {
      ...options,
      showClosed: true,
    });

    expect(columnNames(shown).slice(-2)).toStrictEqual([
      "Cancelled",
      "Duplicate",
    ]);
    expect(cardKeys(shown, "Duplicate")).toStrictEqual(["PLAT-16"]);
  });

  it("has no Closed strip in a view without closed work", () => {
    const board = buildBoard(platformIssues(), {
      view: "active",
      showSubIssues: true,
      showClosed: false,
      states,
    });

    expect(board.closed).toStrictEqual([]);
  });

  it("leaves sub-issues out when they are hidden, and counts them", () => {
    const items = platformIssues();
    const subIssues = items.filter((item) => item.parentId !== null).length;

    const board = buildBoard(items, {
      view: "all",
      showSubIssues: false,
      showClosed: true,
      states,
    });

    expect(board.hiddenCount).toBe(subIssues);
    expect(board.shown).toBe(items.length - subIssues);
  });

  it("names a sub-issue's parent on its card", () => {
    const board = buildBoard(platformIssues(), {
      view: "all",
      showSubIssues: true,
      showClosed: false,
      states,
    });

    const card = board.columns
      .flatMap((column) => column.cards)
      .find((item) => item.issue.identifier === "PLAT-21");

    expect(card?.parent?.identifier).toBe("PLAT-20");
  });

  it("adds a column for a state the workflow does not list", () => {
    const items = platformIssues();

    const board = buildBoard(items, {
      view: "all",
      showSubIssues: true,
      showClosed: true,
      states: states.filter((item) => item.name !== "Todo"),
    });

    expect(columnNames(board)).toContain("Todo");
    // New work starts only in the workflow's own open states.
    expect(
      board.columns
        .filter((column) => column.creatable)
        .map((column) => column.state.name),
    ).toStrictEqual(["Triage", "Backlog", "In progress", "In review", "Done"]);
  });

  it("moves an issue to any other state but a duplicate one", () => {
    expect(
      moveTargets(issue("PLAT-21"), states).map((target) => target.name),
    ).toStrictEqual([
      "Triage",
      "Todo",
      "In progress",
      "In review",
      "Done",
      "Cancelled",
    ]);
  });

  it("does not move a duplicate, which the issue page reopens", () => {
    expect(moveTargets(issue("PLAT-16"), states)).toStrictEqual([]);
  });

  it("does not move a tracker, whose state follows its sub-issues", () => {
    expect(moveTargets(issue("PLAT-20"), states)).toStrictEqual([]);
    expect(canMoveTo(issue("PLAT-20"), state("Done"))).toBe(false);
  });
});
