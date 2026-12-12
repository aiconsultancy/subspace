/**
 * How the project issues page lays its issues out: a list grouped by state,
 * or a board with a column per state. The choice is kept in this browser's
 * `localStorage`; a `layout` search value overrides it for one visit.
 */
import { readStored, writeStored } from "./storage.ts";

export type IssueLayout = "list" | "board";

/** Where the choice is kept. */
export const issueLayoutKey = "subspace.issues.layout";

/** A layout from an untyped value (a search value or a stored one), else undefined. */
export function readIssueLayout(value: unknown): IssueLayout | undefined {
  return value === "list" || value === "board" ? value : undefined;
}

/** The layout this browser chose; list when none, unreadable or unknown. */
export function storedIssueLayout(): IssueLayout {
  return readIssueLayout(readStored("local", issueLayoutKey)) ?? "list";
}

/** Keeps the choice; false when storage refused it (it then lasts for the page). */
export function storeIssueLayout(layout: IssueLayout) {
  return writeStored("local", issueLayoutKey, layout);
}
