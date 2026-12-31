/** Access changes and badge notices also travel over the issue stream. */
export function isIssueChange(payload: string) {
  return Object.hasOwn(JSON.parse(payload), "issueId");
}
