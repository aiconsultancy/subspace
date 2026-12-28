/**
 * What the decisions route checks in its address. Apart from `filters.ts`, as
 * routes are in the first file that every page loads.
 */

/** The `status` value for every status. */
export const allStatuses = "all";

export function isAssigneeId(value: string) {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
}
