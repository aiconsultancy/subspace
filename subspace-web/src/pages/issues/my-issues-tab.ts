/**
 * Which tab of My issues a URL opens. Apart from the tabs' texts and the list
 * queries, so the route can read its URL without loading them.
 */
const tabs = ["assigned", "owned", "following"] as const;

export type MyIssuesTab = (typeof tabs)[number];

/** The tab in a URL value, or undefined. */
export function readTab(value: unknown): MyIssuesTab | undefined {
  return tabs.find((tab) => tab === value);
}
