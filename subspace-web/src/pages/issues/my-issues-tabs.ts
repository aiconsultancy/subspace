import type { MyIssuesTab } from "./my-issues-tab.ts";

export interface TabChoice {
  readonly id: MyIssuesTab;
  readonly label: string;
  readonly empty: string;
}

/** The tabs of My issues, with their texts. */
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
