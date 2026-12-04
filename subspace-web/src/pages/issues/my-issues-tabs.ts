/**
 * The tabs of My issues. Apart from the list queries, so the route can
 * read its URL without loading them.
 */
export type MyIssuesTab = "assigned" | "owned" | "following";

export interface TabChoice {
  readonly id: MyIssuesTab;
  readonly label: string;
  readonly empty: string;
}

export const myIssuesTabs: readonly TabChoice[] = [
  {
    id: "assigned",
    label: "Assigned to me",
    empty: "Issues appear here when someone assigns them to you.",
  },
  {
    id: "owned",
    label: "I own",
    empty: "Issues appear here when you own them: the work is done for you.",
  },
  {
    id: "following",
    label: "Following",
    empty: "Issues appear here when you follow them.",
  },
];

/** The tab in a URL value, or undefined. */
export function readTab(value: unknown): MyIssuesTab | undefined {
  return myIssuesTabs.find((tab) => tab.id === value)?.id;
}
