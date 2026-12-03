/**
 * The project's issue counter after one reservation. The reserved issue number is one less than
 * `nextIssueNumber`, which the caller of `takeIssueNumber` relies on.
 */
export type IssueNumberRow = { readonly nextIssueNumber: number };
