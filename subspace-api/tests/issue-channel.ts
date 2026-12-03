/**
 * `accessChanged` control messages share the issue stream with issue changes. They name an
 * organisation and no issue, so assertions about issue events keep only the issue changes.
 */
export function isIssueChange(payload: string) {
  return !Object.hasOwn(JSON.parse(payload), "accessChanged");
}
