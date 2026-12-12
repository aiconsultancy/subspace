/** Pull requests linked to sample issues, as the API counts them on a row. */

/** Pull requests linked to an issue, counted by state. */
export interface FixturePullRequests {
  readonly open: number;
  readonly merged: number;
  readonly closed: number;
}

/** The issues with linked pull requests. */
export const issuePullRequests: Readonly<
  Record<string, FixturePullRequests | undefined>
> = {
  "PLAT-2": { open: 0, merged: 1, closed: 0 },
  "PLAT-3": { open: 1, merged: 0, closed: 0 },
  "PLAT-4": { open: 1, merged: 1, closed: 1 },
};
